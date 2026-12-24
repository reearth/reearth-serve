# There is no NAT, so nothing in this network reaches the internet through it.
# The server's own calls to the internet leave from Cloud Run instead.

resource "google_compute_network" "main" {
  name                    = var.name
  auto_create_subnetworks = false
}

resource "google_compute_subnetwork" "main" {
  for_each      = { server = "10.88.0.0/24", jobs = "10.88.1.0/24", database = "10.88.2.0/28" }
  name          = "${var.name}-${each.key}"
  region        = var.region
  network       = google_compute_network.main.id
  ip_cidr_range = each.value
  # The database's machine fetches its image that way. Google's addresses serve
  # strangers' services as well, so jobs do not get it.
  private_ip_google_access = each.key == "database"

  log_config {
    aggregation_interval = "INTERVAL_10_MIN"
    flow_sampling        = 0.5
    metadata             = "INCLUDE_ALL_METADATA"
  }
}

resource "google_compute_firewall" "jobs_to_server" {
  name               = "${var.name}-jobs-to-server"
  network            = google_compute_network.main.id
  direction          = "EGRESS"
  priority           = 1000
  target_tags        = [local.job_tag]
  destination_ranges = ["${google_compute_address.internal.address}/32"]

  allow {
    protocol = "tcp"
    ports    = ["80"]
  }
}

resource "google_compute_firewall" "jobs_to_nothing_else" {
  name               = "${var.name}-jobs-to-nothing-else"
  network            = google_compute_network.main.id
  direction          = "EGRESS"
  priority           = 2000
  target_tags        = [local.job_tag]
  destination_ranges = ["0.0.0.0/0"]

  deny { protocol = "all" }
  log_config { metadata = "INCLUDE_ALL_METADATA" }
}

resource "google_compute_firewall" "server_to_database" {
  name          = "${var.name}-server-to-database"
  network       = google_compute_network.main.id
  direction     = "INGRESS"
  source_ranges = [google_compute_subnetwork.main["server"].ip_cidr_range]
  target_tags   = [local.database_tag]

  allow {
    protocol = "tcp"
    ports    = ["8080"]
  }
}
