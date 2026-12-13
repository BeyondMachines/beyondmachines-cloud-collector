# Reviewing the collector

This code runs in your cloud account and makes a credential for your account. You should be able to check it before you deploy it. This page tells you how, in about an hour.

## What you are reviewing

| Part | Lines | What to look for |
|---|---|---|
| `common/` | about 900 | Config, logging, crypto, manifest, sending. Shared by every provider. |
| `aws/` | about 380 | Lambda handler and AWS listing |
| `gcp/` | about 280 | Cloud Function and GCP listing |
| `aws/cloudformation/`, `aws/terraform/`, `gcp/terraform/` | templates | The identities and permissions created in your account |
| `aws/policies/` | JSON | The same AWS policies, readable on their own |
| `test/` | about 1,100 | `node --test`, with fakes. No network. |

There are **no third-party dependencies**. `package.json` has no `dependencies` section and there is no lock file. On AWS the code uses the AWS SDK that the Lambda runtime ships. Everything else is Node.js built-ins (`fetch`, `node:crypto`, `node:test`).

## 1. Check the permissions first

The permissions decide what the code *could* do, whatever the code says.

- AWS: read `aws/policies/*.json`, then confirm `aws/cloudformation/template.yaml` and `aws/terraform/main.tf` create the same thing.
- Google Cloud: read the custom role and bindings in `gcp/terraform/main.tf`.
- Check there is no write, delete, `iam:*`, `s3:*` or data-read permission anywhere.
- Check the verify identity (the one whose credential is sent) has only list and describe rights, and a 15-minute session.

Full explanation: [docs/permissions.md](docs/permissions.md).

## 2. Check where it sends data

The collector talks to three kinds of endpoint and nothing else:

| Endpoint | Code | Why |
|---|---|---|
| Your cloud provider's APIs | `aws/enumerate.mjs`, `aws/collector.mjs`, `gcp/enumerate.mjs`, `gcp/collector.mjs` | List resources, read the collector key, make the verify credential |
| `GET {BM_API_URL}/cloud/keys/` | `common/keys.mjs` | Fetch the platform's public encryption key |
| `POST {BM_API_URL}/cloud/manifests/` | `common/submit.mjs` | Send the manifest |

`BM_API_URL` defaults to `https://beyondmachines.net/api/v1` and must be HTTPS (`common/config.mjs`). On GCP the function also reads the metadata server for its project and token.

To list every outbound call yourself:

```bash
grep -n "fetch(\|https://\|http://" common/*.mjs aws/*.mjs gcp/*.mjs
```

## 3. Check what it sends

- The manifest is built and validated in `common/manifest.mjs`. Fields: account ID, a manifest ID, collection time, collector name and version, and per resource: ID, type, region, host name, public IPv4 addresses, and the tag keys you allow (`BM_TAGS`, default `Name` only).
- Private and reserved addresses are dropped (`common/ip.mjs`).
- The credential is encrypted in `common/jwe.mjs` (JWE, RSA-OAEP-256 + A256GCM), bound to your account ID, the manifest ID and the collection time.
- Logs never print secrets: `common/log.mjs` redacts registered secrets and known secret shapes.

## 4. Run it without sending anything

Dry run lists your resources and logs them. It makes no credential and sends nothing.

Locally, the tests exercise every path with fakes and no network:

```bash
node --test
```

In your account, deploy it and set `BM_DRY_RUN` = `true` on the function before its first run (AWS: Lambda console, Configuration, Environment variables; GCP: the function's runtime variables). Run it once and read the `target` lines in the log, then remove the variable. Step by step: [docs/aws.md](docs/aws.md).

## 5. Check the deployed code is this code

`aws/deploy.sh` sets fixed file times before zipping, so the same code gives the same zip. To build the zip without deploying, run the same steps by hand:

```bash
rm -rf build/check && mkdir -p build/check/aws build/check/common
cp aws/*.mjs build/check/aws/ && cp common/*.mjs common/*.json build/check/common/
find build/check -exec touch -t 202001010000 {} +
(cd build/check && zip -q -X -r ../check.zip aws common)
openssl dgst -sha256 -binary build/check.zip | base64
```

Compare the result with the hash of the deployed function:

```bash
aws lambda get-function --function-name bm-cloud-collector --query 'Configuration.CodeSha256' --output text
```

The two values match when the deployed code is the code at your checkout. A different version of `zip` can produce different bytes from the same files; if the values differ, download the deployed zip (`aws lambda get-function` returns a `Code.Location` URL) and compare the files inside it with `diff -r`.

## 6. Watch it in your account

- AWS CloudTrail shows every API call made by the collector role and with the verify role's session. Verify-role calls from source addresses outside your network are BeyondMachines confirming your resources.
- The Lambda or Cloud Function log shows one line per step and the platform's answer.

## 7. Build your own instead

If you would rather run your own code, the API contract is [openapi.yaml](openapi.yaml) and a step-by-step guide with Node and Python examples is [docs/build-your-own.md](docs/build-your-own.md).

## How this repository is checked

- Every pull request runs the tests on Node 24 and 26, Terraform validation, and the PR Bouncer security review (Semgrep, Gitleaks and an AI review). The review is posted as a comment on the pull request.
- GitHub CodeQL, secret scanning with push protection, and Dependabot alerts are on.
- Report a security problem: [SECURITY.md](SECURITY.md).
