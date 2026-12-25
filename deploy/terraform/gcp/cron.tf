# Cloud Scheduler starts a job that calls Serve, and does not call Serve
# itself: its request would need the secret, and Terraform's state would keep it.

resource "google_service_account" "cron" {
  account_id   = "${var.name}-cron"
  display_name = "Cron of ${var.name}"
}

resource "google_service_account" "scheduler" {
  account_id   = "${var.name}-scheduler"
  display_name = "Starts the cron of ${var.name}"
}

resource "google_cloud_run_v2_job" "cron" {
  count    = var.server_digest == null ? 0 : 1
  name     = "${var.name}-cron"
  location = var.region

  template {
    template {
      service_account = google_service_account.cron.email
      # A tick that hashes large files takes minutes, and stops when its caller does.
      timeout     = "1800s"
      max_retries = 0

      vpc_access {
        egress = "ALL_TRAFFIC"
        network_interfaces {
          network    = google_compute_network.main.id
          subnetwork = google_compute_subnetwork.main["jobs"].id
          tags       = [local.job_tag]
        }
      }

      containers {
        image   = local.server_image
        command = ["node"]
        args    = ["bin/tick.mjs"]

        env {
          name  = "CONTAINER_CALLBACK_URL"
          value = local.callback_url
        }

        env {
          name = "INTERNAL_API_SECRET"
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.main["INTERNAL_API_SECRET"].secret_id
              version = "latest"
            }
          }
        }
      }
    }
  }

  depends_on = [google_secret_manager_secret_iam_member.cron]
}

resource "google_cloud_run_v2_job_iam_member" "scheduler" {
  count    = var.server_digest == null ? 0 : 1
  name     = google_cloud_run_v2_job.cron[0].name
  location = var.region
  role     = "roles/run.invoker"
  member   = google_service_account.scheduler.member
}

resource "google_cloud_scheduler_job" "cron" {
  count            = var.server_digest == null ? 0 : 1
  name             = "${var.name}-cron"
  region           = var.region
  schedule         = var.cron_schedule
  attempt_deadline = "30s"

  http_target {
    http_method = "POST"
    uri         = "https://run.googleapis.com/v2/${google_cloud_run_v2_job.cron[0].id}:run"
    oauth_token { service_account_email = google_service_account.scheduler.email }
  }

  depends_on = [google_cloud_run_v2_job_iam_member.scheduler]
}
