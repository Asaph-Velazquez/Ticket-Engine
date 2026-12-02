# Despliegue — Sistema Seguro de Emisión y Validación de Boletos Digitales

Cómo levantar el sistema completo (6 microservicios + SPA) en **Azure** con Terraform, quitarlo y volver
a levantarlo las veces que se quiera, y cómo correrlo en local con **docker compose**.

```bash
az login
scripts/azure-up.sh       # despliega o actualiza (≈ 20–30 min la primera vez, idempotente)
scripts/azure-down.sh     # destruye TODO y purga el Key Vault (≈ 10 min)
```

| Archivo | Qué es |
|---|---|
| `docker/service.Dockerfile` | Imagen genérica de los servicios (`--build-arg SVC=<servicio>`), usuario sin privilegios, uvicorn en :8000 |
| `gateway/` | nginx + SPA: enrutamiento por prefijo, CSP y demás encabezados, WebSocket, SSE, :8080 sin privilegios |
| `docker-compose.yml`, `scripts/gen-env.sh` | Sistema completo en local |
| `infra/terraform/` | Infraestructura en Azure (azurerm ~> 4.0) |
| `scripts/azure-up.sh`, `scripts/azure-down.sh` | Desplegar / quitar (usan `scripts/azure-common.sh`) |
| `.github/workflows/ci.yml` | Pruebas, build del frontend, imágenes, bandit, gitleaks, `terraform validate` |
| `.github/workflows/azure.yml` | (Opcional) desplegar/quitar desde GitHub con OIDC (§8) |

---

## 1. Arquitectura en Azure

```mermaid
flowchart LR
    user["Navegador / escáner<br/>comprador · staff · admin"]
    stripe["Stripe API<br/>(opcional)"]

    subgraph rg["Grupo de recursos rg-boletos"]
        subgraph cae["Container Apps Environment · cae-boletos"]
            gw["gateway<br/>nginx + SPA :8080<br/>HTTPS + X-Gateway-Key"]
            m1["identity · M1<br/>:8000 · exige llave"]
            m2["catalog · M2<br/>:8000 · exige llave<br/>+ Redis embebido 127.0.0.1"]
            m3["payments · M3<br/>:8000 · exige llave"]
            m4["issuance · M4<br/>:8000 · exige llave"]
            m5["wallet · M5<br/>:8000 · exige llave"]
            m6["access · M6<br/>:8000 · exige llave"]
        end
        pg[("PostgreSQL Flexible 16<br/>6 bases · TLS obligatorio")]
        kv[("Key Vault (RBAC)<br/>secretos CONTRATOS §2")]
        acr[("Container Registry<br/>imágenes boletos-*")]
        log["Log Analytics"]
    end

    user -->|"HTTPS · WSS · SSE"| gw
    gw -->|"/api/auth/ … (por prefijo)<br/>/internal/ → 404"| m1
    gw --> m2
    gw --> m3
    gw --> m4
    gw --> m5
    gw --> m6
    m3 -.->|"/internal/ + X-Internal-Key"| m4
    m4 -.-> m2
    m4 -.-> m5
    m6 -.-> m4
    m1 & m2 & m3 & m4 & m5 & m6 -->|"sslmode=require"| pg
    m3 -->|"si hay llave"| stripe
    tf["Terraform"] -->|"crea secretos"| kv
    tf -->|"copia el valor a cada app"| cae
    cae -->|"usuario/contraseña de ACR"| acr
    cae --> log
```

