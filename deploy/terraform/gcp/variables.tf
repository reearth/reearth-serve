variable "name" {
  description = "Prefix of the names of all resources."
  type        = string
  default     = "serve"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,13}[a-z0-9]$", var.name))
    error_message = "Use 3 to 15 lowercase letters, digits and hyphens, starting with a letter."
  }
}

variable "region" {
  description = "Region of all resources, such as asia-northeast1."
  type        = string
}

variable "bucket_name" {
  description = "Name of the bucket for files, unique across all of Google Cloud. No dots."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", var.bucket_name))
    error_message = "Use 3 to 63 lowercase letters, digits and hyphens."
  }
}

variable "base_url" {
  description = "Public URL of Serve behind your own load balancer. Null uses the run.app URL of the service."
  type        = string
  default     = null

  validation {
    condition     = var.base_url == null || can(regex("^https://[a-z0-9.-]+$", var.base_url))
    error_message = "Use https:// and a host name, without a path."
  }
}

variable "ingress" {
  description = "Who can connect: internal (this network and project), load-balancer (also an application load balancer of yours), or all."
  type        = string
  default     = "internal"

  validation {
    condition     = contains(["internal", "load-balancer", "all"], var.ingress)
    error_message = "Use internal, load-balancer or all."
  }
}

variable "trusted_proxy_hops" {
  description = "Entries that Google's proxies append to X-Forwarded-For: 1 without a load balancer of yours. Too high lets clients forge their address."
  type        = number
  default     = 1

  validation {
    condition     = var.trusted_proxy_hops <= 1 || var.base_url != null
    error_message = "Without base_url nothing of yours is in front of the service, so only 1 is right."
  }

  validation {
    condition     = var.trusted_proxy_hops <= 1 || var.ingress != "all"
    error_message = "With ingress = \"all\", clients on the internet also reach the service past your load balancer, so only 1 is right. Use ingress = \"load-balancer\"."
  }

  validation {
    condition     = contains(range(1, 10), var.trusted_proxy_hops)
    error_message = "Use a whole number from 1 to 9. Google's own proxy is always there."
  }
}

variable "allowed_upload_origins" {
  description = "Origins of web pages that upload straight to the bucket."
  type        = list(string)
  default     = []
}

variable "server_digest" {
  description = "Digest (sha256:...) of the image named server in the repository this module creates. Null starts nothing yet."
  type        = string
  default     = null

  validation {
    condition     = var.server_digest == null || can(regex("^sha256:[0-9a-f]{64}$", var.server_digest))
    error_message = "Use a digest, which always names the same image, and not a tag."
  }
}

variable "job_digests" {
  description = "Digests of the images that run jobs, by job: extractor and thumbnail. A job without one is not available."
  type        = map(string)
  default     = {}

  validation {
    condition     = alltrue([for job in keys(var.job_digests) : contains(["extractor", "thumbnail"], job)])
    error_message = "The jobs are extractor and thumbnail."
  }

  validation {
    condition     = length(var.job_digests) == 0 || contains(keys(var.job_digests), "extractor")
    error_message = "The thumbnail job needs the extractor job as well."
  }

  validation {
    condition     = alltrue([for digest in values(var.job_digests) : can(regex("^sha256:[0-9a-f]{64}$", digest))])
    error_message = "Use digests, which always name the same image, and not tags."
  }
}

variable "server" {
  description = "Size and number of the servers. Memory in MiB."
  type = object({
    min    = optional(number, 0)
    max    = optional(number, 4)
    cpu    = optional(number, 1)
    memory = optional(number, 2048)
  })
  default = {}
}

variable "extractor" {
  description = "Size of an extraction job. Memory in MiB."
  type = object({
    cpu    = optional(number, 1)
    memory = optional(number, 4096)
  })
  default = {}
}

variable "max_running_jobs" {
  description = "How many jobs may run at once."
  type        = number
  default     = 4
}

variable "cron_schedule" {
  description = "How often queued work is looked at. Each time runs a container for a few seconds, billed as a minute."
  type        = string
  default     = "* * * * *"
}

variable "settings" {
  description = "More settings of the server, such as OIDC_ISSUER_URL and OIDC_AUDIENCE. Not for secrets: they are readable in the service."
  type        = map(string)
  default     = {}

  validation {
    condition = length(setintersection(keys(var.settings), [
      "COMPAT_NOTICE_KEY", "COMPAT_SECRET_KEYS", "COMPAT_UPSTREAMS", "DATABASE_AUTH_TOKEN", "DELIVERY_TOKEN_KEYS", "EVENT_ERASURE_SECRET",
      "INTERNAL_API_SECRET", "OBJECT_STORE_ACCESS_KEY_ID", "OBJECT_STORE_SECRET_ACCESS_KEY", "SIGNING_SECRET", "WEBHOOK_SECRET_KEYS",
    ])) == 0
    error_message = "Put secrets in Secret Manager. Name the ones that this module does not ask for in optional_secrets."
  }
}

variable "optional_secrets" {
  description = "Names of more secret settings, such as DELIVERY_TOKEN_KEYS. Each gets a place in Secret Manager."
  type        = set(string)
  default     = []
}

variable "database_url" {
  description = "https:// URL of a libSQL database that exists already. Null creates one on a machine of its own."
  type        = string
  default     = null

  validation {
    condition     = var.database_url == null || startswith(coalesce(var.database_url, "-"), "https://")
    error_message = "Use an https:// URL."
  }
}

variable "database" {
  description = "The database machine. public_key is the public half of the key that signs DATABASE_AUTH_TOKEN. digest is that of the image named sqld in the repository."
  type = object({
    public_key   = optional(string)
    digest       = optional(string)
    machine_type = optional(string, "e2-small")
    disk_gb      = optional(number, 20)
  })
  default = {}

  validation {
    condition     = var.database.public_key == null || can(regex("^[A-Za-z0-9_-]{43}$", var.database.public_key))
    error_message = "public_key is an Ed25519 key in base64url, 43 characters long."
  }

  validation {
    condition     = var.database.digest == null || can(regex("^sha256:[0-9a-f]{64}$", var.database.digest))
    error_message = "Use a digest, which always names the same image, and not a tag."
  }
}
