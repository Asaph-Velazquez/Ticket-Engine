#!/usr/bin/env bash
# Funciones compartidas por scripts/azure-up.sh y scripts/azure-down.sh (se carga con "source").
# shellcheck disable=SC2034  # algunas variables se usan en los scripts que cargan este archivo

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TF_DIR="$ROOT/infra/terraform"
LOG_DIR="$ROOT/.dev/deploy-logs"   # .dev/ ya está en .gitignore y en .dockerignore
SERVICES=(identity catalog payments issuance wallet access)
PROVIDERS=(Microsoft.App Microsoft.OperationalInsights Microsoft.ContainerRegistry Microsoft.KeyVault
           Microsoft.DBforPostgreSQL Microsoft.ManagedIdentity)
export CHECKPOINT_DISABLE=1   # sin consultas de versión a HashiCorp en cada comando
TAG_PROYECTO="boletos-cripto2"   # coincide con local.tags.proyecto en Terraform

if [ -t 1 ]; then
  C_PASO=$'\033[1;35m'; C_INFO=$'\033[1;36m'; C_OK=$'\033[1;32m'; C_WARN=$'\033[1;33m'; C_ERR=$'\033[1;31m'; C_0=$'\033[0m'
else
  C_PASO=""; C_INFO=""; C_OK=""; C_WARN=""; C_ERR=""; C_0=""
fi
paso() { printf '\n%s==> %s%s\n' "$C_PASO" "$*" "$C_0"; }
info() { printf '%s[info]%s %s\n' "$C_INFO" "$C_0" "$*"; }
ok()   { printf '%s[ ok ]%s %s\n' "$C_OK" "$C_0" "$*"; }
warn() { printf '%s[aviso]%s %s\n' "$C_WARN" "$C_0" "$*" >&2; }
die()  { printf '%s[error]%s %s\n' "$C_ERR" "$C_0" "$*" >&2; exit 1; }

# az en Git Bash (Windows) devuelve CRLF: se limpia siempre.
azq() { az "$@" | tr -d '\r'; }
tf()  { terraform -chdir="$TF_DIR" "$@"; }

require_tools() {
  command -v az >/dev/null 2>&1 || die "No se encontró Azure CLI (az). Instálalo: https://learn.microsoft.com/cli/azure/install-azure-cli"
  command -v terraform >/dev/null 2>&1 || die "No se encontró Terraform ≥ 1.6. Instálalo: https://developer.hashicorp.com/terraform/install"
  local v
  # Sin "head": con pipefail, head cierra la tubería, terraform recibe SIGPIPE y set -e aborta sin mensaje.
  v="$(terraform version 2>/dev/null | sed -nE '1s/^Terraform v([0-9.]+).*/\1/p' || true)"
  [ -n "$v" ] || die "No se pudo leer la versión de Terraform (terraform version)"
  if [ "$(printf '%s\n%s\n' "1.6.0" "$v" | sort -V | head -1)" != "1.6.0" ]; then
    die "Se necesita Terraform ≥ 1.6 (tienes $v)"
  fi
  ok "Azure CLI y Terraform $v disponibles"
}

az_login_check() {
  if ! az account show >/dev/null 2>&1; then
    die "No hay sesión de Azure CLI. Ejecuta primero:  az login"
  fi
  if [ -n "${AZ_SUBSCRIPTION:-}" ]; then
    az account set --subscription "$AZ_SUBSCRIPTION" || die "No se pudo seleccionar la suscripción '$AZ_SUBSCRIPTION'"
  fi
  SUB_ID="$(azq account show --query id -o tsv)"
  SUB_NAME="$(azq account show --query name -o tsv)"
  if [ -n "${ARM_SUBSCRIPTION_ID:-}" ] && [ "$ARM_SUBSCRIPTION_ID" != "$SUB_ID" ]; then
    warn "ARM_SUBSCRIPTION_ID ($ARM_SUBSCRIPTION_ID) ≠ suscripción activa de az ($SUB_ID). Terraform usará ARM_SUBSCRIPTION_ID."
  fi
  export ARM_SUBSCRIPTION_ID="${ARM_SUBSCRIPTION_ID:-$SUB_ID}"
  ok "Suscripción: $SUB_NAME ($ARM_SUBSCRIPTION_ID)"
}

register_providers() {
  local ns state pending=()
  for ns in "${PROVIDERS[@]}"; do
    state="$(azq provider show -n "$ns" --query registrationState -o tsv 2>/dev/null || echo NotRegistered)"
    if [ "$state" = "Registered" ]; then
      ok "$ns registrado"
    else
      info "Registrando $ns (estado: $state)…"
      az provider register -n "$ns" >/dev/null || die "No se pudo registrar $ns (¿permisos de Owner/Contributor en la suscripción?)"
      pending+=("$ns")
    fi
  done
  local i
  for ns in "${pending[@]}"; do
    for i in $(seq 1 60); do
      state="$(azq provider show -n "$ns" --query registrationState -o tsv 2>/dev/null || true)"
      [ "$state" = "Registered" ] && break
      sleep 10
    done
    [ "$state" = "Registered" ] || die "$ns sigue en '$state' después de 10 min. Reintenta más tarde."
    ok "$ns registrado"
  done
}

# Estado local por defecto; remoto si TF_BACKEND_CONFIG apunta a un archivo .hcl (docs/DESPLIEGUE.md §8).
tf_init() {
  local backend_tf="$TF_DIR/backend_remote.tf"
  if [ -n "${TF_BACKEND_CONFIG:-}" ]; then
    [ -f "$TF_BACKEND_CONFIG" ] || die "TF_BACKEND_CONFIG=$TF_BACKEND_CONFIG no existe"
    local cfg
    cfg="$(cd "$(dirname "$TF_BACKEND_CONFIG")" && pwd)/$(basename "$TF_BACKEND_CONFIG")"
    printf '# Generado por scripts/azure-*.sh porque TF_BACKEND_CONFIG está definida. No lo subas a git.\nterraform {\n  backend "azurerm" {}\n}\n' > "$backend_tf"
    info "Estado remoto (azurerm) con $cfg"
    tf init -input=false -reconfigure -backend-config="$cfg" >/dev/null || die "terraform init falló"
  else
    if [ -f "$backend_tf" ]; then
      die "Existe $backend_tf (estado remoto) pero TF_BACKEND_CONFIG no está definida. Defínela o borra ese archivo para usar estado local."
    fi
    info "Estado local: $TF_DIR/terraform.tfstate (contiene secretos: no lo compartas ni lo subas a git)"
    tf init -input=false >/dev/null || die "terraform init falló (¿hay acceso a registry.terraform.io?)"
  fi
  ok "terraform init"
}

# Lee un output; si no existe (p. ej. tras un apply con -target) intenta leer el atributo del estado.
tf_output() {
  local v
  if v="$(tf output -raw "$1" 2>/dev/null)" && [ -n "$v" ]; then
    printf '%s' "${v//$'\r'/}"
    return 0
  fi
  return 1
}

tf_state_attr() {  # tf_state_attr <dirección> <atributo>
  tf state show -no-color "$1" 2>/dev/null | sed -n -E "s/^[[:space:]]+$2[[:space:]]+= \"(.*)\"$/\1/p" | sed -n 1p
}

confirmar() {  # confirmar "<texto esperado>" "<mensaje>"
  local esperado="$1" respuesta
  [ -t 0 ] || die "Se necesita confirmación interactiva; usa --yes para no preguntar."
  read -r -p "$2 " respuesta
  [ "$respuesta" = "$esperado" ] || die "Cancelado (se esperaba '$esperado')."
}
