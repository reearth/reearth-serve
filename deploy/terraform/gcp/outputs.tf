output "url" {
  description = "URL of the service. Point your load balancer at it when base_url is set."
  value       = local.service_url
}

output "repository" {
  description = "Where to push the images named server, extractor, thumbnail and sqld."
  value       = local.images
}

output "files_account" {
  description = "Create the HMAC key of Cloud Storage for this account."
  value       = google_service_account.files.email
}

output "secrets" {
  description = "Add a version with the value to each before setting server_digest."
  value       = { for name, secret in google_secret_manager_secret.main : name => secret.id }
}
