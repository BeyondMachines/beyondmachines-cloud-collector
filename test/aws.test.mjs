import assert from 'node:assert/strict';
import { test } from 'node:test';
import { awsVerifyCredential, loadAwsConfig, readAwsApiKey, runAws } from '../aws/collector.mjs';
import { enumerateAws, mapRegion } from '../aws/enumerate.mjs';
import { prepareTargets } from '../common/manifest.mjs';
import { ACCOUNT, REGION, albArn, fakeApi, nlbArn, regionAnswers, regionData, stsAnswers } from './aws-fakes.mjs';
import { captureLogger, decryptJwe, fakeFetch, jsonResponse, testKeyPair } from './helpers.mjs';

const ctx = { region: REGION, accountId: ACCOUNT, partition: 'aws' };

test('mapRegion: one target per resource with all its addresses', () => {
  const { targets, notes } = mapRegion(ctx, regionData);
  const byId = Object.fromEntries(targets.map((t) => [t.resource_id, t]));

  assert.deepEqual(byId[albArn], {
    resource_id: albArn, region: REGION, public_ips: ['3.120.40.20', '3.120.40.21'],
    resource_type: 'aws.elbv2.alb', hostname: 'web-123456.eu-central-1.elb.amazonaws.com', createdAt: '2024-01-01T00:00:00.000Z',
  });
  assert.equal(byId[nlbArn].resource_type, 'aws.elbv2.nlb');
  assert.deepEqual(byId[nlbArn].public_ips, ['18.192.0.5']);

  const nat = byId[`arn:aws:ec2:${REGION}:${ACCOUNT}:natgateway/nat-0a1b2c3d4e5f60718`];
  assert.equal(nat.resource_type, 'aws.ec2.nat_gateway');
  assert.deepEqual(nat.public_ips, ['52.28.1.1']);

  const inst = byId[`arn:aws:ec2:${REGION}:${ACCOUNT}:instance/i-0abc123def4567890`];
  assert.equal(inst.resource_type, 'aws.ec2.instance');
  assert.deepEqual(inst.public_ips, ['3.120.88.45', '3.120.88.46']);
  assert.deepEqual(inst.tags, { Name: 'web-1', env: 'prod' });

  const eip = byId[`arn:aws:ec2:${REGION}:${ACCOUNT}:elastic-ip/eipalloc-0free`];
  assert.equal(eip.resource_type, 'aws.ec2.eip');
  assert.deepEqual(eip.public_ips, ['3.64.10.10']);

  const eni = byId[`arn:aws:ec2:${REGION}:${ACCOUNT}:network-interface/eni-0rds`];
  assert.equal(eni.resource_type, 'aws.ec2.eni');

  // Private-only instance, internal ALB and the NLB's EIP are not separate targets.
  assert.equal(byId[`arn:aws:ec2:${REGION}:${ACCOUNT}:instance/i-0private000000001`], undefined);
  assert.ok(!targets.some((t) => t.resource_id.includes('internal-api')));
  assert.ok(!targets.some((t) => t.resource_id.includes('eipalloc-nlb')));
  assert.equal(targets.length, 6);
  assert.equal(notes.internalLoadBalancers, 1);
});

test('mapRegion: classic ELB, GovCloud partition, unattached EIP on an instance', () => {
  const { targets } = mapRegion({ region: 'us-gov-west-1', accountId: ACCOUNT, partition: 'aws-us-gov' }, {
    enis: [{ NetworkInterfaceId: 'eni-c', Description: 'ELB legacy-shop', RequesterId: 'amazon-elb', Association: { PublicIp: '15.200.1.1' } }],
    addresses: [{ PublicIp: '15.200.2.2', AllocationId: 'eipalloc-x', InstanceId: 'i-0stopped' }],
    instances: [],
    loadBalancers: [],
  });
  assert.deepEqual(targets.map((t) => [t.resource_type, t.resource_id]), [
    ['aws.elb.classic', `arn:aws-us-gov:elasticloadbalancing:us-gov-west-1:${ACCOUNT}:loadbalancer/legacy-shop`],
    ['aws.ec2.instance', `arn:aws-us-gov:ec2:us-gov-west-1:${ACCOUNT}:instance/i-0stopped`],
  ]);
});

