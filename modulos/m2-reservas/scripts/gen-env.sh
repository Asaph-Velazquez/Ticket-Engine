#!/usr/bin/env bash
# Genera .env (raíz del repo) con secretos aleatorios para docker compose.
#   scripts/gen-env.sh            # crea .env si no existe (idempotente)
#   scripts/gen-env.sh --force    # lo regenera (¡invalida datos cifrados en el volumen de PostgreSQL!)
# Mismo formato de secretos que scripts/dev-infra.sh: base64 estándar de 32 bytes (CONTRATOS §2).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
ENVF="$ROOT/.env"

if [ -f "$ENVF" ] && [ "${1:-}" != "--force" ]; then
  echo "[env] $ENVF ya existe; no se toca (usa --force para regenerarlo)."
  exit 0
fi
if [ -f "$ENVF" ]; then
  echo "[env] AVISO: regenerando $ENVF. Borra también el volumen: docker compose down -v"
fi

if command -v python3 >/dev/null 2>&1; then
  b64_32() { python3 -c "import os,base64;print(base64.b64encode(os.urandom(32)).decode())"; }
  hex()    { python3 -c "import secrets,sys;print(secrets.token_hex(int(sys.argv[1])))" "$1"; }
elif command -v openssl >/dev/null 2>&1; then
  b64_32() { openssl rand -base64 32; }
  hex()    { openssl rand -hex "$1"; }
else
  echo "[env] ERROR: se necesita python3 u openssl para generar secretos" >&2
  exit 1
fi
# Contraseña demo: ≥ 12 caracteres con letras y dígitos (política de M1, RF-01) y sin "$".
demo_pass() { echo "$1-$(hex 6)-$(( RANDOM % 90 + 10 ))"; }

umask 077
cat > "$ENVF" <<EOF
# Secretos SOLO para docker compose (local). En Azure vienen de Key Vault. NO subir a git.
# Generado por scripts/gen-env.sh el $(date -u +%Y-%m-%dT%H:%M:%SZ)

# --- Infraestructura ---
POSTGRES_USER=boletos
POSTGRES_PASSWORD=$(hex 24)
REDIS_PASSWORD=$(hex 24)
GATEWAY_PORT=8080
PUBLIC_BASE_URL=http://localhost:8080
DEMO_SEED=1

# --- Servicio a servicio ---
INTERNAL_API_KEY=$(python3 -c "import secrets;print(secrets.token_urlsafe(32))" 2>/dev/null || hex 32)

# --- M1 identity ---
PKI_KEK=$(b64_32)
PEPPER=$(b64_32)
ADMIN_EMAIL=admin@boletos.mx
ADMIN_PASSWORD=$(demo_pass Admin)
STAFF_EMAIL=staff@boletos.mx
STAFF_PASSWORD=$(demo_pass Staff)

# --- M2 catalog ---
LOCK_HMAC_KEY=$(b64_32)
MAP_HMAC_KEY=$(b64_32)
LOCK_TTL_SECONDS=600

# --- M3 payments (Stripe opcional: vacío = modo simulado) ---
PAYMENTS_KEK=$(b64_32)
STRIPE_WEBHOOK_SECRET=whsec_$(hex 24)
STRIPE_SECRET_KEY=
STRIPE_PUBLISHABLE_KEY=

# --- M4 issuance ---
ISSUANCE_KEK=$(b64_32)

# --- M5 wallet y M6 access ---
QR_MASTER_KEY=$(b64_32)
LEDGER_KEY=$(b64_32)
EOF

echo "[env] Creado $ENVF (permisos 600)."
echo "[env] Credenciales demo: grep -E '^(ADMIN|STAFF)_' .env"
