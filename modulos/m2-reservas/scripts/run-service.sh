#!/usr/bin/env bash
# Uso: scripts/run-service.sh <identity|catalog|payments|issuance|wallet|access> [--reload]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SVC="$1"; shift || true
declare -A PORTS=([identity]=8001 [catalog]=8002 [payments]=8003 [issuance]=8004 [wallet]=8005 [access]=8006)
PORT="${PORTS[$SVC]:?servicio desconocido: $SVC}"
set -a; source "$ROOT/.env.dev"; set +a
export DATABASE_URL="${PG_BASE}/${SVC}"
export PYTHONPATH="$ROOT/common:$ROOT/services/$SVC${PYTHONPATH:+:$PYTHONPATH}"
cd "$ROOT/services/$SVC"
exec python3 -m uvicorn app.main:app --host 127.0.0.1 --port "$PORT" "$@"
