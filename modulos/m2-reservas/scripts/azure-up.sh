#!/usr/bin/env bash
# Despliega (o actualiza) el sistema completo en Azure. Idempotente: córrelo las veces que quieras.
#
#   scripts/azure-up.sh          # pide confirmación antes del despliegue final
#   scripts/azure-up.sh --yes    # sin preguntas (CI)
#
# Variables opcionales:
#   IMAGE_TAG=<tag>               etiqueta de las imágenes (default: SHA corto de git; si hay cambios
#                                 sin commit o no hay git, se agrega/usa fecha-hora UTC)
#   BUILD_MODE=auto|acr|docker    auto (default): `az acr build` en la nube y, si la suscripción no
#                                 permite ACR Tasks, Docker local. docker: siempre Docker local.
#   FORCE_BUILD=1                 reconstruye aunque la imagen con esa etiqueta ya exista en ACR
#   AZ_SUBSCRIPTION=<id|nombre>   suscripción a usar (default: la activa en az)
#   TF_BACKEND_CONFIG=<archivo>   estado remoto de Terraform (docs/DESPLIEGUE.md §8)
#   TF_REPLACE="<recurso> ..."    recursos que Terraform debe recrear (p. ej. azurerm_container_app_environment.this)
set -euo pipefail
# shellcheck source=scripts/azure-common.sh
source "$(dirname "$0")/azure-common.sh"

AUTO_APPROVE=0
for arg in "$@"; do
  case "$arg" in
    -y|--yes) AUTO_APPROVE=1 ;;
    -h|--help) sed -n '2,15p' "$0"; exit 0 ;;
    *) die "Opción desconocida: $arg (usa --help)" ;;
  esac
done
BUILD_MODE="${BUILD_MODE:-auto}"
case "$BUILD_MODE" in auto|acr|docker) ;; *) die "BUILD_MODE debe ser auto, acr o docker" ;; esac
mkdir -p "$LOG_DIR"

# ------------------------------------------------------------------------------------------------
paso "1/6 Herramientas y sesión de Azure"
require_tools
az_login_check
if [ "$BUILD_MODE" = docker ]; then
  docker info >/dev/null 2>&1 || die "BUILD_MODE=docker pero Docker no está disponible"
fi

paso "2/6 Resource providers de la suscripción"
register_providers

paso "3/6 terraform init"
tf_init

if [ -n "${IMAGE_TAG:-}" ]; then
  TAG="$IMAGE_TAG"
elif git -C "$ROOT" rev-parse --short HEAD >/dev/null 2>&1; then
  TAG="$(git -C "$ROOT" rev-parse --short=8 HEAD)"
  # Solo cuentan los cambios que afectan a las imágenes.
  if [ -n "$(git -C "$ROOT" status --porcelain -- services common gateway frontend docker .dockerignore 2>/dev/null)" ]; then
    TAG="$TAG-dirty-$(date -u +%Y%m%d%H%M%S)"
  fi
else
  TAG="$(date -u +%Y%m%d%H%M%S)"
fi
[[ "$TAG" =~ ^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$ ]] || die "Etiqueta de imagen inválida: $TAG"
info "Etiqueta de imágenes: $TAG"

# ------------------------------------------------------------------------------------------------
paso "4/6 Infraestructura base: grupo de recursos, ACR, identidad, Key Vault y permisos"
# Se crea primero para (a) tener dónde subir las imágenes y (b) que los permisos RBAC alcancen a
# propagarse (1–2 min) mientras se construyen las imágenes.
tf apply -input=false -auto-approve -compact-warnings -var "image_tag=$TAG" \
  -target=azurerm_resource_group.this \
  -target=azurerm_container_registry.this \
  -target=azurerm_role_assignment.apps_acr_pull \
  -target=azurerm_role_assignment.apps_kv_secrets_user \
  -target=azurerm_role_assignment.kv_secret_officers \
  || die "Falló la fase base. Revisa el mensaje de Terraform (región/política: docs/DESPLIEGUE.md §7)."

ACR="$(tf_output acr_name || tf_state_attr azurerm_container_registry.this name)"
RG="$(tf_output resource_group_name || tf_state_attr azurerm_resource_group.this name)"
if [ -z "$ACR" ] || [ -z "$RG" ]; then
  die "No se pudo leer el nombre del ACR / grupo de recursos del estado de Terraform"
