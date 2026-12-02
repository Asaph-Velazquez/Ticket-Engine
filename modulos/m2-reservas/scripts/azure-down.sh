#!/usr/bin/env bash
# Destruye TODO el despliegue de Azure (incluida la base de datos) y purga el Key Vault en
# soft-delete para que el siguiente scripts/azure-up.sh empiece limpio. Idempotente.
#
#   scripts/azure-down.sh          # pide escribir el nombre del grupo de recursos para confirmar
#   scripts/azure-down.sh --yes    # sin preguntas (CI)
#
# Variables opcionales: AZ_SUBSCRIPTION, TF_BACKEND_CONFIG (igual que azure-up.sh).
set -euo pipefail
# shellcheck source=scripts/azure-common.sh
source "$(dirname "$0")/azure-common.sh"

AUTO_APPROVE=0
for arg in "$@"; do
  case "$arg" in
    -y|--yes) AUTO_APPROVE=1 ;;
    -h|--help) sed -n '2,9p' "$0"; exit 0 ;;
    *) die "Opción desconocida: $arg (usa --help)" ;;
  esac
done

paso "1/4 Herramientas y sesión de Azure"
require_tools
az_login_check

paso "2/4 terraform init"
tf_init

RG="" KV="" LOC=""
if [ -z "$(tf state list 2>/dev/null || true)" ]; then
  warn "El estado de Terraform está vacío: no hay nada que destruir con Terraform."
else
  RG="$(tf_output resource_group_name || tf_state_attr azurerm_resource_group.this name || true)"
  KV="$(tf_output key_vault_name || tf_state_attr azurerm_key_vault.this name || true)"
  LOC="$(tf_output location || tf_state_attr azurerm_resource_group.this location || true)"

  paso "3/4 terraform destroy"
  cat <<EOF
Se eliminará el grupo de recursos ${RG:-?} con TODO su contenido:
  - PostgreSQL Flexible Server y sus 6 bases de datos (boletos, usuarios, bitácora: se pierden)
  - Key Vault ${KV:-?} con todos los secretos (se purga: los boletos emitidos dejan de ser verificables)
  - Container Registry con las imágenes, Container Apps, Log Analytics e identidad administrada
EOF
  if [ "$AUTO_APPROVE" != 1 ]; then
    confirmar "${RG:-si}" "Escribe '${RG:-si}' para confirmar:"
  fi
  tf destroy -input=false -auto-approve -compact-warnings \
    || die "terraform destroy falló. Vuelve a correr este script; si persiste: az group delete -n ${RG:-rg-<prefix>} --yes"
  ok "Recursos destruidos"
fi

paso "4/4 Key Vaults en soft-delete"
# El provider ya purga la bóveda al destruir; esto cubre destrucciones interrumpidas o hechas a mano.
purgar() {  # purgar <nombre> <ubicación>
  info "Purgando Key Vault $1 ($2)…"
  if az keyvault purge --name "$1" ${2:+--location "$2"} >/dev/null 2>&1; then ok "Purgado $1"; else warn "No se pudo purgar $1 (¿ya se purgó o faltan permisos?)"; fi
}
pendientes=0
if [ -n "$KV" ] && [ -n "$(azq keyvault list-deleted --query "[?name=='$KV'].name" -o tsv 2>/dev/null)" ]; then
  purgar "$KV" "$LOC"; pendientes=1
fi
# Restos de despliegues anteriores con la etiqueta del proyecto.
while IFS=$'\t' read -r nombre ubicacion; do
  [ -n "$nombre" ] || continue
  purgar "$nombre" "$ubicacion"; pendientes=1
done < <(azq keyvault list-deleted --query "[?properties.tags.proyecto=='$TAG_PROYECTO'].[name, properties.location]" -o tsv 2>/dev/null || true)
[ "$pendientes" = 1 ] || ok "No hay Key Vaults del proyecto en soft-delete"

if [ -n "$RG" ] && [ "$(azq group exists -n "$RG" 2>/dev/null || echo false)" = "true" ]; then
  warn "El grupo $RG todavía existe (Azure puede tardar en borrarlo). Verifica con: az group show -n $RG"
fi
printf '\n%sListo.%s Despliegue eliminado. Para volver a desplegar: scripts/azure-up.sh\n' "$C_OK" "$C_0"
echo "Tip: confirma en el portal (Cost Management) que no quedan recursos con la etiqueta proyecto=$TAG_PROYECTO."
