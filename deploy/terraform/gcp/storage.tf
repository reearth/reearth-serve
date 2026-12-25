resource "google_storage_bucket" "files" {
  name                        = var.bucket_name
  location                    = var.region
  uniform_bucket_level_access = true
  public_access_prevention    = "enforced"

  # Keeps a deleted or replaced file for 30 days, against mistakes.
  soft_delete_policy { retention_duration_seconds = 30 * 24 * 60 * 60 }

  lifecycle_rule {
    condition { age = 2 }
    action { type = "AbortIncompleteMultipartUpload" }
  }

  dynamic "cors" {
    for_each = length(var.allowed_upload_origins) > 0 ? [1] : []
    content {
      origin          = var.allowed_upload_origins
      method          = ["PUT"]
      response_header = ["*"]
      max_age_seconds = 3600
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}

# Cloud Storage takes S3 requests only with an HMAC key. It belongs to an
# account that can do nothing else. You create the key, so that Terraform's
# state does not hold it.
resource "google_service_account" "files" {
  account_id   = "${var.name}-files"
  display_name = "Files of ${var.name}"
}

resource "google_storage_bucket_iam_member" "files" {
  bucket = google_storage_bucket.files.name
  role   = "roles/storage.objectUser"
  member = google_service_account.files.member
}

resource "google_artifact_registry_repository" "images" {
  repository_id = var.name
  location      = var.region
  format        = "DOCKER"
  docker_config { immutable_tags = true }
}

locals {
  images = "${var.region}-docker.pkg.dev/${local.project}/${google_artifact_registry_repository.images.repository_id}"
}
