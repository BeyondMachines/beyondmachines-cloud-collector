# Maintaining the collector

Notes for the people who keep this repository working. Written for a team that mostly writes Python.

## Why Node.js

- **Zero dependencies.** Node 26 has everything the collector needs built in: `fetch`, `node:crypto`, `node:test`. There is no `npm install`, no lock file, no supply chain to watch. Customers can read every line that runs in their account.
- **Built-in crypto for the envelope.** `node:crypto` does RSA-OAEP with SHA-256 (`publicEncrypt` with `oaepHash: 'sha256'`) and AES-256-GCM (`createCipheriv('aes-256-gcm')`). That is the whole JWE (`RSA-OAEP-256` + `A256GCM`). Python would need the `cryptography` package, which is a compiled dependency that must be bundled per platform.
- **AWS SDK for free.** The Lambda `nodejs26.x` runtime ships AWS SDK v3. The function uses it without packaging it.
- **No build step.** The code is plain ES modules (`.mjs`). The deploy zips the files as they are. Terraform zips them itself with `archive_file`.

## Layout

```
common/            shared by every provider: config, logging, crypto, manifest, sending
aws/               Lambda handler and AWS listing; cloudformation/, terraform/, policies/, deploy.sh
gcp/               Cloud Function and GCP listing; terraform/, deploy.sh
azure/             plan only
test/              node --test files, fakes, and the JWE test vector script
docs/              customer documentation
openapi.yaml       the API contract (copy of the contract in the platform repository)
```

Providers only talk to their cloud through a small interface, so tests run with fakes and no network:

- AWS: `api.call(service, operation, params, region)`. `aws/index.mjs` backs it with the SDK.
- GCP: a `get(url)` function and a fetch. `gcp/collector.mjs` adds the metadata token.

## For Python developers

What each file does, in plain words.

| File | Job | Python equivalent |
|---|---|---|
| `common/version.mjs` | Collector name and version. Must match `package.json`. | `__version__` |
| `common/config.mjs` | Reads shared environment variables (`BM_API_URL`, `BM_TAGS`, `BM_DRY_RUN`). | a `settings.py` |
| `common/errors.mjs` | `CollectorError` with a short `code` and a human message. | a custom exception class |
| `common/log.mjs` | JSON log lines; removes secrets before writing. | a `logging.Filter` |
| `common/ip.mjs` | Is this a public IPv4 address? | `ipaddress.ip_address(x).is_global` |
| `common/http.mjs` | GET JSON with a timeout. | `requests.get(...).json()` |
| `common/jwe.mjs` | Builds the encrypted credential (JWE). | `cryptography` OAEP + AESGCM |
| `common/keys.mjs` | Asks the platform for its key and decides: encrypt, plaintext, or stop. | |
| `common/keys.pinned.json` | Platform public key shipped with the release, used only when the key endpoint is unreachable. | |
| `common/manifest.mjs` | Builds the manifest, trims targets (private IPs, duplicates, 500 cap, order), validates against the contract. | a DRF serializer, client side |
| `common/submit.mjs` | Sends the manifest, retries 429 and 5xx, turns answers into log lines or errors. | |
| `common/run.mjs` | The run itself, in order: key, encryption choice, account, listing, credential, send. | a management command `handle()` |
| `aws/index.mjs` | Lambda entry point. Wires the AWS SDK into `api.call`. | `lambda_handler` |
| `aws/collector.mjs` | AWS config, key from Secrets Manager or SSM, account ID, verify role session. | |
| `aws/enumerate.mjs` | Lists regions and resources; gives each public address to its owner. `mapRegion` is pure and tested. | |
| `gcp/index.mjs` | Cloud Function entry point (`collect`). | a Flask view |
| `gcp/collector.mjs` | GCP config, metadata token, key from Secret Manager, verify token. | |
| `gcp/enumerate.mjs` | Lists forwarding rules, instances and addresses; `mapGcp` is pure and tested. | |
| `test/helpers.mjs` | Fake fetch, captured logger, reference JWE decryption. | `conftest.py` |
| `test/aws-fakes.mjs` | Fake AWS answers. | fixtures |
| `test/vectors/make-vector.mjs` | Prints a JWE test vector with its private key. | |