test('mapRegion output passes manifest checks after prepareTargets', () => {
  const { targets } = prepareTargets(mapRegion(ctx, regionData).targets);
  assert.equal(targets[0].resource_type, 'aws.elbv2.nlb'); // load balancers first, older first
  assert.equal(targets[1].resource_type, 'aws.elbv2.alb');
  for (const t of targets) assert.equal(t.createdAt, undefined);
});

test('enumerateAws follows pagination and uses DescribeRegions', async () => {
  const api = fakeApi({
    'ec2.DescribeRegions': { Regions: [{ RegionName: 'eu-west-1', OptInStatus: 'opt-in-not-required' }, { RegionName: REGION, OptInStatus: 'opt-in-not-required' }] },
    'ec2.DescribeNetworkInterfaces': (p, region) => (region !== REGION ? { NetworkInterfaces: [] }
      : p.NextToken ? { NetworkInterfaces: regionData.enis.slice(4) } : { NetworkInterfaces: regionData.enis.slice(0, 4), NextToken: 't2' }),
    'ec2.DescribeAddresses': (p, region) => ({ Addresses: region === REGION ? regionData.addresses : [] }),
    'ec2.DescribeInstances': (p, region) => ({ Reservations: region === REGION ? [{ Instances: regionData.instances }] : [] }),
    'elbv2.DescribeLoadBalancers': (p, region) => (region !== REGION ? { LoadBalancers: [] }
      : p.Marker ? { LoadBalancers: regionData.loadBalancers.slice(1) } : { LoadBalancers: regionData.loadBalancers.slice(0, 1), NextMarker: 'm2' }),
  });
  const targets = await enumerateAws(api, { accountId: ACCOUNT, partition: 'aws', logger: captureLogger() });
  assert.equal(targets.length, 6);
  assert.equal(api.calls.filter((c) => c.op === 'DescribeNetworkInterfaces' && c.region === REGION).length, 2);
  assert.equal(api.calls.filter((c) => c.op === 'DescribeLoadBalancers' && c.region === REGION).length, 2);
});

test('enumerateAws: BM_REGIONS skips DescribeRegions; denied discovered region is skipped', async () => {
  const api = fakeApi({ ...regionAnswers() });
  await enumerateAws(api, { accountId: ACCOUNT, regions: [REGION], logger: captureLogger() });
  assert.ok(!api.calls.some((c) => c.op === 'DescribeRegions'));

  const denied = () => { throw Object.assign(new Error('denied'), { name: 'UnauthorizedOperation' }); };
  const api2 = fakeApi({
    'ec2.DescribeRegions': { Regions: [{ RegionName: 'ap-east-1' }, { RegionName: REGION }] },
    ...regionAnswers(),
    'ec2.DescribeNetworkInterfaces@ap-east-1': denied,
  });
  const logger = captureLogger();
  const targets = await enumerateAws(api2, { accountId: ACCOUNT, logger });
  assert.equal(targets.length, 6);
  assert.match(logger.text(), /region skipped/);
});

test('enumerateAws: other errors stop the run', async () => {
  const api = fakeApi({ ...regionAnswers(), 'ec2.DescribeAddresses': () => { throw Object.assign(new Error('x'), { name: 'Throttling' }); } });
  await assert.rejects(enumerateAws(api, { accountId: ACCOUNT, regions: [REGION] }), { code: 'aws_list_failed' });
});

test('verify credential: 900 seconds, session bm-verify, contract field names', async () => {
  const api = fakeApi(stsAnswers);
  const cred = await awsVerifyCredential(api, { verifyRoleArn: 'arn:aws:iam::123456789012:role/bm-verify' });
  assert.deepEqual(api.calls[0].params, { RoleArn: 'arn:aws:iam::123456789012:role/bm-verify', RoleSessionName: 'bm-verify', DurationSeconds: 900 });
  assert.deepEqual(Object.keys(cred), ['access_key_id', 'secret_access_key', 'session_token', 'expires_at']);
  assert.equal(cred.expires_at, '2026-12-12T09:15:00Z');
});

