variable "project_id" {
  description = "The Google Cloud project to list and to deploy the collector in."
  type        = string
}

variable "region" {
  description = "Region for the function, the scheduler job and the source bucket."
  type        = string
  default     = "europe-west3"
}

variable "collector_api_key" {
  description = "Collector key from the BeyondMachines platform (bm_live_...). Stored in Secret Manager. It also ends up in Terraform state, so keep the state private."
  type        = string
  sensitive   = true

  validation {
    condition     = length(var.collector_api_key) >= 10 && !can(regex("\\s", var.collector_api_key))
    error_message = "The collector key looks wrong. Paste it exactly as the platform showed it."
  }
}

variable "api_url" {
  description = "BeyondMachines API base URL."
  type        = string
  default     = "https://beyondmachines.net/api/v1"
}

variable "schedule" {
  description = "Cloud Scheduler cron expression. Weekly is enough: the platform scans at most once per 7 days."
  type        = string
  default     = "0 6 * * 6"
}

variable "time_zone" {
  description = "Time zone of the schedule."
  type        = string
  default     = "Etc/UTC"
}

variable "tag_keys" {
  description = "Label keys sent with each resource: \"name\" by default, \"*\" for all (max 20), \"none\" for no labels."
  type        = string
  default     = "name"
}

variable "name_prefix" {
  description = "Prefix for the function, service accounts, secret and bucket. Lower case, 5 to 22 characters."
  type        = string
  default     = "bm-cloud-collector"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{4,21}$", var.name_prefix))
    error_message = "Use lower-case letters, digits and hyphens, 5 to 22 characters, starting with a letter."
  }
}

variable "labels" {
  description = "Labels added to the resources this module creates."
  type        = map(string)
  default     = {}
}
