output "url" {
  value = module.app.url
}

output "demo_password_secret" {
  description = "Where to read the password of everyone in the demo data."
  value       = one([for name, secret in aws_secretsmanager_secret.app : secret.name if name == "DEMO_PASSWORD"])
}

output "log_group" {
  value = module.app.log_group_name
}
