# Security

## Reporting a problem

Please report security problems privately. Do not open a public issue.

- GitHub: **Security, Report a vulnerability** on this repository (private), or
- Email: infosec@beyondmachines.net
- Include what you found, how to reproduce it, and the collector version (`collector.version` in the manifest, or `version` in the `collector started` log line).

We answer within 3 working days and keep you informed until it is fixed. We credit reporters who want it.

## What this code handles

- The **collector key** (`bm_live_...`). Read from your secret store, sent only in the `Authorization` header to the configured API URL over HTTPS.
- A **cloud credential** that lives 15 minutes and can only list network resources. Made at each run, encrypted to the platform's public key, sent once.

Neither is written to disk or to logs. Every log line passes a filter that removes registered secrets and anything shaped like a key, token or JWE.

## Design choices that matter for security

- **No third-party runtime dependencies.** Encryption is `node:crypto`. On AWS, the only other code is the AWS SDK that the Lambda runtime ships.
- **HTTPS only.** `BM_API_URL` must use `https`, except `localhost` for testing.
- **No downgrade.** The collector sends a credential without encryption only when the platform's key endpoint answers that no key is published yet and plaintext is allowed. Any error stops the run.
- **Least privilege.** The function's identity and the verify identity are separate. The verify identity can only list. See [docs/permissions.md](docs/permissions.md).
- **Bound credential.** The JWE header binds the credential to your account ID, one manifest ID and the collection time.

## Supported versions

Only the latest release gets fixes. Update by pulling the repository and deploying again.
