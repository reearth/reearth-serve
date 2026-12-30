locals {
  job_tag      = "${var.name}-job"
  database_tag = "${var.name}-database"
  jobs_enabled = length(var.job_digests) > 0

  # Cloud Run gives a service this name before it exists.
  service_url = "https://${var.name}-${data.google_project.current.number}.${var.region}.run.app"
  # Plain HTTP inside the network, as between the server and its database.
  callback_host = "${var.name}.private"
  callback_url  = "http://${local.callback_host}"

  # Later maps win, so var.settings cannot replace what this module decides.
  server_settings = merge(
    var.settings,
    {
      BASE_URL                = coalesce(var.base_url, local.service_url)
      CONTAINER_CALLBACK_URL  = local.callback_url
      TRUSTED_PROXY_HOPS      = tostring(var.trusted_proxy_hops)
      HTTP2                   = "true"
      CLEANUP_SCHEDULED       = "true"
      OBJECT_STORE_ENDPOINT   = "https://storage.googleapis.com"
      OBJECT_STORE_REGION     = "auto"
      OBJECT_STORE_BUCKET     = google_storage_bucket.files.name
      OBJECT_STORE_PATH_STYLE = "true"
      DATABASE_URL            = var.database_url != null ? var.database_url : local.own_database_url
    },
    var.database_url == null ? { DATABASE_ALLOW_HTTP = "true" } : {},
    local.jobs_enabled ? {
      CONTAINER_LAUNCHER            = "cloud-run"
      CONTAINER_EXTRACTOR_MEMORY_MB = tostring(var.extractor.memory)
      CONTAINER_MAX_RUNNING         = tostring(var.max_running_jobs)
      CLOUD_RUN_EXTRACTOR_JOB       = google_cloud_run_v2_job.job["extractor"].id
    } : {},
    contains(keys(var.job_digests), "thumbnail") ? {
      CLOUD_RUN_THUMBNAIL_JOB = google_cloud_run_v2_job.job["thumbnail"].id
    } : {},
  )

  # Cloud Run gives a service one port, so each side is a service of its own. The
  # public one refuses what containers and the cron call, whatever host a request
  # names, and no load balancer of the operator leads to the internal one.
  servers = var.server_digest == null ? {} : {
    public = {
      name = var.name
      ingress = {
        internal        = "INGRESS_TRAFFIC_INTERNAL_ONLY"
        "load-balancer" = "INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER"
        all             = "INGRESS_TRAFFIC_ALL"
      }[var.ingress]
      min = var.server.min
    }
    internal = { name = "${var.name}-internal", ingress = "INGRESS_TRAFFIC_INTERNAL_ONLY", min = 0 }
  }

  server_image = "${local.images}/server@${coalesce(var.server_digest, "none")}"
}

resource "google_service_account" "server" {
  account_id   = "${var.name}-server"
  display_name = "Server of ${var.name}"
}

resource "google_cloud_run_v2_service" "server" {
  for_each = local.servers
  name     = each.value.name
  location = var.region
  ingress  = each.value.ingress
  # Serve checks who is asking. Clients and jobs send its tokens in the header
  # that Cloud Run's own check would read.
  invoker_iam_disabled = true
  # It holds no data. Protected, a first start that failed could not be repaired.
  deletion_protection = false

  template {
    service_account       = google_service_account.server.email
    execution_environment = "EXECUTION_ENVIRONMENT_GEN2"
    timeout               = "3600s"

    scaling {
      min_instance_count = each.value.min
      max_instance_count = var.server.max
    }

    # Only the database is in the network.
    vpc_access {
      egress = "PRIVATE_RANGES_ONLY"
      network_interfaces {
        network    = google_compute_network.main.id
        subnetwork = google_compute_subnetwork.main["server"].id
      }
    }

    containers {
      image   = local.server_image
      command = ["node"]
      args    = ["bin/gcp-start.mjs"]

      ports {
        name           = "h2c"
        container_port = 8788
      }

      resources {
        limits = { cpu = tostring(var.server.cpu), memory = "${var.server.memory}Mi" }
        # All work happens within a request, so only those are billed
        # (`runsBetweenRequests` in runtime/gcp/platform.ts).
        cpu_idle = true
      }

      # The longest that Cloud Run allows, for a database that is new as well.
      startup_probe {
        tcp_socket { port = 8788 }
        period_seconds    = 2
        failure_threshold = 120
      }

      dynamic "env" {
        for_each = merge(local.server_settings, { SERVE_SIDE = each.key })
        content {
          name  = env.key
          value = env.value
        }
      }

      dynamic "env" {
        for_each = local.secrets
        content {
          name = env.value
          value_source {
            secret_key_ref {
              secret  = google_secret_manager_secret.main[env.value].secret_id
              version = "latest"
            }
          }
        }
      }
    }
  }

  depends_on = [google_secret_manager_secret_iam_member.server]
}
