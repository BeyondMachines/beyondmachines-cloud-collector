#!/usr/bin/env bash
# Deploy the BeyondMachines cloud collector with CloudFormation.
#
#   ./aws/deploy.sh
#
# Safe to run again: it reuses the artifact bucket, uploads the code only
# when it changed, and updates the stack in place.
#
# Settings (environment variables, all optional):
#   STACK_NAME       CloudFormation stack name        (default bm-cloud-collector)
#   AWS_REGION       region for the stack             (default: your AWS CLI region)
#   BM_API_KEY       collector key; prompted if not set
#   BM_API_URL       API base URL                     (default https://beyondmachines.net/api/v1)
#   BM_REGIONS       regions to list, comma-separated (default: all enabled)
#   BM_SCHEDULE      EventBridge schedule             (default cron(0 6 ? * SAT *))
#   BM_TAGS          tag keys to send                 (default Name)
#   ARTIFACT_BUCKET  S3 bucket for the code zip       (default bm-cloud-collector-<account>-<region>)
set -euo pipefail

step() { printf '\n==> %s\n' "$*"; }
fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
STACK_NAME="${STACK_NAME:-bm-cloud-collector}"
TEMPLATE="${REPO_ROOT}/aws/cloudformation/template.yaml"
BUILD_DIR="${REPO_ROOT}/build/aws"

step "Checking tools"
command -v aws >/dev/null || fail "The AWS CLI is not installed. See https://aws.amazon.com/cli/"
command -v zip >/dev/null || fail "zip is not installed."
if command -v sha256sum >/dev/null; then SHA="sha256sum"; else SHA="shasum -a 256"; fi

step "Checking AWS access"
AWS_REGION="${AWS_REGION:-$(aws configure get region || true)}"
[ -n "${AWS_REGION}" ] || fail "No AWS region. Set AWS_REGION, for example: export AWS_REGION=eu-central-1"
export AWS_REGION
ACCOUNT_ID="$(aws sts get-caller-identity --query Account --output text)"
echo "Account ${ACCOUNT_ID}, region ${AWS_REGION}, stack ${STACK_NAME}"

