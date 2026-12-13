import assert from 'node:assert/strict';
import { test } from 'node:test';
import { resolveEncryption } from '../common/keys.mjs';
import { captureLogger, fakeFetch, jsonResponse, networkError, testKeyPair } from './helpers.mjs';

const apiUrl = 'https://bm.example/api/v1';
const keysRoute = (handler) => fakeFetch([[(u) => u === `${apiUrl}/cloud/keys/`, handler]]);
const empty = { keys: [] };

test('current key published: encrypt to it', async () => {
  const { jwk } = testKeyPair();
  const next = { ...jwk, kid: 'next-key', status: 'next' };
  const fetchImpl = keysRoute(() => jsonResponse(200, { plaintext_allowed: false, keys: [next, jwk] }));
  const r = await resolveEncryption({ apiUrl, fetchImpl, logger: captureLogger(), pinned: empty });
  assert.equal(r.mode, 'jwe');
  assert.equal(r.key.kid, 'test-2026-12');
  assert.equal(r.source, 'live');
});

test('no key and plaintext_allowed true: plaintext, with one warning', async () => {
  const logger = captureLogger();
  const fetchImpl = keysRoute(() => jsonResponse(200, { keys: [], plaintext_allowed: true }));
  const r = await resolveEncryption({ apiUrl, fetchImpl, logger, pinned: empty });
  assert.equal(r.mode, 'plaintext');
  const warnings = logger.parsed().filter((l) => l.level === 'warn');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].msg, 'platform has no encryption key yet, credential sent over HTTPS only');
});

test('no key and plaintext_allowed false: error, never plaintext', async () => {
  const fetchImpl = keysRoute(() => jsonResponse(200, { keys: [], plaintext_allowed: false }));
  await assert.rejects(resolveEncryption({ apiUrl, fetchImpl, logger: captureLogger(), pinned: empty }), { code: 'no_usable_key' });
});

test('only a "next" key: encrypt to it', async () => {
  const { jwk } = testKeyPair();
  const fetchImpl = keysRoute(() => jsonResponse(200, { keys: [{ ...jwk, status: 'next' }], plaintext_allowed: false }));
  const result = await resolveEncryption({ apiUrl, fetchImpl, logger: captureLogger(), pinned: empty });
  assert.equal(result.mode, 'jwe');
  assert.equal(result.key.kid, jwk.kid);
});

test('keys only "retiring": error, never plaintext', async () => {
  const { jwk } = testKeyPair();
  const fetchImpl = keysRoute(() => jsonResponse(200, { keys: [{ ...jwk, status: 'retiring' }], plaintext_allowed: true }));
  await assert.rejects(resolveEncryption({ apiUrl, fetchImpl, logger: captureLogger(), pinned: empty }), { code: 'no_usable_key' });
});

test('keys call network error and no pinned key: error, never plaintext', async () => {
  const fetchImpl = keysRoute(() => { throw networkError(); });
  await assert.rejects(resolveEncryption({ apiUrl, fetchImpl, logger: captureLogger(), pinned: empty }), { code: 'keys_unavailable' });
});

test('keys call network error with a pinned current key: use the pinned key', async () => {
  const { jwk } = testKeyPair();
  const logger = captureLogger();
  const fetchImpl = keysRoute(() => { throw networkError(); });
  const r = await resolveEncryption({ apiUrl, fetchImpl, logger, pinned: { keys: [jwk] } });
  assert.equal(r.mode, 'jwe');
  assert.equal(r.source, 'pinned');
  assert.match(logger.text(), /using the key pinned/);
});

test('keys call HTTP error: error, pinned key not used, never plaintext', async () => {
  const { jwk } = testKeyPair();
  for (const status of [500, 503, 404, 403]) {
    const fetchImpl = keysRoute(() => jsonResponse(status, { error: 'boom' }));
    await assert.rejects(resolveEncryption({ apiUrl, fetchImpl, logger: captureLogger(), pinned: { keys: [jwk] } }), { code: 'keys_unavailable' });
  }
});

test('keys call returns garbage: error, never plaintext', async () => {
  const fetchImpl = keysRoute(() => new Response('<html>proxy login</html>', { status: 200 }));
  await assert.rejects(resolveEncryption({ apiUrl, fetchImpl, logger: captureLogger(), pinned: empty }), { code: 'keys_unavailable' });
});

test('the shipped pinned file is used by default and holds the platform key', async () => {
  const fetchImpl = keysRoute(() => { throw networkError(); });
  const result = await resolveEncryption({ apiUrl, fetchImpl, logger: captureLogger() });
  assert.equal(result.mode, 'jwe');
  assert.equal(result.source, 'pinned');
  assert.equal(result.key.kid, 'bm-cloud-2027');
});
