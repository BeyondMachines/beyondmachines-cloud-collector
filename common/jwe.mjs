// JWE compact serialization (RFC 7516) with RSA-OAEP-256 and A256GCM.
// Built on node:crypto only. No third-party code touches the credential.
//
//   BASE64URL(protected header) . BASE64URL(encrypted key) . BASE64URL(iv)
//     . BASE64URL(ciphertext) . BASE64URL(tag)
//
// The protected header is the AES-GCM additional authenticated data, so the
// platform can trust the account, manifest and time it carries.
import {
  constants,
  createCipheriv,
  createPublicKey,
  publicEncrypt,
  randomBytes,
} from 'node:crypto';
import { CollectorError } from './errors.mjs';

export const JWE_ALG = 'RSA-OAEP-256';
export const JWE_ENC = 'A256GCM';
const MIN_RSA_BITS = 2048;

export function base64url(buf) {
  return Buffer.from(buf).toString('base64url');
}

// Turn a JWK from GET /cloud/keys/ into a node:crypto public key.
export function importRsaPublicJwk(jwk) {
  if (!jwk || jwk.kty !== 'RSA' || !jwk.n || !jwk.e || !jwk.kid) {
    throw new CollectorError('bad_key', 'The platform encryption key is not a valid RSA key.');
  }
  if (jwk.alg && jwk.alg !== JWE_ALG) {
    throw new CollectorError('bad_key', `The platform encryption key uses ${jwk.alg}, expected ${JWE_ALG}.`);
  }
  if (jwk.use && jwk.use !== 'enc') {
    throw new CollectorError('bad_key', 'The platform encryption key is not an encryption key.');
  }
  let key;
  try {
    key = createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
  } catch {
    throw new CollectorError('bad_key', 'The platform encryption key could not be read.');
  }
  if ((key.asymmetricKeyDetails?.modulusLength ?? 0) < MIN_RSA_BITS) {
    throw new CollectorError('bad_key', 'The platform encryption key is too short.');
  }
  return key;
}

// The protected header, with the fields in the order the contract lists them.
export function credentialHeader({ kid, provider, account, manifestClientId, collectedAt }) {
  return {
    alg: JWE_ALG,
    enc: JWE_ENC,
    kid,
    bm_provider: provider,
    bm_account: String(account),
    bm_manifest: manifestClientId,
    bm_collected_at: collectedAt,
  };
}

export function encryptJwe({ jwk, header, payload }) {
  const publicKey = importRsaPublicJwk(jwk);
  const encodedHeader = base64url(JSON.stringify(header));

  const cek = randomBytes(32); // one-time AES-256 key
  const iv = randomBytes(12);
  try {
    const encryptedKey = publicEncrypt(
      { key: publicKey, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' },
      cek,
    );
    const cipher = createCipheriv('aes-256-gcm', cek, iv, { authTagLength: 16 });
    cipher.setAAD(Buffer.from(encodedHeader, 'ascii'));
    const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
    const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    plaintext.fill(0);
    const tag = cipher.getAuthTag();
    return [encodedHeader, base64url(encryptedKey), base64url(iv), base64url(ciphertext), base64url(tag)].join('.');
  } finally {
    cek.fill(0);
  }
}

// Encrypt a cloud credential for one manifest.
export function encryptCredential({ jwk, provider, account, manifestClientId, collectedAt, credential }) {
  const header = credentialHeader({ kid: jwk.kid, provider, account, manifestClientId, collectedAt });
  return encryptJwe({ jwk, header, payload: credential });
}
