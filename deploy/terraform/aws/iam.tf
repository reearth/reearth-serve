data "aws_iam_policy_document" "assume" {
  for_each = {
    ecs      = "ecs-tasks.amazonaws.com"
    database = "ec2.amazonaws.com"
    flow_log = "vpc-flow-logs.amazonaws.com"
    snapshot = "dlm.amazonaws.com"
  }

  statement {
    actions = ["sts:AssumeRole"]
    principals {
      type        = "Service"
      identifiers = [each.value]
    }

    dynamic "condition" {
      for_each = each.key == "database" ? [] : [1]
      content {
        test     = "StringEquals"
        variable = "aws:SourceAccount"
        values   = [local.account]
      }
    }
  }
}

# What ECS does to start each kind of task. The programs in the task never hold these roles.
locals {
  starters = {
    server = { images = ["server"], secrets = local.secrets, log = "server" }
    cron   = { images = ["server"], secrets = ["INTERNAL_API_SECRET"], log = "cron" }
    jobs   = { images = ["extractor", "thumbnail"], secrets = [], log = "jobs" }
  }
}

resource "aws_iam_role" "start" {
  for_each           = local.starters
  name               = "${var.name}-start-${each.key}"
  assume_role_policy = data.aws_iam_policy_document.assume["ecs"].json
}

data "aws_iam_policy_document" "start" {
  for_each = local.starters

  statement {
    actions   = ["ecr:GetAuthorizationToken"]
    resources = ["*"]
  }

  statement {
    actions   = ["ecr:BatchCheckLayerAvailability", "ecr:BatchGetImage", "ecr:GetDownloadUrlForLayer"]
    resources = [for image in each.value.images : aws_ecr_repository.images[image].arn]
  }

  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.main[each.value.log].arn}:*"]
  }

  dynamic "statement" {
    for_each = length(each.value.secrets) > 0 ? [1] : []
    content {
      actions   = ["secretsmanager:GetSecretValue"]
      resources = [for name in each.value.secrets : aws_secretsmanager_secret.main[name].arn]
    }
  }
}

resource "aws_iam_role_policy" "start" {
  for_each = local.starters
  name     = "start"
  role     = aws_iam_role.start[each.key].id
  policy   = data.aws_iam_policy_document.start[each.key].json
}

# What the server itself may do.
resource "aws_iam_role" "server" {
  name               = "${var.name}-server"
  assume_role_policy = data.aws_iam_policy_document.assume["ecs"].json
}

data "aws_iam_policy_document" "server" {
  statement {
    actions = ["s3:AbortMultipartUpload", "s3:DeleteObject", "s3:GetObject", "s3:ListMultipartUploadParts", "s3:PutObject"]
    resources = [
      for prefix in ["assets", "blobs", "compat-staging"] : "${aws_s3_bucket.files.arn}/${prefix}/*"
    ]
  }

  # Without it, S3 answers 403 and not 404 for a file that is not there.
  statement {
    actions   = ["s3:ListBucket"]
    resources = [aws_s3_bucket.files.arn]
  }

  dynamic "statement" {
    for_each = local.jobs_enabled ? [1] : []
    content {
      actions   = ["ecs:RunTask"]
      resources = [for task in aws_ecs_task_definition.job : "${task.arn_without_revision}:*"]
      condition {
        test     = "ArnEquals"
        variable = "ecs:cluster"
        values   = [aws_ecs_cluster.jobs.arn]
      }
    }
  }

  # Jobs have a cluster of their own, so this does not reach the server's tasks.
  dynamic "statement" {
    for_each = local.jobs_enabled ? [1] : []
    content {
      actions   = ["ecs:DescribeTasks", "ecs:StopTask"]
      resources = ["arn:${local.partition}:ecs:${local.region}:${local.account}:task/${aws_ecs_cluster.jobs.name}/*"]
    }
  }

  # This action has no resource to name but the condition.
  dynamic "statement" {
    for_each = local.jobs_enabled ? [1] : []
    content {
      actions   = ["ecs:ListTasks"]
      resources = ["*"]
      condition {
        test     = "ArnEquals"
        variable = "ecs:cluster"
        values   = [aws_ecs_cluster.jobs.arn]
      }
    }
  }

  # No other role can be given to a job.
  dynamic "statement" {
    for_each = local.jobs_enabled ? [1] : []
    content {
      actions   = ["iam:PassRole"]
      resources = [aws_iam_role.start["jobs"].arn]
      condition {
        test     = "StringEquals"
        variable = "iam:PassedToService"
        values   = ["ecs-tasks.amazonaws.com"]
      }
    }
  }
}

resource "aws_iam_role_policy" "server" {
  name   = "server"
  role   = aws_iam_role.server.id
  policy = data.aws_iam_policy_document.server.json
}

resource "aws_iam_role" "flow_log" {
  name               = "${var.name}-flow-log"
  assume_role_policy = data.aws_iam_policy_document.assume["flow_log"].json
}

resource "aws_iam_role_policy" "flow_log" {
  name = "write"
  role = aws_iam_role.flow_log.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:DescribeLogStreams", "logs:PutLogEvents"]
      Resource = "${aws_cloudwatch_log_group.main["network"].arn}:*"
    }]
  })
}
