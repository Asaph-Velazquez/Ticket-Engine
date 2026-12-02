#!/bin/sh
# Primer arranque de la BD general «boletera» (ADR-0003 de M1): esquemas y roles por módulo.
# Ejecuta el 00_init.sql de M1 con las contraseñas leídas de los secretos montados.
set -eu
psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v m1_owner_pw="$(cat /run/secrets/m1-owner-password)" \
  -v m1_app_pw="$(cat /run/secrets/m1-app-password)" \
  -v other_pw="$(cat /run/secrets/db-other-modules-password)" \
  -f /docker-entrypoint-initdb.d/sql/00_init.sql
