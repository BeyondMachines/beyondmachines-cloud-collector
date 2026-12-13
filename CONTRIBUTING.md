# Contributing

Thank you for helping. Small, focused pull requests are easiest to review.

## Before you start

- **Security problems:** do not open an issue or pull request. Follow [SECURITY.md](SECURITY.md).
- **Bigger changes** (a new provider, a new permission, a change to the API): open an issue first so we can agree on the approach.

## Rules for the code

- **No third-party dependencies.** Node.js built-ins only, plus the AWS SDK the Lambda runtime ships. This is what lets customers read every line that runs in their account.
- **No new permissions** without a line in [docs/permissions.md](docs/permissions.md), the policy files in `aws/policies/`, and every template.
- **Never log a secret.** Register it with the logger (`addSecret`) and add a test in `test/logging.test.mjs`.
- **Tests for every change.** `node --test` runs them with fakes and no network.
- **Terraform formatted:** `terraform fmt -recursive`.

## Pull requests

- Every pull request runs the tests, the Terraform checks and the PR Bouncer security review. The review is posted as a comment.
- Pull requests from forks do not get the review automatically, because GitHub gives them no secrets. A maintainer reviews them by hand.
- Add a line to [CHANGELOG.md](CHANGELOG.md) under "Unreleased".

## Licence

By contributing you agree that your contribution is licensed under the [MIT licence](LICENSE).
