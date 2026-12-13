# Changelog

All notable changes are listed here. Versions follow [Semantic Versioning](https://semver.org/).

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
