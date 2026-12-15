variable "aws_region" {
  description = "AWS deployment region"
  type        = string
  default     = "us-east-1"
}

variable "project_name" {
  description = "Resource name prefix"
  type        = string
  default     = "cloud-pi-agent"
}

variable "vpc_cidr" {
  description = "CIDR block for the VPC"
  type        = string
  default     = "10.0.0.0/16"
}

variable "container_image" {
  description = "ECR image URI built from the root Dockerfile"
  type        = string
  default     = "123456789012.dkr.ecr.us-east-1.amazonaws.com/cloud-pi-agent:latest"
}
