#!/usr/bin/env bash
# Levanta PostgreSQL y Redis locales (sin Docker) y genera .env.dev con secretos aleatorios.
# Idempotente: si ya están arriba, no hace nada.
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DATA="$ROOT/.dev"
mkdir -p "$DATA"
exec 9>"$DATA/infra-v2.lock"
flock 9

PGBIN="$(ls -d /usr/lib/postgresql/*/bin 2>/dev/null | sort -V | tail -1 || true)"
[ -n "$PGBIN" ] && export PATH="$PGBIN:$PATH"
PGDATA="$DATA/pg"
PGPORT="${PGPORT:-5432}"

if [ ! -s "$PGDATA/PG_VERSION" ]; then
  echo "[infra] Inicializando PostgreSQL en $PGDATA"
  if [ "$(id -u)" = "0" ]; then
    id -u boletos >/dev/null 2>&1 || useradd -M -s /bin/bash boletos
    mkdir -p "$PGDATA" && chown -R boletos "$DATA"
    su boletos -c "$PGBIN/initdb -D '$PGDATA' -U postgres --auth=trust -E UTF8" >/dev/null
  else
    initdb -D "$PGDATA" -U postgres --auth=trust -E UTF8 >/dev/null
  fi
fi

if ! pg_isready -h 127.0.0.1 -p "$PGPORT" -q; then
  echo "[infra] Arrancando PostgreSQL :$PGPORT"
  CMD="$PGBIN/pg_ctl -D '$PGDATA' -o '-p $PGPORT -k /tmp -c listen_addresses=127.0.0.1' -l '$DATA/pg.log' -w start"
  if [ "$(id -u)" = "0" ]; then chown -R boletos "$DATA"; su boletos -c "$CMD" >/dev/null 9>&-; else eval "$CMD" >/dev/null 9>&-; fi
fi

if ! redis-cli -p 6379 ping >/dev/null 2>&1; then
  echo "[infra] Arrancando Redis :6379"
  redis-server --port 6379 --daemonize yes --save "" --appendonly no --logfile "$DATA/redis.log" 9>&-
fi

ENVF="$ROOT/.env.dev"
if [ ! -f "$ENVF" ]; then
  echo "[infra] Generando secretos de desarrollo en .env.dev"
  r() { python3 -c "import os,base64;print(base64.b64encode(os.urandom(32)).decode())"; }
  cat > "$ENVF" <<EOF
# Secretos SOLO para desarrollo local. En Azure vienen de Key Vault.
PG_BASE=postgresql+psycopg://postgres@127.0.0.1:${PGPORT}
INTERNAL_API_KEY=$(python3 -c "import secrets;print(secrets.token_urlsafe(32))")
PKI_KEK=$(r)
PEPPER=$(r)
LOCK_HMAC_KEY=$(r)
MAP_HMAC_KEY=$(r)
PAYMENTS_KEK=$(r)
ISSUANCE_KEK=$(r)
QR_MASTER_KEY=$(r)
LEDGER_KEY=$(r)
STRIPE_WEBHOOK_SECRET=whsec_$(python3 -c "import secrets;print(secrets.token_hex(24))")
STRIPE_SECRET_KEY=
STRIPE_PUBLISHABLE_KEY=
ADMIN_EMAIL=admin@boletos.mx
ADMIN_PASSWORD=Admin-Boletos-2026
STAFF_EMAIL=staff@boletos.mx
STAFF_PASSWORD=Staff-Boletos-2026
REDIS_URL=redis://127.0.0.1:6379/0
LOCK_TTL_SECONDS=600
DEMO_SEED=1
PUBLIC_BASE_URL=http://localhost:5173
IDENTITY_URL=http://127.0.0.1:8001
CATALOG_URL=http://127.0.0.1:8002
PAYMENTS_URL=http://127.0.0.1:8003
ISSUANCE_URL=http://127.0.0.1:8004
WALLET_URL=http://127.0.0.1:8005
ACCESS_URL=http://127.0.0.1:8006
EOF
fi
echo "[infra] PostgreSQL y Redis listos"
