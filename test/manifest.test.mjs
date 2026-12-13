import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildManifest, filterTags, isoSeconds, manifestProblems, prepareTargets, validateManifest } from '../common/manifest.mjs';
import { COLLECTOR_VERSION } from '../common/version.mjs';

const base = {
  provider: 'aws',
  account: '123456789012',
  manifestClientId: '6f1c2b4e-8a37-4d5e-9b0a-2c7d1e3f4a55',
  collectedAt: '2026-12-12T09:00:00Z',
  credentialJwe: 'a.b.c.d.e',
};
const alb = {
  resource_id: 'arn:aws:elasticloadbalancing:eu-central-1:123456789012:loadbalancer/app/web/50dc6c495c0c9188',
  resource_type: 'aws.elbv2.alb',
  region: 'eu-central-1',
  hostname: 'web-123456.eu-central-1.elb.amazonaws.com',
  public_ips: ['3.120.40.20', '3.120.40.21'],
};
const instance = {
  resource_id: 'arn:aws:ec2:eu-central-1:123456789012:instance/i-0abc123def4567890',
  resource_type: 'aws.ec2.instance',
  region: 'eu-central-1',
  public_ips: ['3.120.88.45'],
};

test('isoSeconds drops milliseconds', () => {
  assert.equal(isoSeconds(new Date('2026-12-12T09:00:00.789Z')), '2026-12-12T09:00:00Z');
});

test('buildManifest matches the contract example', () => {
  const m = buildManifest({ ...base, targets: [alb, instance] });
  assert.deepEqual(Object.keys(m), ['schema_version', 'provider', 'account', 'manifest_client_id', 'collected_at', 'collector', 'credential_jwe', 'targets']);
  assert.deepEqual(m.account, { aws_account_id: '123456789012' });
  assert.deepEqual(m.collector, { name: 'bm-cloud-collector', version: COLLECTOR_VERSION });
  assert.deepEqual(manifestProblems(m), []);
  assert.equal(validateManifest(m), m);
});

test('gcp account key', () => {
  const m = buildManifest({ ...base, provider: 'gcp', account: 'acme-prod', targets: [] });
  assert.deepEqual(m.account, { gcp_project_id: 'acme-prod' });
  assert.deepEqual(manifestProblems(m), []);
});

test('validation catches each kind of problem', () => {
  const cases = [
    [{ ...buildManifest({ ...base, targets: [] }), extra: 1 }, /unknown field: extra/],
    [buildManifest({ ...base, account: '1234', targets: [] }), /aws_account_id has the wrong format/],
    [buildManifest({ ...base, manifestClientId: 'nope', targets: [] }), /manifest_client_id/],
    [buildManifest({ ...base, collectedAt: '12 Dec 2026', targets: [] }), /collected_at/],
    [buildManifest({ ...base, credentialJwe: undefined, targets: [] }), /exactly one of credential_jwe and credential/],
    [buildManifest({ ...base, credential: { expires_at: '2026-12-12T09:15:00Z' }, targets: [] }), /exactly one of/],
    [buildManifest({ ...base, credentialJwe: undefined, credential: { expires_at: '2026-12-12T09:15:00Z', password: 'x' }, targets: [] }), /unknown field: credential.password/],
    [buildManifest({ ...base, targets: [{ ...instance, public_ips: ['10.0.0.1'] }] }), /private or reserved/],
    [buildManifest({ ...base, targets: [{ ...instance, public_ips: [] }] }), /public_ips is empty/],
    [buildManifest({ ...base, targets: [{ ...instance, public_ips: ['3.1.1.1', '3.1.1.1'] }] }), /duplicates/],
    [buildManifest({ ...base, targets: [{ ...instance, public_ips: ['2001:db8::1'] }] }), /not IPv4/],
    [buildManifest({ ...base, targets: [{ ...instance, resource_type: 'aws.s3.bucket' }] }), /not a known type/],
    [buildManifest({ ...base, targets: [{ ...instance, resource_type: 'gcp.compute.instance' }] }), /does not match the provider/],
    [buildManifest({ ...base, targets: [{ ...alb, hostname: 'shop.example.com' }] }), /not a provider host name/],
    [buildManifest({ ...base, targets: [{ ...instance, note: 'x' }] }), /unknown field: targets\[0\].note/],
    [buildManifest({ ...base, targets: [{ ...instance, tags: { a: 'x'.repeat(129) } }] }), /tags values/],
    [buildManifest({ ...base, targets: [{ ...instance, region: '' }] }), /region/],
    [buildManifest({ ...base, targets: Array.from({ length: 501 }, (_, i) => ({ ...instance, resource_id: `r${i}` })) }), /at most 500 targets/],
  ];
  for (const [m, re] of cases) {
    const problems = manifestProblems(m);
    assert.ok(problems.some((p) => re.test(p)), `${re} not in ${JSON.stringify(problems)}`);
    assert.throws(() => validateManifest(m), { code: 'invalid_manifest' });
  }
});

