# Google Cloud: step by step

**Beta.** The Google Cloud collector passes its tests and Terraform validation, but has not yet run in a production project. Please report problems through an issue, or to infosec@beyondmachines.net for anything security related.

This guide assumes you have never deployed a Cloud Function. It takes about 15 minutes, most of it waiting for the first build.

## What gets created

| Resource | Name | Purpose |
|---|---|---|
| Cloud Function (2nd gen) | `bm-cloud-collector` | The collector (Node.js 22, 256 MB, 5 minute timeout, one instance) |
| Custom role | `bm_cloud_collector_reader` | Five read-only list permissions |
| Service account | `bm-cloud-collector` | The function's identity |
| Service account | `bm-cloud-collector-verify` | Read-only account whose 15-minute token goes to BeyondMachines |
| Service account | `bm-cloud-collector-build` | Builds the function |
| Service account | `bm-cloud-collector-sched` | Lets Cloud Scheduler call the function |
| Secret | `bm-cloud-collector-api-key` | The collector key |
| Storage bucket | `<project>-bm-cloud-collector-src` | Holds the code zip |
| Scheduler job | `bm-cloud-collector-weekly` | Runs the function weekly |
| APIs enabled | Compute, Cloud Functions, Cloud Run, Cloud Build, Artifact Registry, Cloud Scheduler, Secret Manager, IAM, IAM Credentials, Logging, Storage | Needed by the above |

Install it once per project. It lists every region and zone of that project.

## Before you start

1. **A collector key.** In the BeyondMachines platform, an org admin registers your project ID and creates a collector key. The key is shown once.
2. **Terraform** 1.5 or later. Check with `terraform version`. Install guide: https://developer.hashicorp.com/terraform/install
3. **gcloud**, signed in for Terraform: `gcloud auth application-default login`.
4. **Rights in the project**: Owner, or Editor plus Project IAM Admin, Role Administrator and Service Account Admin.
5. **Billing** enabled on the project (Cloud Functions needs it, even when the cost is near zero).

## Option A: the script

```bash
git clone https://github.com/BeyondMachines/beyondmachines-cloud-collector.git
cd beyondmachines-cloud-collector
GCP_PROJECT_ID=my-project GCP_REGION=europe-west3 ./gcp/deploy.sh
```

What it does. Each step prints a `==>` line.

1. **Checking tools.** Makes sure Terraform exists and you have Google credentials.
2. **Settings.** Asks for the project if `GCP_PROJECT_ID` is not set.
3. **Collector key.** Asks for the key. Typing is hidden. The key goes to Terraform as an environment variable, never on a command line.
4. **terraform init.** Downloads the Google and archive providers.
5. **terraform apply.** Shows the plan and asks you to type `yes`. Then it enables the APIs and creates everything. The first build takes a few minutes.
6. **Done.** Prints the commands to run the function now and read its logs.

Optional settings: `BM_SCHEDULE` (cron, default `0 6 * * 6`, Saturday 06:00 UTC), `BM_TAGS` (label keys to send, default `name`), `AUTO_APPROVE=true`.

Terraform keeps its state in `gcp/terraform/terraform.tfstate`. The state holds the key. Keep that folder private, or set up a remote backend in a private bucket.

## Option B: Terraform yourself

```bash
cd gcp/terraform
read -rs TF_VAR_collector_api_key && export TF_VAR_collector_api_key   # paste the key, press Enter
terraform init
terraform plan -var project_id=my-project
terraform apply -var project_id=my-project
```

Variables are listed in `variables.tf`; an example file is `example.tfvars.example`.

## Check that it works

**Run it now:**

```bash
gcloud scheduler jobs run bm-cloud-collector-weekly --location europe-west3
```

This makes the scheduler call the function at once, with its OIDC token.

**Read the logs:**

```bash
gcloud functions logs read bm-cloud-collector --region europe-west3 --gen2 --limit 50
```

Or in the console: Cloud Functions, `bm-cloud-collector`, **Logs**. Useful lines:

| Line | Meaning |
|---|---|
| `collector started` | The run began |
| `project listed` | Counts of addresses, instances, forwarding rules |
| `resources listed` | Totals after dropping private and duplicate addresses |
| `cloud credential created` | The verify token was made (only its expiry is logged) |
| `sending manifest` | Shows `encrypted: true` and the key ID |
| `manifest submitted` | Accepted and rejected counts, and the scan |
| `already scanned this week` | The 409 answer. Not an error. |
| `collector failed` | An error, with `code` and `message` |

The scheduler job page also shows the last run result. A failed run shows as a failed attempt.

**Dry run.** Set `BM_DRY_RUN` to `true` on the function (console: **Edit**, **Runtime environment variables**), run it, read the `target` lines, then remove the variable. The next `terraform apply` also removes it.

## Update

`git pull`, then run the script or `terraform apply` again.

## Change the collector key

Run the script again with the new key, or export the new `TF_VAR_collector_api_key` and `terraform apply`. A new secret version is added; the function reads the latest.

## Uninstall

```bash
cd gcp/terraform
terraform destroy -var project_id=my-project
```

Terraform asks for the key variable even on destroy; any value of 10 or more characters works. The enabled APIs stay enabled. The custom role stays soft-deleted for 7 days; installing again inside that window restores it. Then revoke the key in the platform.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Build fails with a permission error | The build service account lacks a role, or an organization policy blocks it. Check Cloud Build logs. Org policies such as "restrict service account creation" can also block the install. |
| Function deploy fails on `nodejs22` | The region does not offer Node.js 22 yet. Use another region. |
| Scheduler shows 403 | The scheduler account lacks `roles/run.invoker`. Run `terraform apply` again. |
| `gcp_list_failed` | The Compute Engine API is off, or the function account lacks the custom role. |
| `verify_account` | The verify account is missing, or the function account lost `roles/iam.serviceAccountTokenCreator` on it. Run `terraform apply` again. |
| `api_key_unreadable` | The secret is missing, has no version, or the function account cannot read it. |
| `gcp_token` | The function is not running inside Google Cloud, or the metadata server failed. |
| `forbidden` | The project ID is not registered in the platform, or is paused. |

Every other code is in the README troubleshooting table.
