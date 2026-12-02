#!/usr/bin/env bash
# Sube este repositorio a GitHub como repo PRIVADO y lo configura con lo necesario de seguridad.
#
#   scripts/github-setup.sh [nombre-del-repo]     (por defecto: sistema-boletos)
#
# Requisitos: gh (GitHub CLI) con sesión iniciada →  gh auth login --web
# Se puede correr más de una vez: si el repo ya existe, solo vuelve a aplicar la configuración.
set -euo pipefail
cd "$(dirname "$0")/.."

NOMBRE="${1:-sistema-boletos}"
verde() { printf '\033[32m[ ok ]\033[0m %s\n' "$*"; }
aviso() { printf '\033[33m[aviso]\033[0m %s\n' "$*"; }
morir() { printf '\033[31m[error]\033[0m %s\n' "$*" >&2; exit 1; }
paso()  { printf '\n\033[1m== %s\033[0m\n' "$*"; }
# Intenta un ajuste; si GitHub no lo permite en este plan, avisa y sigue.
intentar() {
  local que="$1"; shift
  if salida="$("$@" 2>&1)"; then verde "$que"; else aviso "$que: no disponible ($(printf '%s' "$salida" | tr '\n' ' ' | cut -c1-140))"; fi
}

# ------------------------------------------------------------------------------------------------
paso "1/4 Revisiones antes de subir nada"
command -v gh >/dev/null || morir "Falta GitHub CLI: sudo apt install -y gh"
gh auth status >/dev/null 2>&1 || morir "Inicia sesión primero: gh auth login --web"
git rev-parse --is-inside-work-tree >/dev/null 2>&1 || morir "Esto no es un repositorio git"
[ "$(git branch --show-current)" = main ] || morir "Cámbiate a la rama main"
[ -z "$(git status --porcelain)" ] || morir "Hay cambios sin commit (git status). Haz commit o descártalos antes de subir."

# Nada con secretos puede estar versionado.
PELIGROSOS="$(git ls-files | grep -E '(^|/)\.env($|\.)|\.tfstate|(^|/)[^/]+\.tfvars$|\.pem$|\.key$|\.p12$|\.pfx$|id_rsa|id_ed25519' | grep -vE '\.example$' || true)"
[ -z "$PELIGROSOS" ] || morir "Estos archivos parecen tener secretos y están en git:
$PELIGROSOS"
for f in infra/terraform/terraform.tfstate .env .env.dev .dev/x; do
  git check-ignore -q "$f" || morir "$f no está en .gitignore"
done
verde "Ningún archivo con secretos está versionado; tfstate, .env y .dev/ están ignorados"

if command -v gitleaks >/dev/null; then
  gitleaks detect --source . --config .gitleaks.toml --redact --no-banner >/dev/null 2>&1 \
    || morir "gitleaks encontró algo. Revisa: gitleaks detect --source . --config .gitleaks.toml --redact -v"
  verde "gitleaks: historia limpia"
else
  aviso "gitleaks no está instalado aquí; GitHub Actions lo corre en cada push"
fi

CUENTA="$(gh api user -q .login)"
printf '\nSe va a crear (o actualizar) el repo PRIVADO %s/%s.\n' "$CUENTA" "$NOMBRE"
read -r -p "¿Es la cuenta correcta? (s/N) " r
[[ "$r" =~ ^[sSyY]$ ]] || morir "Cancelado. Cambia de cuenta con: gh auth switch"

# ------------------------------------------------------------------------------------------------
paso "2/4 Crear el repo privado y subir"
gh auth setup-git >/dev/null 2>&1 || true
REPO="$CUENTA/$NOMBRE"
if gh repo view "$REPO" >/dev/null 2>&1; then
  aviso "$REPO ya existe; no se vuelve a crear"
  git remote get-url origin >/dev/null 2>&1 || git remote add origin "https://github.com/$REPO.git"
  git push -u origin main
else
  gh repo create "$REPO" --private --source . --remote origin --push \
    --description "Sistema seguro de emisión y validación de boletos digitales (6 microservicios, Azure)"
fi
[ "$(gh repo view "$REPO" --json visibility -q .visibility)" = PRIVATE ] || morir "¡El repo NO es privado! Revísalo en GitHub ya."
verde "Repo privado: https://github.com/$REPO"

# ------------------------------------------------------------------------------------------------
paso "3/4 Seguridad del repo"
intentar "Alertas de Dependabot" gh api -X PUT "repos/$REPO/vulnerability-alerts"
intentar "Parches de seguridad automáticos de Dependabot" gh api -X PUT "repos/$REPO/automated-security-fixes"
intentar "Workflows con token de solo lectura por defecto" \
  gh api -X PUT "repos/$REPO/actions/permissions/workflow" -f default_workflow_permissions=read -F can_approve_pull_request_reviews=false
intentar "Solo acciones de GitHub, de creadores verificados y las que usamos" \
  gh api -X PUT "repos/$REPO/actions/permissions" -F enabled=true -f allowed_actions=selected
intentar "Lista de acciones permitidas" gh api -X PUT "repos/$REPO/actions/permissions/selected-actions" --input - <<'JSON'
{"github_owned_allowed": true, "verified_allowed": true,
 "patterns_allowed": ["azure/login@*", "hashicorp/setup-terraform@*"]}
JSON
intentar "Sin wiki ni projects; borrar ramas al fusionar" \
  gh repo edit "$REPO" --enable-wiki=false --enable-projects=false --delete-branch-on-merge
intentar "main protegida: sin force-push ni borrado" gh api -X PUT "repos/$REPO/branches/main/protection" --input - <<'JSON'
{"required_status_checks": null, "enforce_admins": false, "required_pull_request_reviews": null,
 "restrictions": null, "allow_force_pushes": false, "allow_deletions": false}
JSON
intentar "Secret scanning + push protection" gh api -X PATCH "repos/$REPO" --input - <<'JSON'
{"security_and_analysis": {"secret_scanning": {"status": "enabled"},
                           "secret_scanning_push_protection": {"status": "enabled"}}}
JSON

# ------------------------------------------------------------------------------------------------
paso "4/4 Listo"
cat <<EOF
  Repo:      https://github.com/$REPO   (privado)
  CI:        https://github.com/$REPO/actions   (pruebas, build, bandit, gitleaks, imágenes, terraform)

  Si "main protegida" o "secret scanning" salieron como no disponibles: GitHub no los da en repos
  privados de cuentas gratuitas (con el GitHub Student Developer Pack tienes Pro y la protección de
  main sí funciona; vuelve a correr este script después de activarlo). gitleaks en CI cubre los secretos.

  Agregar a un compañero (le llega una invitación):
    gh api -X PUT repos/$REPO/collaborators/USUARIO_DE_GITHUB -f permission=push

  De aquí en adelante, para actualizar el código:  git pull   (nunca reemplaces la carpeta:
  infra/terraform/terraform.tfstate solo vive aquí).
EOF
