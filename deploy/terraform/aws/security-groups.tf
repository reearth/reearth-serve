resource "aws_security_group" "load_balancer" {
  name        = "${var.name}-load-balancer"
  description = "Load balancer of ${var.name}"
  vpc_id      = aws_vpc.main.id
}

resource "aws_security_group" "server" {
  name        = "${var.name}-server"
  description = "Server of ${var.name}"
  vpc_id      = aws_vpc.main.id
}

resource "aws_security_group" "cron" {
  name        = "${var.name}-cron"
  description = "Cron of ${var.name}"
  vpc_id      = aws_vpc.main.id
}

resource "aws_security_group" "jobs" {
  name        = "${var.name}-jobs"
  description = "Jobs of ${var.name}, which read untrusted files"
  vpc_id      = aws_vpc.main.id
}

resource "aws_security_group" "database" {
  name        = "${var.name}-database"
  description = "Database of ${var.name}"
  vpc_id      = aws_vpc.main.id
}

resource "aws_security_group" "endpoints" {
  name        = "${var.name}-endpoints"
  description = "AWS services inside the network of ${var.name}"
  vpc_id      = aws_vpc.main.id
}

locals {
  groups = {
    load_balancer = aws_security_group.load_balancer.id
    server        = aws_security_group.server.id
    cron          = aws_security_group.cron.id
    jobs          = aws_security_group.jobs.id
    database      = aws_security_group.database.id
    endpoints     = aws_security_group.endpoints.id
  }

  # Who connects to whom inside the network. Nothing else can.
  connections = {
    "load_balancer-server" = { from = "load_balancer", to = "server", port = 8788 }
    "cron-server"          = { from = "cron", to = "server", port = 8789 }
    "jobs-server"          = { from = "jobs", to = "server", port = 8789 }
    "server-database"      = { from = "server", to = "database", port = 8080 }
    "jobs-endpoints"       = { from = "jobs", to = "endpoints", port = 443 }
    "server-endpoints"     = { from = "server", to = "endpoints", port = 443 }
    "cron-endpoints"       = { from = "cron", to = "endpoints", port = 443 }
    "database-endpoints"   = { from = "database", to = "endpoints", port = 443 }
  }
}

resource "aws_vpc_security_group_egress_rule" "inside" {
  for_each                     = local.connections
  description                  = each.key
  security_group_id            = local.groups[each.value.from]
  referenced_security_group_id = local.groups[each.value.to]
  ip_protocol                  = "tcp"
  from_port                    = each.value.port
  to_port                      = each.value.port
}

resource "aws_vpc_security_group_ingress_rule" "inside" {
  for_each                     = local.connections
  description                  = each.key
  security_group_id            = local.groups[each.value.to]
  referenced_security_group_id = local.groups[each.value.from]
  ip_protocol                  = "tcp"
  from_port                    = each.value.port
  to_port                      = each.value.port
}

resource "aws_vpc_security_group_ingress_rule" "clients" {
  for_each          = toset(var.allowed_cidrs)
  description       = "Clients"
  security_group_id = aws_security_group.load_balancer.id
  cidr_ipv4         = each.value
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

# The server calls AWS, the OIDC issuer and webhooks. The others fetch their
# images and packages, and secrets.
resource "aws_vpc_security_group_egress_rule" "https" {
  for_each          = toset(["server", "cron", "database"])
  description       = "HTTPS"
  security_group_id = local.groups[each.key]
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}

resource "aws_vpc_security_group_egress_rule" "layers" {
  description       = "Image layers"
  security_group_id = aws_security_group.jobs.id
  prefix_list_id    = aws_vpc_endpoint.layers.prefix_list_id
  ip_protocol       = "tcp"
  from_port         = 443
  to_port           = 443
}
