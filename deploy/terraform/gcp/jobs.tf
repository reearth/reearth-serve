# A job reads untrusted files. Its account has no role, its network reaches
# only the server, and the server gives it a grant for its files.

resource "google_service_account" "job" {
  account_id   = "${var.name}-job"
  display_name = "Jobs of ${var.name}, without any role"
}

locals {
  job_sizes = {
    extractor = merge(var.extractor, { timeout = "86400s" })
    # libvips decodes the whole image.
    thumbnail = { cpu = 1, memory = 4096, timeout = "600s" }
  }
}

resource "google_cloud_run_v2_job" "job" {
  for_each = var.job_digests
  name     = "${var.name}-${each.key}"
  location = var.region

  template {
    task_count  = 1
    parallelism = 1

    template {
      service_account       = google_service_account.job.email
      execution_environment = "EXECUTION_ENVIRONMENT_GEN2"
      timeout               = local.job_sizes[each.key].timeout
      # The server decides about another try.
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
        image = "${local.images}/${each.key}@${each.value}"
        resources {
          limits = { cpu = tostring(local.job_sizes[each.key].cpu), memory = "${local.job_sizes[each.key].memory}Mi" }
        }
      }
    }
  }
}

resource "google_project_iam_custom_role" "launcher" {
  role_id     = "${replace(var.name, "-", "_")}_launcher"
  title       = "Launcher of ${var.name}"
  description = "Starts, reads and cancels executions of the jobs it is granted on"
  permissions = [
    "run.executions.cancel",
    "run.executions.get",
    "run.executions.list",
    "run.jobs.run",
    "run.jobs.runWithOverrides",
  ]
}

resource "google_cloud_run_v2_job_iam_member" "launcher" {
  for_each = google_cloud_run_v2_job.job
  name     = each.value.name
  location = var.region
  role     = google_project_iam_custom_role.launcher.id
  member   = google_service_account.server.member
}
