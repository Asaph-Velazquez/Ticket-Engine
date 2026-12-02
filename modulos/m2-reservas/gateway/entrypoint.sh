#!/bin/sh
# Renderiza la configuración del gateway y arranca nginx (o el comando recibido, p. ej. "nginx -t").
#
# Variables:
#   IDENTITY_URL … ACCESS_URL  URL base de cada servicio, sin ruta (http://identity:8000,
#                              http://boletos-identity.internal.<dominio>). Default: nombres de compose.
#   NGINX_RESOLVER             Servidores DNS para nginx. Default: los "nameserver" de /etc/resolv.conf.
#   TRUSTED_PROXY_CIDRS        Redes de las que se acepta X-Forwarded-For (ingress de Azure / Docker).
#   GATEWAY_SHARED_KEY         Llave que nginx manda en X-Gateway-Key a cada servicio (Azure). Vacía en
#                              local: entonces no se manda y los servicios no la exigen.
set -eu

TEMPLATE="${GATEWAY_TEMPLATE:-/etc/nginx/boletos/gateway.conf.template}"
OUT="${GATEWAY_CONF:-/etc/nginx/conf.d/gateway.conf}"

log() { echo "[gateway] $*" >&2; }
die() { log "ERROR: $*"; exit 1; }

# --- URLs de los servicios ----------------------------------------------------------------------
# Con variables en proxy_pass, una URL con ruta (p. ej. "http://x:8000/") reemplazaría la URI de
# cada petición; por eso se exige esquema://host[:puerto] y se quita la diagonal final.
normaliza_url() {
  nombre="$1"; defecto="$2"
  eval "valor=\${$nombre:-}"
  [ -n "$valor" ] || valor="$defecto"
  valor="${valor%/}"
  printf '%s' "$valor" | grep -Eq '^https?://[A-Za-z0-9._-]+(:[0-9]{1,5})?$' \
    || die "$nombre debe ser http(s)://host[:puerto] sin ruta (recibido: '$valor')"
  eval "$nombre=\$valor"
  export "${nombre?}"
}
normaliza_url IDENTITY_URL http://identity:8000
normaliza_url CATALOG_URL  http://catalog:8000
normaliza_url PAYMENTS_URL http://payments:8000
normaliza_url ISSUANCE_URL http://issuance:8000
normaliza_url WALLET_URL   http://wallet:8000
normaliza_url ACCESS_URL   http://access:8000

# --- Resolver DNS -------------------------------------------------------------------------------
# docker compose: 127.0.0.11 (DNS embebido). Azure Container Apps: el DNS del entorno.
# Se prefieren servidores IPv4; IPv6 solo si no hay otro (entre corchetes, como pide nginx).
if [ -z "${NGINX_RESOLVER:-}" ] && [ -r /etc/resolv.conf ]; then
  NGINX_RESOLVER="$(awk '$1 == "nameserver" && $2 !~ /:/ { printf "%s ", $2 }' /etc/resolv.conf)"
  if [ -z "$NGINX_RESOLVER" ]; then
    NGINX_RESOLVER="$(awk '$1 == "nameserver" { ip = $2; sub(/%.*/, "", ip); printf "[%s] ", ip }' /etc/resolv.conf)"
  fi
fi
resolvers=""
set -f  # sin expansión de comodines al partir la lista por espacios
for r in ${NGINX_RESOLVER:-}; do
  printf '%s' "$r" | grep -Eq '^(\[[0-9A-Fa-f:]+\]|[0-9A-Za-z][0-9A-Za-z.:-]*)$' || die "resolver inválido: '$r'"
  resolvers="$resolvers $r"
done
set +f
NGINX_RESOLVER="${resolvers# }"
if [ -z "$NGINX_RESOLVER" ]; then
  log "AVISO: no hay nameserver en /etc/resolv.conf; se usa 127.0.0.11"
  NGINX_RESOLVER="127.0.0.11"
fi
export NGINX_RESOLVER

# --- Proxies de confianza para la IP real del cliente --------------------------------------------
TRUSTED_PROXY_CIDRS="${TRUSTED_PROXY_CIDRS:-10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 100.64.0.0/10 127.0.0.1/32}"
REAL_IP_DIRECTIVES=""
for cidr in $TRUSTED_PROXY_CIDRS; do
  printf '%s' "$cidr" | grep -Eq '^[0-9A-Fa-f:.]+(/[0-9]{1,3})?$' || die "CIDR inválido en TRUSTED_PROXY_CIDRS: '$cidr'"
  REAL_IP_DIRECTIVES="${REAL_IP_DIRECTIVES}set_real_ip_from ${cidr};
"
done
export REAL_IP_DIRECTIVES

# --- Llave del gateway ----------------------------------------------------------------------------
# Va literal dentro de la configuración de nginx: solo se aceptan caracteres seguros.
GATEWAY_SHARED_KEY="${GATEWAY_SHARED_KEY:-}"
# Vacía es válida (local / Docker). Con grep no: sin ninguna línea de entrada, grep no "coincide".
case "$GATEWAY_SHARED_KEY" in
  *[!A-Za-z0-9_-]*) die "GATEWAY_SHARED_KEY solo admite letras, dígitos, '-' y '_'" ;;
esac
export GATEWAY_SHARED_KEY

# --- Render -------------------------------------------------------------------------------------
# Lista explícita: las variables propias de nginx ($host, $uri, …) no se tocan.
mkdir -p /tmp/nginx
# shellcheck disable=SC2016 # la lista de variables va literal para envsubst
envsubst '${NGINX_RESOLVER} ${REAL_IP_DIRECTIVES} ${GATEWAY_SHARED_KEY} ${IDENTITY_URL} ${CATALOG_URL} ${PAYMENTS_URL} ${ISSUANCE_URL} ${WALLET_URL} ${ACCESS_URL}' \
  < "$TEMPLATE" > "$OUT"

log "resolver DNS: $NGINX_RESOLVER"
log "M1 $IDENTITY_URL | M2 $CATALOG_URL | M3 $PAYMENTS_URL"
log "M4 $ISSUANCE_URL | M5 $WALLET_URL | M6 $ACCESS_URL"
if [ -n "$GATEWAY_SHARED_KEY" ]; then log "X-Gateway-Key: activa"; else log "X-Gateway-Key: no configurada"; fi

if [ "$#" -eq 0 ]; then
  set -- nginx -g "daemon off;"
fi
exec "$@"
