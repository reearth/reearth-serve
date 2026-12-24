# Only the places. The values never pass through Terraform, whose state would keep them.
locals {
  secrets = setunion([
    "INTERNAL_API_SECRET", "SIGNING_SECRET", "DATABASE_AUTH_TOKEN", "OBJECT_STORE_ACCESS_KEY_ID", "OBJECT_STORE_SECRET_ACCESS_KEY",
  ], var.optional_secrets)
}

resource "google_secret_manager_secret" "main" {
  for_each  = local.secrets
  secret_id = "${var.name}-${each.key}"
  replication {
    auto {}
  }
}

resource "google_secret_manager_secret_iam_member" "server" {
  for_each  = local.secrets
  secret_id = google_secret_manager_secret.main[each.key].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.server.member
}

resource "google_secret_manager_secret_iam_member" "cron" {
  secret_id = google_secret_manager_secret.main["INTERNAL_API_SECRET"].id
  role      = "roles/secretmanager.secretAccessor"
  member    = google_service_account.cron.member
}
