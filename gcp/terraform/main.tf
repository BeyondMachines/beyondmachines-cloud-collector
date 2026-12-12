# BeyondMachines cloud collector for Google Cloud.
#
# Creates:
#   - a custom role with five read-only list permissions
#   - the function service account (lists resources, reads the key,
#     makes the verify token)
#   - the verify service account (its 15-minute token is sent to
#     BeyondMachines)
#   - a build service account for Cloud Build
#   - a scheduler service account (calls the function with OIDC)
#   - the secret, the source bucket, the function and the weekly job

locals {
  repo_root = "${path.module}/../.."
  version   = jsondecode(file("${local.repo_root}/package.json")).version
  role_id   = "${replace(var.name_prefix, "-", "_")}_reader"
  package_files = concat(
    [for f in sort(fileset("${local.repo_root}/common", "*.{mjs,json}")) : "common/${f}"],
    [for f in sort(fileset("${local.repo_root}/gcp", "*.mjs")) : "gcp/${f}"],
  )
  services = [
    "artifactregistry.googleapis.com",
    "cloudbuild.googleapis.com",
    "cloudfunctions.googleapis.com",
    "cloudscheduler.googleapis.com",
    "compute.googleapis.com",
    "iam.googleapis.com",
    "iamcredentials.googleapis.com",
    "logging.googleapis.com",
    "run.googleapis.com",
    "secretmanager.googleapis.com",
    "storage.googleapis.com",
  ]
}

resource "google_project_service" "needed" {
  for_each           = toset(local.services)
  service            = each.value
  disable_on_destroy = false
}

# Read-only: list addresses, instances and forwarding rules. Nothing else.
resource "google_project_iam_custom_role" "reader" {
  role_id     = local.role_id
  title       = "BeyondMachines collector reader"
  description = "List public addresses, instances and forwarding rules. Read-only."
  permissions = [
    "compute.addresses.list",
    "compute.forwardingRules.list",
    "compute.globalAddresses.list",
    "compute.globalForwardingRules.list",
    "compute.instances.list",
  ]
}

resource "google_service_account" "function" {
  account_id   = var.name_prefix
  display_name = "BeyondMachines collector function"
  depends_on   = [google_project_service.needed]
}

resource "google_service_account" "verify" {
  account_id   = "${var.name_prefix}-verify"
  display_name = "BeyondMachines collector verify (read-only)"
  description  = "Its 15-minute compute.readonly token is sent to BeyondMachines once per run."
  depends_on   = [google_project_service.needed]
}

resource "google_service_account" "build" {
  account_id   = "${var.name_prefix}-build"
  display_name = "BeyondMachines collector build"
  depends_on   = [google_project_service.needed]
}

resource "google_service_account" "scheduler" {
  account_id   = "${var.name_prefix}-sched"
  display_name = "BeyondMachines collector scheduler"
  depends_on   = [google_project_service.needed]
}

resource "google_project_iam_member" "function_reader" {
  project = var.project_id
  role    = google_project_iam_custom_role.reader.id
  member  = "serviceAccount:${google_service_account.function.email}"
}

resource "google_project_iam_member" "verify_reader" {
  project = var.project_id
  role    = google_project_iam_custom_role.reader.id
  member  = "serviceAccount:${google_service_account.verify.email}"
}

# The function may make tokens for the verify account, and for nothing else.
resource "google_service_account_iam_member" "function_makes_verify_token" {
  service_account_id = google_service_account.verify.name
  role               = "roles/iam.serviceAccountTokenCreator"
  member             = "serviceAccount:${google_service_account.function.email}"
}

# Build account: write build logs and the container image.
resource "google_project_iam_member" "build_logs" {
  project = var.project_id
  role    = "roles/logging.logWriter"
  member  = "serviceAccount:${google_service_account.build.email}"
}

resource "google_project_iam_member" "build_images" {
  project = var.project_id
  role    = "roles/artifactregistry.writer"
  member  = "serviceAccount:${google_service_account.build.email}"
}

# The collector key: lets the collector call the BeyondMachines API, nothing else.
resource "google_secret_manager_secret" "api_key" {
  secret_id = "${var.name_prefix}-api-key"
  labels    = var.labels

  replication {
    auto {}
  }
  depends_on = [google_project_service.needed]
}

