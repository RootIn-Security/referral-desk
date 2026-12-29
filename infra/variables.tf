variable "region" {
  type    = string
  default = "us-east-2"
}

variable "profile" {
  description = "dev, standard or regulated. dev is only for made-up data."
  type        = string
  default     = "dev"
}

variable "image" {
  description = "Container image to run, by digest, so what runs is exactly what was pushed."
  type        = string

  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.image))
    error_message = "image must end with @sha256:... and not a tag."
  }
}

variable "permissions_boundary_arn" {
  description = "Caps what the app's roles can ever do. The bootstrap's permissions_boundary_arn output."
  type        = string
}

variable "domain" {
  description = "Hostname and Route 53 zone, for HTTPS. Required for standard and regulated."
  type        = object({ name = string, zone_id = string })
  default     = null
}

variable "alert_email" {
  type    = string
  default = null
}

variable "overrides" {
  description = "Replaces single values from the profile."
  type        = any
  default     = {}
}
