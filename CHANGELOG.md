# Changelog

All notable changes are listed here. Versions follow [Semantic Versioning](https://semver.org/).

## [0.2.0] - 2026-12-13

### Changed

- Runtime Node.js 26 (was 22) on AWS Lambda and Google Cloud. Node.js 22 reaches end of support on Lambda on 30 May 2027 and on Google Cloud on 30 April 2027; Node.js 26 is supported until April 2029. **Redeploy to move to the new runtime.** The code is unchanged.
- CI tests on Node.js 24 and 26. Local runs need Node.js 24 or later.
- `openapi.yaml` in this repository is now the single source of truth for the API.

### Added

- README: why the collector exists and the ways to use it.

## [0.1.1] - 2026-12-13

### Changed

- The platform now allows a new cloud scan 6 days after the last one (was 7). A weekly schedule fires a few seconds earlier or later each week, so with exactly 7 days about every other run was refused with `409 already_scanned`. Documentation and `openapi.yaml` updated.
- Google Cloud is marked beta until it has run in a production project.
- `deploy.sh` shows the account and stack at the collector key prompt, and says whether this is a new install or an update. Pressing Enter on an update keeps the stored key.

### Fixed

- `deploy.sh` no longer prints the bucket details JSON when the artifact bucket exists.

## [0.1.0] - 2026-12-13

First public release.

### Added

- AWS collector: Lambda (Node.js 22, arm64) with CloudFormation template, Terraform module and a one-command deploy script.
- Google Cloud collector: Cloud Functions 2nd gen (Node.js 22) with Terraform module and deploy wrapper.
- Lists EC2 instances, Elastic IPs, NAT gateways, ALBs, NLBs, Classic Load Balancers and other public network interfaces on AWS; forwarding rules, instances and reserved external addresses on Google Cloud.
- 15-minute read-only verify credential (AWS verify role, GCP verify service account).
- Credential encryption as JWE (RSA-OAEP-256, A256GCM) with `node:crypto`, bound to account, manifest ID and collection time.
- Plaintext only while the platform publishes no key and allows it; never on errors.
- Strict local manifest checks, 500-target cap with stable order, private address filtering.
- Retries for 429 and 5xx with `Retry-After`, under 2 minutes in total.
- `409 already_scanned` treated as success.
- Log scrubbing of keys, credentials, tokens and JWEs.
- Dry run (`BM_DRY_RUN=true`).
- JWE interop vector script for platform tests.
- Documentation for AWS, Google Cloud, permissions and building your own collector.
- `REVIEWING.md`: how to review the code before deploying it, and how to check the deployed code matches this repository.
- `CONTRIBUTING.md`.
- README: documentation index, API summary, and how the repository is checked.
- PR Bouncer security review on every pull request (Semgrep, Gitleaks, AI review). GitHub Actions pinned to commit SHAs.
- Pinned platform encryption key `bm-cloud-2027` (JWK thumbprint `hOHChpkG6mfVqvfueTm1VoQb6P3XCJN2-uaJnCCyjk8`), used only when the key endpoint cannot be reached. The platform publishes this key and refuses unencrypted credentials.
