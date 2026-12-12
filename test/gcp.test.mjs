import assert from 'node:assert/strict';
import { test } from 'node:test';
import { gcpClient, loadGcpConfig, readGcpApiKey, runGcp } from '../gcp/collector.mjs';
import { mapGcp, regionOf, selfLinkPath } from '../gcp/enumerate.mjs';
import { prepareTargets } from '../common/manifest.mjs';
import { captureLogger, decryptJwe, fakeFetch, jsonResponse, testKeyPair } from './helpers.mjs';

const P = 'acme-prod';
const L = (path) => `https://www.googleapis.com/compute/v1/projects/${P}/${path}`;
const FN_TOKEN = 'ya29.function-token-AAAAAAAAAAAAAAAA';
const VERIFY_TOKEN = 'ya29.verify-token-BBBBBBBBBBBBBBBBBBBB';
const API_KEY = 'bm_live_g1_gcpsecretvalue123';

const forwardingRules = {
  items: {
    'regions/europe-west3': { forwardingRules: [
      { name: 'shop', selfLink: L('regions/europe-west3/forwardingRules/shop'), region: L('regions/europe-west3'), IPAddress: '34.107.1.1', loadBalancingScheme: 'EXTERNAL', creationTimestamp: '2023-01-01T00:00:00.000-07:00' },
      { name: 'internal', selfLink: L('regions/europe-west3/forwardingRules/internal'), region: L('regions/europe-west3'), IPAddress: '10.1.0.5', loadBalancingScheme: 'INTERNAL' },
      { name: 'v6', selfLink: L('regions/europe-west3/forwardingRules/v6'), region: L('regions/europe-west3'), IPAddress: '2600:1900::1', ipVersion: 'IPV6', loadBalancingScheme: 'EXTERNAL' },
    ] },
    'regions/us-east1': { warning: { code: 'NO_RESULTS_ON_PAGE' } },
  },
};
const globalForwardingRules = {
  items: [
    { name: 'web-https', selfLink: L('global/forwardingRules/web-https'), IPAddress: '34.120.5.5', loadBalancingScheme: 'EXTERNAL_MANAGED', creationTimestamp: '2022-05-01T00:00:00.000-07:00', labels: { name: 'web' } },
  ],
};
const instancesPage1 = {
  items: {
    'zones/europe-west3-a': { instances: [
      { name: 'vm-1', selfLink: L('zones/europe-west3-a/instances/vm-1'), zone: L('zones/europe-west3-a'), creationTimestamp: '2021-01-01T00:00:00.000-07:00', labels: { name: 'vm-1', team: 'x' },
        networkInterfaces: [{ networkIP: '10.0.0.2', accessConfigs: [{ type: 'ONE_TO_ONE_NAT', natIP: '35.198.1.1' }] }] },
    ] },
  },
  nextPageToken: 'page2',
};
const instancesPage2 = {
  items: {
    'zones/us-central1-b': { instances: [
      { name: 'private-vm', selfLink: L('zones/us-central1-b/instances/private-vm'), zone: L('zones/us-central1-b'), networkInterfaces: [{ networkIP: '10.0.0.3' }] },
    ] },
  },
};
const addresses = {
  items: {
    'regions/europe-west3': { addresses: [
      { name: 'shop-ip', selfLink: L('regions/europe-west3/addresses/shop-ip'), region: L('regions/europe-west3'), address: '34.107.1.1', addressType: 'EXTERNAL', status: 'IN_USE' },
      { name: 'spare', selfLink: L('regions/europe-west3/addresses/spare'), region: L('regions/europe-west3'), address: '34.107.9.9', addressType: 'EXTERNAL', status: 'RESERVED' },
      { name: 'internal', selfLink: L('regions/europe-west3/addresses/internal'), region: L('regions/europe-west3'), address: '10.1.0.9', addressType: 'INTERNAL', status: 'RESERVED' },
      { name: 'reserving', selfLink: L('regions/europe-west3/addresses/reserving'), region: L('regions/europe-west3'), address: '34.107.8.8', status: 'RESERVING' },
    ] },
  },
};
const globalAddresses = {
  items: [{ name: 'g-spare', selfLink: L('global/addresses/g-spare'), address: '34.149.2.2', status: 'RESERVED' }],
};

