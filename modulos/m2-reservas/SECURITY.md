# Seguridad

## Reportar una vulnerabilidad
Si encuentras un problema de seguridad, no abras un issue público: avisa directamente al equipo (Tech Lead del
Módulo 2) con los pasos para reproducirlo. Respondemos en cuanto podamos y corregimos antes de hacerlo público.

## Secretos
- Ningún secreto vive en el repositorio. En Azure, Terraform los genera al azar en cada despliegue y los guarda en
  Key Vault; en local, `scripts/dev-up.sh` o `scripts/gen-env.sh` los generan en `.env.dev` / `.env`, que Git ignora.
- `infra/terraform/terraform.tfstate` contiene secretos: se queda solo en la máquina de quien despliega (Git lo
  ignora) o en el backend remoto del workflow de Azure. Nunca se sube al repositorio.
- Cada push pasa por gitleaks sobre toda la historia. Las excepciones están en `.gitleaks.toml`, una por una y con
  su justificación; solo son valores de prueba o nombres de secretos.
- Si un secreto llega a subirse por error: rótalo primero (vuelve a desplegar para regenerar los de Azure) y
  después límpialo de la historia. Borrarlo en un commit nuevo no basta.

## Cadena de suministro
- Las GitHub Actions están fijadas por SHA de commit (no por etiqueta) y Dependabot las mantiene al día.
- Dependabot revisa cada semana las dependencias de Python, npm, Docker y Terraform.
- Los workflows corren con permisos de solo lectura (`contents: read`) y `actions/checkout` no deja el token en
  `.git/config` (`persist-credentials: false`).

Política criptográfica completa: [docs/POLITICA-CRIPTOGRAFICA.md](docs/POLITICA-CRIPTOGRAFICA.md).
