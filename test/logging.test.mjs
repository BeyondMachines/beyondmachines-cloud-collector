import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runAws } from '../aws/collector.mjs';
import { createLogger } from '../common/log.mjs';
import { logFailure } from '../common/run.mjs';
import { ACCOUNT, REGION, fakeApi, regionAnswers, stsAnswers } from './aws-fakes.mjs';
import { captureLogger, fakeFetch, jsonResponse, testKeyPair } from './helpers.mjs';

const API_KEY = 'bm_live_k9_TOPSECRETcollectorkey000';
const cred = stsAnswers['sts.AssumeRole'].Credentials;
const SECRETS = [API_KEY, 'TOPSECRETcollectorkey000', cred.AccessKeyId, cred.SecretAccessKey, cred.SessionToken.slice(0, 40)];

function assertClean(text) {
  for (const s of SECRETS) assert.ok(!text.includes(s), `log contains a secret: ${s.slice(0, 12)}...`);
  assert.ok(!/eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(text), 'log contains a JWE');
}

const env = { BM_VERIFY_ROLE_ARN: `arn:aws:iam::${ACCOUNT}:role/bm-verify`, BM_API_KEY_SECRET_ARN: 'arn:secret', BM_REGIONS: REGION, BM_API_URL: 'https://bm.example/api/v1' };
const api = () => fakeApi({ ...stsAnswers, ...regionAnswers(), 'secretsmanager.GetSecretValue': { SecretString: API_KEY } });

async function runWith(keysBody, manifestResponse) {
  const logger = captureLogger();
  const fetchImpl = fakeFetch([
    [(u) => u.endsWith('/cloud/keys/'), () => jsonResponse(200, keysBody)],
    [(u) => u.endsWith('/cloud/manifests/'), manifestResponse],
  ]);
  let error;
  try {
    await runAws({ env, api: api(), logger, fetchImpl, sleep: async () => {} });
  } catch (err) {
    error = err;
    logFailure(logger, err);
  }
  return { logger, fetchImpl, error };
}

test('encrypted run: key and credential never appear in the logs', async () => {
  const { jwk } = testKeyPair();
  const { logger, fetchImpl } = await runWith({ plaintext_allowed: false, keys: [jwk] }, () => jsonResponse(200, { manifest_id: '11111111-2222-3333-4444-555555555555', status: 'verified', received_at: '2026-12-12T09:00:05Z', accepted: 6, rejected: [] }));
  assert.ok(logger.lines.length > 5);
  assertClean(logger.text());
  // The request itself did carry the key (sanity check of the test).
  assert.equal(fetchImpl.calls[1].init.headers.Authorization, `Bearer ${API_KEY}`);
});

test('plaintext run: credential is in the request body, never in the logs', async () => {
  const { logger, fetchImpl } = await runWith({ plaintext_allowed: true, keys: [] }, () => jsonResponse(200, { manifest_id: '11111111-2222-3333-4444-555555555555', status: 'verified', received_at: '2026-12-12T09:00:05Z', accepted: 6, rejected: [] }));
  const body = JSON.parse(fetchImpl.calls[1].init.body);
  assert.equal(body.credential.secret_access_key, cred.SecretAccessKey);
  assert.equal(body.credential_jwe, undefined);
  assertClean(logger.text());
});

test('a platform error that echoes the key and credential is scrubbed', async () => {
  const echo = `bad request: ${API_KEY} ${cred.SecretAccessKey} ${cred.AccessKeyId}`;
  const { logger, error } = await runWith({ plaintext_allowed: true, keys: [] }, () => jsonResponse(400, { error: 'invalid', message: echo, details: [echo] }));
  assert.ok(error);
  assertClean(logger.text());
});

test('retry warnings and rejected lists carry no secrets', async () => {
  const { jwk } = testKeyPair();
  let n = 0;
  const { logger } = await runWith({ plaintext_allowed: false, keys: [jwk] }, () => (++n === 1
    ? jsonResponse(503, { message: `oops ${API_KEY}` }, { 'Retry-After': '1' })
    : jsonResponse(200, { manifest_id: '11111111-2222-3333-4444-555555555555', status: 'verified', received_at: '2026-12-12T09:00:05Z', accepted: 5, rejected: [{ resource_id: 'arn:aws:ec2:eu-central-1:123456789012:instance/i-1', reason: 'not_found' }] })));
  assert.match(logger.text(), /platform busy, retrying/);
  assertClean(logger.text());
});

test('logger scrubs known secret shapes even when not registered', () => {
  const lines = [];
  const log = createLogger({ write: (l) => lines.push(l) });
  log.info('leak test', {
    a: 'bm_live_abc_def123',
    b: 'AKIAABCDEFGHIJKLMNOP',
    c: 'ya29.a0AfH6SMBexampletoken',
    d: 'eyJhbGciOiJSU0EtT0FFUC0yNTYifQ.AAAA.BBBB.CCCC.DDDD',
  });
  const text = lines.join('\n');
  assert.ok(!/bm_live_abc|AKIAABCD|ya29\.a0|eyJhbGci/.test(text), text);
  assert.equal((text.match(/\[redacted\]/g) || []).length, 4);
});

test('logger scrubs registered secrets, including JSON-escaped forms', () => {
  const lines = [];
  const log = createLogger({ write: (l) => lines.push(l) });
  log.addSecret({ secret: 'quote"and\\slash-secret', short: 'abc' });
  log.info('x', { v: 'value is quote"and\\slash-secret here', s: 'abc' });
  assert.ok(!lines[0].includes('slash-secret'));
  assert.ok(lines[0].includes('"s":"abc"')); // short strings are not treated as secrets
});
