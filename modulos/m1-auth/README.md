# M1 · Identidad, autenticación y PKI

Servicio FastAPI del sistema Auditorio: usuarios, roles, JWT ES256, refresh rotativo, certificados,
revocaciones, enrolamiento de escáneres y auditoría. Integración de referencia: 3 de diciembre de
2026, desde el [repositorio principal](../../README.md) y su [guía general](../../docs/integracion-general.md).

## Ejecutar y entrar

Desde la **raíz de Ticket-Engine**, ejecuta `.\run.ps1` o `./run.sh`. El Compose general inicia
`m1-db`, `m1-redis`, `m1-migrate` y `m1-auth`, con secretos locales y el stub deshabilitado
(`ENABLE_DEV_STUB=false`). No se necesita instalar Python ni PostgreSQL en el host.

- Administración unificada: [localhost:8088/admin/eventos](http://localhost:8088/admin/eventos).
- Panel M1 independiente: [localhost:8000/ui/](http://localhost:8000/ui/).
- Cuenta inicial: `admin@example.com`; contraseña local en `.secrets/sistema/m1-admin-password`.
- Salud: `GET http://localhost:8000/health`; contrato en [openapi.yaml](openapi.yaml).

La administración unificada reutiliza el panel real de M1 y su sesión: usuarios, escáneres,
códigos de enrolamiento, certificados y actividad. No exige un segundo login. El panel independiente
sigue disponible. Ambos siguen el tema del navegador, con fuentes, iconos y transiciones locales.
Las cuentas `buyer` y `staff` no pueden administrar usuarios o eventos.

## Contrato de identidad

| Función | Ruta M1 |
|---|---|
| Registrar comprador | `POST /auth/register` |
| Iniciar sesión | `POST /auth/login` |
| Renovar par de tokens | `POST /auth/refresh` |
| Consultar usuario activo | `GET /auth/me` |
| Cerrar sesión | `POST /auth/logout` |
| Claves públicas JWT | `GET /.well-known/jwks.json` |
| Usuarios y bitácora | `/admin/users`, `GET /admin/audit` |
| Códigos y enrolamiento | `/devices/enrollment-codes`, `POST /devices/enroll` |
| Certificación / revocación | `POST /pki/csr`, `POST /pki/revoke` |
| Cadena y CRL | `GET /pki/ca-chain`, `GET /pki/crl` |

Las rutas protegidas reciben `Authorization: Bearer <access_token>`. El access token dura 900 s,
el refresh 7 días y se rota al utilizarlo. Roles: `buyer`, `staff`, `admin`. Los servicios validan
ES256, `kid`, `iss=https://auth.boletera.local`, `aud=boletera-api`, `exp` y `nbf`; `sub` identifica
al usuario e `idh` es su identidad derivada. No se debe usar un JWT decodificado sin verificar.

El gateway publica `/auth/*` para los clientes y `/m1/admin/*`, `/m1/devices/*`, `/m1/pki/*` para
la administración conservando los permisos. Los errores usan `application/problem+json`.
M1 aplica límites por cuenta/IP: ante 429 se respeta `Retry-After`.

## Relación con los demás módulos

| Consumidor | Uso de M1 en esta integración |
|---|---|
| M2 | Verificar JWT del comprador y rol administrativo para eventos |
| M3 | Login del comprador y verificación JWT para reservas/pagos |
| M4 | JWT del titular de Wallet y certificado `event-signing` para su llave existente |
| M5 | Login/refresh/logout, cadena y CRL para verificar al emisor M4 |
| M6 | Login `staff/admin`, revalidación de cuenta y certificados de escáner |

`m4-pki-enroll` solicita a M1 un certificado usando un CSR de la llave de M4 sin reemplazarla.
M5/M6 verifican esa cadena hasta la huella raíz configurada. El Compose local usa
`PKI_DEV_BOOTSTRAP=true`; no representa una ceremonia externa de custodia ni mTLS productivo.

El administrador puede generar un código de un solo uso para un escáner. El panel web M6 crea
su llave P-256 no extraíble, envía el CSR y prueba posesión al iniciar sesión. El perfil
`M6_REQUIRE_DEVICE=true` exige ese certificado; la app Expo todavía no implementa enrolamiento.

## Base de datos y secretos

M1 usa el esquema `auth` de PostgreSQL `boletera` en `m1-db`: `users`, `refresh_tokens`, `devices`,
`enrollment_codes`, `certificates`, `ca_keys`, `signing_keys` y `audit_log`. Comparte la base con
`catalog` de M2, con permisos por esquema y vista `shared.v_usuarios`. M3/M4/M6 no utilizan los
esquemas preparados allí: conservan bases propias. Ver [diagrama relacional](../../docs/diagrama-relacional.md).

Las migraciones usan `m1_owner`; el proceso HTTP usa `m1_app` y no recibe la contraseña del dueño.
KEK, pepper, HMAC de eventos y contraseñas se cargan desde `.secrets/sistema/`, fuera de Git.
Las llaves privadas persistidas se cifran con AES-GCM bajo la KEK; conserva una copia consistente
de datos y secretos. Redis se usa para limitación de intentos y eventos del módulo.

## Verificación y referencias

El smoke general y los recorridos de navegador verifican login, permisos, administración integrada,
revocación, sesión compartida y PKI M4. Los resultados y comandos vigentes están en
[verificación de integración](../../docs/verificacion-integracion.md). Las pruebas especializadas
están en `tests/` y los vectores compartidos en `contracts/test-vectors/`; las herramientas se
ejecutan en Docker.

Las decisiones del módulo se conservan en [ADR 0003: esquemas](docs/adr/0003-bd-general-esquema-por-modulo.md),
[ADR 0009: TTP](docs/adr/0009-tercera-entidad-de-confianza.md),
[ADR 0010: hospedaje](docs/adr/0010-hospedaje-bd-general.md) y
[ADR 0011: implementación](docs/adr/0011-ajustes-de-implementacion-m1.md).
La renovación periódica de la CRL y la operación prolongada se mantienen como seguimiento en la
guía de verificación; servir una CRL cacheada no garantiza un `nextUpdate` renovado.

Equipo original: Diego Flores Madrigal, Johan Olguin Hernández, Osvaldo Gil Valentín,
Brandon Trejo Hernández, Patricia E. Martinez Ortiz y Alexis Guzmán Dolores.