resource "google_secret_manager_secret_version" "api_key" {
  secret      = google_secret_manager_secret.api_key.id
  secret_data = var.collector_api_key
}

resource "google_secret_manager_secret_iam_member" "function_reads_key" {
  secret_id = google_secret_manager_secret.api_key.id
  role      = "roles/secretmanager.secretAccessor"
  member    = "serviceAccount:${google_service_account.function.email}"
}

# Source code: gcp/*.mjs, common/* and a small package.json. No dependencies.
data "archive_file" "collector" {
  type        = "zip"
  output_path = "${path.module}/build/collector.zip"

  source {
    filename = "package.json"
    content = jsonencode({
      name    = "bm-cloud-collector-gcp"
      version = local.version
      private = true
      type    = "module"
      main    = "gcp/index.mjs"
      engines = { node = ">=22" }
    })
  }

  dynamic "source" {
    for_each = local.package_files
    content {
      content  = file("${local.repo_root}/${source.value}")
      filename = source.value
    }
  }
}

resource "google_storage_bucket" "source" {
  name                        = "${var.project_id}-${var.name_prefix}-src"
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"
  force_destroy               = true
  labels                      = var.labels
  depends_on                  = [google_project_service.needed]
}

resource "google_storage_bucket_iam_member" "build_reads_source" {
  bucket = google_storage_bucket.source.name
  role   = "roles/storage.objectViewer"
  member = "serviceAccount:${google_service_account.build.email}"
}

resource "google_storage_bucket_object" "source" {
  name   = "collector-${data.archive_file.collector.output_md5}.zip"
  bucket = google_storage_bucket.source.name
  source = data.archive_file.collector.output_path
}

resource "google_cloudfunctions2_function" "collector" {
  name        = var.name_prefix
  location    = var.region
  description = "BeyondMachines cloud collector"
  labels      = var.labels

  build_config {
    runtime         = "nodejs22"
    entry_point     = "collect"
    service_account = google_service_account.build.id
    source {
      storage_source {
        bucket = google_storage_bucket.source.name
        object = google_storage_bucket_object.source.name
      }
    }
  }

  service_config {
    min_instance_count               = 0
    max_instance_count               = 1
    max_instance_request_concurrency = 1
    available_memory                 = "256M"
    timeout_seconds                  = 300
    service_account_email            = google_service_account.function.email
    ingress_settings                 = "ALLOW_ALL"
    all_traffic_on_latest_revision   = true

    environment_variables = {
      BM_API_URL                = var.api_url
      BM_API_KEY_SECRET         = google_secret_manager_secret.api_key.id
      BM_VERIFY_SERVICE_ACCOUNT = google_service_account.verify.email
      GCP_PROJECT_ID            = var.project_id
      BM_TAGS                   = var.tag_keys
    }
  }

  depends_on = [
    google_project_iam_member.build_logs,
    google_project_iam_member.build_images,
    google_storage_bucket_iam_member.build_reads_source,
    google_secret_manager_secret_iam_member.function_reads_key,
  ]
}

# Only the scheduler account may call the function. No public access.
resource "google_cloud_run_v2_service_iam_member" "scheduler_invokes" {
  project  = var.project_id
  location = var.region
  name     = google_cloudfunctions2_function.collector.name
  role     = "roles/run.invoker"
  member   = "serviceAccount:${google_service_account.scheduler.email}"
}

resource "google_cloud_scheduler_job" "weekly" {
  name             = "${var.name_prefix}-weekly"
  description      = "Runs the BeyondMachines collector"
  region           = var.region
  schedule         = var.schedule
  time_zone        = var.time_zone
  attempt_deadline = "320s"

  # No automatic retry: a retry in the same week would only get 409 or 429.
  retry_config {
    retry_count = 0
  }

  http_target {
    http_method = "POST"
    uri         = google_cloudfunctions2_function.collector.service_config[0].uri
    body        = base64encode("{\"source\":\"schedule\"}")
    headers     = { "Content-Type" = "application/json" }

    oidc_token {
      service_account_email = google_service_account.scheduler.email
      audience              = google_cloudfunctions2_function.collector.service_config[0].uri
    }
  }

  depends_on = [google_cloud_run_v2_service_iam_member.scheduler_invokes]
}
