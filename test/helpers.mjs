// Test helpers. No network: every HTTP call goes to a fake fetch.
import { constants, createDecipheriv, generateKeyPairSync, privateDecrypt } from 'node:crypto';
import { createLogger } from '../common/log.mjs';

let cachedKeyPair;
// One RSA-4096 pair per test file run (generating it takes a moment).
export function testKeyPair() {
  if (!cachedKeyPair) {
    const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 4096 });
    const jwk = publicKey.export({ format: 'jwk' });
    cachedKeyPair = {
      publicKey,
      privateKey,
      jwk: { kid: 'test-2026-12', kty: 'RSA', use: 'enc', alg: 'RSA-OAEP-256', n: jwk.n, e: jwk.e, status: 'current' },
    };
  }
  return cachedKeyPair;
}

// Reference decryption, the way the platform does it (with KMS doing the RSA step).
export function decryptJwe(compact, privateKey) {
  const [h, k, iv, ct, tag] = compact.split('.');
  const header = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
  const cek = privateDecrypt(
    { key: privateKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
    Buffer.from(k, 'base64url'),
  );
  const decipher = createDecipheriv('aes-256-gcm', cek, Buffer.from(iv, 'base64url'));
  decipher.setAAD(Buffer.from(h, 'ascii'));
  decipher.setAuthTag(Buffer.from(tag, 'base64url'));
  const plaintext = Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]);
  return { header, payload: JSON.parse(plaintext.toString('utf8')) };
}

export function captureLogger() {
  const lines = [];
  const logger = createLogger({ write: (line) => lines.push(line) });
  logger.lines = lines;
  logger.text = () => lines.join('\n');
  logger.parsed = () => lines.map((l) => JSON.parse(l));
  return logger;
}

export function jsonResponse(status, body, headers = {}) {
  return new Response(body === undefined ? '' : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  });
}

// routes: array of [matcher(url, init) => bool, handler(url, init) => Response | throws]
// Records every call in fetch.calls.
export function fakeFetch(routes) {
  const calls = [];
  const fn = async (url, init = {}) => {
    calls.push({ url: String(url), init });
    for (const [match, handle] of routes) {
      if (match(String(url), init)) return handle(String(url), init);
    }
    throw new Error(`unexpected fetch ${init.method || 'GET'} ${url}`);
  };
  fn.calls = calls;
  return fn;
}

export const networkError = () => {
  const err = new TypeError('fetch failed');
  return err;
};
