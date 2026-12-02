variable "subscription_id" {
  description = "ID de la suscripción de Azure. null = usar la variable de entorno ARM_SUBSCRIPTION_ID."
  type        = string
  default     = null
}

variable "prefix" {
  description = "Prefijo de todos los nombres (2–12 minúsculas/dígitos). Cámbialo si dos personas despliegan en la misma suscripción."
  type        = string
  default     = "boletos"

  validation {
    # Límites: Container App ≤ 32, Key Vault ≤ 24, ACR solo alfanumérico.
    condition     = can(regex("^[a-z][a-z0-9]{1,11}$", var.prefix))
    error_message = "prefix debe tener 2 a 12 caracteres: minúsculas y dígitos, empezando con letra."
  }
}

variable "location" {
  description = "Región de Azure. Si mexicocentral no tiene algún servicio o la suscripción de estudiante la restringe, usa southcentralus o eastus."
  type        = string
  default     = "mexicocentral"
}

variable "postgres_location" {
  description = "Región solo para PostgreSQL (null = la misma que location). Útil si Flexible Server está restringido en la región principal."
  type        = string
  default     = null
}

variable "image_tag" {
  description = "Etiqueta de las imágenes en ACR (azure-up.sh usa el SHA corto de git o una marca de tiempo)."
  type        = string
  default     = "latest"
}

variable "always_on" {
  description = "true = todas las apps con mínimo 1 réplica (sin arranques en frío). Recomendado el día de la demo."
  type        = bool
  default     = false
}

variable "gateway_min_replicas" {
  description = "Réplicas mínimas del gateway (1 = la página responde al instante)."
  type        = number
  default     = 1
}

variable "demo_seed" {
  description = "Crear datos de demostración al arrancar (DEMO_SEED=1)."
  type        = bool
  default     = true
}

variable "admin_email" {
  description = "Correo del administrador inicial (M1)."
  type        = string
  default     = "admin@boletos.mx"
}

variable "staff_email" {
  description = "Correo del usuario staff inicial (M1)."
  type        = string
  default     = "staff@boletos.mx"
}

variable "lock_ttl_seconds" {
  description = "Vigencia del bloqueo de asientos en segundos (M2, RF-45)."
  type        = number
  default     = 600
}

variable "postgres_sku" {
  description = "SKU de PostgreSQL Flexible Server. B_Standard_B1ms es el burstable más pequeño."
  type        = string
  default     = "B_Standard_B1ms"
}

variable "postgres_storage_mb" {
  description = "Almacenamiento de PostgreSQL en MB (32768 = mínimo)."
  type        = number
  default     = 32768
}

variable "stripe_secret_key" {
  description = "Llave secreta de Stripe (modo test). Vacía = M3 en modo simulado."
  type        = string
  default     = ""
  sensitive   = true
}

variable "stripe_publishable_key" {
  description = "Llave publicable de Stripe (pk_test_...). Solo se usa si stripe_secret_key no está vacía."
  type        = string
  default     = ""
}

variable "stripe_webhook_secret" {
  description = "Secreto del webhook de Stripe (whsec_...). Vacío = se genera uno aleatorio (sirve para el modo simulado)."
  type        = string
  default     = ""
  sensitive   = true
}

variable "kv_secret_officer_ids" {
  description = "Object IDs adicionales (usuarios o service principals) con permiso de leer/escribir secretos del Key Vault. Quien ejecuta Terraform siempre se incluye."
  type        = list(string)
  default     = []
}

variable "tags" {
  description = "Etiquetas adicionales para todos los recursos."
  type        = map(string)
  default     = {}
}
