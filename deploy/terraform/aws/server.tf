resource "aws_ecs_cluster" "main" {
  name = var.name
}

resource "aws_service_discovery_private_dns_namespace" "main" {
  name = "${var.name}.internal"
  vpc  = aws_vpc.main.id
}

resource "aws_service_discovery_service" "server" {
  name = "app"

  dns_config {
    namespace_id   = aws_service_discovery_private_dns_namespace.main.id
    routing_policy = "MULTIVALUE"
    dns_records {
      type = "A"
      ttl  = 10
    }
  }
}

locals {
  callback_url = "http://app.${aws_service_discovery_private_dns_namespace.main.name}:8789"
  jobs_enabled = length(var.job_digests) > 0

  # Later maps win, so var.settings cannot replace what this module decides.
  server_settings = merge(
    var.settings,
    {
      BASE_URL                = "https://${var.domain_name}"
      TRUSTED_PROXY_HOPS      = "1"
      INTERNAL_PORT           = "8789"
      CLEANUP_SCHEDULED       = "true"
      STOP_TIMEOUT_SECONDS    = "55"
      CONTAINER_CALLBACK_URL  = local.callback_url
      OBJECT_STORE_ENDPOINT   = "https://s3.${local.region}.amazonaws.com"
      OBJECT_STORE_REGION     = local.region
      OBJECT_STORE_BUCKET     = aws_s3_bucket.files.id
      OBJECT_STORE_PATH_STYLE = "false"
      DATABASE_URL            = var.database_url != null ? var.database_url : local.own_database_url
    },
    var.database_url == null ? { DATABASE_ALLOW_HTTP = "true" } : {},
    local.jobs_enabled ? {
      CONTAINER_LAUNCHER            = "ecs"
      CONTAINER_EXTRACTOR_MEMORY_MB = tostring(var.extractor.memory)
      CONTAINER_MAX_RUNNING         = tostring(var.max_running_jobs)
      AWS_REGION                    = local.region
      ECS_CLUSTER                   = aws_ecs_cluster.jobs.name
      ECS_SUBNETS                   = join(",", aws_subnet.jobs[*].id)
      ECS_SECURITY_GROUPS           = aws_security_group.jobs.id
      ECS_EXTRACTOR_TASK_DEFINITION = aws_ecs_task_definition.job["extractor"].family
    } : {},
    contains(keys(var.job_digests), "thumbnail") ? {
      ECS_THUMBNAIL_TASK_DEFINITION = aws_ecs_task_definition.job["thumbnail"].family
    } : {},
  )

  server_image = "${aws_ecr_repository.images["server"].repository_url}@${coalesce(var.server_digest, "none")}"
  hardened = {
    essential              = true
    user                   = "65532:65532"
    readonlyRootFilesystem = true
    linuxParameters        = { capabilities = { drop = ["ALL"] }, initProcessEnabled = true }
  }
}

resource "aws_ecs_task_definition" "server" {
  count                    = var.server_digest == null ? 0 : 1
  family                   = "${var.name}-server"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = var.server.cpu
  memory                   = var.server.memory
  task_role_arn            = aws_iam_role.server.arn
  execution_role_arn       = aws_iam_role.start["server"].arn

  container_definitions = jsonencode([merge(local.hardened, {
    name         = "server"
    image        = local.server_image
    command      = ["node", "bin/aws-start.mjs"]
    environment  = [for name, value in local.server_settings : { name = name, value = value }]
    secrets      = [for name in local.secrets : { name = name, valueFrom = aws_secretsmanager_secret.main[name].arn }]
    portMappings = [for port in [8788, 8789] : { containerPort = port, protocol = "tcp" }]
    stopTimeout  = 60
    healthCheck = {
      command     = ["CMD", "node", "-e", "fetch('http://127.0.0.1:8788/api/v1/health').then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))"]
      startPeriod = 30
    }
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.main["server"].name
        awslogs-region        = local.region
        awslogs-stream-prefix = "server"
      }
    }
  })])
}

resource "aws_ecs_service" "server" {
  count                              = var.server_digest == null ? 0 : 1
  name                               = "server"
  cluster                            = aws_ecs_cluster.main.id
  task_definition                    = aws_ecs_task_definition.server[0].arn
  desired_count                      = var.server.count
  launch_type                        = "FARGATE"
  deployment_minimum_healthy_percent = 100
  health_check_grace_period_seconds  = 60

  deployment_circuit_breaker {
    enable   = true
    rollback = true
  }

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.server.id]
    assign_public_ip = false
  }

  load_balancer {
    target_group_arn = aws_lb_target_group.server.arn
    container_name   = "server"
    container_port   = 8788
  }

  service_registries {
    registry_arn = aws_service_discovery_service.server.arn
  }

  depends_on = [aws_lb_listener_rule.server, aws_iam_role_policy.start, aws_iam_role_policy.server]
}

# A task of its own and not a schedule of EventBridge, which cannot send the
# secret without keeping a copy of it, and which would start a task per minute.
resource "aws_ecs_task_definition" "cron" {
  count                    = var.server_digest == null ? 0 : 1
  family                   = "${var.name}-cron"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = 256
  memory                   = 512
  execution_role_arn       = aws_iam_role.start["cron"].arn

  container_definitions = jsonencode([merge(local.hardened, {
    name        = "cron"
    image       = local.server_image
    command     = ["node", "bin/tick.mjs", "--every", "60"]
    environment = [{ name = "CONTAINER_CALLBACK_URL", value = local.callback_url }]
    secrets     = [{ name = "INTERNAL_API_SECRET", valueFrom = aws_secretsmanager_secret.main["INTERNAL_API_SECRET"].arn }]
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.main["cron"].name
        awslogs-region        = local.region
        awslogs-stream-prefix = "cron"
      }
    }
  })])
}

resource "aws_ecs_service" "cron" {
  count                              = var.server_digest == null ? 0 : 1
  name                               = "cron"
  cluster                            = aws_ecs_cluster.main.id
  task_definition                    = aws_ecs_task_definition.cron[0].arn
  desired_count                      = 1
  launch_type                        = "FARGATE"
  deployment_minimum_healthy_percent = 0
  deployment_maximum_percent         = 100

  network_configuration {
    subnets          = aws_subnet.private[*].id
    security_groups  = [aws_security_group.cron.id]
    assign_public_ip = false
  }

  depends_on = [aws_iam_role_policy.start]
}
