# BeyondMachines cloud collector

## Why this exists

External vulnerability scanners work on IP addresses, not host names. In the cloud, public addresses change all the time: instances restart, load balancers scale, NAT gateways are replaced. A scan list made last week is already out of date. Worse, an address you released may now belong to someone else, and you would be scanning their system.

Some enterprise tools solve this with a deep integration into your cloud account. That works, but it is expensive, and it usually needs broad read access to the whole account.

This collector does one narrow job. It runs in your account once a week, finds what is exposed to the internet, and hands the list to a scanner straight away, so the scan runs before the addresses change. It needs only list and describe rights on network resources.

## Ways to use it

- **With BeyondMachines attack surface monitoring.** This is the main use. The collector sends the list to the BeyondMachines platform, which confirms the resources are yours and scans them within minutes. See [How it works](#how-it-works).
- **Your own tooling, BeyondMachines scanning.** If you are a BeyondMachines customer, you do not have to run this code. Any program that follows the [API](#api-to-integrate-or-build-your-own-collector) can send the list. The contract is [openapi.yaml](openapi.yaml).
- **Your own scanner.** The code is MIT licensed. The listing code (`aws/enumerate.mjs`, `gcp/enumerate.mjs`) returns a plain list of resources and addresses that you can feed into any scanner. With `BM_DRY_RUN=true` the collector writes the list to its log and sends nothing.

Not a customer yet? See the [product overview](https://beyondmachines.net/product/), [pricing](https://beyondmachines.net/pricing/), or [ask for a demo](https://beyondmachines.net/demo/).

## What it does

A small function that runs in your own cloud account once a week.

- It lists your resources that have public IPv4 addresses.
- It makes a read-only cloud credential that lives 15 minutes.
- It encrypts that credential to a BeyondMachines public key.
- It sends the list and the encrypted credential to BeyondMachines.
- BeyondMachines uses the credential once to confirm the resources are yours, discards it, and scans the confirmed addresses.

Open source, MIT licence. Node.js 26, **zero third-party dependencies**: the code you read here is all the code that runs. On AWS it uses the AWS SDK that the Lambda runtime already ships. Encryption uses Node's built-in `node:crypto`.

Supported: **AWS** (Lambda), in production use, and **Google Cloud** (Cloud Functions), in beta. Azure is planned, see [azure/README.md](azure/README.md).

## How it works

```mermaid
flowchart LR
    A[Collector in your account] -->|1. list public resources| B[(Your cloud APIs)]
    A -->|2. GET /cloud/keys/| P[BeyondMachines API]
    A -->|3. make 15-minute read-only credential| B
    A -->|4. encrypt credential to BM public key| A
    A -->|5. POST /cloud/manifests/| P
    P -->|6. use credential once: are these yours?| B
    P -->|7. discard credential| X[Credential gone]
    P -->|8. weekly scan of confirmed addresses| S[Scanner]
```

More detail, with a sequence diagram: [docs/how-it-works.md](docs/how-it-works.md).

## Documentation

| Page | For |
|---|---|
| [docs/how-it-works.md](docs/how-it-works.md) | Every step of one run, and what is logged |
| [docs/permissions.md](docs/permissions.md) | Every permission, and why |
| [docs/aws.md](docs/aws.md), [docs/gcp.md](docs/gcp.md) | Step-by-step deployment |
| [REVIEWING.md](REVIEWING.md) | Checking the code before you deploy it |
| [openapi.yaml](openapi.yaml), [docs/build-your-own.md](docs/build-your-own.md) | The API, to integrate or write your own collector |
| [MAINTAINING.md](MAINTAINING.md) | For maintainers: layout, tests, releases |
| [CHANGELOG.md](CHANGELOG.md) | What changed in each version |

## The two keys

There are two different secrets. Keep them apart in your head.

| | Collector key | Cloud credential |
|---|---|---|
| What it is | An API key from the BeyondMachines platform, `bm_live_<id>_<secret>` | A short session of a read-only role (AWS) or service account (GCP) in your account |
| Who makes it | An org admin, in the platform | The collector, at every run |
| What it can do | Send manifests and read their status. Nothing else. | List network interfaces, addresses, instances and load balancers. Nothing else. |
| Lifetime | 180 days | 15 minutes |
| Where it is kept | AWS Secrets Manager or SSM Parameter Store, or GCP Secret Manager, in your account | Nowhere. Made, sent once, gone. |
| How it travels | `Authorization: Bearer` header over HTTPS | Inside the manifest, encrypted (JWE) over HTTPS |

## Permissions

The function has one identity. The credential it sends belongs to a second, separate identity with fewer rights. Full detail: [docs/permissions.md](docs/permissions.md).

### AWS

| Identity | Permission | Why |
|---|---|---|
| Collector role (the Lambda) | `ec2:DescribeRegions` | Find enabled regions |
| | `ec2:DescribeNetworkInterfaces` | Public addresses on interfaces |
| | `ec2:DescribeAddresses` | Elastic IPs |
| | `ec2:DescribeInstances` | Instance names and age |
| | `elasticloadbalancing:DescribeLoadBalancers` | ALB and NLB names and host names |
| | `sts:AssumeRole` on the verify role only | Make the 15-minute credential |
| | `secretsmanager:GetSecretValue` (CloudFormation) or `ssm:GetParameter` (Terraform) on the collector key only | Read the collector key |
| | `logs:CreateLogStream`, `logs:PutLogEvents` on its own log group | Write logs |
| Verify role (sent to BeyondMachines) | `ec2:DescribeNetworkInterfaces`, `ec2:DescribeAddresses`, `ec2:DescribeInstances`, `ec2:DescribeRegions`, `elasticloadbalancing:DescribeLoadBalancers` | Confirm the addresses are yours |

The verify role trusts only the collector role. Session length is 900 seconds. Readable copies of every policy: [aws/policies/](aws/policies/).

### Google Cloud

| Identity | Permission | Why |
|---|---|---|
| Function service account | Custom role: `compute.addresses.list`, `compute.instances.list`, `compute.forwardingRules.list`, `compute.globalAddresses.list`, `compute.globalForwardingRules.list` | List public resources |
| | `roles/iam.serviceAccountTokenCreator` on the verify account only | Make the 15-minute token |
| | `roles/secretmanager.secretAccessor` on the collector key secret only | Read the collector key |
| Verify service account (its token is sent) | The same custom role, nothing else | Confirm the addresses are yours |

The verify token has scope `compute.readonly` and lifetime 900 seconds.

Neither credential can change anything, and neither can read data, secrets or storage.

## What BeyondMachines does with the credential

- It decrypts the credential inside one function. The private key lives in AWS KMS and cannot be exported. AWS logs every decryption.
- It uses the credential **once**, to ask your cloud provider which account it is and which public addresses the account has.
- Any address in your list that the provider does not return is rejected.
- It then discards the credential. It is **never stored and never logged**.
- If a scan already ran this week, the credential is discarded unread.

## Encryption, in short

- The collector asks the platform for its public key (`GET /cloud/keys/`).
- It encrypts the credential with a fresh one-time AES-256-GCM key, and wraps that key with the platform's RSA key (RSA-OAEP-256). This is a standard JWE (RFC 7516).
- The encrypted part is bound to your account ID, this manifest's ID and the collection time. A captured credential cannot be replayed for another account or later.
- The credential stays unreadable in our API gateway logs, error reports, and any TLS-inspecting proxy on your side.

**Before the first key is published.** For a short launch period the platform may publish no key yet. It then answers `plaintext_allowed: true`. In that case only, the collector sends the credential unencrypted, protected by HTTPS alone, and logs one warning line: `platform has no encryption key yet, credential sent over HTTPS only`.

**Why the platform decides, not the collector.** The collector never chooses plaintext on its own. If the key call fails, times out, or returns something odd, the collector stops and sends nothing. As soon as a key is published, the platform refuses plaintext with `400 encryption_required`. So an attacker who blocks the key call cannot force a downgrade. The collector also carries a pinned copy of the platform key (`common/keys.pinned.json`), used only when the key endpoint cannot be reached at all.

**The platform key.** Key ID `bm-cloud-2027`, RSA 4096, held in AWS KMS. JWK thumbprint (RFC 7638, SHA-256): `hOHChpkG6mfVqvfueTm1VoQb6P3XCJN2-uaJnCCyjk8`. Compare it with the key the collector logs or with `GET /cloud/keys/`.

## Once a week, and the 409 answer

- The collector runs weekly by default (Saturday 06:00 UTC).
- A verified manifest starts your cloud scan within minutes.
- The platform runs at most one cloud scan per organization per week, at least 6 days apart. A manifest sent sooner gets `409 already_scanned` with the time the next scan may start. The collector logs this and ends normally. It is **not** an error.
- No manifest in a week means no cloud scan that week.

## Quick start: AWS

You need the AWS CLI, credentials with rights to create IAM roles, and a collector key from the platform. Step-by-step guide: [docs/aws.md](docs/aws.md).

**CloudFormation, one command:**

```bash
git clone https://github.com/BeyondMachines/beyondmachines-cloud-collector.git
cd beyondmachines-cloud-collector
AWS_REGION=eu-central-1 ./aws/deploy.sh
```

It asks for the collector key (input hidden), packages the code, and deploys the stack. Run it again to update.

**Terraform:**

```bash
cd aws/terraform
read -rs TF_VAR_collector_api_key && export TF_VAR_collector_api_key
terraform init
terraform apply
```

Run once now and read the logs:

```bash
aws lambda invoke --function-name bm-cloud-collector --cli-read-timeout 310 out.json && cat out.json
aws logs tail /aws/lambda/bm-cloud-collector --since 15m
```

## Quick start: Google Cloud (beta)

**Beta.** The Google Cloud collector passes its tests and Terraform validation, but has not yet run in a production project. Please report problems through an issue, or to infosec@beyondmachines.net for anything security related.

You need Terraform, `gcloud` signed in (`gcloud auth application-default login`), and a collector key. Step-by-step guide: [docs/gcp.md](docs/gcp.md).

```bash
git clone https://github.com/BeyondMachines/beyondmachines-cloud-collector.git
cd beyondmachines-cloud-collector
GCP_PROJECT_ID=my-project ./gcp/deploy.sh
```

Or run Terraform yourself in `gcp/terraform` with `project_id` set. Run once now:

```bash
gcloud scheduler jobs run bm-cloud-collector-weekly --location europe-west3
```

## Configuration

The templates set these for you. Change them through the template parameters or Terraform variables.

| Variable | Provider | Default | Meaning |
|---|---|---|---|
| `BM_API_URL` | all | `https://beyondmachines.net/api/v1` | Platform API. Must be HTTPS. |
| `BM_TAGS` | all | `Name` (AWS), `name` (GCP) | Tag or label keys sent with each resource. `*` sends all (max 20), `none` sends none. |
| `BM_DRY_RUN` | all | off | `true` lists resources and logs them, sends nothing, makes no credential. |
| `BM_REGIONS` | AWS | all enabled regions | Comma-separated regions to list. |
| `BM_VERIFY_ROLE_ARN` | AWS | set by template | The verify role. |
| `BM_API_KEY_SECRET_ARN` | AWS | set by CloudFormation | Secrets Manager secret with the collector key. |
| `BM_API_KEY_PARAMETER` | AWS | set by Terraform | SSM SecureString parameter with the collector key. |
| `BM_VERIFY_SERVICE_ACCOUNT` | GCP | set by template | The verify service account email. |
| `BM_API_KEY_SECRET` | GCP | set by template | Secret Manager secret, `projects/<p>/secrets/<name>`. |
| `GCP_PROJECT_ID` | GCP | from metadata server | The project to list. |
| `BM_API_KEY` | all | none | The key itself. For local tests only. Never set it on a deployed function. |

## What is listed, and what is not

- **AWS:** EC2 instances, Elastic IPs, NAT gateways, internet-facing ALBs and NLBs, Classic Load Balancers, and any other network interface with a public address (for example a public RDS instance). One entry per resource, with all its public addresses.
- **Google Cloud:** external forwarding rules (load balancers), instances with external IPs, and reserved external addresses not used by either.
- **Not in v1:** CloudFront, API Gateway, Cloud Run default URLs and IPv6. These are shared edge services; the platform lists them but never scans them. Add custom domains pointing at them as domains in the platform.
- Private and reserved addresses are dropped before sending. Each address is sent once, on the resource that owns it.
- At most 500 resources per manifest. Above that, load balancers go first, then the oldest resources. The log says how many were left out.

## Costs in your account

Rough figures at one run per week.

| Item | Cost |
|---|---|
| AWS Lambda (a few seconds per week) | Within the free tier |
| AWS Secrets Manager secret (CloudFormation) | About USD 0.40 per month |
| AWS SSM Parameter Store standard parameter (Terraform) | Free |
| EventBridge schedule, CloudWatch Logs (small, 30 days) | Free or a few cents |
| GCP Cloud Functions, Cloud Scheduler, Cloud Build | Near zero (Scheduler gives 3 free jobs per billing account) |
| GCP Secret Manager | A few cents per month |
| GCP source bucket and container image | A few cents per month |

## Uninstall

- **AWS, CloudFormation:** `aws cloudformation delete-stack --stack-name bm-cloud-collector`. Then delete the artifact bucket `bm-cloud-collector-<account>-<region>` if you want.
- **AWS, Terraform:** `terraform destroy` in `aws/terraform`.
- **Google Cloud:** `terraform destroy` in `gcp/terraform` (same `-var project_id=...` as for apply). The custom role stays soft-deleted for 7 days.
- Then revoke the collector key in the platform.

## Troubleshooting

Errors show in the logs as `collector failed` with a `code`.

| Code | Meaning | What to do |
|---|---|---|
| `already_scanned` (HTTP 409) | Not an error. A scan ran in the last 6 days. | Nothing. |
| `manifest_stale` | The manifest arrived over 15 minutes after collection, or the clock is wrong. | Run again. |
| `encryption_required` | The platform now requires encryption. | Run again. If it repeats, update the collector. |
| `unknown_key` | The encryption key was retired. | Update the collector to the latest release. |
| `bad_envelope` | The platform could not decrypt the credential. | Update the collector. Contact support if it repeats. |
| `keys_unavailable`, `no_usable_key` | The key endpoint failed or published no usable key. Nothing was sent. | Check outbound HTTPS. Run again later. |
| `unauthorized` (401) | Collector key missing, unknown, expired or revoked. | Make a new key, update the stored secret. |
| `forbidden` (403) | Cloud account not registered, paused, or no extra IP addresses in your plan. | Register the account in the platform. |
| `rate_limited` (429) | An earlier manifest is still pending, or one was sent in the last 5 minutes. | Run again later. |
| `server_error` (5xx) | Platform problem. Retried twice. | Run again later. |
| `rejected_account_mismatch` | The credential belongs to another account. | Run the collector in the registered account. |
| `rejected_permission_denied` | The verify role lacks a permission. | Compare it with [docs/permissions.md](docs/permissions.md). |
| `verify_role`, `verify_account` | Could not make the verify credential. | Check that the verify role or service account exists and is unchanged. |
| `api_key_unreadable` | Could not read the collector key. | Check the secret exists and the function may read it. |
| `aws_list_failed`, `gcp_list_failed` | Listing resources failed. Nothing was sent. | Check permissions; on AWS, limit regions with `BM_REGIONS`. |
| `invalid_manifest` | Local checks failed. Nothing was sent. | Update the collector; report the details to us. |

More: [docs/aws.md](docs/aws.md#troubleshooting) and [docs/gcp.md](docs/gcp.md#troubleshooting).

## API, to integrate or build your own collector

You do not have to run this code. Any program that follows the API can send manifests. The full contract is [openapi.yaml](openapi.yaml) (OpenAPI 3.1). Base URL `https://beyondmachines.net/api/v1`, authentication `Authorization: Bearer <collector key>`.

| Method and path | What it does |
|---|---|
| `GET /cloud/keys/` | The platform's public encryption keys (JWK set) and whether plaintext is still allowed. No authentication. |
| `POST /cloud/manifests/` | Send a manifest: account, resources, public addresses and the encrypted 15-minute credential. Verification runs during the request (a few seconds) and the answer is `200` with `verified` or `rejected` and the reason. `409 already_scanned` means a scan ran in the last 6 days. Other errors are in [Troubleshooting](#troubleshooting). |
| `GET /cloud/manifests/{manifest_id}/` | Status of one manifest (`verified` or `rejected`) and of the scan it started. |
| `GET /cloud/usage/` | Extra IP address slots used, and resources over the limit in your plan. |

Step-by-step guide with a manifest example, JWE code in Node.js and Python, a test vector and `curl` calls: [docs/build-your-own.md](docs/build-your-own.md).

## Review it before you deploy

This code runs in your account and makes a credential for it, so you should be able to check it. [REVIEWING.md](REVIEWING.md) is a one-hour review path: permissions first, every outbound call, what is sent, a dry run, and how to confirm the deployed code is this code.

How the repository itself is checked:

- Every pull request: tests on Node 24 and 26, Terraform `fmt` and `validate`, and the PR Bouncer security review (Semgrep, Gitleaks and an AI review), posted as a comment on the pull request.
- GitHub CodeQL code scanning, secret scanning with push protection, and Dependabot alerts.
- Dependabot keeps GitHub Actions and Terraform providers current. The code itself has no dependencies to update.

## Security

See [SECURITY.md](SECURITY.md) to report a problem. Please do not open a public issue for a security problem.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md).

## Licence

MIT. See [LICENSE](LICENSE). You may read, change and run this code freely.
