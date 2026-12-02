#!/bin/sh
set -eu
cd /app
# APP_KEY persistente en el volumen de datos (no se versiona).
if [ -z "${APP_KEY:-}" ]; then
    if [ ! -s database/data/app-key ]; then
        echo "base64:$(head -c 32 /dev/urandom | base64)" > database/data/app-key
    fi
    APP_KEY="$(cat database/data/app-key)"
    export APP_KEY
fi
export DB_CONNECTION="${DB_CONNECTION:-sqlite}"
export DB_DATABASE="${DB_DATABASE:-/app/database/data/modulo3.sqlite}"
[ "$DB_CONNECTION" = sqlite ] && touch "$DB_DATABASE"
php artisan migrate --force --no-interaction
exec php artisan serve --host=0.0.0.0 --port=8000 --no-reload
