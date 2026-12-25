# Plans against a mock, so it needs no account: terraform test

mock_provider "aws" {
  mock_data "aws_caller_identity" { defaults = { account_id = "123456789012" } }
  mock_data "aws_partition" { defaults = { partition = "aws" } }
  mock_data "aws_region" { defaults = { region = "eu-west-1" } }
  mock_data "aws_iam_policy_document" { defaults = { json = "{}" } }
}

variables {
  bucket_name     = "example-files"
  domain_name     = "files.example.com"
  certificate_arn = "arn:aws:acm:eu-west-1:123456789012:certificate/00000000-0000-0000-0000-000000000000"
  zones           = ["eu-west-1a", "eu-west-1b"]
  database        = { public_key = "11qYAYKxCrfVS_7TyWQHOg7hcvPapiMlrwIaaPcHURo" }
}

run "nothing_is_reachable_by_default" {
  command = plan

  assert {
    condition     = aws_lb.main.internal
    error_message = "The load balancer must be internal."
  }

  assert {
    condition     = length(aws_vpc_security_group_ingress_rule.clients) == 0
    error_message = "Nobody may connect before allowed_cidrs is set."
  }

  assert {
    condition     = alltrue([for name, rule in aws_vpc_security_group_ingress_rule.inside : rule.cidr_ipv4 == null])
    error_message = "Rules inside the network must name groups, not addresses."
  }

  assert {
    condition     = !aws_instance.database[0].associate_public_ip_address
    error_message = "The database must have no public address."
  }

  assert {
    condition     = length(aws_ecs_service.server) == 0
    error_message = "Nothing runs before server_digest is set."
  }
}

run "jobs_get_nothing" {
  command = plan

  variables {
    server_digest = "sha256:0000000000000000000000000000000000000000000000000000000000000000"
    job_digests = {
      extractor = "sha256:1111111111111111111111111111111111111111111111111111111111111111"
      thumbnail = "sha256:2222222222222222222222222222222222222222222222222222222222222222"
    }
    settings = { CONTAINER_CALLBACK_URL = "https://elsewhere.example", OIDC_ISSUER_URL = "https://issuer.example" }
  }

  assert {
    condition     = alltrue([for job in aws_ecs_task_definition.job : job.task_role_arn == null])
    error_message = "A job must have no role."
  }

  assert {
    condition     = length(aws_route_table.jobs.route) == 0
    error_message = "The subnets of the jobs must have no route out."
  }

  assert {
    condition     = toset([for name, rule in local.connections : rule.to if rule.from == "jobs"]) == toset(["server", "endpoints"])
    error_message = "Jobs reach only the server and the services that start them."
  }

  assert {
    condition     = local.connections["jobs-server"].port != local.connections["load_balancer-server"].port
    error_message = "Jobs must not reach the public port."
  }

  assert {
    condition     = length(local.starters.jobs.secrets) == 0
    error_message = "Starting a job must not read a secret."
  }

  assert {
    condition     = local.server_settings.CONTAINER_CALLBACK_URL == "http://app.serve.internal:8789" && local.server_settings.OIDC_ISSUER_URL == "https://issuer.example"
    error_message = "settings adds to what the module decides and does not replace it."
  }
}

run "an_existing_database_needs_no_machine" {
  command = plan

  variables {
    database_url = "https://database.example.com"
    database     = {}
  }

  assert {
    condition     = length(aws_instance.database) == 0 && local.server_settings.DATABASE_URL == "https://database.example.com" && !contains(keys(local.server_settings), "DATABASE_ALLOW_HTTP")
    error_message = "database_url replaces the machine, and stays encrypted."
  }
}

run "secrets_are_refused_as_settings" {
  command = plan
  variables { settings = { COMPAT_UPSTREAMS = "x" } }
  expect_failures = [var.settings]
}

run "keys_of_the_object_store_are_refused" {
  command = plan
  variables { settings = { OBJECT_STORE_SECRET_ACCESS_KEY = "x" } }
  expect_failures = [var.settings]
}

run "tags_are_refused" {
  command = plan
  variables { server_digest = "latest" }
  expect_failures = [var.server_digest]
}
