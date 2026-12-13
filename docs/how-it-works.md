# How it works

This page follows one run of the collector from start to end.

## The run, step by step

```mermaid
sequenceDiagram
    autonumber
    participant Sch as Schedule
    participant C as Collector function
    participant Cloud as Your cloud APIs
    participant BM as BeyondMachines API
    participant KMS as BM key in AWS KMS

    Sch->>C: weekly trigger (or manual run)
    C->>Cloud: read collector key from secret store
    C->>BM: GET /cloud/keys/
    BM-->>C: public key (kid, status current) or no key yet
    C->>Cloud: who am I (account or project ID)
    C->>Cloud: list interfaces, addresses, instances, load balancers
    C->>C: drop private addresses, one address per resource, sort, max 500
    C->>Cloud: make 15-minute read-only credential (verify role or account)
    C->>C: encrypt credential (JWE bound to account, manifest ID, time)
    C->>BM: POST /cloud/manifests/ (Bearer collector key)
    BM->>KMS: decrypt the wrapped content key
    BM->>Cloud: with the credential: which account, which public addresses
    BM->>BM: discard credential, compare addresses
    BM-->>C: 200 verified (accepted, rejected) or 409 already_scanned
    C->>C: log the result, end
    BM->>BM: weekly scan of the confirmed addresses
```

## 1. Start

The function starts on its schedule (default Saturday 06:00 UTC) or when you run it by hand. It logs `collector started` with its version.

## 2. Collector key

The function reads the collector key from your secret store:

- AWS CloudFormation: Secrets Manager.
- AWS Terraform: SSM Parameter Store, SecureString.
- Google Cloud: Secret Manager.

The key is registered with the logger at once, so it can never be printed.

## 3. Encryption key

The function calls `GET /cloud/keys/`. There are four outcomes:

| Answer | What the collector does |
|---|---|
| A key with status `current` | Encrypts the credential to it |
| No keys, `plaintext_allowed: true` | Sends the credential over HTTPS only, logs one warning |
| No usable key and `plaintext_allowed: false` | Stops. Nothing is sent. |
| The call fails or the answer is malformed | Stops. Nothing is sent. If the platform could not be reached at all, the pinned key in `common/keys.pinned.json` is used instead, if it has one. |

The collector never decides on plaintext by itself.

## 4. Account and resources

- AWS: `sts:GetCallerIdentity` gives the account ID. Regions come from `BM_REGIONS` or `ec2:DescribeRegions`. In each region the function lists network interfaces, Elastic IPs, instances and load balancers. Each public address is given to its owner: load balancer, NAT gateway, instance, or the interface itself. Elastic IPs not seen on any interface are listed on their own.
- Google Cloud: the project ID comes from `GCP_PROJECT_ID` or the metadata server. The function lists forwarding rules, instances and addresses in every region and zone. Reserved addresses are listed on their own only when no load balancer or instance shows them.

Then the shared code:

- drops private, reserved and non-IPv4 addresses,
- gives each address to one resource only,
- sorts: load balancers first, then the oldest resources, then by ID,
- keeps the first 500 and logs how many were left out,
- keeps only the tag keys you allowed (`BM_TAGS`).

The log line `resources listed` gives the counts.

## 5. Cloud credential

- AWS: `sts:AssumeRole` on the verify role, 900 seconds, session name `bm-verify`. The credential is the session's key ID, secret key, session token and expiry.
- Google Cloud: `generateAccessToken` for the verify service account, scope `compute.readonly`, lifetime `900s`. The credential is the token and its expiry.

The credential is registered with the logger. Only its expiry time is logged.

## 6. Manifest and encryption

The manifest holds the account, a new random manifest ID, the collection time, the collector name and version, the targets, and the credential.

With a key, the credential becomes a JWE:

1. Protected header: `alg`, `enc`, `kid`, `bm_provider`, `bm_account`, `bm_manifest`, `bm_collected_at`.
2. A fresh random 32-byte AES key, wrapped with the platform's RSA key (RSA-OAEP with SHA-256).
3. A fresh random 12-byte IV.
4. AES-256-GCM over the credential JSON. The base64url header is the additional authenticated data, so changing any header field breaks decryption.
5. Five base64url parts joined with dots.

The collector checks the whole manifest against the contract before sending. A manifest that fails the checks never leaves.

## 7. Sending and the answer

The function posts the manifest with `Authorization: Bearer <collector key>`.

| Answer | Collector |
|---|---|
| 200 `verified` | Logs accepted count, each rejected resource with its reason, and the scan |
| 200 `rejected` | Error with the reason (account mismatch, expired, permission) |
| 409 `already_scanned` | Logs the next allowed time, ends normally |
| 400 | Error that says what to do (run again, or update the collector) |
| 401, 403, 413 | Error with the platform message |
| 429, 5xx | Waits (honours `Retry-After`) and tries twice more, all waiting under 2 minutes. Then error. |

Each retry uses a new manifest ID and a new JWE, because the platform refuses a manifest ID it has seen.

A failed run is not retried by the scheduler. The next weekly run tries again.

## What the platform does

- Decrypts the content key with KMS. The RSA private key never leaves KMS.
- Checks that the header matches the manifest and the time is within 15 minutes.
- Uses the credential once against fixed provider endpoints.
- Discards the credential. It is never stored, cached or logged.
- Accepts resources the provider confirms. Rejects the rest with a reason.
- Starts the weekly scan, at most once per week per organization, at least 6 days apart.

## What is logged

Every log line is JSON. Lines carry counts, resource IDs, status codes and times. They never carry the collector key, the credential, tokens or the JWE. A last safety net replaces anything that looks like a key or token with `[redacted]` before writing.
