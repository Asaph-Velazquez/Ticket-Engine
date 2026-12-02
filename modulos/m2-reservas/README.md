# Sistema Seguro de Emisión y Validación de Boletos Digitales

Proyecto integrador de Criptografía — ESCOM-IPN. Seis microservicios (M1–M6), una interfaz web y la
infraestructura como código para desplegarlo en Azure y destruirlo cuando se quiera.

```
Comprador ──► Cartelera y mapa en vivo (M2) ──► Pago cifrado ECDH+AES-GCM (M3) ──► Boleto JWS ES256 (M4)
                                                                                        │
Escáner enrolado con certificado X.509 (M1) ◄── QR dinámico HMAC de 15 s (M5 Wallet) ◄──┘
        │
        └──► Validación: Válido · Replay · Falso · Ya ingresó (M6) ──► Bitácora encadenada + aforo
```

| Módulo | Carpeta | Qué hace | RF |
|---|---|---|---|
| M1 | `services/identity` | Usuarios, JWT ES256 + refresh rotativo, Argon2id, PKI (raíz + 3 intermedias, CSR, CRL), enrolamiento de escáneres | RF-01–18 |
| M2 | `services/catalog` | Cartelera, mapa del auditorio, bloqueo de asientos en Redis, `lock_token` HMAC, WebSocket firmado | RF-41–48 |
| M3 | `services/payments` | Canal ECDH P-256 + HKDF + AES-256-GCM, total en servidor, Stripe Sandbox / simulado, webhook HMAC idempotente | RF-26–33 |
| M4 | `services/issuance` | Payload canónico, SHA-256, JWS ES256 con llave certificada por la PKI, idempotencia, verificación | RF-49–56 |
| M5 | `services/wallet` + `/wallet` | Recepción asíncrona, almacenamiento cifrado AES-GCM, verificación offline, QR dinámico con anticaptura | RF-19–25 |
| M6 | `services/access` + `/staff` | Escaneo, firma + ventana TOTP, anti-reingreso, veredictos, bitácora inmutable, aforo en tiempo real | RF-34–40 |

## Correr en local (sin Docker)
```bash
scripts/dev-up.sh                     # PostgreSQL + Redis + los 6 servicios (genera .env.dev con secretos)
cd frontend && npm install && npm run dev   # http://localhost:5173
python3 scripts/e2e.py                # prueba de punta a punta de todo el sistema
scripts/dev-down.sh
```
Usuarios demo (en `.env.dev`): `admin@boletos.mx` y `staff@boletos.mx`. Tarjetas de prueba: `4242 4242 4242 4242` (aprobada),
`4000 0000 0000 0002` (rechazada).

## Correr con Docker
```bash
scripts/gen-env.sh && docker compose up --build    # http://localhost:8080
```

## Desplegar en Azure y quitarlo
```bash
scripts/azure-up.sh      # crea todo (Container Apps, PostgreSQL, Key Vault, ACR) e imprime la URL
scripts/azure-down.sh    # destruye todo
```
Detalles en [docs/DESPLIEGUE.md](docs/DESPLIEGUE.md).

## Subirlo a GitHub (repo privado)
```bash
gh auth login --web
scripts/github-setup.sh      # revisa que no haya secretos, crea el repo privado, sube y activa la seguridad
```

## Documentación
- [docs/CONTRATOS.md](docs/CONTRATOS.md) — endpoints, formatos y flujos entre módulos
- [docs/MODULO-2.md](docs/MODULO-2.md) — diseño del Módulo 2 (cartelera y asientos)
- [docs/POLITICA-CRIPTOGRAFICA.md](docs/POLITICA-CRIPTOGRAFICA.md) — primitivas, parámetros y gestión de llaves
- [docs/DESPLIEGUE.md](docs/DESPLIEGUE.md) — Azure y Docker
- [docs/MATRIZ-RF.md](docs/MATRIZ-RF.md) — dónde se implementa y se prueba cada RF-01 a RF-56
- [SECURITY.md](SECURITY.md) — manejo de secretos, gitleaks, Dependabot y cómo reportar un problema

## Entregables del Módulo 2 (`entregables/modulo-2/`)
- `RNF-CU-Modulo-2.docx`: requerimientos no funcionales y casos de uso, sombreados en amarillo claro para pegarlos en el documento del proyecto
- `Gantt-Modulo-2.gan` (GanttProject) y `Gantt-Modulo-2.csv`: actividades con inicio, fin y responsable
- `esquema-bd-modulo-2.sql` y `diagrama-bd-modulo-2.png`: base de datos del módulo (importable en el gestor que elijan)
- `arquitectura-modulo-2.png`; los demás diagramas (sistema, secuencias, Azure) están en `entregables/diagramas/` con su fuente `.mmd`
