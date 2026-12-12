variable "collector_api_key" {
  description = "Collector key from the BeyondMachines platform (bm_live_...). Stored in SSM Parameter Store as a SecureString. It also ends up in Terraform state, so keep the state private."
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
  description = "EventBridge schedule expression. Weekly is enough: the platform scans at most once per 7 days."
  type        = string
  default     = "cron(0 6 ? * SAT *)"
}

variable "regions" {
  description = "Regions to list. Empty means all regions enabled in the account."
  type        = list(string)
  default     = []
}

variable "tag_keys" {
  description = "Tag keys sent with each resource: \"Name\" by default, \"*\" for all (max 20), \"none\" for no tags."
  type        = string
  default     = "Name"
}

variable "name_prefix" {
  description = "Prefix for the function, roles, parameter and log group."
  type        = string
  default     = "bm-cloud-collector"

  validation {
    condition     = can(regex("^[a-zA-Z0-9-]{1,40}$", var.name_prefix))
    error_message = "Use letters, digits and hyphens only, at most 40 characters."
  }
}

variable "log_retention_days" {
  description = "How long CloudWatch keeps the collector logs."
  type        = number
  default     = 30
}

variable "tags" {
  description = "Tags added to every resource this module creates."
  type        = map(string)
  default     = {}
}
