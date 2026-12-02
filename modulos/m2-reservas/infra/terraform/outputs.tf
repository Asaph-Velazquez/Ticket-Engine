output "gateway_url" {
  description = "URL pública (HTTPS) del sistema."
  value       = "https://${azurerm_container_app.gateway.ingress[0].fqdn}"
}

output "resource_group_name" {
  value = azurerm_resource_group.this.name
}

output "location" {
  value = azurerm_resource_group.this.location
}

output "acr_name" {
  value = azurerm_container_registry.this.name
}

output "acr_login_server" {
  value = azurerm_container_registry.this.login_server
}

output "key_vault_name" {
  value = azurerm_key_vault.this.name
}

output "postgres_fqdn" {
  value = azurerm_postgresql_flexible_server.this.fqdn
}

output "container_apps" {
  description = "Nombre de cada Container App (para az containerapp logs show -n <nombre>)."
  value       = local.app_name
}

output "service_urls" {
  description = "URL de cada servicio. Sin X-Gateway-Key / X-Internal-Key responden 403."
  value       = local.service_url
}

# Las URLs se calculan con el dominio del entorno (para evitar ciclos); aquí se comparan con las que
# Azure asignó de verdad. azure-up.sh avisa si no coinciden.
output "service_urls_ok" {
  value = alltrue([for s in local.service_names : "https://${azurerm_container_app.svc[s].ingress[0].fqdn}" == local.service_url[s]])
}

output "image_tag" {
  value = var.image_tag
}

output "admin_email" {
  value = var.admin_email
}

output "staff_email" {
  value = var.staff_email
}

output "admin_password" {
  description = "terraform output -raw admin_password  (también en Key Vault: secreto admin-password)."
  value       = random_password.demo["admin"].result
  sensitive   = true
}

output "staff_password" {
  description = "terraform output -raw staff_password  (también en Key Vault: secreto staff-password)."
  value       = random_password.demo["staff"].result
  sensitive   = true
}
