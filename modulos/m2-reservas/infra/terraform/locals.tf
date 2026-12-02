locals {
  suffix            = random_string.suffix.result
  postgres_location = coalesce(var.postgres_location, var.location)
  pg_admin          = "boletosadmin"

  tags = merge({
    proyecto       = "boletos-cripto2"
    gestionado_por = "terraform"
  }, var.tags)

  # Microservicios (CONTRATOS §0). El nombre de carpeta = nombre de imagen = nombre de base de datos.
  service_names = ["identity", "catalog", "payments", "issuance", "wallet", "access"]
  modulo        = { identity = "M1", catalog = "M2", payments = "M3", issuance = "M4", wallet = "M5", access = "M6" }

  # Réplicas mínimas. identity, catalog y access se quedan en 1: tareas en segundo plano
  # (expiración de bloqueos cada 3 s), WebSocket del mapa y SSE del aforo. El resto escala a 0.
  min_replicas = { identity = 1, catalog = 1, payments = 0, issuance = 0, wallet = 0, access = 1 }

  # Nombres de las Container Apps (minúsculas, ≤ 32) y URLs de cada servicio. Se calculan a partir
  # del dominio del entorno (no de los recursos de cada app) para evitar dependencias circulares:
  # cada servicio recibe las URLs de todos los demás.
  # Son las URLs públicas HTTPS: en los entornos express (Azure for Students) no hay descubrimiento
  # de servicios interno ni HTTP sin TLS, y las apps se llaman por su URL pública. Lo que impide
  # saltarse el gateway es GatewayGuard: sin X-Gateway-Key o X-Internal-Key válida, 403.
  app_name        = { for s in concat(local.service_names, ["gateway"]) : s => "${var.prefix}-${s}" }
  apps_domain     = azurerm_container_app_environment.this.default_domain
  service_url     = { for s in local.service_names : s => "https://${local.app_name[s]}.${local.apps_domain}" }
  public_base_url = "https://${local.app_name["gateway"]}.${local.apps_domain}"

  # Stripe es opcional: sin llave secreta, M3 trabaja en modo simulado y no se crean esos secretos.
  stripe_enabled = nonsensitive(var.stripe_secret_key != "")

  # --- Secretos ------------------------------------------------------------------------------
  # Nombre en Key Vault / Container Apps = variable de entorno en minúsculas con guiones.
  random_key_envs = ["PKI_KEK", "PEPPER", "LOCK_HMAC_KEY", "MAP_HMAC_KEY", "PAYMENTS_KEK", "ISSUANCE_KEK", "QR_MASTER_KEY", "LEDGER_KEY"]

  # Secretos de cada servicio según su columna "Dueño" en CONTRATOS §2 (mínimo privilegio:
  # cada app solo referencia lo suyo). DATABASE_URL, INTERNAL_API_KEY y GATEWAY_SHARED_KEY se
  # agregan a todos.
  service_secret_envs = {
    identity = ["PKI_KEK", "PEPPER", "ADMIN_EMAIL", "ADMIN_PASSWORD", "STAFF_EMAIL", "STAFF_PASSWORD"]
    catalog  = ["LOCK_HMAC_KEY", "MAP_HMAC_KEY", "REDIS_URL"]
    payments = concat(["PAYMENTS_KEK", "STRIPE_WEBHOOK_SECRET"], local.stripe_enabled ? ["STRIPE_SECRET_KEY", "STRIPE_PUBLISHABLE_KEY"] : [])
    issuance = ["ISSUANCE_KEK"]
    wallet   = ["QR_MASTER_KEY"]
    access   = ["QR_MASTER_KEY", "LEDGER_KEY"]
  }

  # env → nombre del secreto, por servicio.
  app_secret_refs = {
    for s in local.service_names : s => merge(
      { DATABASE_URL = "database-url-${s}", INTERNAL_API_KEY = "internal-api-key", GATEWAY_SHARED_KEY = "gateway-shared-key" },
      { for e in local.service_secret_envs[s] : e => lower(replace(e, "_", "-")) },
    )
  }

  # Secretos declarados en cada Container App (catalog también necesita el de su Redis embebido).
  app_secret_names = {
    for s in local.service_names : s => toset(concat(
      values(local.app_secret_refs[s]),
      s == "catalog" ? ["redis-password"] : [],
    ))
  }

  # Variables NO secretas comunes (CONTRATOS §2).
  common_env = merge(
    { for s in local.service_names : "${upper(s)}_URL" => local.service_url[s] },
    {
      DEMO_SEED       = var.demo_seed ? "1" : "0"
      PUBLIC_BASE_URL = local.public_base_url
    },
  )
}
