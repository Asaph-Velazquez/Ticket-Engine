#!/bin/sh
set -eu
DB_PASSWORD="$(cat /run/secrets/m6-db-password)"; export DB_PASSWORD
exec "$@"
