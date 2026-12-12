// Make a JWE test vector for the platform team.
//
//   node test/vectors/make-vector.mjs > vector.json
//
// Prints JSON with a fresh RSA-4096 test key pair (private key as PEM,
// public key as JWK), a fixed fake credential, the protected header and
// the JWE the collector makes from them. Decrypt the JWE with the private
// key in your own code and compare the header and payload.
// The key and credential are for testing only and protect nothing.
import { generateKeyPairSync } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { credentialHeader, encryptCredential } from '../../common/jwe.mjs';

export const VECTOR_INPUT = {
  provider: 'aws',
  account: '123456789012',
  manifestClientId: '6f1c2b4e-8a37-4d5e-9b0a-2c7d1e3f4a55',
  collectedAt: '2026-12-12T09:00:00Z',
  credential: {
    access_key_id: 'ASIATESTVECTOR000001',
    secret_access_key: 'test-vector-secret-access-key-not-real-000',
    session_token: 'test-vector-session-token-not-real',
    expires_at: '2026-12-12T09:15:00Z',
  },
};

export function makeVector() {
  const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 4096 });
  const pub = publicKey.export({ format: 'jwk' });
  const jwk = { kid: 'test-vector', kty: 'RSA', use: 'enc', alg: 'RSA-OAEP-256', n: pub.n, e: pub.e, status: 'current' };
  const jwe = encryptCredential({ jwk, ...VECTOR_INPUT });
  return {
    note: 'Test vector for the BeyondMachines cloud collector JWE. Test key only.',
    private_key_pem: privateKey.export({ format: 'pem', type: 'pkcs8' }),
    public_jwk: jwk,
    protected_header: credentialHeader({ kid: jwk.kid, ...VECTOR_INPUT }),
    payload: VECTOR_INPUT.credential,
    jwe,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.stdout.write(`${JSON.stringify(makeVector(), null, 2)}\n`);
}
