import assert from 'node:assert/strict';
import { test } from 'node:test';
import { handleResponse, parseRetryAfter, submitManifest } from '../common/submit.mjs';
import { captureLogger, fakeFetch, jsonResponse, networkError } from './helpers.mjs';

const apiUrl = 'https://bm.example/api/v1';
const manifestsUrl = `${apiUrl}/cloud/manifests/`;

function sequence(responses) {
  let i = 0;
  return fakeFetch([[(u) => u === manifestsUrl, () => {
    const r = responses[Math.min(i, responses.length - 1)];
    i += 1;
    if (r instanceof Error) throw r;
    return typeof r === 'function' ? r() : r;
  }]]);
}

function run(fetchImpl, extra = {}) {
  const slept = [];
  let bodies = 0;
  const p = submitManifest({
    apiUrl,
    apiKey: 'bm_live_abc_secret',
    makeBody: () => ({ n: ++bodies }),
    fetchImpl,
    logger: captureLogger(),
    sleep: async (ms) => { slept.push(ms); },
    ...extra,
  });
  return { p, slept, bodies: () => bodies };
}

const verified = {
  manifest_id: '11111111-2222-3333-4444-555555555555',
  status: 'verified',
  received_at: '2026-12-12T09:00:05Z',
  verified_at: '2026-12-12T09:00:08Z',
  accepted: 3,
  rejected: [{ resource_id: 'arn:aws:ec2:eu-central-1:123456789012:instance/i-1', reason: 'not_found' }],
  scan: { task_id: '99999999-2222-3333-4444-555555555555', status: 'queued', resources_scanned: 2, over_limit: 1 },
};

test('sends bearer key, JSON body, and returns the answer', async () => {
  const fetchImpl = sequence([jsonResponse(200, verified)]);
  const { p } = run(fetchImpl);
  const res = await p;
  assert.equal(res.status, 200);
  const call = fetchImpl.calls[0];
  assert.equal(call.init.method, 'POST');
  assert.equal(call.init.headers.Authorization, 'Bearer bm_live_abc_secret');
  assert.equal(call.init.headers['Content-Type'], 'application/json');
});

test('200 verified: logs status, accepted, rejected and scan info', () => {
  const logger = captureLogger();
  const r = handleResponse({ status: 200, body: verified, headers: new Headers() }, logger);
  assert.equal(r.outcome, 'verified');
  assert.equal(r.accepted, 3);
  assert.equal(r.rejected, 1);
  const lines = logger.parsed();
  assert.ok(lines.some((l) => l.msg === 'resource rejected' && l.reason === 'not_found' && l.resource_id.endsWith('i-1')));
  const summary = lines.find((l) => l.msg === 'manifest submitted');
  assert.equal(summary.scan_status, 'queued');
  assert.equal(summary.resources_scanned, 2);
});

test('200 rejected as a whole: error with help', () => {
  assert.throws(
    () => handleResponse({ status: 200, body: { ...verified, status: 'rejected', error: 'account_mismatch', scan: null }, headers: new Headers() }, captureLogger()),
    { code: 'rejected_account_mismatch', message: /different cloud account/ },
  );
});

test('409 already_scanned: logged, success', () => {
  const logger = captureLogger();
  const body = {
    error: 'already_scanned',
    message: 'One cloud scan per organization per 7 days. The next scan can start from 19 Dec 2026 09:04 UTC.',
    last_scan_started_at: '2026-12-12T09:04:00Z',
    next_scan_allowed_at: '2026-12-19T09:04:00Z',
  };
  const r = handleResponse({ status: 409, body, headers: new Headers() }, logger);
  assert.equal(r.outcome, 'already_scanned');
  assert.equal(r.next_scan_allowed_at, '2026-12-19T09:04:00Z');
  const line = logger.parsed()[0];
  assert.equal(line.level, 'info');
  assert.equal(line.next_scan_allowed_at, '2026-12-19T09:04:00Z');
  assert.match(line.message, /19 Dec 2026/);
});

