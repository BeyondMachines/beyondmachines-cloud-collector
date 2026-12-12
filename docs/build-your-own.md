# Build your own collector

You can write your own collector in any language. The contract is [openapi.yaml](../openapi.yaml). This page is a short summary with working examples.

A raw list of addresses is not accepted on this API. Every manifest needs a cloud credential, so the platform can confirm the addresses are yours. Addresses without cloud proof are entered by hand in the platform.

## The contract in short

| Step | Call | Notes |
|---|---|---|
| 1 | `GET /cloud/keys/` | No authentication. Returns `{keys: [...], plaintext_allowed: bool}`. |
| 2 | `POST /cloud/manifests/` | `Authorization: Bearer bm_live_<id>_<secret>`, JSON body, at most 1 MB. |
| 3 (optional) | `GET /cloud/manifests/{id}/` | Status of a manifest. |
| 4 (optional) | `GET /cloud/usage/` | Slots used, pinned and over-limit resources. |

Base URL: `https://beyondmachines.net/api/v1`.

Rules your collector must follow:

- **Encryption decision.** Use the key with `status: current`. Send plaintext `credential` only when `keys` is empty **and** `plaintext_allowed` is `true`. In every other case without a current key, stop. Never fall back to plaintext after an error.
- **Credential.** Read-only, the permissions in [permissions.md](permissions.md), expiring at most 1 hour after `collected_at`. Fields: AWS `access_key_id`, `secret_access_key`, `session_token`, `expires_at`. GCP `access_token`, `expires_at`.
- **Timing.** Send within 15 minutes of `collected_at`, or you get `400 manifest_stale`.
- **IDs.** A new random UUID in `manifest_client_id` for every attempt, also for retries. A repeated ID gets `400 replayed`.
- **Strict schema.** Unknown fields are refused. At most 500 targets, 16 addresses each, 20 tags each.
- **Weekly.** `409 already_scanned` is a normal answer. Log it and exit successfully.
- **Rate.** One manifest per 5 minutes per key, one pending per account. `429` comes with `Retry-After`.

## Manifest example

```json
{
  "schema_version": "1",
  "provider": "aws",
  "account": { "aws_account_id": "123456789012" },
  "manifest_client_id": "6f1c2b4e-8a37-4d5e-9b0a-2c7d1e3f4a55",
  "collected_at": "2026-12-12T09:00:00Z",
  "collector": { "name": "my-collector", "version": "1.0.0" },
  "credential_jwe": "eyJhbGciOi...(five parts)",
  "targets": [
    {
      "resource_id": "arn:aws:ec2:eu-central-1:123456789012:instance/i-0abc123def4567890",
      "resource_type": "aws.ec2.instance",
      "region": "eu-central-1",
      "public_ips": ["3.120.88.45"],
      "tags": { "Name": "web-1" }
    }
  ]
}
```

## The JWE

Compact serialization, RFC 7516:

```
BASE64URL(header) . BASE64URL(wrapped key) . BASE64URL(iv) . BASE64URL(ciphertext) . BASE64URL(tag)
```

- `alg`: `RSA-OAEP-256`. A fresh 32-byte AES key, wrapped with the platform RSA key, OAEP with SHA-256 (and MGF1 SHA-256).
- `enc`: `A256GCM`. 12-byte IV, 16-byte tag.
- Additional authenticated data: the ASCII bytes of the base64url header, exactly as sent.
- Payload: the credential object as UTF-8 JSON.
- Base64url without padding everywhere.

Protected header, all fields required:

```json
{"alg":"RSA-OAEP-256","enc":"A256GCM","kid":"<kid>","bm_provider":"aws","bm_account":"123456789012","bm_manifest":"<manifest_client_id>","bm_collected_at":"2026-12-12T09:00:00Z"}
```

`bm_account`, `bm_manifest` and `bm_collected_at` must equal the manifest's `account` value, `manifest_client_id` and `collected_at`, character for character.

### Node.js, built-in crypto only

This is what this collector does (see [common/jwe.mjs](../common/jwe.mjs)):

```js
import { constants, createCipheriv, createPublicKey, publicEncrypt, randomBytes } from 'node:crypto';

const b64u = (buf) => Buffer.from(buf).toString('base64url');

export function makeJwe(jwk, { provider, account, manifestId, collectedAt }, credential) {
  const header = {
    alg: 'RSA-OAEP-256', enc: 'A256GCM', kid: jwk.kid,
    bm_provider: provider, bm_account: account, bm_manifest: manifestId, bm_collected_at: collectedAt,
  };
  const encodedHeader = b64u(JSON.stringify(header));
  const key = createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' });
  const cek = randomBytes(32);
  const iv = randomBytes(12);
  const wrapped = publicEncrypt({ key, padding: constants.RSA_PKCS1_OAEP_PADDING, oaepHash: 'sha256' }, cek);
  const cipher = createCipheriv('aes-256-gcm', cek, iv);
  cipher.setAAD(Buffer.from(encodedHeader, 'ascii'));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(credential), 'utf8'), cipher.final()]);
  return [encodedHeader, b64u(wrapped), b64u(iv), b64u(ciphertext), b64u(cipher.getAuthTag())].join('.');
}
```