function gcpFetch({ keys = { keys: [], plaintext_allowed: true }, manifest, onVerify } = {}) {
  const compute = `https://compute.googleapis.com/compute/v1/projects/${P}`;
  return fakeFetch([
    [(u) => u.endsWith('/instance/service-accounts/default/token'), (u, init) => {
      assert.equal(init.headers['Metadata-Flavor'], 'Google');
      return jsonResponse(200, { access_token: FN_TOKEN, expires_in: 3599, token_type: 'Bearer' });
    }],
    [(u) => u.endsWith('/project/project-id'), () => new Response(P)],
    [(u) => u.startsWith('https://secretmanager.googleapis.com/v1/projects/acme-prod/secrets/bm-key/versions/latest:access'), (u, init) => {
      assert.equal(init.headers.Authorization, `Bearer ${FN_TOKEN}`);
      return jsonResponse(200, { name: 'x', payload: { data: Buffer.from(API_KEY).toString('base64') } });
    }],
    [(u) => u.startsWith(`${compute}/aggregated/forwardingRules`), () => jsonResponse(200, forwardingRules)],
    [(u) => u.startsWith(`${compute}/global/forwardingRules`), () => jsonResponse(200, globalForwardingRules)],
    [(u) => u.startsWith(`${compute}/aggregated/instances`), (u) => jsonResponse(200, u.includes('pageToken=page2') ? instancesPage2 : instancesPage1)],
    [(u) => u.startsWith(`${compute}/aggregated/addresses`), () => jsonResponse(200, addresses)],
    [(u) => u.startsWith(`${compute}/global/addresses`), () => jsonResponse(200, globalAddresses)],
    [(u) => u.includes('iamcredentials.googleapis.com'), (u, init) => {
      onVerify?.(u, JSON.parse(init.body));
      return jsonResponse(200, { accessToken: VERIFY_TOKEN, expireTime: '2026-12-12T09:15:00Z' });
    }],
    [(u) => u.endsWith('/cloud/keys/'), () => jsonResponse(200, keys)],
    [(u) => u.endsWith('/cloud/manifests/'), manifest || (() => jsonResponse(200, { manifest_id: '11111111-2222-3333-4444-555555555555', status: 'verified', received_at: '2026-12-12T09:00:05Z', accepted: 4, rejected: [] }))],
  ]);
}

const env = { BM_VERIFY_SERVICE_ACCOUNT: `bm-verify@${P}.iam.gserviceaccount.com`, BM_API_KEY_SECRET: `projects/${P}/secrets/bm-key`, BM_API_URL: 'https://bm.example/api/v1' };

test('selfLinkPath and regionOf', () => {
  assert.equal(selfLinkPath(L('zones/europe-west3-a/instances/vm-1')), `projects/${P}/zones/europe-west3-a/instances/vm-1`);
  assert.equal(selfLinkPath('nonsense'), null);
  assert.equal(regionOf({ zone: L('zones/europe-west3-a') }), 'europe-west3');
  assert.equal(regionOf({ region: L('regions/us-east1') }), 'us-east1');
  assert.equal(regionOf({}), 'global');
});

test('mapGcp: forwarding rules, instances and leftover addresses', () => {
  const flat = (agg, field) => Object.values(agg.items).flatMap((s) => s[field] || []);
  const { targets, notes } = mapGcp({
    forwardingRules: [...flat(forwardingRules, 'forwardingRules'), ...globalForwardingRules.items],
    instances: [...flat(instancesPage1, 'instances'), ...flat(instancesPage2, 'instances')],
    addresses: [...flat(addresses, 'addresses'), ...globalAddresses.items],
  });
  const got = targets.map((t) => [t.resource_type, t.resource_id, t.region, t.public_ips.join(',')]);
  assert.deepEqual(got, [
    ['gcp.compute.forwarding_rule', `projects/${P}/regions/europe-west3/forwardingRules/shop`, 'europe-west3', '34.107.1.1'],
    ['gcp.compute.forwarding_rule', `projects/${P}/global/forwardingRules/web-https`, 'global', '34.120.5.5'],
    ['gcp.compute.instance', `projects/${P}/zones/europe-west3-a/instances/vm-1`, 'europe-west3', '35.198.1.1'],
    ['gcp.compute.address', `projects/${P}/regions/europe-west3/addresses/spare`, 'europe-west3', '34.107.9.9'],
    ['gcp.compute.address', `projects/${P}/global/addresses/g-spare`, 'global', '34.149.2.2'],
  ]);
  assert.equal(notes.internalForwardingRules, 1);
  const prepared = prepareTargets(targets).targets;
  assert.equal(prepared[0].resource_id, `projects/${P}/global/forwardingRules/web-https`); // LB, older
  assert.deepEqual(prepared[0].tags, { name: 'web' });
});