test('shared edge types may have no addresses', () => {
  const cf = { resource_id: 'arn:aws:cloudfront::123456789012:distribution/E2Q7EXAMPLE', resource_type: 'aws.cloudfront.distribution', region: 'global', hostname: 'd1abcd.cloudfront.net', public_ips: [] };
  // cloudfront.net is not an amazonaws.com host name; the collector does not send CloudFront in v1.
  assert.ok(manifestProblems(buildManifest({ ...base, targets: [{ ...cf, hostname: undefined }] })).length === 0);
});

test('body over 1 MB is refused before sending', () => {
  const big = Array.from({ length: 500 }, (_, i) => ({
    ...instance,
    resource_id: `arn:aws:ec2:eu-central-1:123456789012:instance/i-${String(i).padStart(17, '0')}`,
    tags: Object.fromEntries(Array.from({ length: 20 }, (_, j) => [`tag${j}`, 'v'.repeat(128)])),
    public_ips: Array.from({ length: 16 }, (_, j) => `3.${Math.floor(i / 250)}.${i % 250}.${j + 1}`),
  }));
  assert.throws(() => validateManifest(buildManifest({ ...base, targets: big })), /over the 1 MB limit/);
});

test('prepareTargets drops private addresses and resources left empty', () => {
  const { targets, stats } = prepareTargets([
    { ...instance, public_ips: ['10.0.0.5', '3.120.88.45'] },
    { ...instance, resource_id: 'arn:aws:ec2:eu-central-1:123456789012:instance/i-private', public_ips: ['10.0.0.6'] },
  ]);
  assert.equal(targets.length, 1);
  assert.deepEqual(targets[0].public_ips, ['3.120.88.45']);
  assert.equal(stats.privateIpsDropped, 2);
  assert.equal(stats.noPublicIp, 1);
});

test('prepareTargets gives each address to one resource, load balancers first', () => {
  const eip = { resource_id: 'arn:aws:ec2:eu-central-1:123456789012:elastic-ip/eipalloc-1', resource_type: 'aws.ec2.eip', region: 'eu-central-1', public_ips: ['3.120.40.20'] };
  const { targets, stats } = prepareTargets([eip, alb]);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].resource_type, 'aws.elbv2.alb');
  assert.equal(stats.sharedIpsDropped, 1);
});

test('prepareTargets order: load balancers, then oldest, then ID', () => {
  const raw = [
    { ...instance, resource_id: 'i-c', public_ips: ['3.0.0.3'] },
    { ...instance, resource_id: 'i-b', public_ips: ['3.0.0.2'], createdAt: '2025-01-01T00:00:00Z' },
    { ...instance, resource_id: 'i-a', public_ips: ['3.0.0.1'] },
    { ...instance, resource_id: 'i-old', public_ips: ['3.0.0.4'], createdAt: '2020-01-01T00:00:00Z' },
    { ...alb, resource_id: 'lb-z', public_ips: ['3.0.0.9'] },
  ];
  const ids = prepareTargets(raw).targets.map((t) => t.resource_id);
  assert.deepEqual(ids, ['lb-z', 'i-old', 'i-b', 'i-a', 'i-c']);
  // Same answer whatever the input order.
  assert.deepEqual(prepareTargets([...raw].reverse()).targets.map((t) => t.resource_id), ids);
});

test('prepareTargets keeps 500 and counts the rest', () => {
  const raw = Array.from({ length: 520 }, (_, i) => ({ ...instance, resource_id: `i-${String(i).padStart(4, '0')}`, public_ips: [`3.1.${Math.floor(i / 200)}.${(i % 200) + 1}`] }));
  const { targets, stats } = prepareTargets(raw);
  assert.equal(targets.length, 500);
  assert.equal(stats.leftOut, 20);
  assert.equal(targets[499].resource_id, 'i-0499');
});

test('prepareTargets caps 16 addresses per resource', () => {
  const ips = Array.from({ length: 20 }, (_, i) => `3.2.0.${i + 1}`);
  const { targets, stats } = prepareTargets([{ ...alb, public_ips: ips }]);
  assert.equal(targets[0].public_ips.length, 16);
  assert.equal(stats.extraIpsDropped, 4);
});

test('filterTags: default Name only, "*" all (max 20), none, system tags skipped', () => {
  const tags = { Name: 'web', env: 'prod', 'aws:cloudformation:stack-name': 's', owner: 'x'.repeat(200) };
  assert.deepEqual(filterTags(tags, ['Name', 'name']), { Name: 'web' });
  assert.equal(filterTags(tags, []), undefined);
  const all = filterTags(tags, '*');
  assert.deepEqual(Object.keys(all).sort(), ['Name', 'env', 'owner']);
  assert.equal(all.owner.length, 128);
  const many = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`k${String(i).padStart(2, '0')}`, 'v']));
  assert.equal(Object.keys(filterTags(many, '*')).length, 20);
});
