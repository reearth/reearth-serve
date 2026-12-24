# sqld keeps its database in files, which network file systems do not lock
# safely. It gets a machine with a disk, and only the server can connect.

locals {
  own_database     = var.database_url == null
  own_database_url = local.own_database ? "http://${google_compute_address.database[0].address}:8080" : ""
  # The machine waits for the image, as the services do.
  run_database = local.own_database && var.database.digest != null
}

data "google_compute_zones" "available" {
  region = var.region
}

resource "google_service_account" "database" {
  account_id   = "${var.name}-database"
  display_name = "Database machine of ${var.name}"
}

resource "google_artifact_registry_repository_iam_member" "database" {
  repository = google_artifact_registry_repository.images.name
  location   = var.region
  role       = "roles/artifactregistry.reader"
  member     = google_service_account.database.member
}

resource "google_project_iam_member" "database_logs" {
  project = local.project
  role    = "roles/logging.logWriter"
  member  = google_service_account.database.member
}

resource "google_compute_address" "database" {
  count        = local.own_database ? 1 : 0
  name         = "${var.name}-database"
  region       = var.region
  address_type = "INTERNAL"
  subnetwork   = google_compute_subnetwork.main["database"].id
}

resource "google_compute_disk" "database" {
  count = local.own_database ? 1 : 0
  name  = "${var.name}-database"
  zone  = data.google_compute_zones.available.names[0]
  type  = "pd-balanced"
  size  = var.database.disk_gb

  lifecycle {
    prevent_destroy = true
  }
}

resource "google_compute_resource_policy" "snapshots" {
  count  = local.own_database ? 1 : 0
  name   = "${var.name}-database"
  region = var.region

  snapshot_schedule_policy {
    schedule {
      hourly_schedule {
        hours_in_cycle = 6
        start_time     = "00:00"
      }
    }
    retention_policy {
      max_retention_days    = 7
      on_source_disk_delete = "KEEP_AUTO_SNAPSHOTS"
    }
  }
}

resource "google_compute_disk_resource_policy_attachment" "snapshots" {
  count = local.own_database ? 1 : 0
  name  = google_compute_resource_policy.snapshots[0].name
  disk  = google_compute_disk.database[0].name
  zone  = google_compute_disk.database[0].zone
}

data "google_compute_image" "container_os" {
  count   = local.run_database ? 1 : 0
  family  = "cos-stable"
  project = "cos-cloud"
}

resource "terraform_data" "database_setup" {
  count = local.run_database ? 1 : 0
  input = templatefile("${path.module}/database.yaml.tftpl", {
    registry   = "${var.region}-docker.pkg.dev"
    image      = "${local.images}/sqld@${var.database.digest}"
    public_key = coalesce(var.database.public_key, "missing")
  })
}

resource "google_compute_instance" "database" {
  count                     = local.run_database ? 1 : 0
  name                      = "${var.name}-database"
  zone                      = google_compute_disk.database[0].zone
  machine_type              = var.database.machine_type
  tags                      = [local.database_tag]
  allow_stopping_for_update = true

  boot_disk {
    initialize_params {
      image = data.google_compute_image.container_os[0].self_link
    }
  }

  attached_disk {
    source      = google_compute_disk.database[0].id
    device_name = "database"
  }

  # Without an access_config it has no address on the internet.
  network_interface {
    subnetwork = google_compute_subnetwork.main["database"].id
    network_ip = google_compute_address.database[0].address
  }

  shielded_instance_config {
    enable_secure_boot          = true
    enable_vtpm                 = true
    enable_integrity_monitoring = true
  }

  service_account {
    email  = google_service_account.database.email
    scopes = ["cloud-platform"]
  }

  metadata = {
    block-project-ssh-keys = "true"
    enable-oslogin         = "TRUE"
    google-logging-enabled = "true"
    user-data              = terraform_data.database_setup[0].output
  }

  lifecycle {
    # A newer image of the system replaces the machine only when asked to.
    ignore_changes = [boot_disk[0].initialize_params[0].image]
    # The machine reads its setup only when it is new. The data is on another disk.
    replace_triggered_by = [terraform_data.database_setup]

    precondition {
      condition     = var.database.public_key != null
      error_message = "Set database.public_key, or database_url for a database that exists already."
    }
  }

  depends_on = [google_artifact_registry_repository_iam_member.database]
}