test('two forwarding rules on one address: the address goes to one of them', () => {
  const rule = (name, ts) => ({ name, selfLink: L(`global/forwardingRules/${name}`), IPAddress: '34.120.5.5', loadBalancingScheme: 'EXTERNAL_MANAGED', creationTimestamp: ts });
  const { targets } = prepareTargets(mapGcp({ forwardingRules: [rule('web-https', '2022-01-01T00:00:00Z'), rule('web-http', '2021-01-01T00:00:00Z')] }).targets);
  assert.equal(targets.length, 1);
  assert.match(targets[0].resource_id, /web-http$/);
});

test('collector key from Secret Manager over REST', async () => {
  const fetchImpl = gcpFetch();
  const client = gcpClient({ fetchImpl, logger: captureLogger() });
  assert.equal(await readGcpApiKey(client, loadGcpConfig(env)), API_KEY);
  const denied = fakeFetch([
    [(u) => u.includes('/token'), () => jsonResponse(200, { access_token: FN_TOKEN, expires_in: 3599 })],
    [(u) => u.includes('secretmanager'), () => jsonResponse(403, { error: { code: 403, message: 'Permission denied on secret', status: 'PERMISSION_DENIED' } })],
  ]);
  await assert.rejects(readGcpApiKey(gcpClient({ fetchImpl: denied }), loadGcpConfig(env)), { code: 'api_key_unreadable', message: /Permission denied on secret/ });
});

test('config errors are clear', () => {
  assert.throws(() => loadGcpConfig({ BM_API_KEY_SECRET: 'x' }), /BM_VERIFY_SERVICE_ACCOUNT/);
  assert.throws(() => loadGcpConfig({ BM_VERIFY_SERVICE_ACCOUNT: 'x' }), /No collector key/);
});

test('full GCP run: verify token request, encrypted manifest, no secrets in logs', async () => {
  const { jwk, privateKey } = testKeyPair();
  let sent;
  let verifyReq;
  const fetchImpl = gcpFetch({
    keys: { plaintext_allowed: false, keys: [jwk] },
    onVerify: (u, body) => { verifyReq = { u, body }; },
    manifest: (u, init) => {
      sent = JSON.parse(init.body);
      assert.equal(init.headers.Authorization, `Bearer ${API_KEY}`);
      return jsonResponse(409, { error: 'already_scanned', message: 'One cloud scan per organization per 7 days.', next_scan_allowed_at: '2026-12-19T09:04:00Z' });
    },
  });
  const logger = captureLogger();
  const result = await runGcp({ env, fetchImpl, logger, now: () => new Date('2026-12-12T09:00:00Z') });
  assert.equal(result.outcome, 'already_scanned');

  assert.equal(verifyReq.u, `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/bm-verify%40${P}.iam.gserviceaccount.com:generateAccessToken`);
  assert.deepEqual(verifyReq.body, { scope: ['https://www.googleapis.com/auth/compute.readonly'], lifetime: '900s' });

  assert.deepEqual(sent.account, { gcp_project_id: P });
  assert.equal(sent.targets.length, 5);
  const { header, payload } = decryptJwe(sent.credential_jwe, privateKey);
  assert.equal(header.bm_provider, 'gcp');
  assert.equal(header.bm_account, P);
  assert.deepEqual(payload, { access_token: VERIFY_TOKEN, expires_at: '2026-12-12T09:15:00Z' });

  const text = logger.text();
  for (const s of [API_KEY, FN_TOKEN, VERIFY_TOKEN, 'gcpsecretvalue']) assert.ok(!text.includes(s), s);
});

test('Compute API refused: clear error', async () => {
  const fetchImpl = fakeFetch([
    [(u) => u.includes('/token'), () => jsonResponse(200, { access_token: FN_TOKEN, expires_in: 3599 })],
    [(u) => u.endsWith('/cloud/keys/'), () => jsonResponse(200, { keys: [], plaintext_allowed: true })],
    [(u) => u.includes('secretmanager'), () => jsonResponse(200, { payload: { data: Buffer.from(API_KEY).toString('base64') } })],
    [(u) => u.includes('compute.googleapis.com'), () => jsonResponse(403, { error: { message: 'Compute Engine API has not been used in project', status: 'PERMISSION_DENIED' } })],
  ]);
  await assert.rejects(runGcp({ env: { ...env, GCP_PROJECT_ID: P }, fetchImpl, logger: captureLogger() }), { code: 'gcp_list_failed', message: /Compute Engine API is enabled/ });
});
