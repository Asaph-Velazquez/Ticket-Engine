#!/bin/sh
# Punto de entrada de los microservicios.
# EMBEDDED_REDIS=1 (solo catalog en Azure): arranca un Redis local en 127.0.0.1 dentro del mismo
# contenedor antes del servicio. Se usa porque los entornos "express" de Azure Container Apps no
# admiten contenedores sidecar. Sin persistencia: los bloqueos tienen TTL y el barrido de M2
# regresa a DISPONIBLE los que se pierdan si el contenedor se reinicia.
set -eu
if [ "${EMBEDDED_REDIS:-0}" = "1" ]; then
  if [ -n "${REDIS_PASSWORD:-}" ]; then
    redis-server --bind 127.0.0.1 --port 6379 --save '' --appendonly no --dir /tmp \
      --daemonize yes --logfile '' --requirepass "$REDIS_PASSWORD"
  else
    redis-server --bind 127.0.0.1 --port 6379 --save '' --appendonly no --dir /tmp \
      --daemonize yes --logfile ''
  fi
  i=0
  until REDISCLI_AUTH="${REDIS_PASSWORD:-}" redis-cli -h 127.0.0.1 -p 6379 ping 2>/dev/null | grep -q PONG; do
    i=$((i + 1))
    if [ "$i" -ge 50 ]; then echo "[entrypoint] Redis embebido no respondió" >&2; exit 1; fi
    sleep 0.2
  done
  echo "[entrypoint] Redis embebido listo en 127.0.0.1:6379" >&2
fi
exec "$@"
