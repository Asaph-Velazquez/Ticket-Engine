#!/bin/sh
# Genera (una sola vez) los secretos locales de M1, M6 y el gateway del sistema integrado.
# Los secretos de M4 los crea docker/bootstrap.sh en .secrets/ (incluidos los HMAC que usa M3
# y el token del validador que usa M6). Nunca se imprimen.
set -eu
umask 077
dir=/secrets/sistema
mkdir -p "$dir"
gen() { # nombre comando
    path="$dir/$1"
    if [ ! -s "$path" ]; then
        tmp="$(mktemp "$dir/.tmp.XXXXXX")"
        sh -c "$2" | tr -d '\n' > "$tmp"
        [ -s "$tmp" ] || { echo "No se pudo generar $1" >&2; exit 1; }
        mv "$tmp" "$path"
    fi
    chmod 644 "$path"
}
gen m1-kek-base64            'openssl rand -base64 32'
gen m1-pepper-base64         'openssl rand -base64 32'
gen m1-events-hmac-base64    'openssl rand -base64 32'
gen m1-owner-password        'openssl rand -hex 24'
gen m1-app-password          'openssl rand -hex 24'
gen db-other-modules-password 'openssl rand -hex 24'
gen db-postgres-password     'openssl rand -hex 24'
gen m1-admin-password        'openssl rand -hex 12'
gen m6-db-password           'openssl rand -hex 24'
gen m2-lock-hmac-key         'openssl rand -base64 32'
gen m2-map-hmac-key          'openssl rand -base64 32'
gen m2-internal-api-key      'openssl rand -hex 32'
echo 'Secretos del sistema integrado disponibles en .secrets/sistema (no se muestran).'