**Entornos express.** Azure for Students crea el entorno de Container Apps en modo
[*express*](https://aka.ms/aca/express) aunque se pida un perfil `Consumption`. Express no admite referencias a Key
Vault, sidecars, ingress interno con descubrimiento de servicios ni HTTP sin TLS, así que el despliegue está hecho
para eso:

- **Secretos**: Terraform los crea en Key Vault (fuente única) y copia el valor a cada app como secreto de Container
  Apps (cifrado en reposo); la app no guarda nada en su imagen ni en variables en claro.
- **Imágenes**: se descargan de ACR con usuario y contraseña (secreto de la app), no con identidad administrada.
- **Redis**: embebido en el contenedor de catalog, solo en `127.0.0.1` y con contraseña (antes era sidecar).
- **Servicio a servicio**: cada servicio tiene URL HTTPS propia, pero **solo atiende a quien trae una llave**:
  `X-Gateway-Key` (la pone nginx y reemplaza cualquiera que mande el cliente) o `X-Internal-Key` (otro servicio).
  Sin llave → 403, también para el WebSocket. Exentos `/health` (sondas) y `/.well-known/` (JWKS, público).
  Ambas se comparan en tiempo constante (`boletos_common.app.GatewayGuard`). `azure-up.sh` comprueba al final que
  el acceso directo a catalog da 403.

| Recurso | Nombre (prefix = `boletos`) | Notas |
|---|---|---|
| Grupo de recursos | `rg-boletos` | Todo vive aquí; destruirlo lo borra todo |
| Log Analytics | `log-boletos-<sufijo>` | 30 días, tope de 1 GB/día |
| Container Apps Environment | `cae-boletos` | Consumo, sin VNet propia |
| Container Registry | `acrboletos<sufijo>` | Basic, usuario admin (express no descarga con identidad); imágenes con `az acr build` |
| Identidad administrada | `id-boletos-apps` | Se crea con sus roles, pero las apps ya no la usan (express) |
| Key Vault | `kv-boletos-<sufijo>` | Modo RBAC, sin purge protection, soft-delete de 7 días |
| PostgreSQL Flexible Server | `psql-boletos-<sufijo>` | `B_Standard_B1ms`, v16, 32 GB, solo servicios de Azure, TLS obligatorio |
| Container Apps | `boletos-identity` … `boletos-access`, `boletos-gateway` | 0.25 vCPU / 0.5 GiB c/u (catalog 0.5 / 1 GiB por Redis) |

`<sufijo>` es aleatorio (6 caracteres), por eso los nombres globalmente únicos no chocan y cada
redespliegue tras un `down` crea una bóveda nueva.

**Rutas públicas** (gateway, exactamente las de CONTRATOS §0): M1 `/api/auth/`, `/api/users`, `/api/devices`,
`/api/security-log`, `/.well-known/`, `/pki/` · M2 `/api/eventos`, `/api/asientos/`, `/ws/eventos/` (WebSocket) ·
M3 `/api/pagos/` · M4 `/api/emision/`, `/api/boletos/` · M5 `/api/wallet/` · M6 `/api/acceso/`, `/api/auditoria/`,
`/api/aforo/` (SSE sin búfer). `/internal/…` → 404 siempre; cualquier otra `/api/…` → 404 JSON; lo demás → SPA.

**Réplicas.** identity, catalog y access tienen mínimo 1 (tareas en segundo plano, WebSocket del mapa, SSE del aforo);
payments, issuance y wallet escalan a 0; el gateway tiene mínimo 1. Máximo 1 réplica por servicio (evita carreras al
generar la PKI de M1 o la llave de firma de M4 en el primer arranque y en la cadena de la bitácora de M6).
Para la demo usa `always_on = true` (§3).

## 2. Requisitos previos

- Suscripción **Azure for Students** (o cualquiera) con rol Owner — el que viene por defecto en Students.
- **Azure CLI** (`az version`) con sesión iniciada: `az login`. Si tienes varias suscripciones:
  `az account set --subscription "<nombre o id>"` (o exporta `AZ_SUBSCRIPTION`).
- **Terraform ≥ 1.6** (`terraform version`).
- **No hace falta Docker**: las imágenes se construyen en la nube con `az acr build`. (Docker solo se usa como
  respaldo si tu suscripción no permite ACR Tasks, ver §7.)
- `bash` (Linux, macOS o WSL/Git Bash en Windows) y `curl`.

## 3. Desplegar (paso a paso)

```bash
cd sistema-boletos
cp infra/terraform/terraform.tfvars.example infra/terraform/terraform.tfvars   # opcional: región, Stripe, always_on
az login
scripts/azure-up.sh
```

Lo que hace `azure-up.sh` (puedes correrlo de nuevo cuantas veces quieras):

1. Verifica `az`, Terraform ≥ 1.6 y la sesión (`az account show`); exporta `ARM_SUBSCRIPTION_ID` porque azurerm 4.x la exige.
2. Registra los resource providers (`Microsoft.App`, `Microsoft.OperationalInsights`, `Microsoft.ContainerRegistry`,
   `Microsoft.KeyVault`, `Microsoft.DBforPostgreSQL`, `Microsoft.ManagedIdentity`).
3. `terraform init` (estado local en `infra/terraform/terraform.tfstate`).
4. **Fase base** con `-target`: grupo de recursos, ACR, identidad, Key Vault y asignaciones de roles. Se hace antes
   para tener dónde subir las imágenes y para que RBAC alcance a propagarse mientras se construyen.
5. **Imágenes**: construye `boletos-<servicio>` (×6, catalog incluye `redis-server`) y `boletos-gateway` con
   `az acr build`, etiqueta = SHA corto de git (más fecha-hora si hay cambios sin commit en código) o fecha-hora si
   no hay git; también `:latest`. Si la etiqueta ya existe en ACR, no reconstruye (`FORCE_BUILD=1` para forzar).
6. **Apply completo**: PostgreSQL + 6 bases, secretos en Key Vault, las 7 Container Apps. Muestra el plan y pide
   `yes` (usa `--yes` para no preguntar).
7. Espera a que el gateway responda, prueba M1 y M2 a través de él, comprueba que entrar directo a un servicio da
   403 e imprime la URL y dónde están las credenciales.

Al final verás algo como:

```
URL pública:      https://boletos-gateway.<id>.mexicocentral.azurecontainerapps.io
admin: admin@boletos.mx   contraseña → terraform -chdir=infra/terraform output -raw admin_password
```

**Credenciales demo**: se generan al azar en cada despliegue y se guardan en Key Vault
(`admin-password`, `staff-password`). Léelas con `terraform -chdir=infra/terraform output -raw admin_password` o
`az keyvault secret show --vault-name <kv> --name admin-password --query value -o tsv`.

**Actualizar** después de cambiar código: commit y `scripts/azure-up.sh` otra vez (nueva etiqueta → nueva revisión
de cada app). Logs: `az containerapp logs show -g rg-boletos -n boletos-catalog --follow`.

**Día de la demo (8 de diciembre)**: despliega desde el día anterior con `always_on = true` en
`terraform.tfvars` (todas las apps con 1 réplica: sin arranques en frío que hagan fallar la primera compra, porque M3
llama a M4 con timeout de 5 s). Revisa el saldo de la suscripción antes.

> Cada despliegue nuevo empieza con datos vacíos (+ datos demo con `DEMO_SEED=1`) y **secretos nuevos**: nueva CA,
> nuevas llaves de firma. Los boletos emitidos en un despliegue anterior ya no verifican. Es lo esperado.

### Stripe Sandbox real (RF-29 a RF-31)

Sin llaves, M3 corre en modo simulado: firma el webhook con el mismo esquema de Stripe y todo el flujo funciona.
Para mostrarle al jurado el Payment Element real de Stripe:

1. Crea una cuenta en stripe.com y deja activado **Modo de prueba** (no se cobra nada).
2. En *Desarrolladores → Claves de API* copia `pk_test_...` y `sk_test_...`.
3. En *Desarrolladores → Webhooks* agrega el endpoint `https://<URL del gateway>/api/pagos/webhook` con los eventos
   `payment_intent.succeeded` y `payment_intent.payment_failed`, y copia su secreto `whsec_...`.
4. Ponlos en `infra/terraform/terraform.tfvars` (`stripe_secret_key`, `stripe_publishable_key`, `stripe_webhook_secret`)
   y vuelve a correr `scripts/azure-up.sh`. En local: en `.env` / `.env.dev`, y para que Stripe alcance tu máquina usa
   `stripe listen --forward-to localhost:8080/api/pagos/webhook` (Stripe CLI), que te da su propio `whsec_...`.
5. Paga con la tarjeta de prueba `4242 4242 4242 4242`, cualquier fecha futura y cualquier CVC; `4000 0000 0000 0002` se rechaza.

## 4. Quitar todo

```bash
scripts/azure-down.sh          # pide escribir el nombre del grupo (rg-boletos) para confirmar
```

Hace `terraform destroy` (grupo de recursos completo: PostgreSQL con sus datos, Key Vault, ACR e imágenes, apps,
logs) y después purga el Key Vault si quedó en soft-delete (también los de despliegues interrumpidos con la etiqueta
`proyecto=boletos-cripto2`). Es idempotente: correrlo con todo ya borrado no falla. Luego `scripts/azure-up.sh`
vuelve a crear todo desde cero.

## 5. Costos

Precios de lista aproximados en USD (verifica en la [calculadora de Azure](https://azure.microsoft.com/pricing/calculator/);
en `mexicocentral` pueden ser algo mayores):

| Recurso | Costo aproximado encendido | Comentario |
|---|---|---|
| PostgreSQL Flexible `B_Standard_B1ms` + 32 GB | ≈ 0.5–0.7 USD/día (≈ 15–20 USD/mes) | **El más caro**; cobra aunque nadie lo use |
| Container Apps (consumo) | ≈ 0.5–1.5 USD/día con 4 réplicas siempre encendidas | Hay una cuota gratuita mensual de vCPU-s/GiB-s; `always_on` la agota más rápido |
| Container Registry Basic | ≈ 0.17 USD/día | |
| Log Analytics | ~0 (primeros GB del mes gratis; tope de 1 GB/día configurado) | |
| Key Vault, identidad | centavos | |

- **Destruye cuando no lo uses** (`scripts/azure-down.sh`): destruido cuesta 0. Desplegar de nuevo toma ~25 min.
- Azure for Students tiene un **límite de gasto**: al agotarse el crédito los recursos se deshabilitan (no te cobran,
  pero la demo dejaría de funcionar). Revisa el saldo en el portal antes de la presentación.
- Sugerencia: crea un **presupuesto con alertas** (portal → *Cost Management* → *Budgets* → p. ej. 20 USD mensuales,
  alertas al 50/80/100 % a tu correo), si tu tipo de suscripción lo permite.

## 6. Cómo fluyen los secretos

```mermaid
flowchart LR
    tf["Terraform<br/>random_bytes(32) · random_password"] -->|"escribe (rol Key Vault Secrets Officer<br/>de quien ejecuta)"| kv[("Key Vault<br/>modo RBAC")]
    kv -->|"Terraform lee el valor<br/>(express no admite referencias)"| ca["Container App<br/>secret { name, value }"]
    ca -->|"variable de entorno<br/>(secret_name)"| app["servicio<br/>env_secret('PKI_KEK')"]
```

- Terraform genera cada secreto de CONTRATOS §2: llaves de 32 bytes en base64 estándar (`PKI_KEK`, `PEPPER`,
  `LOCK_HMAC_KEY`, `MAP_HMAC_KEY`, `PAYMENTS_KEK`, `ISSUANCE_KEK`, `QR_MASTER_KEY`, `LEDGER_KEY`), `INTERNAL_API_KEY`,
  `GATEWAY_SHARED_KEY`, contraseñas demo, `STRIPE_WEBHOOK_SECRET` (o el tuyo), y las variables opcionales de Stripe
  si las defines. También guarda en Key Vault `DATABASE_URL` de cada servicio (lleva la contraseña de PostgreSQL) y
  `REDIS_URL`.
- Cada Container App recibe el valor como **secreto de Container Apps** (cifrado en reposo, no visible en la
  definición de la revisión) y lo expone como variable de entorno con `secret_name`. En un entorno estándar se
  podría usar la referencia directa a Key Vault con identidad administrada; express no la admite.
- **Mínimo privilegio**: cada app solo recibe los secretos de los que es dueña según CONTRATOS §2 (además,
  todas reciben `GATEWAY_SHARED_KEY`):

  | App | Secretos |
  |---|---|
  | identity | `DATABASE_URL`, `INTERNAL_API_KEY`, `PKI_KEK`, `PEPPER`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `STAFF_EMAIL`, `STAFF_PASSWORD` |
  | catalog | `DATABASE_URL`, `INTERNAL_API_KEY`, `LOCK_HMAC_KEY`, `MAP_HMAC_KEY`, `REDIS_URL` (+ `REDIS_PASSWORD` del Redis embebido) |
  | payments | `DATABASE_URL`, `INTERNAL_API_KEY`, `PAYMENTS_KEK`, `STRIPE_WEBHOOK_SECRET` (+ `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY` si hay) |
  | issuance | `DATABASE_URL`, `INTERNAL_API_KEY`, `ISSUANCE_KEK` |
  | wallet | `DATABASE_URL`, `INTERNAL_API_KEY`, `QR_MASTER_KEY` |
  | access | `DATABASE_URL`, `INTERNAL_API_KEY`, `QR_MASTER_KEY`, `LEDGER_KEY` |

  Variables no secretas de todos: `IDENTITY_URL` … `ACCESS_URL` (`https://boletos-<svc>.<dominio>`),
  `DEMO_SEED`, `PUBLIC_BASE_URL` (+ `LOCK_TTL_SECONDS` en catalog).
- **El estado de Terraform contiene todos los secretos en claro** (`random_*`, contraseña de PostgreSQL, valores de
  Key Vault). Por eso el estado es local por defecto (`infra/terraform/terraform.tfstate`, ignorado por git): no lo
  subas ni lo compartas. Para compartirlo usa el backend remoto de §8 (blob privado con acceso por Entra ID).
- Rotar un secreto: cambia su valor en Key Vault (o `terraform apply -replace='random_bytes.keys["LEDGER_KEY"]'`) y
  reinicia la revisión de la app. Ojo: rotar una KEK sin re-cifrar deja ilegibles los datos cifrados con la anterior.

## 7. Solución de problemas

| Síntoma | Causa y solución |
|---|---|
| `RequestDisallowedByPolicy`, "*…not allowed by policy… Allowed locations*" | Azure for Students restringe regiones. Cambia `location = "southcentralus"` (o `"eastus"`) en `terraform.tfvars`. Para ver las permitidas: `az policy assignment list --query "[].{n:displayName,p:parameters}" -o json`. Si ya había recursos en otra región: `scripts/azure-down.sh` primero. |
| `LocationIsOfferRestricted` / "*subscription is restricted from provisioning in location*" al crear PostgreSQL | Flexible Server no disponible para tu oferta en esa región: `postgres_location = "southcentralus"` (solo la base en otra región) o cambia `location` completa. |
| `MissingSubscriptionRegistration` / "*not registered to use namespace 'Microsoft.App'*" | El script los registra, pero puedes hacerlo a mano: `az provider register -n Microsoft.App --wait` (y `Microsoft.OperationalInsights`, `Microsoft.ContainerRegistry`, `Microsoft.KeyVault`, `Microsoft.DBforPostgreSQL`, `Microsoft.ManagedIdentity`). |
| `ExpressKeyVaultSecretsNotSupported` o `managed identity bootstrap failed` al crear las apps | Versión anterior del proyecto. El entorno queda en modo *express* aunque se pida perfil `Consumption`; la versión actual ya no usa referencias a Key Vault, identidad en las apps ni sidecars (§1). Actualiza el código y vuelve a correr `scripts/azure-up.sh`; no hace falta recrear el entorno. |
| `403 Acceso directo no permitido` al abrir la URL de un servicio | Es lo esperado: los servicios solo atienden al gateway (`X-Gateway-Key`) y entre ellos (`X-Internal-Key`). Usa la URL del gateway. |
| Aviso "*Las URLs calculadas de los servicios no coinciden*" | Las URLs se arman con el dominio del entorno; compáralas con `az containerapp show -g rg-boletos -n boletos-catalog --query properties.configuration.ingress.fqdn -o tsv`. |
| `TasksOperationsNotAllowed` en `az acr build` | Algunas suscripciones gratuitas/de estudiante no permiten ACR Tasks. El script cambia solo a Docker local si está disponible (`BUILD_MODE=docker` para forzarlo; en Apple Silicon construye `linux/amd64`). Sin Docker: usa el workflow de GitHub (§8), cuyos runners sí tienen Docker. |
| 403 `ForbiddenByRbac` al crear secretos de Key Vault | Los roles RBAC tardan 1–2 min en propagarse. Espera y vuelve a correr `scripts/azure-up.sh`. |
| Revisión en "Activation failed" / la app no arranca | `az containerapp logs show -g rg-boletos -n boletos-<svc> --type system` (errores de imagen o de secretos) y `--type console` (logs de Python). `az containerapp revision list -g rg-boletos -n boletos-<svc> -o table`. Si el error es al leer un secreto de Key Vault recién creado, vuelve a correr el script en un par de minutos. |
| Error de conexión a PostgreSQL | Debe existir la regla `AllowAllAzureServicesAndResourcesWithinAzureIps` (`az postgres flexible-server firewall-rule list -g rg-boletos -n <psql>`); `DATABASE_URL` lleva `sslmode=require`. |
| La primera compra falla o tarda (503 / timeout) | payments, issuance o wallet estaban en 0 réplicas (arranque en frío). Para la demo: `always_on = true`. |
| El mapa deja de actualizarse tras varios minutos sin cambios | El ingress de Azure corta conexiones inactivas; uvicorn envía ping de WebSocket cada 20 s y el cliente debe reconectar si se cae. |
| `VaultAlreadyExists` / bóveda en soft-delete | `az keyvault list-deleted -o table` y `az keyvault purge -n <kv>`; o `scripts/azure-down.sh`, que lo hace solo. |
| `terraform init` falla | Necesita salida a `registry.terraform.io`. |
| Borraste `terraform.tfstate` con recursos vivos | Terraform ya no los conoce: `az group delete -n rg-boletos --yes` y luego `scripts/azure-down.sh` (purga la bóveda). |
| Docker Hub limita las descargas en `az acr build` | Cambia la imagen base: `PYTHON_IMAGE` (servicios), `NODE_IMAGE` / `NGINX_IMAGE` (gateway) son `ARG` de los Dockerfile. |
| Advertencia de `enable_rbac_authorization` obsoleto | En versiones recientes de azurerm 4.x se renombró a `rbac_authorization_enabled`; la advertencia es inofensiva. |

## 8. GitHub Actions

### CI (`.github/workflows/ci.yml`, en cada push y PR)

- **pytest** de cada servicio (matriz de 6) con PostgreSQL 16 y Redis 7 como contenedores de servicio. Las pruebas
  crean su propia `<svc>_test` como `postgres`; se genera un `.env.dev` desechable con el formato de `dev-infra.sh`.
  Se instalan solo `common/` + `requirements.txt` del servicio + pytest, igual que la imagen.
- **frontend**: `npm ci`, `npm test`, `npm run build`.
- **imágenes**: construye las 7 imágenes y hace pruebas de humo (usuario sin privilegios, `nginx -t`, `/internal/` → 404, CSP).
- **seguridad**: `bandit -ll` sobre `services/` y `common/`; `gitleaks` sobre toda la historia.
- **infra**: `terraform validate`, `terraform fmt -check` (solo aviso), `docker compose config`, `shellcheck`.

### Desplegar desde GitHub (`.github/workflows/azure.yml`, opcional)

Manual (*Actions → Azure (desplegar / quitar) → Run workflow*), con `accion: up|down` (`down` exige escribir
`DESTRUIR`). Corre los mismos `azure-up.sh` / `azure-down.sh` con OIDC (sin contraseñas) y Docker del runner.
Necesita **estado remoto**: si local y CI usaran estados distintos, cada uno intentaría crear su propia copia.

> En tenants universitarios es común que los alumnos **no puedan registrar aplicaciones** en Entra ID. Si el paso 2
> falla por permisos, usa solo los scripts locales.

Configuración de una sola vez (reemplaza `<…>`):

```bash
SUB=$(az account show --query id -o tsv); TENANT=$(az account show --query tenantId -o tsv)

# 1) Storage Account para el estado (nombre único, solo minúsculas y dígitos)
az group create -n rg-boletos-tfstate -l mexicocentral
az storage account create -n <stboletostf123> -g rg-boletos-tfstate -l mexicocentral --sku Standard_LRS \
  --min-tls-version TLS1_2 --allow-blob-public-access false --allow-shared-key-access false
ST_ID=$(az storage account show -n <stboletostf123> -g rg-boletos-tfstate --query id -o tsv)
az role assignment create --assignee "$(az ad signed-in-user show --query id -o tsv)" \
  --role "Storage Blob Data Contributor" --scope "$ST_ID"
az storage container create --account-name <stboletostf123> -n tfstate --auth-mode login

# 2) Aplicación + federated credential para GitHub (environment "azure" del repo)
APP_ID=$(az ad app create --display-name boletos-github --query appId -o tsv)
SP_OID=$(az ad sp create --id "$APP_ID" --query id -o tsv)
az ad app federated-credential create --id "$APP_ID" --parameters '{
  "name": "github-env-azure", "issuer": "https://token.actions.githubusercontent.com",
  "subject": "repo:<owner>/<repo>:environment:azure", "audiences": ["api://AzureADTokenExchange"] }'
# Crea grupo de recursos y asignaciones de roles → Owner en la suscripción
# (alternativa más fina: Contributor + Role Based Access Control Administrator)
az role assignment create --assignee-object-id "$SP_OID" --assignee-principal-type ServicePrincipal \
  --role Owner --scope "/subscriptions/$SUB"
az role assignment create --assignee-object-id "$SP_OID" --assignee-principal-type ServicePrincipal \
  --role "Storage Blob Data Contributor" --scope "$ST_ID"
echo "AZURE_CLIENT_ID=$APP_ID AZURE_TENANT_ID=$TENANT AZURE_SUBSCRIPTION_ID=$SUB SP_OID=$SP_OID"
```

3) En GitHub: *Settings → Environments → New environment* `azure` (puedes exigir aprobación) y define:

| Tipo | Nombre | Valor |
|---|---|---|
| Variable | `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_SUBSCRIPTION_ID` | los del paso 2 |
| Variable | `TFSTATE_RESOURCE_GROUP`, `TFSTATE_STORAGE_ACCOUNT` (`TFSTATE_CONTAINER` = `tfstate` por defecto) | los del paso 1 |
| Variable | `KV_SECRET_OFFICER_IDS` | `["<SP_OID>","<tu object id>"]` (`az ad signed-in-user show --query id -o tsv`) |
| Variable (opcional) | `AZURE_LOCATION`, `BOLETOS_PREFIX`, `STRIPE_PUBLISHABLE_KEY` | |
| Secret (opcional) | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET` | |

4) Para usar **el mismo estado desde tu máquina**: crea `backend.hcl` (no lo subas a git) y pon los mismos dos IDs en
`kv_secret_officer_ids` de tu `terraform.tfvars` (así el conjunto de permisos es idéntico lo corra quien lo corra):

```hcl
resource_group_name  = "rg-boletos-tfstate"
storage_account_name = "<stboletostf123>"
container_name       = "tfstate"
key                  = "boletos.tfstate"
use_azuread_auth     = true
```

```bash
TF_BACKEND_CONFIG=backend.hcl scripts/azure-up.sh
```

El script genera `infra/terraform/backend_remote.tf` mientras uses estado remoto; agrega
`infra/terraform/backend_remote.tf` y `backend.hcl` al `.gitignore` del repo.

## 9. Local con docker compose

```bash
scripts/gen-env.sh                 # una vez: .env con secretos aleatorios (permisos 600, ignorado por git)
docker compose up --build -d       # http://localhost:8080
docker compose ps                  # estado y healthchecks
docker compose logs -f identity
grep -E '^(ADMIN|STAFF)_' .env     # credenciales demo
docker compose down                # conserva la base de datos (volumen pgdata)
docker compose down -v             # la borra
```

- Igual que en Azure: solo el gateway publica puerto (`GATEWAY_PORT`, 8080 por defecto); PostgreSQL 16 (con
  `docker/postgres/init-databases.sql` creando las 6 bases), Redis 7 con contraseña y los 6 servicios quedan en la
  red interna. Cada servicio recibe solo sus secretos.
- identity arranca primero (los demás esperan a que su healthcheck pase); el gateway resuelve los servicios por DNS
  en cada petición, así que responde 503 JSON mientras alguno sigue iniciando.
- `.env` (compose) es distinto de `.env.dev` (desarrollo sin Docker, `scripts/dev-infra.sh`). Si regeneras `.env`
  con `--force`, borra el volumen (`down -v`): la PKI y las llaves guardadas se cifraron con las KEK anteriores.

## 10. Lo que el despliegue asume de cada servicio

- `services/<svc>/app/main.py` expone `app`; en el contenedor se ejecuta desde `/srv/service` con
  `uvicorn app.main:app --host 0.0.0.0 --port 8000 --proxy-headers` (un proceso).
- `GET /health` responde 200 sin autenticación y en menos de 100 s desde el arranque (sondas de Azure y healthcheck de Docker).
- `requirements.txt` lista **todas** las dependencias que no trae `common/pyproject.toml` (redis, stripe, argon2-cffi,
  tzdata…); CI instala exactamente eso, como la imagen.
- El código es de solo lectura para el usuario del contenedor (uid 10001); solo `/tmp` es escribible.
- Cada servicio solo lee las variables de §6 (las de CONTRATOS §2 según su dueño). Opcionales con valor por defecto,
  como `ZONA_HORARIA` o `ACCESS_NOTIFY_RETRY_SECONDS`, no se definen.
- En Azure, `DATABASE_URL` termina en `?sslmode=require` y la base ya existe (Terraform la crea; `ensure_database`
  no tiene que poder crearla).
- El frontend usa URLs relativas y arma el WebSocket con `location` (`wss://` en Azure). Cumple la CSP: sin
  `<script>` ni `style="…"` en línea (los `style={{…}}` de React sí funcionan) y sin `eval`.

## 11. Decisiones de diseño (para defenderlas ante el jurado)

- **Un solo punto de entrada para el navegador.** En express cada servicio tiene URL propia, pero sin
  `X-Gateway-Key` o `X-Internal-Key` válida responde 403, así que en la práctica solo el gateway llega a ellos (con
  su CSP, su límite de peticiones en `/api/auth/` y sus filtros); `/internal/` jamás se enruta. El gateway
  rechaza (400) `.`, `/`, `\` o NUL codificados y segmentos `.`/`..` en la ruta, porque con `proxy_pass` a variable
  nginx reenvía la URI original; además borra cualquier `X-Internal-Key` que mande un cliente y reemplaza su
  `X-Gateway-Key`.
- **CSP estricta**: solo `'self'` + Stripe.js (scripts y frames) y `api.stripe.com` (connect), `frame-ancestors 'none'`,
  `object-src 'none'`; `Permissions-Policy: camera=(self)` para el escáner; HSTS, `nosniff`, `Referrer-Policy`.
- **Sin gzip en la API** (solo estáticos): las respuestas mezclan tokens con datos que el cliente controla (BREACH).
- **HTTPS entre servicios**: el gateway y los servicios se llaman por las URLs HTTPS de Azure (certificado
  administrado, `httpx` lo verifica); cada llamada interna va autenticada con `X-Internal-Key` (comparación en tiempo
  constante). En local y en Docker es HTTP dentro de la red privada.
- **Redis embebido en catalog** (no Azure Cache for Redis): solo M2 lo usa, escucha en `127.0.0.1` del contenedor,
  cuesta 0 y se crea/destruye en segundos. Obliga a catalog a 1 réplica (con 2 habría dos Redis y los locks
  `SET NX EX` dejarían de ser exclusivos). Si la réplica reinicia se pierden locks (TTL ≤ 10 min) y la tarea de
  expiración de M2 libera esos asientos.
- **Key Vault como fuente de los secretos** y copia a cada app como secreto de Container Apps. Lo ideal sería la
  referencia directa con identidad administrada (sin valores en la definición de la app), pero los entornos express
  no la admiten; si se despliega en un entorno estándar, es el cambio a revertir.
- **Limitación conocida**: los 6 servicios usan el mismo usuario administrador de PostgreSQL (cada uno en su base).
  Lo ideal sería un rol por servicio; Terraform/azurerm no crea roles dentro de PostgreSQL sin abrir la base a la
  máquina que ejecuta Terraform.
