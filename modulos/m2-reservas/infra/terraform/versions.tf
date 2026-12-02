terraform {
  required_version = ">= 1.6"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
    random = {
      source  = "hashicorp/random"
      version = "~> 3.6" # random_bytes (llaves de 32 bytes en base64) existe desde 3.5
    }
  }

  # Estado LOCAL por defecto (terraform.tfstate, ignorado por git). Contiene secretos: no lo compartas.
  # Para estado remoto (GitHub Actions / equipo) ver docs/DESPLIEGUE.md §8: azure-up.sh genera
  # backend_remote.tf cuando defines TF_BACKEND_CONFIG.
}
