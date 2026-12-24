# Only the places. The values never pass through Terraform, whose state would keep them.
locals {
  secrets = setunion(["INTERNAL_API_SECRET", "SIGNING_SECRET", "DATABASE_AUTH_TOKEN"], var.optional_secrets)
}

resource "aws_secretsmanager_secret" "main" {
  for_each = local.secrets
  name     = "${var.name}/${each.key}"
}

resource "aws_cloudwatch_log_group" "main" {
  for_each          = toset(["server", "cron", "jobs", "database", "network"])
  name              = "/${var.name}/${each.key}"
  retention_in_days = var.log_retention_days
}
