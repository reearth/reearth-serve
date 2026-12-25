output "load_balancer" {
  description = "Point domain_name at this name, with a CNAME or an alias."
  value       = { dns_name = aws_lb.main.dns_name, zone_id = aws_lb.main.zone_id }
}

output "repositories" {
  description = "Where to push the images."
  value       = { for name, repository in aws_ecr_repository.images : name => repository.repository_url }
}

output "secrets" {
  description = "Put a value in each before setting server_digest."
  value       = { for name, secret in aws_secretsmanager_secret.main : name => secret.arn }
}