fi
LOGIN_SERVER="$(azq acr show -n "$ACR" --query loginServer -o tsv)"
ok "ACR $ACR ($LOGIN_SERVER) en $RG"

# ------------------------------------------------------------------------------------------------
paso "5/6 Imágenes en ACR (modo: $BUILD_MODE)"

DOCKER_LOGGED=0
docker_login() {
  [ "$DOCKER_LOGGED" = 1 ] && return 0
  az acr login --name "$ACR" >/dev/null || die "az acr login falló"
  DOCKER_LOGGED=1
}

image_exists() { az acr repository show --name "$ACR" --image "$1" >/dev/null 2>&1; }

build_image() {  # build_image <repositorio> <Dockerfile relativo a la raíz> [build args...]
  local repo="$1" dockerfile="$2"; shift 2
  local log="$LOG_DIR/build-$repo.log"
  if [ "${FORCE_BUILD:-0}" != 1 ] && image_exists "$repo:$TAG"; then
    ok "$repo:$TAG ya existe (se omite)"
    return 0
  fi
  if [ "$BUILD_MODE" != docker ]; then
    info "az acr build $repo:$TAG … (1–4 min; log: ${log#"$ROOT"/})"
    if az acr build --registry "$ACR" --file "$dockerfile" "$@" \
         --image "$repo:$TAG" --image "$repo:latest" "$ROOT" >"$log" 2>&1; then
      ok "$repo:$TAG"
      return 0
    fi
    if [ "$BUILD_MODE" = auto ] && grep -q "TasksOperationsNotAllowed" "$log"; then
      warn "Esta suscripción no permite ACR Tasks (común en Azure for Students)."
      docker info >/dev/null 2>&1 || die "Sin ACR Tasks y sin Docker local. Opciones: instala Docker o usa el workflow de GitHub Actions (docs/DESPLIEGUE.md §8)."
      warn "Continúo con Docker local (BUILD_MODE=docker)."
      BUILD_MODE=docker
    else
      tail -n 30 "$log" >&2
      die "Falló az acr build de $repo (log completo: $log)"
    fi
  fi
  docker_login
  info "docker build $repo:$TAG … (log: ${log#"$ROOT"/})"
  docker build --platform linux/amd64 -f "$ROOT/$dockerfile" "$@" \
    -t "$LOGIN_SERVER/$repo:$TAG" -t "$LOGIN_SERVER/$repo:latest" "$ROOT" >"$log" 2>&1 \
    || { tail -n 30 "$log" >&2; die "Falló docker build de $repo"; }
  docker push -q "$LOGIN_SERVER/$repo:$TAG" >>"$log" 2>&1 || die "Falló docker push de $repo"
  docker push -q "$LOGIN_SERVER/$repo:latest" >>"$log" 2>&1 || true
  ok "$repo:$TAG"
}

# Redis no se importa aparte: va embebido en la imagen de catalog (docker/entrypoint.sh).
for svc in "${SERVICES[@]}"; do
  [ -d "$ROOT/services/$svc" ] || die "No existe services/$svc"
  build_image "boletos-$svc" docker/service.Dockerfile --build-arg "SVC=$svc"
done
build_image boletos-gateway gateway/Dockerfile

# ------------------------------------------------------------------------------------------------
paso "6/6 Despliegue completo: PostgreSQL, secretos en Key Vault y Container Apps"
info "La primera vez tarda ~10–15 min (PostgreSQL Flexible Server es lo más lento)."

# Una app que quedó a medias en Azure tras un apply fallido, pero que no está en el estado, haría
# fallar el siguiente apply ("already exists"). Se borra para que Terraform la cree limpia.
ESTADO="$(tf state list 2>/dev/null || true)"
for app in "${SERVICES[@]}" gateway; do
  if [ "$app" = gateway ]; then addr='azurerm_container_app.gateway'; else addr="azurerm_container_app.svc[\"$app\"]"; fi
  grep -qxF "$addr" <<<"$ESTADO" && continue
  nombre="${RG#rg-}-$app"
  if az resource show -g "$RG" -n "$nombre" --resource-type Microsoft.App/containerApps --query id -o tsv >/dev/null 2>&1; then
    warn "$nombre quedó de un intento anterior fuera del estado de Terraform; se borra para recrearla"
    az resource delete -g "$RG" -n "$nombre" --resource-type Microsoft.App/containerApps >/dev/null 2>&1 \
      || warn "No se pudo borrar $nombre; si el apply falla con 'already exists', bórrala en el portal"
  fi
