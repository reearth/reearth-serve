# sqld keeps its database in files, which network file systems do not lock
# safely. It gets a machine with a disk, and only the server can connect.

locals {
  own_database     = var.database_url == null
  own_database_url = "http://database.${aws_service_discovery_private_dns_namespace.main.name}:8080"
}

data "aws_ssm_parameter" "machine_image" {
  count = local.own_database ? 1 : 0
  name  = "/aws/service/ami-amazon-linux-latest/al2023-ami-kernel-default-arm64"
}

resource "aws_ebs_volume" "database" {
  count             = local.own_database ? 1 : 0
  availability_zone = var.zones[0]
  type              = "gp3"
  size              = var.database.disk_gb
  encrypted         = true
  tags              = { Name = "${var.name}-database", Snapshots = "${var.name}-database" }

  lifecycle {
    prevent_destroy = true
  }
}

resource "aws_instance" "database" {
  count                       = local.own_database ? 1 : 0
  ami                         = data.aws_ssm_parameter.machine_image[0].insecure_value
  instance_type               = var.database.instance_type
  subnet_id                   = aws_subnet.private[0].id
  vpc_security_group_ids      = [aws_security_group.database.id]
  associate_public_ip_address = false
  iam_instance_profile        = aws_iam_instance_profile.database[0].name
  ebs_optimized               = true
  user_data_replace_on_change = true
  tags                        = { Name = "${var.name}-database" }

  user_data = templatefile("${path.module}/database.sh.tftpl", {
    volume     = replace(aws_ebs_volume.database[0].id, "-", "")
    image      = var.database.image
    public_key = coalesce(var.database.public_key, "missing")
    log_group  = aws_cloudwatch_log_group.main["database"].name
    region     = local.region
  })

  # One hop, so a container on the machine cannot ask for the machine's role.
  metadata_options {
    http_tokens                 = "required"
    http_put_response_hop_limit = 1
  }

  root_block_device {
    encrypted = true
  }

  lifecycle {
    # A newer image of the system replaces the machine only when asked to.
    ignore_changes = [ami]

    precondition {
      condition     = var.database.public_key != null
      error_message = "Set database.public_key, or database_url for a database that exists already."
    }
  }

  depends_on = [aws_nat_gateway.main, aws_route_table_association.private]
}

resource "aws_volume_attachment" "database" {
  count                          = local.own_database ? 1 : 0
  device_name                    = "/dev/sdf"
  volume_id                      = aws_ebs_volume.database[0].id
  instance_id                    = aws_instance.database[0].id
  stop_instance_before_detaching = true
}

resource "aws_service_discovery_service" "database" {
  count = local.own_database ? 1 : 0
  name  = "database"

  dns_config {
    namespace_id = aws_service_discovery_private_dns_namespace.main.id
    dns_records {
      type = "A"
      ttl  = 10
    }
  }
}

resource "aws_service_discovery_instance" "database" {
  count       = local.own_database ? 1 : 0
  service_id  = aws_service_discovery_service.database[0].id
  instance_id = "database"
  attributes  = { AWS_INSTANCE_IPV4 = aws_instance.database[0].private_ip }
}

resource "aws_iam_role" "database" {
  count              = local.own_database ? 1 : 0
  name               = "${var.name}-database"
  assume_role_policy = data.aws_iam_policy_document.assume["database"].json
}

resource "aws_iam_role_policy" "database" {
  count = local.own_database ? 1 : 0
  name  = "logs"
  role  = aws_iam_role.database[0].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "${aws_cloudwatch_log_group.main["database"].arn}:*"
    }]
  })
}

resource "aws_iam_instance_profile" "database" {
  count = local.own_database ? 1 : 0
  name  = "${var.name}-database"
  role  = aws_iam_role.database[0].name
}

resource "aws_iam_role" "snapshot" {
  count              = local.own_database ? 1 : 0
  name               = "${var.name}-snapshot"
  assume_role_policy = data.aws_iam_policy_document.assume["snapshot"].json
}

resource "aws_iam_role_policy_attachment" "snapshot" {
  count      = local.own_database ? 1 : 0
  role       = aws_iam_role.snapshot[0].name
  policy_arn = "arn:${local.partition}:iam::aws:policy/service-role/AWSDataLifecycleManagerServiceRole"
}

resource "aws_dlm_lifecycle_policy" "database" {
  count              = local.own_database ? 1 : 0
  description        = "Snapshots of the database of ${var.name}"
  execution_role_arn = aws_iam_role.snapshot[0].arn

  policy_details {
    resource_types = ["VOLUME"]
    target_tags    = { Snapshots = "${var.name}-database" }

    schedule {
      name = "every 6 hours, for a week"
      create_rule {
        interval      = 6
        interval_unit = "HOURS"
      }
      retain_rule { count = 28 }
      copy_tags = true
    }
  }
}
