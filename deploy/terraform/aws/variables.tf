variable "name" {
  description = "Prefix of the names of all resources."
  type        = string
  default     = "serve"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,18}[a-z0-9]$", var.name))
    error_message = "Use 3 to 20 lowercase letters, digits and hyphens, starting with a letter."
  }
}

variable "bucket_name" {
  description = "Name of the bucket for files, unique across all of AWS. No dots."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$", var.bucket_name))
    error_message = "Use 3 to 63 lowercase letters, digits and hyphens."
  }
}

variable "zones" {
  description = "Two availability zones of the region, such as [\"eu-west-1a\", \"eu-west-1b\"]. The database's disk is in the first."
  type        = list(string)

  validation {
    condition     = length(distinct(var.zones)) == 2 && length(var.zones) == 2
    error_message = "Name two different zones."
  }
}

variable "domain_name" {
  description = "Host name of Serve, such as files.example.com. Point it at the load balancer."
  type        = string

  validation {
    condition     = can(regex("^[a-z0-9-]+(\\.[a-z0-9-]+)+$", var.domain_name))
    error_message = "Use a full host name in lowercase, without a scheme or port."
  }
}

variable "other_hosts" {
  description = "More hosts to serve, such as *.sites.example.net for hosted sites. Every other host gets a 404."
  type        = list(string)
  default     = []

  validation {
    # The load balancer takes five values in a rule, and domain_name is one.
    condition     = length(var.other_hosts) <= 4
    error_message = "other_hosts can name 4 hosts at most. A wildcard counts as one."
  }
}

variable "certificate_arn" {
  description = "Certificate in ACM for domain_name and other_hosts."
  type        = string
}

variable "public" {
  description = "Put the load balancer on the internet. Otherwise only the network of this module reaches it."
  type        = bool
  default     = false
}

variable "allowed_cidrs" {
  description = "IPv4 ranges that may connect to the load balancer. Empty lets nobody in."
  type        = list(string)
  default     = []
}

variable "allowed_upload_origins" {
  description = "Origins of web pages that upload straight to the bucket."
  type        = list(string)
  default     = []
}

variable "server_digest" {
  description = "Digest (sha256:...) of the server image in the repository this module creates. Null starts nothing yet."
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
  description = "Size and number of the servers. CPU in units of 1/1024, memory in MiB."
  type = object({
    count  = optional(number, 1)
    cpu    = optional(number, 1024)
    memory = optional(number, 2048)
  })
  default = {}
}

variable "extractor" {
  description = "Size of an extraction job. CPU in units of 1/1024, memory in MiB."
  type = object({
    cpu    = optional(number, 1024)
    memory = optional(number, 4096)
  })
  default = {}
}

variable "max_running_jobs" {
  description = "How many jobs may run at once."
  type        = number
  default     = 4
}

variable "settings" {
  description = "More settings of the server, such as OIDC_ISSUER_URL and OIDC_AUDIENCE. Not for secrets: they are readable in the task definition."
  type        = map(string)
  default     = {}

  validation {
    condition = length(setintersection(keys(var.settings), [
      "COMPAT_NOTICE_KEY", "COMPAT_SECRET_KEYS", "COMPAT_UPSTREAMS", "DATABASE_AUTH_TOKEN", "DELIVERY_TOKEN_KEYS", "EVENT_ERASURE_SECRET",
      "INTERNAL_API_SECRET", "SIGNING_SECRET", "WEBHOOK_SECRET_KEYS",
    ])) == 0
    error_message = "Put secrets in Secrets Manager. Name the ones that this module does not ask for in optional_secrets."
  }

  validation {
    condition     = length(setintersection(keys(var.settings), ["OBJECT_STORE_ACCESS_KEY_ID", "OBJECT_STORE_SECRET_ACCESS_KEY"])) == 0
    error_message = "Remove the keys of the object store. The server uses the role of its task."
  }
}

variable "optional_secrets" {
  description = "Names of more secret settings, such as DELIVERY_TOKEN_KEYS. Each gets a place in Secrets Manager."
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
  description = "The database machine. public_key is the public half of the key that signs DATABASE_AUTH_TOKEN."
  type = object({
    public_key    = optional(string)
    instance_type = optional(string, "t4g.small")
    disk_gb       = optional(number, 20)
    image         = optional(string, "ghcr.io/tursodatabase/libsql-server@sha256:f8ca0134cdded747793888e48591aece07647d9d598d3ac229aabfa93159ca88")
  })
  default = {}

  validation {
    condition     = var.database.public_key == null || can(regex("^[A-Za-z0-9_-]{43}$", var.database.public_key))
    error_message = "public_key is an Ed25519 key in base64url, 43 characters long."
  }

  validation {
    condition     = can(regex("@sha256:[0-9a-f]{64}$", var.database.image))
    error_message = "Name the image by its digest."
  }
}

variable "cidr" {
  description = "IPv4 range of the network, a /16 to /20."
  type        = string
  default     = "10.88.0.0/16"
}

variable "log_retention_days" {
  type    = number
  default = 365
}

variable "access_log_bucket" {
  description = "Bucket that receives the access logs of the load balancer. It needs a policy that lets the load balancer write."
  type        = string
  default     = null
}