step "Building the code package"
rm -rf "${BUILD_DIR}"
mkdir -p "${BUILD_DIR}/package/aws" "${BUILD_DIR}/package/common"
cp "${REPO_ROOT}"/aws/*.mjs "${BUILD_DIR}/package/aws/"
cp "${REPO_ROOT}"/common/*.mjs "${REPO_ROOT}"/common/*.json "${BUILD_DIR}/package/common/"
# Fixed file times so the same code always gives the same zip.
find "${BUILD_DIR}/package" -exec touch -t 202001010000 {} +
(cd "${BUILD_DIR}/package" && zip -q -X -r "${BUILD_DIR}/collector.zip" aws common)
CODE_HASH="$(${SHA} "${BUILD_DIR}/collector.zip" | cut -c1-16)"
CODE_KEY="bm-cloud-collector/collector-${CODE_HASH}.zip"
echo "Package ${BUILD_DIR}/collector.zip (${CODE_HASH})"

step "Preparing the artifact bucket"
ARTIFACT_BUCKET="${ARTIFACT_BUCKET:-bm-cloud-collector-${ACCOUNT_ID}-${AWS_REGION}}"
if aws s3api head-bucket --bucket "${ARTIFACT_BUCKET}" --expected-bucket-owner "${ACCOUNT_ID}" >/dev/null 2>&1; then
  echo "Using existing bucket ${ARTIFACT_BUCKET}"
else
  echo "Creating bucket ${ARTIFACT_BUCKET}"
  if [ "${AWS_REGION}" = "us-east-1" ]; then
    aws s3api create-bucket --bucket "${ARTIFACT_BUCKET}" >/dev/null
  else
    aws s3api create-bucket --bucket "${ARTIFACT_BUCKET}" \
      --create-bucket-configuration "LocationConstraint=${AWS_REGION}" >/dev/null
  fi
  aws s3api put-public-access-block --bucket "${ARTIFACT_BUCKET}" \
    --public-access-block-configuration BlockPublicAcls=true,IgnorePublicAcls=true,BlockPublicPolicy=true,RestrictPublicBuckets=true
  aws s3api put-bucket-encryption --bucket "${ARTIFACT_BUCKET}" \
    --server-side-encryption-configuration '{"Rules":[{"ApplyServerSideEncryptionByDefault":{"SSEAlgorithm":"AES256"}}]}'
fi

step "Uploading the code"
if aws s3api head-object --bucket "${ARTIFACT_BUCKET}" --key "${CODE_KEY}" --expected-bucket-owner "${ACCOUNT_ID}" >/dev/null 2>&1; then
  echo "Already uploaded: s3://${ARTIFACT_BUCKET}/${CODE_KEY}"
else
  aws s3 cp "${BUILD_DIR}/collector.zip" "s3://${ARTIFACT_BUCKET}/${CODE_KEY}" --only-show-errors
  echo "Uploaded s3://${ARTIFACT_BUCKET}/${CODE_KEY}"
fi

step "Collector key"
STACK_EXISTS=false
if aws cloudformation describe-stacks --stack-name "${STACK_NAME}" >/dev/null 2>&1; then STACK_EXISTS=true; fi
if [ -z "${BM_API_KEY:-}" ]; then
  if [ "${STACK_EXISTS}" = true ]; then
    echo "Updating stack ${STACK_NAME} in account ${ACCOUNT_ID} (${AWS_REGION})."
    printf 'Press Enter to keep the stored collector key, or paste a new one (input hidden): '
  else
    echo "New install: no stack ${STACK_NAME} in account ${ACCOUNT_ID} (${AWS_REGION})."
    echo "If you expected an update, press Ctrl+C and check AWS_PROFILE and AWS_REGION."
    printf 'Collector key from the BeyondMachines platform (input hidden): '
  fi
  read -rs BM_API_KEY
  echo
fi
if [ -z "${BM_API_KEY}" ] && [ "${STACK_EXISTS}" = false ]; then
  fail "A collector key is needed for the first deploy. Create one in the platform."
fi

PARAMS=(
  "CodeS3Bucket=${ARTIFACT_BUCKET}"
  "CodeS3Key=${CODE_KEY}"
  "ApiUrl=${BM_API_URL:-https://beyondmachines.net/api/v1}"
  "Schedule=${BM_SCHEDULE:-cron(0 6 ? * SAT *)}"
  "Regions=${BM_REGIONS:-}"
  "TagKeys=${BM_TAGS:-Name}"
)
if [ -n "${BM_API_KEY}" ]; then
  PARAMS+=("CollectorApiKey=${BM_API_KEY}")
  echo "A new key will be stored in Secrets Manager."
else
  echo "Keeping the stored key."
fi

step "Deploying stack ${STACK_NAME}"
aws cloudformation deploy \
  --stack-name "${STACK_NAME}" \
  --template-file "${TEMPLATE}" \
  --capabilities CAPABILITY_NAMED_IAM \
  --no-fail-on-empty-changeset \
  --parameter-overrides "${PARAMS[@]}"
unset BM_API_KEY

step "Done"
FUNCTION_NAME="$(aws cloudformation describe-stacks --stack-name "${STACK_NAME}" \
  --query "Stacks[0].Outputs[?OutputKey=='FunctionName'].OutputValue" --output text)"
LOG_GROUP="$(aws cloudformation describe-stacks --stack-name "${STACK_NAME}" \
  --query "Stacks[0].Outputs[?OutputKey=='LogGroupName'].OutputValue" --output text)"
cat <<NEXT
The collector runs on its schedule. To run it now and read the result:

  aws lambda invoke --function-name ${FUNCTION_NAME} --cli-read-timeout 310 out.json && cat out.json
  aws logs tail ${LOG_GROUP} --since 15m
NEXT