JavaScript notes for Python readers:

- `async`/`await` work like in Python. `Promise.all([...])` is `asyncio.gather(...)`.
- `export function x` makes `x` importable; `import { x } from './file.mjs'` imports it. Paths are relative and include `.mjs`.
- `a?.b` is "`a.b` if `a` is not null, else undefined". `a ?? b` is "`a` unless it is null or undefined, else `b`".
- `===` is equality without type conversion. Always use it.

## Running the tests

```bash
node --test
```

No install. Node 24 or later. Tests use no network and no cloud credentials. To run one file: `node --test test/jwe.test.mjs`.

Terraform checks (need internet access to download providers):

```bash
terraform -chdir=aws/terraform fmt -check
terraform -chdir=aws/terraform init -backend=false
terraform -chdir=aws/terraform validate
# same for gcp/terraform
```

CI (`.github/workflows/test.yml`) runs both on every push and pull request, on Node 26 (the deployed runtime) and Node 24.

## Dependencies

There are no npm dependencies, so Dependabot has no npm entry. Keep it that way: a new runtime dependency would have to be bundled into the zip and audited by every customer. Ask before adding one.

Dependabot watches GitHub Actions and the Terraform providers weekly. Commit the `.terraform.lock.hcl` files of `aws/terraform` and `gcp/terraform` once they are generated, so provider versions are pinned and Dependabot can update them.

## Runtime upgrades

Once a year, and when a provider announces a deprecation:

1. Check the deprecation dates:
   - AWS Lambda runtimes: https://docs.aws.amazon.com/lambda/latest/dg/lambda-runtimes.html
   - Cloud Functions runtimes: https://cloud.google.com/functions/docs/runtime-support
2. Move to the newest LTS both providers support, in **one commit**:
   - `aws/cloudformation/template.yaml`: `Runtime: nodejs26.x`
   - `aws/terraform/main.tf`: `runtime = "nodejs26.x"`
   - `gcp/terraform/main.tf`: `runtime = "nodejs26"`
   - `.github/workflows/test.yml`: the Node matrix. The check names change with it, so update the required checks of `main` (Settings, Branches) in the same change, or the pull request cannot merge.
   - `package.json`: `engines.node`, and the docs that say "Node.js 26"
3. Run `node --test` on the new Node version locally and in CI.
4. Deploy to a test account (AWS and GCP) and run it once, with `BM_DRY_RUN=true` first.
5. Release (below).

## JWE interop rule

The platform decrypts in its own (private) repository. Its cloud tests must be able to decrypt the output of `test/vectors/make-vector.mjs`.

**Any change to the envelope** (algorithms, header fields, their order or names, payload fields, encoding) is made in **both repositories together**, with tests on both sides, and released together. The platform must accept the new form before any collector sends it.

To regenerate a vector: `node test/vectors/make-vector.mjs > vector.json`. It contains a test private key: never use it for anything else.

## Platform key at launch

`common/keys.pinned.json` holds `{"keys": []}` until the platform publishes its first key. At launch, copy the JWK set from `GET /cloud/keys/` into it (the `current` key, plus `next` if any), check the fingerprint against the platform documentation, and release.

When the platform replaces its key (every 2 years, or at once on suspicion), release a collector with the new key pinned. Running collectors keep working through the live endpoint.

## Releases

1. Update the version in `package.json` **and** `common/version.mjs`. A test fails if they differ. This version is sent as `collector.version` in every manifest.
2. Add a `CHANGELOG.md` entry: what changed, in short lines.
3. Follow semantic versioning: patch for fixes, minor for new resource types or options, major for anything that needs customers to change their setup.
4. Commit, then tag: `git tag v0.1.1 && git push --tags`.
5. Tell customers through the platform when an update is needed (for example a key change).

## Contract changes

`openapi.yaml` in this repository is the API contract, the single source of truth. The platform links to it and follows it; there is no other copy. A change to the API is made here and in the platform in the same release. Check `common/manifest.mjs` (fields, limits, resource types) and `common/submit.mjs` (answers) against it.
