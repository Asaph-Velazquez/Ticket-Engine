# =================================================================================================
# Container Apps: 6 microservicios + gateway (nginx + SPA), todos con ingress HTTPS.
#
# Pensado para los entornos "express" de Container Apps, que es lo que Azure for Students crea
# aunque se pida un perfil Consumption (https://aka.ms/aca/express). Lo que express no admite y cómo
# se resolvió aquí:
#   - Referencias a Key Vault en secretos → Key Vault sigue siendo la fuente (Terraform crea ahí cada
#     secreto), pero la app recibe el valor como secreto de Container Apps (cifrado en reposo).
#   - Identidad administrada al descargar imágenes ("managed identity bootstrap failed") → usuario y
#     contraseña de ACR como secreto de la app.
#   - Sidecars → Redis va embebido en el contenedor de catalog (ver abajo).
#   - Ingress interno con descubrimiento de servicios y HTTP sin TLS → cada servicio tiene ingress
#     HTTPS y los demás lo llaman por su URL pública. Para que eso no sea un atajo que se salte el
#     gateway, cada servicio exige X-Gateway-Key (la pone nginx) o X-Internal-Key (otro servicio);
#     sin ninguna responde 403 (boletos_common.app.GatewayGuard). Exentos: /health y /.well-known/.
#
# Redis: EMBEBIDO en el contenedor de catalog (EMBEDDED_REDIS=1, docker/entrypoint.sh).
#   - Escucha solo en 127.0.0.1 con contraseña: inalcanzable para otras apps.
#   - Obliga a catalog a 1 réplica: con 2 réplicas habría 2 Redis distintos y los locks
#     SET NX EX (RF-44) dejarían de ser exclusivos y el pub/sub del mapa (RF-47) no llegaría a todos.
#   - Es efímero: si la réplica se reinicia se pierden locks (TTL ≤ 10 min) y la tarea de expiración
#     de M2 regresa esos asientos a DISPONIBLE. Aceptable para el proyecto.
#   - Alternativas descartadas: Azure Cache for Redis (≈ 16 USD/mes y ~20 min para crear/destruir,
#     rompe el ciclo desplegar/quitar) y Redis como app aparte (requiere ingress TCP, no hay en express).
#
# Réplicas máximas = 1 en los servicios: evita carreras al generar la PKI (M1) o la llave de firma
# (M4) en el primer arranque y en el encadenamiento de la bitácora (M6). Sobra para la demo.
# =================================================================================================

resource "azurerm_container_app" "svc" {
  for_each = toset(local.service_names)

  name                         = local.app_name[each.key]
  container_app_environment_id = azurerm_container_app_environment.this.id
  workload_profile_name        = "Consumption"
  resource_group_name          = azurerm_resource_group.this.name
  revision_mode                = "Single"
  tags                         = merge(local.tags, { modulo = local.modulo[each.key] })

  # Registro con las credenciales de ACR (no identidad administrada): en entornos express la
  # identidad administrada en la app falló con "managed identity bootstrap failed".
  registry {
    server               = azurerm_container_registry.this.login_server
    username             = azurerm_container_registry.this.admin_username
    password_secret_name = "acr-password"
  }

  secret {
    name  = "acr-password"
    value = azurerm_container_registry.this.admin_password
  }

  # Key Vault sigue siendo la fuente de los secretos (los crea Terraform ahí), pero la app recibe el
  # valor como secreto de Container Apps (cifrado en reposo): los entornos express no admiten
  # referencias directas a Key Vault (ExpressKeyVaultSecretsNotSupported).
  dynamic "secret" {
    for_each = local.app_secret_names[each.key]
    content {
      name  = secret.value
      value = azurerm_key_vault_secret.this[secret.value].value
    }
  }

  ingress {
    # HTTPS con certificado de Azure. Express no tiene ingress interno con descubrimiento ni HTTP
    # plano; quien llegue sin X-Gateway-Key / X-Internal-Key recibe 403 (GatewayGuard).
    external_enabled           = true
    target_port                = 8000
    transport                  = "http" # HTTP/1.1 (express no admite HTTP/2); incluye WebSocket
    allow_insecure_connections = false

    traffic_weight {
      latest_revision = true
      percentage      = 100
    }
  }

  template {
    min_replicas = var.always_on ? 1 : local.min_replicas[each.key]
    max_replicas = 1

    container {
      name  = each.key
      image = "${azurerm_container_registry.this.login_server}/boletos-${each.key}:${var.image_tag}"
      # catalog lleva Redis embebido (EMBEDDED_REDIS): más CPU y memoria.
      cpu    = each.key == "catalog" ? 0.5 : 0.25
      memory = each.key == "catalog" ? "1Gi" : "0.5Gi"

      dynamic "env" {
        for_each = each.key == "catalog" ? { EMBEDDED_REDIS = "1" } : {}
        content {
          name  = env.key
          value = env.value
        }
      }

      dynamic "env" {
        for_each = each.key == "catalog" ? { REDIS_PASSWORD = "redis-password" } : {}
        content {
          name        = env.key
          secret_name = env.value
        }
      }

      dynamic "env" {
        for_each = merge(local.common_env, each.key == "catalog" ? { LOCK_TTL_SECONDS = tostring(var.lock_ttl_seconds) } : {})
        content {
          name  = env.key
          value = env.value
        }
      }

      dynamic "env" {
        for_each = local.app_secret_refs[each.key]
        content {
          name        = env.key
          secret_name = env.value
        }
      }

      # Hasta 100 s para arrancar (create_all, PKI, CSR de M4 a M1 con reintentos).
      startup_probe {
        transport               = "HTTP"
        port                    = 8000
        path                    = "/health"
        interval_seconds        = 10
        timeout                 = 3
        failure_count_threshold = 10
      }

      readiness_probe {
        transport               = "HTTP"
        port                    = 8000
        path                    = "/health"
        interval_seconds        = 10
        timeout                 = 3
        failure_count_threshold = 3
      }

      liveness_probe {
        transport               = "HTTP"
        port                    = 8000
        path                    = "/health"
        interval_seconds        = 15
        timeout                 = 3
        failure_count_threshold = 5
      }
    }
  }

  # Los permisos deben existir antes de la primera revisión (descarga de imagen y lectura de
  # secretos), y la base de datos antes de que el servicio arranque.
  depends_on = [
    azurerm_role_assignment.apps_acr_pull,
    azurerm_role_assignment.apps_kv_secrets_user,
    azurerm_postgresql_flexible_server_database.svc,
    azurerm_postgresql_flexible_server_firewall_rule.azure_services,
    azurerm_postgresql_flexible_server_configuration.require_ssl,
  ]
}