test('collector key from Secrets Manager or SSM', async () => {
  const api = fakeApi({
    'secretsmanager.GetSecretValue': (p) => ({ SecretString: p.SecretId === 'arn:secret' ? 'bm_live_sm_key' : 'wrong' }),
    'ssm.GetParameter': (p) => ({ Parameter: { Value: p.WithDecryption && p.Name === '/bm/key' ? 'bm_live_ssm_key' : 'wrong' } }),
  });
  assert.equal(await readAwsApiKey(api, { secretArn: 'arn:secret' }), 'bm_live_sm_key');
  assert.equal(await readAwsApiKey(api, { parameterName: '/bm/key' }), 'bm_live_ssm_key');
  const failing = fakeApi({ 'secretsmanager.GetSecretValue': () => { throw Object.assign(new Error('nope'), { name: 'AccessDeniedException' }); } });
  await assert.rejects(readAwsApiKey(failing, { secretArn: 'arn:secret' }), { code: 'api_key_unreadable', message: /AccessDeniedException/ });
});

test('config errors are clear', () => {
  assert.throws(() => loadAwsConfig({ BM_API_KEY_SECRET_ARN: 'x' }), /BM_VERIFY_ROLE_ARN/);
  assert.throws(() => loadAwsConfig({ BM_VERIFY_ROLE_ARN: 'x' }), /No collector key/);
  assert.throws(() => loadAwsConfig({ BM_VERIFY_ROLE_ARN: 'x', BM_API_KEY: 'k', BM_API_URL: 'http://evil.example' }), /https/);
  const c = loadAwsConfig({ BM_VERIFY_ROLE_ARN: 'x', BM_API_KEY: 'k', BM_REGIONS: 'eu-central-1, eu-west-1', BM_API_URL: 'https://x.example/api/v1/' });
  assert.deepEqual(c.regions, ['eu-central-1', 'eu-west-1']);
  assert.equal(c.apiUrl, 'https://x.example/api/v1');
});

test('full AWS run: encrypted manifest reaches the platform', async () => {
  const { jwk, privateKey } = testKeyPair();
  const api = fakeApi({ ...stsAnswers, ...regionAnswers(), 'secretsmanager.GetSecretValue': { SecretString: 'bm_live_k1_s3cr3tvalue' } });
  let sent;
  const fetchImpl = fakeFetch([
    [(u) => u.endsWith('/cloud/keys/'), () => jsonResponse(200, { plaintext_allowed: false, keys: [jwk] })],
    [(u) => u.endsWith('/cloud/manifests/'), (u, init) => {
      sent = JSON.parse(init.body);
      return jsonResponse(200, { manifest_id: '11111111-2222-3333-4444-555555555555', status: 'verified', received_at: '2026-12-12T09:00:05Z', accepted: 6, rejected: [], scan: { task_id: '11111111-2222-3333-4444-555555555556', status: 'queued' } });
    }],
  ]);
  const result = await runAws({
    env: { BM_VERIFY_ROLE_ARN: 'arn:aws:iam::123456789012:role/bm-verify', BM_API_KEY_SECRET_ARN: 'arn:secret', BM_REGIONS: REGION, BM_API_URL: 'https://bm.example/api/v1' },
    api,
    logger: captureLogger(),
    fetchImpl,
    now: () => new Date('2026-12-12T09:00:00.500Z'),
  });
  assert.equal(result.outcome, 'verified');
  assert.equal(sent.credential, undefined);
  assert.equal(sent.account.aws_account_id, ACCOUNT);
  assert.equal(sent.collected_at, '2026-12-12T09:00:00Z');
  assert.equal(sent.targets.length, 6);
  const { header, payload } = decryptJwe(sent.credential_jwe, privateKey);
  assert.equal(header.bm_manifest, sent.manifest_client_id);
  assert.equal(header.bm_account, ACCOUNT);
  assert.equal(header.bm_provider, 'aws');
  assert.equal(header.bm_collected_at, sent.collected_at);
  assert.equal(payload.access_key_id, 'ASIAVERIFYEXAMPLE123');
});

test('dry run lists targets and sends nothing', async () => {
  const api = fakeApi({ ...stsAnswers, ...regionAnswers() });
  const fetchImpl = fakeFetch([]);
  const logger = captureLogger();
  const r = await runAws({ env: { BM_DRY_RUN: 'true', BM_REGIONS: REGION }, api, logger, fetchImpl });
  assert.equal(r.outcome, 'dry_run');
  assert.equal(r.targets, 6);
  assert.equal(fetchImpl.calls.length, 0);
  assert.ok(!api.calls.some((c) => c.op === 'AssumeRole'));
});
