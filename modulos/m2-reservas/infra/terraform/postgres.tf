# ------------------------------------------------------------------ PostgreSQL Flexible Server
# El recurso más caro del despliegue: destrúyelo cuando no se use (scripts/azure-down.sh).
# Nombre globalmente único gracias al sufijo aleatorio.
resource "azurerm_postgresql_flexible_server" "this" {
  name                         = "psql-${var.prefix}-${local.suffix}"
  resource_group_name          = azurerm_resource_group.this.name
  location                     = local.postgres_location
  version                      = "16"
  sku_name                     = var.postgres_sku
  storage_mb                   = var.postgres_storage_mb
  backup_retention_days        = 7
  geo_redundant_backup_enabled = false
  auto_grow_enabled            = false
  administrator_login          = local.pg_admin
  administrator_password       = random_password.postgres.result
  tags                         = local.tags

  lifecycle {
    # Azure elige la zona si no se indica; sin esto cada plan querría "cambiarla".
    ignore_changes = [zone]
  }
}

# Acceso público restringido a servicios de Azure (regla especial 0.0.0.0–0.0.0.0). Las Container
# Apps del entorno de consumo salen por IPs de Azure. No se abre a Internet.
resource "azurerm_postgresql_flexible_server_firewall_rule" "azure_services" {
  name             = "AllowAllAzureServicesAndResourcesWithinAzureIps"
  server_id        = azurerm_postgresql_flexible_server.this.id
  start_ip_address = "0.0.0.0"
  end_ip_address   = "0.0.0.0"
}

# TLS obligatorio (además, DATABASE_URL lleva sslmode=require).
resource "azurerm_postgresql_flexible_server_configuration" "require_ssl" {
  name      = "require_secure_transport"
  server_id = azurerm_postgresql_flexible_server.this.id
  value     = "on"
}

# Una base de datos por servicio. ensure_database() de boletos_common las encuentra ya creadas.
resource "azurerm_postgresql_flexible_server_database" "svc" {
  for_each  = toset(local.service_names)
  name      = each.key
  server_id = azurerm_postgresql_flexible_server.this.id
  charset   = "UTF8"
  collation = "en_US.utf8"
}
