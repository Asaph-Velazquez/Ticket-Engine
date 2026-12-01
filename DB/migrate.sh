#!/bin/sh
set -eu

# Dos modos:
# - bootstrap (por defecto): PostgreSQL local de Docker. Se conecta como superusuario
#   bootstrap, crea el rol de la aplicación y usa el esquema public.
# - gestionado: base compartida en Neon. Se activa al definir MIGRATIONS_DATABASE_URL
#   con la cadena del rol m4_owner. No crea roles ni toca permisos de la base; solo
#   trabaja dentro de MIGRATION_SCHEMA y concede DML a APP_DB_ROLE.

schema="${MIGRATION_SCHEMA:-public}"
app_role="${APP_DB_ROLE:-ticket_engine_app}"
database_url="${MIGRATIONS_DATABASE_URL:-}"
# Acepta también el formato JDBC de la guía (FLYWAY_URL): libpq entiende user y password en la query.
database_url="${database_url#jdbc:}"
export PGCONNECT_TIMEOUT="${PGCONNECT_TIMEOUT:-10}"

case "$schema" in
    ''|*[!a-z0-9_]*) echo 'MIGRATION_SCHEMA solo admite [a-z0-9_].' >&2; exit 1 ;;
esac
case "$app_role" in
    ''|*[!a-z0-9_]*) echo 'APP_DB_ROLE solo admite [a-z0-9_].' >&2; exit 1 ;;
esac

if [ -n "$database_url" ]; then
    mode=managed
    case "$database_url" in
        postgresql://*|postgres://*) ;;
        *) echo 'MIGRATIONS_DATABASE_URL debe empezar con postgresql:// o jdbc:postgresql://.' >&2; exit 1 ;;
    esac
    case "$database_url" in
        *-pooler*) echo 'Usa la conexión directa de Neon: quita -pooler del host.' >&2; exit 1 ;;
    esac
    case "$database_url" in
        *sslmode=require*|*sslmode=verify-full*) ;;
        *) echo 'La cadena de conexión debe incluir sslmode=require.' >&2; exit 1 ;;
    esac
    if [ "$schema" = public ]; then
        echo 'En la base compartida define MIGRATION_SCHEMA con el esquema del módulo (tickets para M4).' >&2
        exit 1
    fi
else
    mode=bootstrap
fi

db_psql() {
    if [ "$mode" = managed ]; then
        psql -X --quiet --set=ON_ERROR_STOP=1 -d "$database_url" "$@"
    else
        psql -X --quiet --set=ON_ERROR_STOP=1 "$@"
    fi
}

# Sumas de las migraciones antes de parametrizar rol y esquema. Las bases locales ya
# migradas las tienen registradas; se aceptan una vez y se actualizan a la suma actual.
legacy_checksum() {
    case "$1" in
        001-tickets) echo b7bb7381a48bed5e419ade7e65a39e6c1ad7bccd7ff6acb999f35dd7a254ff2c ;;
        002-integration-intake) echo 271b9b01e6914ade02ee4256ad188d51fa1a14f74a89df28e0c7c24b7653a652 ;;
        *) echo none ;;
    esac
}

if [ "$mode" = bootstrap ]; then
    export PGPASSWORD="$(cat /run/secrets/postgres-password)"
    application_password="$(cat /run/secrets/application-password)"
    db_psql --set=app_password="$application_password" --set=db_name="$PGDATABASE" --set=app_role="$app_role" <<'SQL'
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('ticket_engine_schema_migration'));
SELECT format('CREATE ROLE %I LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS', :'app_role')
WHERE NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = :'app_role')
\gexec
ALTER ROLE :"app_role" NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS PASSWORD :'app_password';
REVOKE ALL ON DATABASE :"db_name" FROM PUBLIC;
GRANT CONNECT ON DATABASE :"db_name" TO :"app_role";
REVOKE CREATE ON SCHEMA public FROM PUBLIC, :"app_role";
GRANT USAGE ON SCHEMA public TO :"app_role";
COMMIT;
SQL
    unset application_password
else
    echo "Migrando en la base gestionada, esquema $schema, rol de aplicación $app_role."
fi

db_psql --set=schema="$schema" --set=app_role="$app_role" <<'SQL'
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('ticket_engine_schema_migration'));
CREATE TABLE IF NOT EXISTS :"schema".schema_migrations (
    version text PRIMARY KEY,
    checksum char(64) NOT NULL,
    installed_at timestamptz NOT NULL DEFAULT now()
);
REVOKE ALL ON :"schema".schema_migrations FROM PUBLIC, :"app_role";
COMMIT;
SQL

found=false
for migration in /migration/migrations/*.sql; do
    [ -f "$migration" ] || continue
    found=true
    version="$(basename "$migration" .sql)"
    case "$version" in
        *[!a-zA-Z0-9_-]*|'') echo 'Nombre de migración inválido.' >&2; exit 1 ;;
    esac
    checksum="$(sha256sum "$migration" | cut -d ' ' -f 1)"
    db_psql --set=version="$version" --set=checksum="$checksum" --set=legacy_checksum="$(legacy_checksum "$version")" \
        --set=migration_file="$migration" --set=schema="$schema" --set=app_role="$app_role" <<'SQL'
BEGIN;
SELECT pg_advisory_xact_lock(hashtext('ticket_engine_schema_migration'));
SET LOCAL search_path TO :"schema";
SELECT EXISTS(SELECT 1 FROM :"schema".schema_migrations WHERE version = :'version') AS already_installed
\gset
\if :already_installed
SELECT checksum = :'checksum' AS checksum_matches, checksum = :'legacy_checksum' AS checksum_legacy
FROM :"schema".schema_migrations WHERE version = :'version'
\gset
\if :checksum_matches
\echo Migración :version ya aplicada.
\elif :checksum_legacy
UPDATE :"schema".schema_migrations SET checksum = :'checksum' WHERE version = :'version';
\echo Migración :version ya aplicada; checksum actualizado a la versión parametrizada.
\else
DO $mismatch$ BEGIN RAISE EXCEPTION 'La migración aplicada cambió; crear una nueva versión'; END $mismatch$;
\endif
\else
\i :migration_file
INSERT INTO :"schema".schema_migrations(version, checksum) VALUES (:'version', :'checksum');
\echo Migración :version aplicada.
\endif
COMMIT;
SQL
done
if [ "$found" != true ]; then
    echo 'No hay migraciones SQL disponibles; no se iniciará la aplicación.' >&2
    exit 1
fi
unset PGPASSWORD 2>/dev/null || true
