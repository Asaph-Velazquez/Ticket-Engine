# ------------------------------------------------------------------ Key Vault (modo RBAC)
# Nombre ≤ 24 caracteres y globalmente único: "kv-" + prefix (≤ 12) + "-" + sufijo (6) = máx. 22.
# Sin purge protection y con el soft-delete mínimo (7 días) para poder destruir y recrear; el
# provider la purga al destruir (providers.tf) y scripts/azure-down.sh lo verifica.
resource "azurerm_key_vault" "this" {
  name                       = "kv-${var.prefix}-${local.suffix}"
  location                   = azurerm_resource_group.this.location
  resource_group_name        = azurerm_resource_group.this.name
  tenant_id                  = data.azurerm_client_config.current.tenant_id
  sku_name                   = "standard"
  enable_rbac_authorization  = true # en azurerm ≥ 4.x recientes también se llama rbac_authorization_enabled
  purge_protection_enabled   = false
  soft_delete_retention_days = 7
  tags                       = local.tags
}

# Quien ejecuta Terraform (y los IDs extra, p. ej. el service principal de GitHub Actions) puede
# escribir y leer secretos. Sin esto, en modo RBAC ni el dueño de la suscripción puede crearlos.
resource "azurerm_role_assignment" "kv_secret_officers" {
  for_each             = toset(concat([data.azurerm_client_config.current.object_id], var.kv_secret_officer_ids))
  scope                = azurerm_key_vault.this.id
  role_definition_name = "Key Vault Secrets Officer"
  principal_id         = each.value
}

# Las apps solo LEEN secretos (data plane), a través de la identidad administrada.
resource "azurerm_role_assignment" "apps_kv_secrets_user" {
  scope                = azurerm_key_vault.this.id
  role_definition_name = "Key Vault Secrets User"
  principal_id         = azurerm_user_assigned_identity.apps.principal_id
  principal_type       = "ServicePrincipal"
}

# ------------------------------------------------------------------ Generación de secretos
# Llaves de 32 bytes aleatorios en base64 estándar (CONTRATOS §2, boletos_common.config.env_secret).
resource "random_bytes" "keys" {
  for_each = toset(local.random_key_envs)
  length   = 32
}

resource "random_bytes" "stripe_webhook" {
  length = 24
}

resource "random_password" "internal_api_key" {
  length  = 48
  special = false
}

# Llave que el gateway manda en X-Gateway-Key (boletos_common.app.GatewayGuard). Solo letras y
# dígitos: va literal dentro de la configuración de nginx.
resource "random_password" "gateway_key" {
  length  = 48
  special = false
}

resource "random_password" "postgres" {
  length      = 32
  special     = false # va dentro de DATABASE_URL: solo caracteres seguros en URL
  min_upper   = 2
  min_lower   = 2
  min_numeric = 2
}

resource "random_password" "redis" {
  length  = 32
  special = false
}

# Contraseñas de los usuarios demo (política de M1: ≥ 12 caracteres con letra y dígito, RF-01).
resource "random_password" "demo" {
  for_each         = toset(["admin", "staff"])
  length           = 20
  special          = true
  override_special = "-_."
  min_upper        = 2
  min_lower        = 2
  min_numeric      = 2
  min_special      = 1
}

locals {
  database_urls = {
    for s in local.service_names :
    s => "postgresql+psycopg://${local.pg_admin}:${random_password.postgres.result}@${azurerm_postgresql_flexible_server.this.fqdn}:5432/${s}?sslmode=require"
  }

  # Las llaves de for_each (nombres) no dependen de valores sensibles; los valores se buscan aparte.
  kv_secret_names = toset(concat(
    [for e in local.random_key_envs : lower(replace(e, "_", "-"))],
    [for s in local.service_names : "database-url-${s}"],
    ["internal-api-key", "gateway-shared-key", "admin-email", "admin-password", "staff-email", "staff-password"],
    ["redis-password", "redis-url", "stripe-webhook-secret"],
    local.stripe_enabled ? ["stripe-secret-key", "stripe-publishable-key"] : [],
  ))

  kv_secret_values = merge(
    { for e in local.random_key_envs : lower(replace(e, "_", "-")) => random_bytes.keys[e].base64 },
    { for s in local.service_names : "database-url-${s}" => local.database_urls[s] },
    {
      "internal-api-key"       = random_password.internal_api_key.result
      "gateway-shared-key"     = random_password.gateway_key.result
      "admin-email"            = var.admin_email
      "admin-password"         = random_password.demo["admin"].result
      "staff-email"            = var.staff_email
      "staff-password"         = random_password.demo["staff"].result
      "redis-password"         = random_password.redis.result
      "redis-url"              = "redis://:${random_password.redis.result}@127.0.0.1:6379/0"
      "stripe-webhook-secret"  = var.stripe_webhook_secret != "" ? var.stripe_webhook_secret : "whsec_${random_bytes.stripe_webhook.hex}"
      "stripe-secret-key"      = var.stripe_secret_key
      "stripe-publishable-key" = var.stripe_publishable_key
    },
  )
}

resource "azurerm_key_vault_secret" "this" {
  for_each     = local.kv_secret_names
  name         = each.key
  value        = local.kv_secret_values[each.key]
  key_vault_id = azurerm_key_vault.this.id
  content_type = "text/plain"
  tags         = local.tags

  # En modo RBAC hace falta el rol de data plane antes de escribir. (Los permisos RBAC tardan
  # 1–2 min en propagarse; azure-up.sh crea las asignaciones en la fase 1, minutos antes.)
  depends_on = [azurerm_role_assignment.kv_secret_officers]
}
