# AWS: step by step

This guide assumes you have never deployed a Lambda function. It takes about 10 minutes.

## What gets created

| Resource | Name | Purpose |
|---|---|---|
| Lambda function | `bm-cloud-collector` | The collector (Node.js 22, arm64, 256 MB, 5 minute timeout, one copy at a time) |
| IAM role | `bm-cloud-collector` | The function's identity |
| IAM role | `bm-cloud-collector-verify` | Read-only role whose 15-minute session goes to BeyondMachines |
| Secret | `bm-cloud-collector/api-key` (CloudFormation) or SSM parameter `/bm-cloud-collector/api-key` (Terraform) | The collector key |
| EventBridge rule | `bm-cloud-collector-schedule` | Runs the function weekly |
| Log group | `/aws/lambda/bm-cloud-collector` | Logs, kept 30 days |
| S3 bucket (CloudFormation script only) | `bm-cloud-collector-<account>-<region>` | Holds the code zip |

Install it once per AWS account. It lists every enabled region from one place.

## Before you start

1. **A collector key.** In the BeyondMachines platform, an org admin registers your AWS account ID and creates a collector key. The key is shown once. Keep it ready.
2. **The AWS CLI.** Check with `aws --version`. Install guide: https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html
3. **Credentials** that can create IAM roles, Lambda functions and the rest. Check with `aws sts get-caller-identity`. The account number it shows must be the one registered in the platform.
4. **A region** for the function, for example `eu-central-1`. The function still lists all regions.

## Option A: CloudFormation with the script

```bash
git clone https://github.com/BeyondMachines/beyondmachines-cloud-collector.git
cd beyondmachines-cloud-collector
export AWS_REGION=eu-central-1
./aws/deploy.sh
```

What the script does, in order. Each step prints a `==>` line.

1. **Checking tools.** Makes sure `aws` and `zip` exist.
2. **Checking AWS access.** Reads your account ID.
3. **Building the code package.** Copies `aws/*.mjs` and `common/*` into `build/aws/` and zips them. Same code, same zip.
4. **Preparing the artifact bucket.** Creates a private, encrypted S3 bucket for the zip, or reuses it.
5. **Uploading the code.** Uploads the zip under a name that contains its hash. Skips the upload if it is already there.
6. **Collector key.** Asks for the key. Typing is hidden. On later runs, press Enter to keep the stored key.
7. **Deploying stack.** Runs `aws cloudformation deploy` with the template in `aws/cloudformation/template.yaml`. It creates or updates the stack.
8. **Done.** Prints the commands to run the function now and read its logs.

Optional settings, as environment variables before the command:

```bash
BM_REGIONS=eu-central-1,eu-west-1   # list only these regions
BM_SCHEDULE='cron(0 6 ? * SAT *)'   # when it runs (UTC)
BM_TAGS=Name                        # tag keys to send; "*" all, "none" none
STACK_NAME=bm-cloud-collector       # stack name
```

Note: the script passes the key to the AWS CLI as a stack parameter. For a moment it is visible in your local process list. If that matters on a shared machine, use the console (Option B) or Terraform.

## Option B: CloudFormation in the console

1. Build and upload the zip yourself, or run the script once up to the upload step.
2. Open CloudFormation, choose **Create stack**, upload `aws/cloudformation/template.yaml`.
3. Fill in `CollectorApiKey`, `CodeS3Bucket` and `CodeS3Key`. Leave the rest as is.
4. Tick **I acknowledge that AWS CloudFormation might create IAM resources with custom names**, then create.

## Option C: Terraform

```bash
cd aws/terraform
read -rs TF_VAR_collector_api_key && export TF_VAR_collector_api_key   # paste the key, press Enter
terraform init
terraform plan
terraform apply
```

- `terraform init` downloads the AWS and archive providers.
- `terraform plan` shows what will be created. Read it.
- `terraform apply` creates it. Type `yes` to confirm.

The module zips the code itself (`archive_file`), so there is no build step. Settings go in `terraform.tfvars` (see `example.tfvars.example`): `regions`, `schedule`, `tag_keys`, `name_prefix`, `tags`.

The key ends up in the Terraform state file. Keep the state private, for example in an encrypted S3 backend.

## Check that it works

**First, a dry run (optional).** It lists your resources, logs them, and sends nothing. In the Lambda console, open the function, then **Configuration, Environment variables**, and add `BM_DRY_RUN` = `true`. Run the function (below) and read the `target` lines in the log. Then delete the variable. The next CloudFormation or Terraform update also removes it.

**Run it now:**

```bash
aws lambda invoke --function-name bm-cloud-collector --cli-read-timeout 310 out.json
cat out.json
```

A good result looks like `{"outcome":"verified","accepted":12,"rejected":0,...}`. On a second run in the same week you get `{"outcome":"already_scanned",...}`. Both are fine.

**Read the logs:**

```bash
aws logs tail /aws/lambda/bm-cloud-collector --since 30m
```

Or in the console: CloudWatch, Log groups, `/aws/lambda/bm-cloud-collector`. Useful lines:

| Line | Meaning |
|---|---|
| `collector started` | The run began |
| `regions to list`, `region listed` | Per-region counts |
| `resources listed` | Totals after dropping private and duplicate addresses |
| `cloud credential created` | The verify session was made (only its expiry is logged) |
| `sending manifest` | Shows `encrypted: true` and the key ID |
| `manifest submitted` | Accepted and rejected counts, and the scan |
| `resource rejected` | One per rejected resource, with the reason |
| `already scanned this week` | The 409 answer. Not an error. |
| `collector failed` | An error, with `code` and `message` |

Then check the platform: your cloud resources appear on the EASM page.

## Update

- CloudFormation: `git pull`, then `./aws/deploy.sh` again. Press Enter at the key prompt to keep the key.
- Terraform: `git pull`, then `terraform apply`.

## Change the collector key

- CloudFormation: run `./aws/deploy.sh` and paste the new key.
- Terraform: export the new `TF_VAR_collector_api_key` and `terraform apply`.

## Uninstall

```bash
aws cloudformation delete-stack --stack-name bm-cloud-collector
aws s3 rb s3://bm-cloud-collector-<account>-<region> --force   # optional
```

Or `terraform destroy` in `aws/terraform`. Then revoke the key in the platform.

## Troubleshooting

| Symptom | Cause and fix |
|---|---|
| Stack fails on `ReservedConcurrentExecutions` | The account has too little unreserved concurrency (new accounts often have 10). Ask AWS for a higher Lambda concurrency limit, or remove `ReservedConcurrentExecutions` from the template. |
| `region skipped, access denied or region disabled` | A Service Control Policy blocks that region. Fine if you use no resources there. Set `BM_REGIONS` to silence it. |
| `aws_list_failed` | A describe call failed in a region you named in `BM_REGIONS`, or in every region. Check the collector role policy. |
| `verify_role` | The verify role is missing or its trust policy was changed. Redeploy. |
| `api_key_unreadable` | The secret or parameter is missing, or the role cannot read it. Redeploy. |
| Timeout after 300 seconds | Very large accounts. Set `BM_REGIONS` to the regions you use. |
| `forbidden` | The AWS account ID is not registered in the platform, or is paused. |
| `rejected_account_mismatch` | The function runs in a different account than the one registered. |

Every other code is in the README troubleshooting table.
