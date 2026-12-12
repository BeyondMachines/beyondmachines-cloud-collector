# BeyondMachines cloud collector for AWS.
# Same resources as ../cloudformation/template.yaml, except the collector
# key is kept in SSM Parameter Store (SecureString) instead of Secrets Manager.

data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

locals {
  repo_root   = "${path.module}/../.."
  verify_role = "${var.name_prefix}-verify"
  verify_arn  = "arn:${data.aws_partition.current.partition}:iam::${data.aws_caller_identity.current.account_id}:role/${local.verify_role}"
  package_files = concat(
    [for f in sort(fileset("${local.repo_root}/common", "*.{mjs,json}")) : "common/${f}"],
    [for f in sort(fileset("${local.repo_root}/aws", "*.mjs")) : "aws/${f}"],
  )
}

# The function code: aws/*.mjs and common/*, zipped. No build step and
# no dependencies; the Lambda runtime provides the AWS SDK.
data "archive_file" "collector" {
  type        = "zip"
  output_path = "${path.module}/build/collector.zip"

  dynamic "source" {
    for_each = local.package_files
    content {
      content  = file("${local.repo_root}/${source.value}")
      filename = source.value
    }
  }
}

# The collector key: lets the collector call the BeyondMachines API, nothing else.
resource "aws_ssm_parameter" "api_key" {
  name        = "/${var.name_prefix}/api-key"
  description = "BeyondMachines collector key"
  type        = "SecureString"
  value       = var.collector_api_key
  tags        = var.tags
}

resource "aws_cloudwatch_log_group" "collector" {
  name              = "/aws/lambda/${var.name_prefix}"
  retention_in_days = var.log_retention_days
  tags              = var.tags
}

# Role of the function itself.
resource "aws_iam_role" "collector" {
  name        = var.name_prefix
  description = "BeyondMachines collector function role"
  tags        = var.tags

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "LambdaRunsTheCollector"
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "collector" {
  name = "collector"
  role = aws_iam_role.collector.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Sid    = "ListPublicResources"
        Effect = "Allow"
        Action = [
          "ec2:DescribeRegions",
          "ec2:DescribeNetworkInterfaces",
          "ec2:DescribeAddresses",
          "ec2:DescribeInstances",
          "elasticloadbalancing:DescribeLoadBalancers",
        ]
        Resource = "*"
      },
      {
        Sid      = "MakeVerifyCredential"
        Effect   = "Allow"
        Action   = "sts:AssumeRole"
        Resource = local.verify_arn
      },
      {
        Sid      = "ReadCollectorKey"
        Effect   = "Allow"
        Action   = "ssm:GetParameter"
        Resource = aws_ssm_parameter.api_key.arn
      },
      {
        Sid      = "WriteOwnLogs"
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.collector.arn}:*"
      },
    ]
  })
}

# Role whose 15-minute session is sent to BeyondMachines. Read-only,
# describe calls only, and only the collector role may assume it.
resource "aws_iam_role" "verify" {
  name                 = local.verify_role
  description          = "Read-only role BeyondMachines uses once per run to confirm your public addresses"
  max_session_duration = 3600
  tags                 = var.tags

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid       = "OnlyTheCollectorRole"
      Effect    = "Allow"
      Principal = { AWS = aws_iam_role.collector.arn }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "verify" {
  name = "verify"
  role = aws_iam_role.verify.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Sid    = "ReadOnlyPublicAddressCheck"
      Effect = "Allow"
      Action = [
        "ec2:DescribeNetworkInterfaces",
        "ec2:DescribeAddresses",
        "ec2:DescribeInstances",
        "ec2:DescribeRegions",
        "elasticloadbalancing:DescribeLoadBalancers",
      ]
      Resource = "*"
    }]
  })
}

resource "aws_lambda_function" "collector" {
  function_name                  = var.name_prefix
  description                    = "BeyondMachines cloud collector"
  role                           = aws_iam_role.collector.arn
  runtime                        = "nodejs22.x"
  architectures                  = ["arm64"]
  handler                        = "aws/index.handler"
  memory_size                    = 256
  timeout                        = 300
  reserved_concurrent_executions = 1
  filename                       = data.archive_file.collector.output_path
  source_code_hash               = data.archive_file.collector.output_base64sha256
  tags                           = var.tags

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.collector.name
  }

  environment {
    variables = {
      BM_API_URL           = var.api_url
      BM_API_KEY_PARAMETER = aws_ssm_parameter.api_key.name
      BM_VERIFY_ROLE_ARN   = aws_iam_role.verify.arn
      BM_REGIONS           = join(",", var.regions)
      BM_TAGS              = var.tag_keys
    }
  }

  depends_on = [aws_iam_role_policy.collector]
}

# No automatic retry: a retry in the same week would only get 409 or 429.
resource "aws_lambda_function_event_invoke_config" "collector" {
  function_name          = aws_lambda_function.collector.function_name
  maximum_retry_attempts = 0
}

resource "aws_cloudwatch_event_rule" "schedule" {
  name                = "${var.name_prefix}-schedule"
  description         = "Runs the BeyondMachines collector"
  schedule_expression = var.schedule
  tags                = var.tags
}

resource "aws_cloudwatch_event_target" "collector" {
  rule      = aws_cloudwatch_event_rule.schedule.name
  target_id = "collector"
  arn       = aws_lambda_function.collector.arn
  input     = jsonencode({ source = "schedule" })
}

resource "aws_lambda_permission" "schedule" {
  statement_id  = "AllowEventBridgeSchedule"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.collector.function_name
  principal     = "events.amazonaws.com"
  source_arn    = aws_cloudwatch_event_rule.schedule.arn
}
