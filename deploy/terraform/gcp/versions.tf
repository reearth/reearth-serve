terraform {
  required_version = ">= 1.9"

  required_providers {
    google = {
      source  = "hashicorp/google"
      version = "~> 8.0"
    }
  }
}

data "google_client_config" "current" {}
data "google_project" "current" {}

locals {
  project = data.google_client_config.current.project
}