test('400 answers give clear instructions', () => {
  const expect = {
    manifest_stale: /Run the collector again/,
    encryption_required: /update the collector/,
    unknown_key: /Update the collector to the latest release/,
    bad_envelope: /could not decrypt/,
    replayed: /already seen/,
    invalid: /refused the manifest format/,
  };
  for (const [code, re] of Object.entries(expect)) {
    assert.throws(() => handleResponse({ status: 400, body: { error: code, details: ['x'] }, headers: new Headers() }, captureLogger()), { code, message: re });
  }
});

test('401, 403, 413 carry the server message', () => {
  assert.throws(() => handleResponse({ status: 401, body: { error: 'unauthorized', message: 'key revoked' } }, captureLogger()), { code: 'unauthorized', message: /key revoked/ });
  assert.throws(() => handleResponse({ status: 403, body: { error: 'forbidden', message: 'account paused' } }, captureLogger()), { code: 'forbidden', message: /account paused/ });
  assert.throws(() => handleResponse({ status: 413, body: null }, captureLogger()), { code: 'too_large' });
});

test('429 then 200: waits Retry-After seconds, new body each attempt', async () => {
  const fetchImpl = sequence([jsonResponse(429, { error: 'pending' }, { 'Retry-After': '7' }), jsonResponse(200, verified)]);
  const { p, slept, bodies } = run(fetchImpl);
  const res = await p;
  assert.equal(res.status, 200);
  assert.deepEqual(slept, [7000]);
  assert.equal(bodies(), 2);
  assert.notEqual(fetchImpl.calls[0].init.body, fetchImpl.calls[1].init.body);
});

test('503 twice then 200: backoff without Retry-After', async () => {
  const fetchImpl = sequence([jsonResponse(503, {}), jsonResponse(503, {}), jsonResponse(200, verified)]);
  const { p, slept } = run(fetchImpl);
  assert.equal((await p).status, 200);
  assert.deepEqual(slept, [10_000, 30_000]);
});

test('503 three times: two retries, then error', async () => {
  const fetchImpl = sequence([jsonResponse(503, {}), jsonResponse(503, {}), jsonResponse(503, { message: 'down' })]);
  const { p, slept } = run(fetchImpl);
  const res = await p;
  assert.equal(fetchImpl.calls.length, 3);
  assert.equal(slept.length, 2);
  assert.throws(() => handleResponse(res, captureLogger()), { code: 'server_error', message: /down/ });
});

test('Retry-After longer than the 2 minute budget: stop at once', async () => {
  const fetchImpl = sequence([jsonResponse(429, { error: 'too_many', message: 'one per 5 minutes' }, { 'Retry-After': '300' })]);
  const { p, slept } = run(fetchImpl);
  await assert.rejects(p, { code: 'rate_limited', message: /300 seconds.*one per 5 minutes/ });
  assert.equal(slept.length, 0);
  assert.equal(fetchImpl.calls.length, 1);
});

test('total waiting stays under the budget', async () => {
  const fetchImpl = sequence([
    jsonResponse(429, {}, { 'Retry-After': '60' }),
    jsonResponse(429, {}, { 'Retry-After': '60' }),
    jsonResponse(200, verified),
  ]);
  const { p, slept } = run(fetchImpl);
  await assert.rejects(p, { code: 'rate_limited' });
  assert.deepEqual(slept, [60_000]);
});

test('network errors are retried, then reported', async () => {
  const fetchImpl = sequence([networkError(), networkError(), networkError()]);
  const { p } = run(fetchImpl);
  await assert.rejects(p, { code: 'network' });
  assert.equal(fetchImpl.calls.length, 3);
});

test('400 is not retried', async () => {
  const fetchImpl = sequence([jsonResponse(400, { error: 'manifest_stale' })]);
  const { p } = run(fetchImpl);
  assert.equal((await p).status, 400);
  assert.equal(fetchImpl.calls.length, 1);
});

test('parseRetryAfter reads seconds and HTTP dates', () => {
  assert.equal(parseRetryAfter('12', 0), 12_000);
  const now = Date.parse('2026-12-12T09:00:00Z');
  assert.equal(parseRetryAfter('Sat, 12 Dec 2026 09:00:30 GMT', now), 30_000);
  assert.equal(parseRetryAfter(null, now), null);
  assert.equal(parseRetryAfter('soon', now), null);
});
