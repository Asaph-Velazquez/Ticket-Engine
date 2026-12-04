#!/usr/bin/env bash
# Levanta el sistema de boletaje completo (Módulos 1 a 6 + gateway) con Docker y muestra
# las direcciones y las credenciales de prueba. Equivalente de run.ps1 para macOS y Linux.
# Requiere Docker Desktop (o Docker Engine con el plugin compose) y curl.
#
#   ./run.sh                       construye, levanta y muestra credenciales
#   ./run.sh --no-build            levanta sin reconstruir
#   ./run.sh --down                apaga todo (los datos se conservan)
#   ./run.sh --sin-credenciales    no imprime contraseñas en pantalla
#   ./run.sh --logs                sigue los logs al terminar
#   ./run.sh --solo-m4 [--neon]    modo anterior: solo Ticket Engine (M4)
#
# Si los contenedores ya existen y nada cambió, solo se levantan (no se recrean).
# Las credenciales son SOLO de este entorno local: se generan al azar en .secrets/ (ignorado por git).
set -euo pipefail

cd "$(dirname "$0")"

NO_BUILD=0; LOGS=0; DOWN=0; SIN_CRED=0; SOLO_M4=0; NEON=0
for arg in "$@"; do
  case "$arg" in
    --no-build) NO_BUILD=1 ;;
    --logs) LOGS=1 ;;
    --down) DOWN=1 ;;
    --sin-credenciales) SIN_CRED=1 ;;
    --solo-m4) SOLO_M4=1 ;;
    --neon) NEON=1 ;;
    -h|--help) sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "Opción desconocida: $arg (usa --help)" >&2; exit 2 ;;
  esac
done

if [ -t 1 ]; then
  C_CYAN=$'\033[36m'; C_GREEN=$'\033[32m'; C_YELLOW=$'\033[33m'; C_GRAY=$'\033[90m'; C_RESET=$'\033[0m'
else
  C_CYAN=''; C_GREEN=''; C_YELLOW=''; C_GRAY=''; C_RESET=''
fi
info()  { printf '%s%s%s\n' "$C_CYAN" "$*" "$C_RESET"; }
ok()    { printf '%s%s%s\n' "$C_GREEN" "$*" "$C_RESET"; }
warn()  { printf '%sAVISO: %s%s\n' "$C_YELLOW" "$*" "$C_RESET" >&2; }
die()   { printf 'ERROR: %s\n' "$*" >&2; exit 1; }

if [ "$NEON" = 1 ] && [ "$SOLO_M4" = 0 ]; then die '--neon solo aplica con --solo-m4 (la base de Neon es la de M4).'; fi

if [ "$SOLO_M4" = 1 ]; then
  if [ "$NEON" = 1 ]; then COMPOSE=(-f docker-compose.yml -f docker-compose.neon.yml); else COMPOSE=(); fi
else
  COMPOSE=(-f docker-compose.yml -f docker-compose.sistema.yml)
fi

compose() { docker compose ${COMPOSE[@]+"${COMPOSE[@]}"} "$@"; }

read_secret() { [ -f "$1" ] && tr -d '\r\n' < "$1" || true; }

json_escape() { printf '%s' "$1" | sed -e 's/\\/\\\\/g' -e 's/"/\\"/g'; }

json_field() { # json_field <campo> <json>: valor de texto de un campo de primer nivel
  printf '%s' "$2" | sed -n "s/.*\"$1\"[[:space:]]*:[[:space:]]*\"\([^\"]*\)\".*/\1/p"
}

show_credential() { # show_credential <etiqueta> <usuario|''> <archivo>
  local label="$1" user="$2" file="$3" value secret
  value="$(read_secret "$file")"
  if [ -z "$value" ]; then secret="(no existe $file)"
  elif [ "$SIN_CRED" = 1 ]; then secret="ver $file"
  else secret="$value"; fi
  if [ -n "$user" ]; then
    printf '  %-26s%s%s%s  /  %s%s%s\n' "$label" "$C_YELLOW" "$user" "$C_RESET" "$C_YELLOW" "$secret" "$C_RESET"
  else
    printf '  %-26s%s%s%s\n' "$label" "$C_YELLOW" "$secret" "$C_RESET"
  fi
}

new_demo_password() {
  printf 'Demo-%s-7k' "$(head -c 18 /dev/urandom | base64 | tr -d '=\n' | tr '+/' 'xy')"
}