done
# Sin --yes, Terraform muestra el plan y pide "yes" (por eso aquí no va -input=false).
APPLY_ARGS=(-compact-warnings -var "image_tag=$TAG")
# TF_REPLACE="recurso1 recurso2": fuerza a recrear recursos (p. ej. el entorno de Container Apps).
for r in ${TF_REPLACE:-}; do APPLY_ARGS+=("-replace=$r"); done
if [ "$AUTO_APPROVE" = 1 ]; then APPLY_ARGS+=(-input=false -auto-approve); fi
tf apply "${APPLY_ARGS[@]}" || die "terraform apply no se completó (cancelado o con error). Si fue un 403 de Key Vault recién creado, espera 2 min y vuelve a correr este script (docs/DESPLIEGUE.md §7)."

URL="$(tf_output gateway_url)"
KV="$(tf_output key_vault_name)"
ADMIN_EMAIL="$(tf_output admin_email)"
STAFF_EMAIL="$(tf_output staff_email)"
APP_IDENTITY="${RG#rg-}-identity"   # rg-<prefix> → <prefix>-identity (ver infra/terraform/locals.tf)

if command -v curl >/dev/null 2>&1; then
  info "Esperando a que el gateway responda…"
  for _ in $(seq 1 30); do
    curl -fsS --max-time 5 "$URL/healthz" >/dev/null 2>&1 && break
    sleep 5
  done
  if curl -fsS --max-time 5 "$URL/healthz" >/dev/null 2>&1; then ok "Gateway arriba"; else warn "El gateway aún no responde; puede tardar un par de minutos más."; fi
  if curl -fsS --max-time 10 "$URL/.well-known/jwks.json" >/dev/null 2>&1; then
    ok "M1 (identity) responde a través del gateway"
  else
    warn "M1 aún no responde. Revisa: az containerapp logs show -g $RG -n $APP_IDENTITY --follow"
  fi
  if curl -fsS --max-time 20 "$URL/api/eventos" >/dev/null 2>&1; then
    ok "M2 (catalog) responde a través del gateway"
  else
    warn "M2 aún no responde (puede estar arrancando). Revisa: az containerapp logs show -g $RG -n ${RG#rg-}-catalog --follow"
  fi
  # Los servicios tienen URL propia (entornos express), pero sin la llave del gateway deben negarse.
  CATALOG_DIRECTO="$(tf output -json service_urls 2>/dev/null | python3 -c 'import json,sys; print(json.load(sys.stdin)["catalog"])' 2>/dev/null || true)"
  if [ -n "$CATALOG_DIRECTO" ]; then
    code="$(curl -s -o /dev/null -w '%{http_code}' --max-time 20 "$CATALOG_DIRECTO/api/eventos" || true)"
    if [ "$code" = 403 ]; then ok "Acceso directo a un servicio sin pasar por el gateway → 403"; else warn "Acceso directo a catalog devolvió $code (se esperaba 403)"; fi
  fi
fi
if [ "$(tf_output service_urls_ok || true)" = "false" ]; then
  warn "Las URLs calculadas de los servicios no coinciden con las de Azure: terraform -chdir=infra/terraform output service_urls"
fi

cat <<EOF

${C_OK}Listo.${C_0}
  URL pública:      $URL
  Grupo de recursos: $RG    ACR: $ACR    Key Vault: $KV    Imágenes: $TAG

  Credenciales demo (generadas al azar, guardadas en Key Vault):
    admin: $ADMIN_EMAIL   contraseña → terraform -chdir=infra/terraform output -raw admin_password
    staff: $STAFF_EMAIL   contraseña → terraform -chdir=infra/terraform output -raw staff_password
    o bien: az keyvault secret show --vault-name $KV --name admin-password --query value -o tsv

  Logs de un servicio:  az containerapp logs show -g $RG -n $APP_IDENTITY --follow
  Quitar todo (y dejar de pagar):  scripts/azure-down.sh
EOF
