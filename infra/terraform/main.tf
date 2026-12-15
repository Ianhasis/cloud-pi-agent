# =============================================================================
# Cloud Pi Agent — Reference AWS Deployment Blueprint (Terraform)
#
# Compact, readable IaC illustrating the core Well-Architected building blocks:
#   1. Isolated VPC with Public (ALB) + Private (ECS Control Plane) subnets
#   2. S3 Bucket for workspace snapshots + Free VPC Gateway Endpoint for S3
#   3. Least-privilege IAM Task Role granting Bedrock InvokeModel + S3 Put/Get
#   4. ECS Fargate Cluster & Task Definition running the Control Plane container
# =============================================================================

terraform {
  required_version = ">= 1.6.0"
  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 5.0"
    }
  }
}

provider "aws" {
  region = var.aws_region
}

# --- 1. Networking (VPC, Subnets, Free S3 Gateway Endpoint) ---

resource "aws_vpc" "main" {
  cidr_block           = var.vpc_cidr
  enable_dns_support   = true
  enable_dns_hostnames = true
  tags                 = { Name = "${var.project_name}-vpc" }
}

resource "aws_internet_gateway" "igw" {
  vpc_id = aws_vpc.main.id
  tags   = { Name = "${var.project_name}-igw" }
}

resource "aws_subnet" "public_a" {
  vpc_id                  = aws_vpc.main.id
  cidr_block              = "10.0.1.0/24"
  map_public_ip_on_launch = true
  tags                    = { Name = "${var.project_name}-public-a" }
}

resource "aws_subnet" "private_a" {
  vpc_id     = aws_vpc.main.id
  cidr_block = "10.0.11.0/24"
  tags       = { Name = "${var.project_name}-private-a" }
}

resource "aws_route_table" "private" {
  vpc_id = aws_vpc.main.id
  tags   = { Name = "${var.project_name}-private-rt" }
}

resource "aws_route_table_association" "private_a" {
  subnet_id      = aws_subnet.private_a.id
  route_table_id = aws_route_table.private.id
}

# Free VPC Gateway Endpoint so S3 snapshot traffic never traverses NAT Gateway
resource "aws_vpc_endpoint" "s3" {
  vpc_id            = aws_vpc.main.id
  service_name      = "com.amazonaws.${var.aws_region}.s3"
  vpc_endpoint_type = "Gateway"
  route_table_ids   = [aws_route_table.private.id]
  tags              = { Name = "${var.project_name}-vpce-s3" }
}

# --- 2. Artifact Storage (Encrypted S3 Bucket) ---

resource "aws_s3_bucket" "artifacts" {
  bucket_prefix = "${var.project_name}-artifacts-"
}

resource "aws_s3_bucket_public_access_block" "artifacts" {
  bucket                  = aws_s3_bucket.artifacts.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_server_side_encryption_configuration" "artifacts" {
  bucket = aws_s3_bucket.artifacts.id
  rule {
    apply_server_side_encryption_by_default {
      sse_algorithm = "AES256"
    }
  }
}

# --- 3. Least-Privilege IAM Role for Control Plane (Bedrock + S3 only) ---

resource "aws_iam_role" "control_plane_task" {
  name = "${var.project_name}-task-role"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "ecs-tasks.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "control_plane_access" {
  name = "${var.project_name}-bedrock-s3-policy"
  role = aws_iam_role.control_plane_task.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid      = "InvokeBedrockModels"
        Effect   = "Allow"
        Action   = ["bedrock:InvokeModel", "bedrock:InvokeModelWithResponseStream"]
        Resource = "arn:aws:bedrock:${var.aws_region}::foundation-model/*"
      },
      {
        Sid    = "ManageWorkspaceSnapshots"
        Effect = "Allow"
        Action = ["s3:PutObject", "s3:GetObject", "s3:ListBucket"]
        Resource = [
          aws_s3_bucket.artifacts.arn,
          "${aws_s3_bucket.artifacts.arn}/*"
        ]
      }
    ]
  })
}

# --- 4. Control Plane Compute (ECS Fargate + CloudWatch Logs) ---

resource "aws_cloudwatch_log_group" "agent" {
  name              = "/ecs/${var.project_name}"
  retention_in_days = 14
}

resource "aws_ecs_cluster" "main" {
  name = "${var.project_name}-cluster"
}

resource "aws_ecs_task_definition" "control_plane" {
  family                   = "${var.project_name}-control-plane"
  requires_compatibilities = ["FARGATE"]
  network_mode             = "awsvpc"
  cpu                      = "512"
  memory                   = "1024"
  task_role_arn            = aws_iam_role.control_plane_task.arn

  container_definitions = jsonencode([
    {
      name      = "control-plane"
      image     = var.container_image
      essential = true
      portMappings = [{
        containerPort = 8787
        protocol      = "tcp"
      }]
      environment = [
        { name = "HOST", value = "0.0.0.0" },
        { name = "PORT", value = "8787" },
        { name = "SANDBOX_DRIVER", value = "cloud" },
        { name = "DEFAULT_PROVIDER", value = "amazon-bedrock" },
        { name = "DEFAULT_MODEL", value = "amazon.nova-pro-v1:0" },
        { name = "AWS_REGION", value = var.aws_region },
        { name = "ARTIFACT_STORE", value = "s3" },
        { name = "S3_BUCKET", value = aws_s3_bucket.artifacts.bucket }
      ]
      logConfiguration = {
        logDriver = "awslogs"
        options = {
          awslogs-group         = aws_cloudwatch_log_group.agent.name
          awslogs-region        = var.aws_region
          awslogs-stream-prefix = "ecs"
        }
      }
    }
  ])
}

output "artifact_bucket_name" {
  value = aws_s3_bucket.artifacts.bucket
}

output "ecs_cluster_name" {
  value = aws_ecs_cluster.main.name
}