# Crea (una sola vez) las cuentas de prueba de comprador y de personal de puerta en M1.
initialize_demo_accounts() {
  local m1='http://localhost:8000' admin_pw login token refresh
  admin_pw="$(read_secret .secrets/sistema/m1-admin-password)"
  if [ -z "$admin_pw" ]; then warn 'No se encontró la contraseña del administrador de M1; no se crearon cuentas de prueba.'; return 0; fi
  if [ -f .secrets/sistema/demo-comprador-password ] && [ -f .secrets/sistema/demo-puerta-password ]; then return 0; fi

  if ! login="$(curl -fsS -X POST "$m1/auth/login" -H 'Content-Type: application/json' \
        -d "{\"email\":\"admin@example.com\",\"password\":\"$(json_escape "$admin_pw")\"}")"; then
    warn 'No se pudo entrar a M1 como administrador para crear las cuentas de prueba.'; return 0
  fi
  token="$(json_field access_token "$login")"; refresh="$(json_field refresh_token "$login")"

  create_account() { # create_account <correo> <nombre> <rol> <archivo>
    local email="$1" nombre="$2" role="$3" file="$4" pw status
    [ -f "$file" ] && return 0
    pw="$(new_demo_password)"
    # Se guarda antes de crearla para no perderla si algo se interrumpe.
    (umask 077; printf '%s' "$pw" > "$file")
    status="$(curl -sS -o /dev/null -w '%{http_code}' -X POST "$m1/admin/users" \
      -H "Authorization: Bearer $token" -H 'Content-Type: application/json' \
      -d "{\"email\":\"$email\",\"nombre\":\"$nombre\",\"password\":\"$pw\",\"role\":\"$role\"}" || echo 000)"
    if [ "$status" = 201 ]; then
      printf '%s  Cuenta de prueba creada: %s%s\n' "$C_GRAY" "$email" "$C_RESET"
    else
      rm -f "$file"
      if [ "$status" = 409 ]; then
        warn "$email ya existía en M1 pero falta su archivo de contraseña. Créala con otro correo desde /admin/eventos#usuarios."
      else
        warn "No se pudo crear $email (HTTP $status)."
      fi
    fi
  }
  create_account comprador.demo@example.com 'Comprador de prueba' buyer .secrets/sistema/demo-comprador-password
  create_account puerta.demo@example.com 'Personal de puerta' staff .secrets/sistema/demo-puerta-password

  curl -fsS -o /dev/null -X POST "$m1/auth/logout" -H "Authorization: Bearer $token" \
    -H 'Content-Type: application/json' -d "{\"refresh_token\":\"$refresh\"}" 2>/dev/null || true
}

# ---------------- Apagar ----------------
if [ "$DOWN" = 1 ]; then
  compose down
  ok 'Sistema detenido. Los datos se conservan en los volúmenes de Docker.'
  exit 0
fi

command -v docker >/dev/null 2>&1 || die 'Docker no está disponible en PATH. Instala Docker Desktop y vuelve a ejecutar este script.'
docker info >/dev/null 2>&1 || die 'Docker no está corriendo. Abre Docker Desktop, espera a que diga "Engine running" y vuelve a ejecutar este script.'
command -v curl >/dev/null 2>&1 || die 'Falta curl.'

UP_ARGS=(up -d --wait)
[ "$NO_BUILD" = 1 ] || UP_ARGS+=(--build)

# ---------------- Solo M4 (modo anterior) ----------------
if [ "$SOLO_M4" = 1 ]; then
  if [ "$NEON" = 1 ] && [ ! -f .env ]; then die 'Falta .env. Copia .env.example a .env y pega las cadenas de Neon de m4_owner y m4_app.'; fi
  info 'Inicializando secretos de M4...'
  compose --profile tools run --rm secrets-init
  if [ "$NEON" = 1 ]; then UP_ARGS+=(migrate app web); else UP_ARGS+=(db migrate app web); fi
  info 'Construyendo y levantando Ticket Engine (M4)...'
  compose "${UP_ARGS[@]}"
  echo
  ok 'Ticket Engine (M4) disponible:'
  echo '  Panel web: http://localhost:8085'
  echo '  API:       http://localhost:8084/actuator/health'
  echo
  show_credential 'Token del panel M4' '' .secrets/admin-token
  [ "$LOGS" = 0 ] || compose logs -f app web
  exit 0
fi

# ---------------- Sistema completo ----------------
info 'Inicializando secretos de M4 y del sistema...'
compose --profile tools run --build --rm secrets-init
compose --profile tools run --rm sistema-secrets

UP_ARGS+=(db migrate app web m1-db m1-redis m1-migrate m1-auth m4-pki-enroll
          m2-redis m2-catalog m3-pagos m6-db m6-validator gateway)
info 'Construyendo y levantando los 6 módulos (la primera vez tarda varios minutos)...'
compose "${UP_ARGS[@]}"

info 'Preparando cuentas de prueba...'
initialize_demo_accounts

PORT="${SISTEMA_PORT:-8088}"
echo
ok '==================  SISTEMA LISTO  =================='
echo
info 'Direcciones'
echo "  Inicio (cartelera)        http://localhost:$PORT/"
echo "  Administración            http://localhost:$PORT/admin/eventos   (eventos, usuarios, escáneres, certificados)"
echo "  Wallet (M5)               http://localhost:$PORT/wallet/"
echo '  Validador en puerta (M6)  http://localhost:4000'
echo '  Panel M1 independiente    http://localhost:8000/ui/'
echo '  Panel M4 (Ticket Engine)  http://localhost:8085'
echo
info 'Credenciales (solo para este entorno local)'
show_credential 'Administrador' admin@example.com .secrets/sistema/m1-admin-password
show_credential 'Comprador (compra/Wallet)' comprador.demo@example.com .secrets/sistema/demo-comprador-password
show_credential 'Puerta (validador M6)' puerta.demo@example.com .secrets/sistema/demo-puerta-password
show_credential 'Token del panel M4' '' .secrets/admin-token
echo
echo 'Recorrido: elige un evento en el inicio, compra con la cuenta de comprador (pago simulado),'
echo 'abre la Wallet con la misma cuenta y valida el QR en el validador con la cuenta de puerta.'
printf '%sPara apagar: ./run.sh --down%s\n' "$C_GRAY" "$C_RESET"

[ "$LOGS" = 0 ] || compose logs -f app m1-auth m2-catalog m3-pagos m6-validator gateway
