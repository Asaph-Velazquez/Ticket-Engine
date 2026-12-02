#!/usr/bin/env bash
# Levanta todo el sistema en local sin Docker: PostgreSQL, Redis, 6 servicios y el frontend (Vite).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
"$ROOT/scripts/dev-infra.sh"
mkdir -p "$ROOT/.dev/logs"
for svc in identity catalog payments issuance wallet access; do
  if [ -f "$ROOT/.dev/$svc.pid" ] && kill -0 "$(cat "$ROOT/.dev/$svc.pid")" 2>/dev/null; then continue; fi
  nohup "$ROOT/scripts/run-service.sh" "$svc" > "$ROOT/.dev/logs/$svc.log" 2>&1 &
  echo $! > "$ROOT/.dev/$svc.pid"
  echo "[dev] $svc arrancando (log: .dev/logs/$svc.log)"
  # M1 primero: los demás dependen de su JWKS y su PKI
  if [ "$svc" = identity ]; then
    for i in $(seq 1 40); do curl -sf http://127.0.0.1:8001/health >/dev/null && break; sleep 0.5; done
  fi
done
for port in 8002 8003 8004 8005 8006; do
  for i in $(seq 1 40); do curl -sf "http://127.0.0.1:$port/health" >/dev/null && break; sleep 0.5; done
done
echo "[dev] Servicios arriba. Frontend: (cd frontend && npm install && npm run dev) → http://localhost:5173"
