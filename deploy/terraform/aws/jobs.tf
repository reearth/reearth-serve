# A job reads untrusted files. It gets no role, no way to the internet, and
# from the server only a grant for its own files.

resource "aws_ecs_cluster" "jobs" {
  name = "${var.name}-jobs"
}

locals {
  job_sizes = {
    extractor = merge(var.extractor, { tmp = 64 })
    # libvips decodes the whole image, and keeps the pixels of a large one in /tmp.
    thumbnail = { cpu = 1024, memory = 4096, tmp = 2048 }
  }
}

resource "aws_ecs_task_definition" "job" {
  for_each                 = var.job_digests
  family                   = "${var.name}-${each.key}"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = local.job_sizes[each.key].cpu
  memory                   = local.job_sizes[each.key].memory
  execution_role_arn       = aws_iam_role.start["jobs"].arn

  container_definitions = jsonencode([merge(local.hardened, {
    # The launcher sets the environment of the container with this name.
    name  = "job"
    image = "${aws_ecr_repository.images[each.key].repository_url}@${each.value}"
    linuxParameters = merge(local.hardened.linuxParameters, {
      tmpfs = [{ containerPath = "/tmp", size = local.job_sizes[each.key].tmp, mountOptions = ["noexec", "nosuid", "nodev"] }]
    })
    logConfiguration = {
      logDriver = "awslogs"
      options = {
        awslogs-group         = aws_cloudwatch_log_group.main["jobs"].name
        awslogs-region        = local.region
        awslogs-stream-prefix = each.key
      }
    }
  })])
}
