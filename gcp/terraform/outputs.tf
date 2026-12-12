output "function_name" {
  description = "The collector function."
  value       = google_cloudfunctions2_function.collector.name
}

output "function_uri" {
  description = "HTTPS address of the function. Calls need an OIDC token."
  value       = google_cloudfunctions2_function.collector.service_config[0].uri
}

output "scheduler_job" {
  description = "Run it now with: gcloud scheduler jobs run <this> --location <region>"
  value       = google_cloud_scheduler_job.weekly.name
}

output "function_service_account" {
  description = "Service account the function runs as."
  value       = google_service_account.function.email
}

output "verify_service_account" {
  description = "Read-only account whose 15-minute token is sent to BeyondMachines."
  value       = google_service_account.verify.email
}

output "api_key_secret" {
  description = "Secret Manager secret holding the collector key."
  value       = google_secret_manager_secret.api_key.id
}
