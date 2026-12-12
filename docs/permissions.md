# Permissions

Two identities on each cloud:

1. The **collector identity** runs the function. It lists resources, reads the collector key, writes logs and makes the verify credential.
2. The **verify identity** is what BeyondMachines receives, for 15 minutes. It can only list.

Neither can change anything. Neither can read data, secrets or storage.

## AWS

### Collector role

Trusted by `lambda.amazonaws.com`. File: [../aws/policies/collector-role-trust-policy.json](../aws/policies/collector-role-trust-policy.json).

| Action | Resource | Why |
|---|---|---|
| `ec2:DescribeRegions` | `*` | Find enabled regions |
| `ec2:DescribeNetworkInterfaces` | `*` | Public addresses on interfaces (the main source) |
| `ec2:DescribeAddresses` | `*` | Elastic IPs |
| `ec2:DescribeInstances` | `*` | Instance tags and launch time |
| `elasticloadbalancing:DescribeLoadBalancers` | `*` | Internet-facing ALBs and NLBs, host names |
| `sts:AssumeRole` | the verify role only | Make the 15-minute credential |
| `secretsmanager:GetSecretValue` | the collector key secret only | Read the key (CloudFormation) |
| `ssm:GetParameter` | the collector key parameter only | Read the key (Terraform) |
| `logs:CreateLogStream`, `logs:PutLogEvents` | its own log group | Write logs |

AWS `Describe*` actions do not support resource-level limits, so `*` is required for them.

File: [../aws/policies/collector-role-policy.json](../aws/policies/collector-role-policy.json). Replace `ACCOUNT_ID` and `REGION` if you use it by hand. The Terraform module uses `ssm:GetParameter` in place of the Secrets Manager statement.

### Verify role

Trusted by the collector role only. Maximum session 1 hour; the collector asks for 15 minutes.

| Action | Resource |
|---|---|
| `ec2:DescribeNetworkInterfaces` | `*` |
| `ec2:DescribeAddresses` | `*` |
| `ec2:DescribeInstances` | `*` |
| `ec2:DescribeRegions` | `*` |
| `elasticloadbalancing:DescribeLoadBalancers` | `*` |

`sts:GetCallerIdentity`, which the platform uses to read the account ID, needs no permission.

Files: [../aws/policies/verify-role-policy.json](../aws/policies/verify-role-policy.json) and [../aws/policies/verify-role-trust-policy.json](../aws/policies/verify-role-trust-policy.json).

**A note on `ec2:DescribeInstances`.** Its answer includes instance details such as tags, network settings and the image ID. It does not include user data: that needs `ec2:DescribeInstanceAttribute`, which neither role has. Tags are visible to whoever holds the credential, so do not keep secrets in tags.

## Google Cloud

### Custom role `bm_cloud_collector_reader`

| Permission | Why |
|---|---|
| `compute.addresses.list` | Regional external addresses |
| `compute.globalAddresses.list` | Global external addresses |
| `compute.instances.list` | Instances and their external IPs |
| `compute.forwardingRules.list` | Regional load balancer front ends |
| `compute.globalForwardingRules.list` | Global load balancer front ends |

### Function service account `bm-cloud-collector@<project>.iam.gserviceaccount.com`

| Grant | Scope |
|---|---|
| Custom role above | Project |
| `roles/iam.serviceAccountTokenCreator` | The verify service account only |
| `roles/secretmanager.secretAccessor` | The collector key secret only |

### Verify service account `bm-cloud-collector-verify@<project>.iam.gserviceaccount.com`

| Grant | Scope |
|---|---|
| Custom role above | Project |

The token sent to BeyondMachines has scope `https://www.googleapis.com/auth/compute.readonly` and lifetime 900 seconds. Even with that scope, it can only do what the custom role allows.

### Helper service accounts

| Account | Grants | Why |
|---|---|---|
| `bm-cloud-collector-build` | `roles/logging.logWriter`, `roles/artifactregistry.writer` (project), `roles/storage.objectViewer` (source bucket only) | Cloud Build builds the function |
| `bm-cloud-collector-sched` | `roles/run.invoker` on the function only | Cloud Scheduler calls the function with an OIDC token |

The function does not allow unauthenticated calls.

## What you deploy with

To install, you need rights to create the resources above:

- AWS: IAM roles and inline policies, Lambda, EventBridge rules, CloudWatch log groups, Secrets Manager or SSM, and S3 (CloudFormation script only). An administrator profile is the simple choice.
- Google Cloud: Owner, or Editor plus Project IAM Admin, Security Admin (for the custom role) and Service Account Admin.
