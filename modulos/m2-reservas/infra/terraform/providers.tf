provider "azurerm" {
  # azurerm 4.x exige la suscripción: var.subscription_id o, si es null, ARM_SUBSCRIPTION_ID
  # (scripts/azure-up.sh la exporta desde `az account show`).
  subscription_id = var.subscription_id

  # Los resource providers (Microsoft.App, …) se registran explícitamente en scripts/azure-up.sh:
  # más rápido y sin fallos por permisos/políticas en suscripciones Azure for Students.
  resource_provider_registrations = "none"

  features {
    key_vault {
      # Desplegar / quitar / volver a desplegar: al destruir se purga la bóveda (sin esperar los
      # días de soft-delete). Los secretos se borran junto con la bóveda purgada.
      purge_soft_delete_on_destroy          = true
      purge_soft_deleted_secrets_on_destroy = false
      recover_soft_deleted_key_vaults       = true
      recover_soft_deleted_secrets          = true
    }
    resource_group {
      prevent_deletion_if_contains_resources = false
    }
    log_analytics_workspace {
      permanently_delete_on_destroy = true
    }
  }
}
