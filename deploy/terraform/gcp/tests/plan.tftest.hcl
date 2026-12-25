# Plans against a mock, so it needs no project: terraform test, with Terraform 1.11 or later

mock_provider "google" {
  mock_data "google_client_config" { defaults = { project = "example" } }
  mock_data "google_project" { defaults = { number = "123456789012" } }
  mock_data "google_compute_zones" { defaults = { names = ["europe-west1-b", "europe-west1-c"] } }
}

override_resource {
  target          = google_compute_address.internal
  values          = { address = "10.88.0.5" }
  override_during = plan
}

variables {
  region      = "europe-west1"
  bucket_name = "example-files"
  database    = { public_key = "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo", digest = "sha256:3333333333333333333333333333333333333333333333333333333333333333" }
}

run "nothing_runs_before_there_is_an_image" {
  command = plan
  variables { database = {} }

  assert {
    condition     = length(google_cloud_run_v2_service.server) == 0 && length(google_compute_instance.database) == 0 && length(google_cloud_scheduler_job.cron) == 0
    error_message = "Nothing runs before the digests are set."
  }
}

run "nothing_is_reachable_by_default" {
  command = plan
  variables { server_digest = "sha256:0000000000000000000000000000000000000000000000000000000000000000" }

  assert {
    condition     = alltrue([for server in google_cloud_run_v2_service.server : server.ingress == "INGRESS_TRAFFIC_INTERNAL_ONLY"])
    error_message = "The services must be internal."
  }

  assert {
    condition     = google_storage_bucket.files.public_access_prevention == "enforced"
    error_message = "The bucket must be private."
  }

  assert {
    condition     = length(google_compute_instance.database[0].network_interface[0].access_config) == 0
    error_message = "The database must have no public address."
  }
}

run "jobs_reach_only_the_server" {
  command = plan

  variables {
    server_digest = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
    job_digests = {
      extractor = "sha256:1111111111111111111111111111111111111111111111111111111111111111"
      thumbnail = "sha256:2222222222222222222222222222222222222222222222222222222222222222"
    }
    settings = { CONTAINER_CALLBACK_URL = "https://elsewhere.example" }
  }

  assert {
    condition = alltrue([for job in google_cloud_run_v2_job.job :
      job.template[0].template[0].vpc_access[0].egress == "ALL_TRAFFIC" &&
      job.template[0].template[0].vpc_access[0].network_interfaces[0].tags == tolist([local.job_tag])
    ])
    error_message = "All traffic of a job must pass the firewall rules for jobs."
  }

  assert {
    condition     = google_compute_firewall.jobs_to_server.priority < google_compute_firewall.jobs_to_nothing_else.priority && google_compute_firewall.jobs_to_nothing_else.destination_ranges == toset(["0.0.0.0/0"])
    error_message = "Everything but the server's address must be refused."
  }

  assert {
    condition     = google_compute_firewall.jobs_to_server.destination_ranges == toset(["10.88.0.5/32"]) && !google_compute_subnetwork.main["jobs"].private_ip_google_access
    error_message = "Jobs must reach one address, and not those of Google's services."
  }

  assert {
    condition     = local.server_settings.CONTAINER_CALLBACK_URL == "http://serve.private"
    error_message = "settings must not replace what the module decides."
  }

  assert {
    condition     = one(google_compute_region_url_map.internal[0].host_rule).hosts == toset(["serve.private"]) && google_dns_record_set.internal.rrdatas == tolist(["10.88.0.5"])
    error_message = "The load balancer must know the host that jobs and the cron use."
  }
}

run "a_public_service_does_not_answer_containers" {
  command = plan

  variables {
    server_digest = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
    ingress       = "all"
    settings      = { SERVE_SIDE = "both" }
  }

  assert {
    condition = { for side, server in google_cloud_run_v2_service.server : side => [
      server.ingress, one([for env in server.template[0].containers[0].env : env.value if env.name == "SERVE_SIDE"]),
      ] } == {
      public   = ["INGRESS_TRAFFIC_ALL", "public"]
      internal = ["INGRESS_TRAFFIC_INTERNAL_ONLY", "internal"]
    }
    error_message = "Only the public side may be open, and each service must know its side."
  }

  assert {
    condition     = google_compute_region_network_endpoint_group.server[0].cloud_run[0].service == "serve-internal"
    error_message = "Jobs and the cron must reach the internal side."
  }
}

run "secrets_are_refused_as_settings" {
  command = plan
  variables { settings = { COMPAT_UPSTREAMS = "x" } }
  expect_failures = [var.settings]
}

run "more_proxies_are_trusted_behind_a_load_balancer" {
  command = plan
  variables {
    server_digest      = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
    ingress            = "load-balancer"
    base_url           = "https://files.example.com"
    trusted_proxy_hops = 2
  }

  assert {
    condition     = local.server_settings.TRUSTED_PROXY_HOPS == "2"
    error_message = "The server must know how many proxies are in front of it."
  }
}

run "more_proxies_are_refused_while_the_service_is_open" {
  command = plan
  variables {
    ingress            = "all"
    base_url           = "https://files.example.com"
    trusted_proxy_hops = 2
  }
  expect_failures = [var.trusted_proxy_hops]
}

run "a_service_without_a_proxy_is_refused" {
  command = plan
  variables { trusted_proxy_hops = 0 }
  expect_failures = [var.trusted_proxy_hops]
}
