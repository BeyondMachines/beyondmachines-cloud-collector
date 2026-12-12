import assert from 'node:assert/strict';
import { test } from 'node:test';
import { encryptCredential, importRsaPublicJwk } from '../common/jwe.mjs';
import { decryptJwe, testKeyPair } from './helpers.mjs';
import { generateKeyPairSync } from 'node:crypto';

const credential = {
  access_key_id: 'ASIAEXAMPLEEXAMPLE12',
  secret_access_key: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY',
  session_token: 'IQoJb3JpZ2luX2VjE'.repeat(40),
  expires_at: '2026-12-12T09:15:00Z',
};
const params = {
  provider: 'aws',
  account: '123456789012',
  manifestClientId: '6f1c2b4e-8a37-4d5e-9b0a-2c7d1e3f4a55',
  collectedAt: '2026-12-12T09:00:00Z',
  credential,
};

test('JWE round trip: header fields, order and payload', () => {
  const { jwk, privateKey } = testKeyPair();
  const jwe = encryptCredential({ jwk, ...params });
  const parts = jwe.split('.');
  assert.equal(parts.length, 5);
  for (const p of parts) assert.match(p, /^[A-Za-z0-9_-]+$/); // base64url, no padding

  const rawHeader = Buffer.from(parts[0], 'base64url').toString('utf8');
  assert.equal(
    rawHeader,
    '{"alg":"RSA-OAEP-256","enc":"A256GCM","kid":"test-2026-12","bm_provider":"aws","bm_account":"123456789012","bm_manifest":"6f1c2b4e-8a37-4d5e-9b0a-2c7d1e3f4a55","bm_collected_at":"2026-12-12T09:00:00Z"}',
  );
  assert.equal(Buffer.from(parts[1], 'base64url').length, 512); // RSA-4096 wrapped key
  assert.equal(Buffer.from(parts[2], 'base64url').length, 12); // IV
  assert.equal(Buffer.from(parts[4], 'base64url').length, 16); // tag

  const { header, payload } = decryptJwe(jwe, privateKey);
  assert.equal(header.kid, 'test-2026-12');
  assert.deepEqual(payload, credential);
});

test('each JWE uses a fresh key and IV', () => {
  const { jwk } = testKeyPair();
  const a = encryptCredential({ jwk, ...params }).split('.');
  const b = encryptCredential({ jwk, ...params }).split('.');
  assert.equal(a[0], b[0]);
  assert.notEqual(a[1], b[1]);
  assert.notEqual(a[2], b[2]);
  assert.notEqual(a[3], b[3]);
});

test('tampering with the header breaks decryption (AAD binding)', () => {
  const { jwk, privateKey } = testKeyPair();
  const parts = encryptCredential({ jwk, ...params }).split('.');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
  header.bm_account = '210987654321';
  const forged = [Buffer.from(JSON.stringify(header)).toString('base64url'), ...parts.slice(1)].join('.');
  assert.throws(() => decryptJwe(forged, privateKey), /unable to authenticate|Unsupported state/i);
});

test('tampering with the ciphertext or tag breaks decryption', () => {
  const { jwk, privateKey } = testKeyPair();
  const parts = encryptCredential({ jwk, ...params }).split('.');
  const ct = Buffer.from(parts[3], 'base64url');
  ct[0] ^= 1;
  assert.throws(() => decryptJwe([parts[0], parts[1], parts[2], ct.toString('base64url'), parts[4]].join('.'), privateKey));
  const tag = Buffer.from(parts[4], 'base64url');
  tag[0] ^= 1;
  assert.throws(() => decryptJwe([...parts.slice(0, 4), tag.toString('base64url')].join('.'), privateKey));
});

test('a wrong private key cannot decrypt', () => {
  const { jwk } = testKeyPair();
  const other = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey;
  assert.throws(() => decryptJwe(encryptCredential({ jwk, ...params }), other));
});

test('unusable keys are refused', () => {
  const { jwk } = testKeyPair();
  assert.throws(() => importRsaPublicJwk({ ...jwk, kty: 'EC' }), /not a valid RSA key/);
  assert.throws(() => importRsaPublicJwk({ ...jwk, alg: 'RSA1_5' }), /expected RSA-OAEP-256/);
  assert.throws(() => importRsaPublicJwk({ ...jwk, use: 'sig' }), /not an encryption key/);
  assert.throws(() => importRsaPublicJwk({ ...jwk, kid: undefined }), /not a valid RSA key/);
  const small = generateKeyPairSync('rsa', { modulusLength: 1024 }).publicKey.export({ format: 'jwk' });
  assert.throws(() => importRsaPublicJwk({ ...jwk, n: small.n }), /too short/);
});