With the `jose` library it is shorter:

```js
import { CompactEncrypt, importJWK } from 'jose';

const key = await importJWK(jwk, 'RSA-OAEP-256');
const jwe = await new CompactEncrypt(new TextEncoder().encode(JSON.stringify(credential)))
  .setProtectedHeader({ alg: 'RSA-OAEP-256', enc: 'A256GCM', kid: jwk.kid,
    bm_provider: 'aws', bm_account: account, bm_manifest: manifestId, bm_collected_at: collectedAt })
  .encrypt(key);
```

### Python, with the `cryptography` package

```python
import base64
import json
import os

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import padding, rsa
from cryptography.hazmat.primitives.ciphers.aead import AESGCM


def b64u(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode("ascii")


def b64u_int(value: str) -> int:
    return int.from_bytes(base64.urlsafe_b64decode(value + "=" * (-len(value) % 4)), "big")


def make_jwe(jwk: dict, provider: str, account: str, manifest_id: str,
             collected_at: str, credential: dict) -> str:
    header = {
        "alg": "RSA-OAEP-256", "enc": "A256GCM", "kid": jwk["kid"],
        "bm_provider": provider, "bm_account": account,
        "bm_manifest": manifest_id, "bm_collected_at": collected_at,
    }
    encoded_header = b64u(json.dumps(header, separators=(",", ":")).encode("utf-8"))
    public_key = rsa.RSAPublicNumbers(b64u_int(jwk["e"]), b64u_int(jwk["n"])).public_key()

    cek = AESGCM.generate_key(bit_length=256)
    iv = os.urandom(12)
    wrapped = public_key.encrypt(
        cek,
        padding.OAEP(mgf=padding.MGF1(hashes.SHA256()), algorithm=hashes.SHA256(), label=None),
    )
    sealed = AESGCM(cek).encrypt(iv, json.dumps(credential).encode("utf-8"),
                                 encoded_header.encode("ascii"))
    ciphertext, tag = sealed[:-16], sealed[-16:]  # AESGCM appends the 16-byte tag
    return ".".join([encoded_header, b64u(wrapped), b64u(iv), b64u(ciphertext), b64u(tag)])
```

### Check your JWE

`node test/vectors/make-vector.mjs` prints a test key pair, a fixed fake credential and the JWE this collector makes. Decrypt it in your code to check you read the format the same way, and encrypt with your code to the printed public key to check the reverse.

## curl examples

Read the keys:

```bash
curl -s https://beyondmachines.net/api/v1/cloud/keys/
```

Send a manifest. Keep the key out of your shell history:

```bash
read -rs BM_API_KEY && export BM_API_KEY
curl -s -X POST https://beyondmachines.net/api/v1/cloud/manifests/ \
  -H "Authorization: Bearer ${BM_API_KEY}" \
  -H "Content-Type: application/json" \
  --data @manifest.json
```

Check a manifest and your usage:

```bash
curl -s -H "Authorization: Bearer ${BM_API_KEY}" https://beyondmachines.net/api/v1/cloud/manifests/<manifest_id>/
curl -s -H "Authorization: Bearer ${BM_API_KEY}" https://beyondmachines.net/api/v1/cloud/usage/
```

## Answers

| Status | Body | Do |
|---|---|---|
| 200 | `status: verified`, `accepted`, `rejected[]`, `scan` | Log it |
| 200 | `status: rejected`, `error` | Error: `account_mismatch`, `credential_invalid`, `credential_expired`, `permission_denied` |
| 409 | `error: already_scanned`, `next_scan_allowed_at` | Log it, exit successfully |
| 400 | `error`: `invalid`, `manifest_stale`, `encryption_required`, `unknown_key`, `bad_envelope`, `replayed` | Fix and run again, or update |
| 401 | | Key missing, unknown, expired or revoked |
| 403 | | Account not registered, paused, or no extra IP addresses in the plan |
| 413 | | Body over 1 MB or over 500 targets |
| 429 | `Retry-After` | Wait, then try again with a new manifest ID |
| 5xx | | Try again later with a new manifest ID |
