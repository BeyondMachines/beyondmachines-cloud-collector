#!/usr/bin/env bash
# Deploy the BeyondMachines cloud collector to Google Cloud with Terraform.
#
#   ./gcp/deploy.sh
#
# A thin wrapper around "terraform init" and "terraform apply" in
# gcp/terraform. Safe to run again: Terraform changes only what differs.
#
# Settings (environment variables, all optional):
#   GCP_PROJECT_ID  project to deploy in and to list (prompted if not set)
#   GCP_REGION      region                       (default europe-west3)
#   BM_API_KEY      collector key; prompted if not set
#   BM_API_URL      API base URL                 (default https://beyondmachines.net/api/v1)
#   BM_SCHEDULE     cron schedule                (default "0 6 * * 6", Saturday 06:00 UTC)
#   BM_TAGS         label keys to send           (default name)
#   AUTO_APPROVE    set to "true" to skip the Terraform confirmation
#
# Terraform keeps its state in gcp/terraform/terraform.tfstate. The state
# holds the collector key: keep it private, or configure a remote backend.
set -euo pipefail

step() { printf '\n==> %s\n' "$*"; }
fail() { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TF_DIR="${SCRIPT_DIR}/terraform"

step "Checking tools"
command -v terraform >/dev/null || fail "Terraform is not installed. See https://developer.hashicorp.com/terraform/install"
if command -v gcloud >/dev/null; then
  gcloud auth application-default print-access-token >/dev/null 2>&1 \
    || fail "No Google credentials for Terraform. Run: gcloud auth application-default login"
else
  echo "gcloud not found. Terraform will use GOOGLE_APPLICATION_CREDENTIALS or other default credentials."
fi

step "Settings"
if [ -z "${GCP_PROJECT_ID:-}" ]; then
  DEFAULT_PROJECT="$(gcloud config get-value project 2>/dev/null || true)"
  printf 'Google Cloud project ID [%s]: ' "${DEFAULT_PROJECT}"
  read -r GCP_PROJECT_ID
  GCP_PROJECT_ID="${GCP_PROJECT_ID:-${DEFAULT_PROJECT}}"
fi
[ -n "${GCP_PROJECT_ID}" ] || fail "A project ID is needed."
GCP_REGION="${GCP_REGION:-europe-west3}"
echo "Project ${GCP_PROJECT_ID}, region ${GCP_REGION}"

step "Collector key"
if [ -z "${BM_API_KEY:-}" ]; then
  printf 'Collector key from the BeyondMachines platform (input hidden): '
  read -rs BM_API_KEY
  echo
fi
[ -n "${BM_API_KEY}" ] || fail "A collector key is needed. Create one in the platform."
# Terraform reads TF_VAR_* from the environment, so the key never
# appears on a command line.
export TF_VAR_collector_api_key="${BM_API_KEY}"
unset BM_API_KEY

TF_ARGS=(
  -var "project_id=${GCP_PROJECT_ID}"
  -var "region=${GCP_REGION}"
  -var "api_url=${BM_API_URL:-https://beyondmachines.net/api/v1}"
  -var "schedule=${BM_SCHEDULE:-0 6 * * 6}"
  -var "tag_keys=${BM_TAGS:-name}"
)
if [ "${AUTO_APPROVE:-false}" = "true" ]; then TF_ARGS+=(-auto-approve); fi

step "terraform init"
terraform -chdir="${TF_DIR}" init -input=false

step "terraform apply"
terraform -chdir="${TF_DIR}" apply -input=false "${TF_ARGS[@]}"
unset TF_VAR_collector_api_key

step "Done"
JOB="$(terraform -chdir="${TF_DIR}" output -raw scheduler_job)"
FN="$(terraform -chdir="${TF_DIR}" output -raw function_name)"
cat <<NEXT
The collector runs on its schedule. To run it now and read the result:

  gcloud scheduler jobs run ${JOB} --location ${GCP_REGION} --project ${GCP_PROJECT_ID}
  gcloud functions logs read ${FN} --region ${GCP_REGION} --project ${GCP_PROJECT_ID} --gen2 --limit 50
NEXT