# ------------------------------------------------------------------ Gateway (nginx + SPA)
# La puerta de entrada: https://<prefix>-gateway.<dominio-del-entorno> (HTTPS con certificado
# administrado por Azure). Es lo único que atiende a un navegador: los servicios exigen la llave
# que solo el gateway conoce.
resource "azurerm_container_app" "gateway" {
  name                         = local.app_name["gateway"]
  container_app_environment_id = azurerm_container_app_environment.this.id
  workload_profile_name        = "Consumption"
  resource_group_name          = azurerm_resource_group.this.name
  revision_mode                = "Single"
  tags                         = merge(local.tags, { modulo = "gateway" })

  registry {
    server               = azurerm_container_registry.this.login_server
    username             = azurerm_container_registry.this.admin_username
    password_secret_name = "acr-password"
  }

  secret {
    name  = "acr-password"
    value = azurerm_container_registry.this.admin_password
  }

  secret {
    name  = "gateway-shared-key"
    value = azurerm_key_vault_secret.this["gateway-shared-key"].value
  }

  ingress {
    external_enabled           = true
    target_port                = 8080
    transport                  = "http" # HTTP/1.1 con Upgrade para el WebSocket del mapa
    allow_insecure_connections = false

    traffic_weight {
      latest_revision = true
      percentage      = 100
    }
  }

  template {
    min_replicas = var.always_on ? max(1, var.gateway_min_replicas) : var.gateway_min_replicas
    max_replicas = 2

    container {
      name   = "gateway"
      image  = "${azurerm_container_registry.this.login_server}/boletos-gateway:${var.image_tag}"
      cpu    = 0.25
      memory = "0.5Gi"

      # nginx resuelve estos nombres en cada petición, así que el gateway no depende de que
      # los servicios ya existan para arrancar.
      dynamic "env" {
        for_each = { for s in local.service_names : "${upper(s)}_URL" => local.service_url[s] }
        content {
          name  = env.key
          value = env.value
        }
      }

      env {
        name        = "GATEWAY_SHARED_KEY"
        secret_name = "gateway-shared-key"
      }

      startup_probe {
        transport               = "HTTP"
        port                    = 8080
        path                    = "/healthz"
        interval_seconds        = 5
        timeout                 = 3
        failure_count_threshold = 10
      }

      readiness_probe {
        transport               = "HTTP"
        port                    = 8080
        path                    = "/healthz"
        interval_seconds        = 10
        timeout                 = 3
        failure_count_threshold = 3
      }

      liveness_probe {
        transport               = "HTTP"
        port                    = 8080
        path                    = "/healthz"
        interval_seconds        = 15
        timeout                 = 3
        failure_count_threshold = 5
      }
    }
  }

  depends_on = [azurerm_role_assignment.apps_acr_pull]
}
