output "function_name" {
  description = "Run it now with: aws lambda invoke --function-name <this> out.json"
  value       = aws_lambda_function.collector.function_name
}

output "log_group_name" {
  description = "Where the collector writes its logs."
  value       = aws_cloudwatch_log_group.collector.name
}

output "collector_role_arn" {
  description = "Role of the collector function."
  value       = aws_iam_role.collector.arn
}

output "verify_role_arn" {
  description = "Read-only role whose 15-minute session is sent to BeyondMachines."
  value       = aws_iam_role.verify.arn
}

output "api_key_parameter" {
  description = "SSM parameter holding the collector key."
  value       = aws_ssm_parameter.api_key.name
}
