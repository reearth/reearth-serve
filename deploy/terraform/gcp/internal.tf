# The one address that jobs can reach. The service's own name leads through
# addresses that serve every Cloud Run service, a stranger's included.

resource "google_compute_address" "internal" {
  name         = "${var.name}-internal"
  region       = var.region
  address_type = "INTERNAL"
  purpose      = "SHARED_LOADBALANCER_VIP"
  subnetwork   = google_compute_subnetwork.main["server"].id
}

# By name, because the load balancer may not take an address for a host.
resource "google_dns_managed_zone" "internal" {
  name       = "${var.name}-internal"
  dns_name   = "${local.callback_host}."
  visibility = "private"
  private_visibility_config {
    networks { network_url = google_compute_network.main.id }
  }
}

resource "google_dns_record_set" "internal" {
  managed_zone = google_dns_managed_zone.internal.name
  name         = google_dns_managed_zone.internal.dns_name
  type         = "A"
  ttl          = 300
  rrdatas      = [google_compute_address.internal.address]
}

# Load balancers of this kind connect from a subnet of their own.
resource "google_compute_subnetwork" "proxies" {
  name          = "${var.name}-proxies"
  region        = var.region
  network       = google_compute_network.main.id
  ip_cidr_range = "10.88.3.0/24"
  purpose       = "REGIONAL_MANAGED_PROXY"
  role          = "ACTIVE"
}

resource "google_compute_region_network_endpoint_group" "server" {
  count                 = var.server_digest == null ? 0 : 1
  name                  = "${var.name}-server"
  region                = var.region
  network_endpoint_type = "SERVERLESS"
  cloud_run { service = google_cloud_run_v2_service.server[0].name }
}

resource "google_compute_region_backend_service" "internal" {
  count                 = var.server_digest == null ? 0 : 1
  name                  = "${var.name}-internal"
  region                = var.region
  load_balancing_scheme = "INTERNAL_MANAGED"
  protocol              = "HTTPS"
  backend {
    group           = google_compute_region_network_endpoint_group.server[0].id
    balancing_mode  = "UTILIZATION"
    capacity_scaler = 1
  }
}

# Serve answers only internal paths on this host. A job that names another host
# gets no further than here.
resource "google_compute_region_url_map" "internal" {
  count  = var.server_digest == null ? 0 : 1
  name   = "${var.name}-internal"
  region = var.region

  default_url_redirect {
    https_redirect = true
    strip_query    = true
  }

  host_rule {
    hosts        = [local.callback_host]
    path_matcher = "server"
  }

  path_matcher {
    name            = "server"
    default_service = google_compute_region_backend_service.internal[0].id
  }
}

resource "google_compute_region_target_http_proxy" "internal" {
  count   = var.server_digest == null ? 0 : 1
  name    = "${var.name}-internal"
  region  = var.region
  url_map = google_compute_region_url_map.internal[0].id
}

resource "google_compute_forwarding_rule" "internal" {
  count                 = var.server_digest == null ? 0 : 1
  name                  = "${var.name}-internal"
  region                = var.region
  load_balancing_scheme = "INTERNAL_MANAGED"
  network               = google_compute_network.main.id
  subnetwork            = google_compute_subnetwork.main["server"].id
  ip_address            = google_compute_address.internal.id
  ip_protocol           = "TCP"
  port_range            = "80"
  target                = google_compute_region_target_http_proxy.internal[0].id
  depends_on            = [google_compute_subnetwork.proxies]
}
