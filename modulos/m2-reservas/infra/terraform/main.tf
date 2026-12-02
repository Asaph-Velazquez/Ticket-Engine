data "azurerm_client_config" "current" {}

# Sufijo aleatorio para nombres globalmente únicos (ACR, Key Vault, PostgreSQL). Se regenera tras
# un destroy, así que redesplegar nunca choca con una bóveda en soft-delete del despliegue anterior.
resource "random_string" "suffix" {
  length  = 6
  upper   = false
  special = false
  numeric = true
}

resource "azurerm_resource_group" "this" {
  name     = "rg-${var.prefix}"
  location = var.location
  tags     = local.tags
}

# ------------------------------------------------------------------ Observabilidad
resource "azurerm_log_analytics_workspace" "this" {
  name                = "log-${var.prefix}-${local.suffix}"
  location            = azurerm_resource_group.this.location
  resource_group_name = azurerm_resource_group.this.name
  sku                 = "PerGB2018"
  retention_in_days   = 30
  daily_quota_gb      = 1 # tope de costo: basta para la demo
  tags                = local.tags
}

# ------------------------------------------------------------------ Container Apps environment
# Entorno de consumo (sin VNet propia): las apps con ingress interno solo son alcanzables desde
# dentro del entorno; únicamente el gateway tiene ingress externo.
resource "azurerm_container_app_environment" "this" {
  name                       = "cae-${var.prefix}"
  location                   = azurerm_resource_group.this.location
  resource_group_name        = azurerm_resource_group.this.name
  log_analytics_workspace_id = azurerm_log_analytics_workspace.this.id
  tags                       = local.tags

  # Perfil de carga "Consumption" explícito: fuerza un entorno estándar. Un entorno solo-consumo puede
  # quedar en modo "express" (p. ej. en Azure for Students), que NO admite referencias a Key Vault ni
  # contenedores sidecar (Redis del catálogo). Express no admite perfiles de carga, así que con este
  # bloque el entorno siempre es estándar. Se sigue pagando solo por consumo.
  workload_profile {
    name                  = "Consumption"
    workload_profile_type = "Consumption"
  }
}

# ------------------------------------------------------------------ Registro de imágenes
# Las imágenes se construyen en la nube con `az acr build` (no hace falta Docker local).
resource "azurerm_container_registry" "this" {
  name                = "acr${var.prefix}${local.suffix}"
  resource_group_name = azurerm_resource_group.this.name
  location            = azurerm_resource_group.this.location
  sku                 = "Basic"
  admin_enabled       = true # los entornos express fallaron al descargar con identidad administrada
  tags                = local.tags
}

# ------------------------------------------------------------------ Identidad de las apps
# Una identidad administrada asignada por el usuario para las 7 apps: descarga imágenes de ACR
# (AcrPull) y lee secretos de Key Vault (Key Vault Secrets User). Ninguna credencial en el código.
resource "azurerm_user_assigned_identity" "apps" {
  name                = "id-${var.prefix}-apps"
  location            = azurerm_resource_group.this.location
  resource_group_name = azurerm_resource_group.this.name
  tags                = local.tags
}

resource "azurerm_role_assignment" "apps_acr_pull" {
  scope                = azurerm_container_registry.this.id
  role_definition_name = "AcrPull"
  principal_id         = azurerm_user_assigned_identity.apps.principal_id
  principal_type       = "ServicePrincipal"
}
