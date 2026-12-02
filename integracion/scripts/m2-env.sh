#!/bin/sh
# Configuración de M2 (services/catalog) a partir de los secretos montados.
# BD general «boletera», esquema catalog (ADR-0003 de M1). M2 crea sus tablas y su trigger al
# arrancar, por eso se conecta con m2_owner (dueño del esquema) y search_path=catalog.
set -eu
s=/run/secrets
pw="$(cat $s/db-other-modules-password)"
DATABASE_URL="postgresql+psycopg://m2_owner:${pw}@m1-db:5432/boletera?options=-csearch_path%3Dcatalog"
export DATABASE_URL
LOCK_HMAC_KEY="$(cat $s/m2-lock-hmac-key)"; export LOCK_HMAC_KEY
MAP_HMAC_KEY="$(cat $s/m2-map-hmac-key)"; export MAP_HMAC_KEY
INTERNAL_API_KEY="$(cat $s/m2-internal-api-key)"; export INTERNAL_API_KEY
exec "$@"
