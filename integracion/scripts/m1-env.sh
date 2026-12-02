#!/bin/sh
# Exporta la configuración de M1 a partir de los secretos montados y ejecuta el comando.
set -eu
s=/run/secrets
KEK_BASE64="$(cat $s/m1-kek-base64)"; export KEK_BASE64
PEPPER_BASE64="$(cat $s/m1-pepper-base64)"; export PEPPER_BASE64
EVENTS_HMAC_KEY_BASE64="$(cat $s/m1-events-hmac-base64)"; export EVENTS_HMAC_KEY_BASE64
BOOTSTRAP_ADMIN_PASSWORD="$(cat $s/m1-admin-password)"; export BOOTSTRAP_ADMIN_PASSWORD
app="$(cat $s/m1-app-password)"
DATABASE_URL="postgresql+psycopg://m1_app:${app}@m1-db:5432/boletera"; export DATABASE_URL
if [ -r $s/m1-owner-password ]; then
    owner="$(cat $s/m1-owner-password)"
    MIGRATIONS_DATABASE_URL="postgresql+psycopg://m1_owner:${owner}@m1-db:5432/boletera"; export MIGRATIONS_DATABASE_URL
fi
exec "$@"
