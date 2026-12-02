# Contratos entre módulos — Sistema Seguro de Emisión y Validación de Boletos Digitales

Fuente única de verdad para endpoints, payloads, variables de entorno y flujos. Cualquier cambio aquí
se acuerda entre Tech Leads antes de tocar código.

## 0. Convenciones globales

| Módulo | Servicio (carpeta) | Puerto local | Base de datos | RF |
|---|---|---|---|---|
| M1 | `services/identity` | 8001 | `identity` | RF-01 a RF-18 |
| M2 | `services/catalog` | 8002 | `catalog` (+ Redis) | RF-41 a RF-48 |
| M3 | `services/payments` | 8003 | `payments` | RF-26 a RF-33 |
| M4 | `services/issuance` | 8004 | `issuance` | RF-49 a RF-56 |
| M5 | `services/wallet` | 8005 | `wallet` | RF-19 a RF-25 |
| M6 | `services/access` | 8006 | `access` | RF-34 a RF-40 |

- Cada servicio es una app FastAPI en `services/<svc>/app/main.py` con `app = create_app(...)` de `boletos_common`.
  Se ejecuta con `uvicorn app.main:app --port <puerto>` desde `services/<svc>/`.
- Todas las rutas se declaran **con su ruta completa** (sin prefijos que el gateway quite). El gateway enruta por prefijo:
  - M1: `/api/auth/`, `/api/users`, `/api/devices`, `/api/security-log`, `/.well-known/`, `/pki/`
  - M2: `/api/eventos`, `/api/asientos/`, `/ws/eventos/`
  - M3: `/api/pagos/`
  - M4: `/api/emision/`, `/api/boletos/`
  - M5: `/api/wallet/`
  - M6: `/api/acceso/`, `/api/auditoria/`, `/api/aforo/`
  - Rutas internas de cada servicio: `/internal/...` (**no** se exponen en el gateway; solo tráfico entre servicios).
- Cada servicio expone `GET /health` → `{"status":"ok","modulo":"M#"}`.
- JSON en `snake_case`. Montos en centavos MXN (`int`). Fechas en ISO 8601 UTC. IDs `uuid4` como string.
- Errores: `HTTPException(status, detail="mensaje en español")`. 400 validación, 401 sin/mal token, 403 sin permiso,
  404, 409 conflicto, 422 lo maneja FastAPI.
- **JSON canónico** (para firmas/hashes): `boletos_common.canonical.canonical_json(obj)` =
  `json.dumps(obj, sort_keys=True, separators=(",",":"), ensure_ascii=False).encode("utf-8")`.
- **base64url sin padding**: `boletos_common.encoding.b64u(bytes)` / `b64u_decode(str)`.

## 1. Autenticación

### 1.1 Usuarios (JWT de acceso, ES256)
- Emite M1. Header `{"alg":"ES256","typ":"JWT","kid":<kid>}`.
- Claims: `iss="boletos-identity"`, `aud="boletos"`, `sub=<user_id>`, `email`, `nombre`, `role` (`buyer|staff|admin|organizer`),
  `iat`, `exp` (iat+900), `jti`.
- Llaves públicas en `GET /.well-known/jwks.json` (`{"keys":[{kty,crv,x,y,kid,alg:"ES256",use:"sig"}]}`),
  `kid` = huella RFC 7638 (SHA-256, base64url) de la llave pública.
- Los demás servicios validan con `boletos_common.auth` (`current_user(...)`), que descarga y cachea el JWKS desde
  `IDENTITY_URL` (5 min; recarga si llega un `kid` desconocido).
- El navegador manda `Authorization: Bearer <access_token>`.

### 1.2 Servicio a servicio
- Header `X-Internal-Key: <INTERNAL_API_KEY>`; se compara con `hmac.compare_digest` (`boletos_common.auth.require_internal`).
- Las rutas `/internal/...` siempre exigen esta llave. En Azure además solo son alcanzables dentro del entorno (ingress interno).
- Cliente: `boletos_common.http.internal_client()` (httpx, timeout 5 s, ya incluye el header).

## 2. Variables de entorno

Comunes: `DATABASE_URL` (`postgresql+psycopg://user:pass@host:5432/<db>`), `INTERNAL_API_KEY`, `IDENTITY_URL`,
`CATALOG_URL`, `PAYMENTS_URL`, `ISSUANCE_URL`, `WALLET_URL`, `ACCESS_URL`, `DEMO_SEED` (`1` = crear datos demo),
`PUBLIC_BASE_URL` (URL pública del gateway, p. ej. `http://localhost:5173`).

Secretos (base64 estándar de 32 bytes aleatorios salvo que se indique; en Azure vienen de Key Vault):

| Variable | Dueño | Uso |
|---|---|---|
| `PKI_KEK` | M1 | Cifra en reposo (AES-256-GCM) las llaves privadas de CA y de JWT |
| `PEPPER` | M1 | `identity_hash = HMAC-SHA256(PEPPER, user_id)` (RF-09) |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `STAFF_EMAIL`, `STAFF_PASSWORD` | M1 | Usuarios iniciales (texto) |
| `LOCK_HMAC_KEY` | M2 | Firma del `lock_token` (RF-45) |
| `MAP_HMAC_KEY` | M2 | Llave maestra para firmar actualizaciones del mapa (RF-46) |
| `REDIS_URL` | M2 | `redis://localhost:6379/0` |
| `LOCK_TTL_SECONDS` | M2 | Default 600 |
| `PAYMENTS_KEK` | M3 | Cifra las llaves de sesión ECDH guardadas |
| `STRIPE_SECRET_KEY`, `STRIPE_PUBLISHABLE_KEY` | M3 | Opcionales. Si faltan → **modo simulado** |
| `STRIPE_WEBHOOK_SECRET` | M3 | Secreto HMAC del webhook (texto, p. ej. `whsec_...`) |
| `ISSUANCE_KEK` | M4 | Cifra la llave privada de firma de boletos |
| `QR_MASTER_KEY` | M5 y M6 | Deriva `SK_session` del QR dinámico (compartida) |
| `LEDGER_KEY` | M6 | HMAC de cada entrada de la bitácora de accesos |

## 3. M1 — Identidad, sesiones y PKI (`services/identity`)

### Usuarios y sesiones
- `POST /api/auth/register` `{email, password, nombre}` → 201 `{id, email, nombre, role:"buyer"}`.
  Contraseña ≥ 12 caracteres con letra y dígito; email válido; nombre 2–100. Email duplicado → 409. (RF-01)
- `POST /api/auth/login` `{email, password}` → `{access_token, token_type:"Bearer", expires_in:900, refresh_token, user:{id,email,nombre,role}}`.
  5 intentos fallidos → bloqueo 15 min (423). Usuario inactivo → 403. (RF-02, RF-18)
- `POST /api/auth/refresh` `{refresh_token}` → mismo formato que login. Refresh opaco (32 bytes, base64url), en BD solo su SHA-256,
  agrupado en `family_id`. Cada uso lo marca `used` y emite uno nuevo de la misma familia. **Reúso de un token ya usado →
  se revoca toda la familia y 401** (RF-03). Vigencia 7 días.
- `POST /api/auth/logout` `{refresh_token}` → revoca la familia. `POST /api/auth/logout-all` (Bearer) → revoca todas las del usuario. (RF-04)
- `GET /api/auth/me` (Bearer) → `{id,email,nombre,role,activo}`.
- Admin (RF-05, RF-06): `GET /api/users`, `POST /api/users` `{email,password,nombre,role}`, `GET /api/users/{id}`,
  `PATCH /api/users/{id}` `{nombre?, role?, activo?}` (desactivar = `activo:false`, revoca sesiones).
- Contraseñas: Argon2id (`argon2-cffi`, m=64 MiB, t=3, p=4). PBKDF2-HMAC-SHA256 (600 000 iteraciones) documentado como alternativa
  y soportado para verificar hashes con prefijo `pbkdf2_sha256$`. (RF-07)
- `GET /.well-known/jwks.json` (RF-08).
- Interno: `GET /internal/users/{user_id}/identity-hash` → `{user_id, identity_hash}` (hex de HMAC-SHA256(PEPPER, user_id)) (RF-09).
- Interno: `GET /internal/users/{user_id}` → `{id,email,nombre,role,activo}`.

### PKI (RF-10 a RF-17)
- Al arrancar, si no existe: CA raíz ECDSA P-256 autofirmada (`CN=Boletos Root CA`, 10 años, `pathLen=1`) y tres intermedias
  firmadas por la raíz (`pathLen=0`, 5 años): `services` (mTLS), `devices` (escáneres), `signing` (firma de eventos/componentes).
  La llave raíz **solo** se usa en la función que emite intermedias. Llaves privadas cifradas con `PKI_KEK` en BD.
- `GET /pki/ca-chain` → `{"root": pem, "intermediates": {"services": pem, "devices": pem, "signing": pem}}`;
  `GET /pki/ca-chain.pem` → texto PEM (raíz + intermedias).
- Perfiles de certificado de entidad final (1 año salvo device 2 años), todas con SKI y AKI:
  - `service`: KU digitalSignature+keyEncipherment… (para EC: digitalSignature+keyAgreement), EKU serverAuth+clientAuth, SAN DNS (los `dns_names` pedidos), emitido por `services`.
  - `device`: KU digitalSignature, EKU clientAuth, SAN URI `urn:boletos:device:<device_id>`, emitido por `devices`.
  - `signing`: KU digitalSignature+nonRepudiation (contentCommitment), EKU codeSigning, SAN URI `urn:boletos:signer:<nombre>`, emitido por `signing`.
  - `BasicConstraints(ca=False)` crítico en todos.
- `POST /internal/pki/csr` `{csr_pem, profile:"service"|"signing", dns_names?:[...], name?:str}` → `{serial, certificate_pem, chain_pem}`.
  Se verifica la firma del CSR y que la llave sea EC P-256. El solicitante genera su llave; nunca se envía. (RF-12)
- `POST /api/devices/enrollment-codes` (admin) `{device_name}` → `{code, device_id, expires_at}` (código de 8 caracteres
  A-Z0-9 sin ambiguos, un solo uso, 10 min; en BD solo su SHA-256). (RF-16)
- `POST /api/devices/enroll` (público) `{code, csr_pem}` → `{device_id, device_name, certificate_pem, chain_pem, serial}`.
- `GET /api/devices` (admin) → lista `{device_id, name, activo, serial, enrolled_at, revoked_at}`.
- `POST /api/devices/{device_id}/revoke` (admin) → desactiva y revoca su certificado (RF-17).
- `POST /pki/revoke` (admin) `{serial, reason}`; `GET /pki/crl/{ca}` (`ca` ∈ services|devices|signing) → CRL **PEM firmada**
  por esa intermedia (válida 1 día, se regenera en cada revocación); `GET /pki/crl` → `{"services":pem,"devices":pem,"signing":pem}`. (RF-14)
- `GET /pki/certificates/{serial}` → `{serial, status:"valid"|"revoked", certificate_pem}`.
- `GET /api/security-log` (admin) → eventos encadenados por hash: login_ok, login_fail, lockout, refresh_reuse, logout,
  user_created, role_changed, user_deactivated, cert_issued, cert_revoked, device_enrolled, device_revoked. (RF-18)

## 4. M2 — Cartelera, asientos y bloqueo (`services/catalog`)

Tablas: `evento` (id, nombre, descripcion, fecha, hora_inicio, hora_fin, estado BORRADOR|PUBLICADO|CANCELADO, imagen_url?, creado_en),
`zona` (id, evento_id, nombre, precio_centavos, color), `asiento` (id, evento_id, zona_id, fila, numero, estado DISPONIBLE|BLOQUEADO|VENDIDO,
version int, bloqueado_por?, ticket_id?).

- `POST /api/eventos` (admin) `{nombre, descripcion, fecha:"YYYY-MM-DD", hora_inicio:"HH:MM", hora_fin:"HH:MM",
  zonas:[{nombre, precio_centavos, color:"#RRGGBB", filas:["A","B",...], asientos_por_fila:int}]}` → evento completo (BORRADOR). (RF-41)
- `PUT /api/eventos/{id}` (admin) campos generales; `POST /api/eventos/{id}/publicar`; `POST /api/eventos/{id}/cancelar`.
- `GET /api/eventos` → `[{id,nombre,descripcion,fecha,hora_inicio,hora_fin,estado,capacidad,disponibles,precio_desde}]` solo PUBLICADO
  (admin con `?todos=1` ve todos). (RF-42)
- `GET /api/eventos/{id}` → `{evento:{...}, zonas:[...], asientos:[{id,zona_id,fila,numero,estado}]}`.
- `GET /api/eventos/{id}/mapa` → `{payload:{evento_id, version, ts, asientos:[{id,estado}]}, sig, kid}` (sig = HMAC con `MAP_HMAC_KEY`). (RF-46)
- `WS /ws/eventos/{id}` (RF-47): al conectar el servidor envía
  `{"type":"hello","conn_id":..., "map_key": b64(HKDF-SHA256(MAP_HMAC_KEY, salt=conn_id, info="mapa|"+evento_id))}`
  y luego `{"type":"snapshot","payload":{...},"sig":...}`; cada cambio: `{"type":"seat_update","payload":{evento_id, asiento_id, estado, version, ts},"sig":b64u(HMAC-SHA256(map_key, canonical(payload)))}`.
  El cliente verifica con WebCrypto antes de pintar. Se sincroniza entre réplicas con Redis pub/sub canal `eventos:<id>`.
- `POST /api/asientos/bloquear` (buyer/admin) `{evento_id, asiento_ids:[1..6]}` → todos o ninguno con Redis
  `SET lock:<evento>:<asiento> <user_id> NX EX <TTL>` (script Lua atómico). Respuesta (RF-44, RF-45):
  `{lock_token, exp, total_centavos, asientos:[{id, zona, fila, numero, precio_centavos}]}`.
  `lock_token = b64u(canonical(payload)) + "." + b64u(HMAC-SHA256(LOCK_HMAC_KEY, canonical(payload)))`,
  `payload = {v:1, jti, evento_id, asiento_ids, usuario_id, exp}`. Asiento ocupado → 409.
- `POST /api/asientos/liberar` (dueño) `{lock_token}`.
- Interno `POST /internal/lock-tokens/verify` `{lock_token}` → `{valid:bool, motivo?, payload, lock_held:bool,
  evento:{id,nombre,fecha,hora_inicio,hora_fin}, asientos:[{id, zona, fila, numero, precio_centavos, estado}], total_centavos}`.
- Interno `POST /internal/asientos/liberar` `{evento_id, asiento_ids, motivo}` (pago fallido, RF-48).
- Interno `POST /internal/asientos/vendido` `{evento_id, asiento_id, ticket_id}` → VENDIDO definitivo (RF-48).
- Interno `GET /internal/eventos/{id}/capacidad` → `{evento_id, nombre, capacidad, vendidos}`.
- Expiración: tarea cada 3 s que regresa a DISPONIBLE los BLOQUEADO cuyo lock ya no existe en Redis y lo notifica por WS (RF-48).
- `DEMO_SEED=1` crea el evento publicado "Noche de Jazz ESCOM" (hoy + 14 días, 19:00–22:00) con zonas
  PLATEA (A–F × 12, $350), PREFERENTE (G–J × 14, $250), BALCÓN (K–M × 16, $150).

## 5. M3 — Pagos (`services/payments`)

- `POST /api/pagos/handshake` (Bearer) `{client_public_key: b64u(punto P-256 sin comprimir, 65 bytes)}` →
  `{handshake_id, server_public_key: b64u(65 bytes), salt: b64u(32 bytes), expires_at}`.
  `K = HKDF-SHA256(ECDH(shared), salt, info="boletos-pagos-v1", 32 bytes)`. Un solo uso, 5 min. (RF-26)
- `POST /api/pagos/ordenes` (Bearer) `{handshake_id, iv: b64u(12 bytes), ciphertext: b64u(ct||tag)}`; AES-256-GCM con
  AAD = `handshake_id + "|" + user_id`. Texto claro: `{lock_token, email, tipo_boleto, cantidad}`. El servidor verifica el
  lock con M2 (debe ser del mismo usuario y `cantidad == len(asiento_ids)`), **calcula el total con los precios de M2**,
  crea `orden_pago` PENDIENTE → `{orden_id, estado:"PENDIENTE", total_centavos, moneda:"MXN", asientos:[...], evento:{...}}`. (RF-27, RF-28)
- `POST /api/pagos/intentos` (Bearer) `{orden_id}` → crea PaymentIntent en Stripe (si hay llave) o simulado (`pi_sim_...`),
  registra `transaccion_pago` → `{modo:"stripe"|"simulado", client_secret, publishable_key?, payment_intent_id}`. (RF-29, RF-30)
- `POST /api/pagos/simulado/confirmar` (Bearer, solo modo simulado) `{orden_id, numero_tarjeta}`: `4242424242424242` → éxito,
  `4000000000000002` → rechazo. Construye un evento estilo Stripe (`payment_intent.succeeded|payment_intent.payment_failed`) y lo
  entrega al **mismo** webhook firmado con `STRIPE_WEBHOOK_SECRET` (esquema Stripe: header
  `Stripe-Signature: t=<ts>,v1=<hex HMAC-SHA256(secret, f"{t}.{body}")>`).
- `POST /api/pagos/webhook` (público): verifica firma (tolerancia 300 s, `compare_digest`) (RF-31); idempotencia por
  `evento_webhook.id` único (RF-32); actualiza orden a PAGADA o RECHAZADA. PAGADA → por cada asiento llama a M4
  `POST /internal/emision/boletos`; RECHAZADA → M2 `POST /internal/asientos/liberar` (RF-33).
- `GET /api/pagos/orden/{id}` (dueño o interno) → `{orden_id, estado, total_centavos, moneda, evento, asientos, boletos:[ticket_id...]}`.
- Interno `GET /internal/ordenes/{id}` → `{orden_id, usuario_id, estado, payment_intent_id, asiento_ids, evento_id, email, lock_token}`.

## 6. M4 — Emisión de boletos (`services/issuance`)

- Al arrancar: carga o genera su llave ECDSA P-256 (cifrada con `ISSUANCE_KEK`), crea CSR perfil `signing` (name `emisor-boletos`)
  y la manda a M1 `/internal/pki/csr`. Guarda certificado y cadena. `kid` = huella RFC 7638 de su llave pública. Reintenta si M1 no responde.
- Interno `POST /internal/emision/boletos` `{orden_id, asiento_id}` (RF-49): consulta M3 `/internal/ordenes/{orden_id}` y **solo**
  emite si `estado == "PAGADA"`; verifica `lock_token` con M2; obtiene `identity_hash` de M1. Construye payload canónico (RF-50):
  ```json
  {"v":1,"iss":"boletos-emisor","aud":"boletos-acceso","jti":"<ticket_id>","sub":"<identity_hash>",
   "evt":{"id":".."},
   "seat":{"id":"..","zona":"..","fila":"A","numero":7},
   "pay":{"orden_id":".."},
   "iat":1700000000,"nbf":1700000000,"exp":<fin del evento + 2 h>}
  ```
  Minimización de datos: el JWS viaja en el QR, así que solo lleva lo que la puerta verifica; nombre y fecha del
  evento y el PaymentIntent quedan en la BD de M4 y en el `resumen` que recibe la wallet. Así el QR queda en
  versión ≈21 sin importar el nombre del evento (con todo el payload llegaba a la 23, que jsQR no decodifica).
  `ticket_id` uuid4 (RF-51); `payload_hash = sha256(canonical(payload)).hex()` (RF-52); JWS compacto
  `b64u(header).b64u(canonical(payload)).b64u(r||s)` con header `{"alg":"ES256","typ":"boleto+jws","kid":<kid>}`.
  Persiste boleto, payload, hash, JWS, kid, fechas (RF-53). Reintento con mismos datos → mismo boleto (200); mismo asiento con otra orden →
  409 (RF-54, RF-55 con `UNIQUE(evento_id, asiento_id)`). Luego, en segundo plano con reintentos: M2 `/internal/asientos/vendido` y
  M5 `/internal/wallet/boletos`. Respuesta `{ticket_id, jws, payload_hash, estado:"ACTIVO"}`.
- `GET /api/emision/certificado` → `{kid, jwk, certificate_pem, chain_pem}`.
- `POST /api/boletos/verificar` `{jws}` → RF-56: firma, header (`alg`,`typ`,`kid`), claims (`iss`,`aud`,`nbf`,`exp`), estado en BD →
  `{valido:bool, motivo, estado, payload}`.
- Interno `GET /internal/boletos/{ticket_id}` → `{ticket_id, estado, evento_id, asiento_id, usuario_id}`.
- Interno `POST /internal/boletos/{ticket_id}/estado` `{estado:"USADO"|"CANCELADO"}`.

## 7. M5 — Wallet (`services/wallet` + páginas `/wallet` del frontend)

- Interno `POST /internal/wallet/boletos` `{usuario_id, ticket_id, jws, estado, resumen:{evento, fecha, inicio, zona, fila, numero}}` (idempotente) (RF-19).
- Interno `POST /internal/wallet/boletos/{ticket_id}/estado` `{estado}`.
- `GET /api/wallet/boletos` (Bearer) → `[{ticket_id, jws, estado, resumen, recibido_en}]` (RF-20).
- `POST /api/wallet/sesion-qr` (Bearer) → `{session_id: b64u(16 bytes), exp: int, identity_hash, sk_session: b64u(32 bytes)}` con
  `SK_session = HKDF-SHA256(QR_MASTER_KEY, salt=session_id_bytes, info=("qr|"+identity_hash+"|"+str(exp)).encode(), 32)`; `exp` = ahora + 12 h.
- **Formato del QR dinámico** (RF-23, RF-24): ventana `w = floor(unix_time / 15)`;
  `mac = b64u(HMAC-SHA256(SK_session, (ticket_id + "|" + str(w)).encode()))`;
  contenido `B1~<jws>~<session_id>~<exp>~<w>~<mac>` (separador `~`).
- En el navegador: boletos guardados en IndexedDB cifrados con AES-GCM (llave no exportable) (RF-21); firma ES256 verificada offline
  con la JWK de M4 cacheada (RF-22); QR rota cada 15 s con contador y barra (RF-24); animación de barrido anticaptura (RF-25).

## 8. M6 — Validación en acceso (`services/access` + páginas `/staff` del frontend)

- El escáner se enrola en M1 (RF-16) y firma cada petición: headers `X-Device-Cert: b64(DER)`,
  `X-Device-Timestamp: <unix>`, `X-Device-Signature: b64u(ECDSA-P256-SHA256 en formato r||s sobre (timestamp + "." + body))`.
  M6 verifica cadena contra la intermedia `devices` de M1, CRL de `devices` (cache 30 s) y ±60 s de reloj. Además exige Bearer de `staff|admin`.
- `POST /api/acceso/validar` `{qr, evento_id}` → `{veredicto:"Válido"|"Replay"|"Falso"|"Ya ingresó", motivo, boleto?:{ticket_id, evento, zona, fila, numero}}`:
  1. Formato inválido / firma JWS inválida (llave de M4 por `kid`, cadena validada contra `signing` de M1) / `iss`,`aud`,`exp` o evento incorrectos → **Falso** (RF-35).
  2. `mac` no coincide → **Falso**; `mac` correcto pero `w` fuera de {actual, actual−1} o sesión expirada → **Replay** (RF-36).
  3. `INSERT` único en `ingreso(ticket_id)`; conflicto → **Ya ingresó**; si no → **Válido** y avisa USADO a M4 y M5 (RF-37, RF-38).
- Cada intento se agrega a `bitacora_acceso` (RF-39): `entry_hash = sha256(prev_hash_hex.encode() + canonical(entrada)).hex()`,
  `mac = HMAC-SHA256(LEDGER_KEY, entry_hash)`; trigger de PostgreSQL impide UPDATE/DELETE.
  `GET /api/auditoria/bitacora?evento_id=` (staff/admin), `GET /api/auditoria/verificar` → `{integra:bool, entradas, primer_error?}`.
- `GET /api/aforo/{evento_id}` (público) → `{evento_id, nombre, capacidad, vendidos, ingresados, porcentaje}`;
  `GET /api/aforo/{evento_id}/stream` SSE cada 2 s (RF-40).
- `GET /api/acceso/dispositivo` (dispositivo firmado) → `{device_id, valido}` para probar el enrolamiento.

## 9. Flujo completo

1. Comprador se registra / inicia sesión (M1) → JWT ES256.
2. Cartelera y mapa (M2) → bloquea asientos → `lock_token`.
3. Checkout (M3): ECDH+HKDF → orden cifrada AES-GCM → total calculado en servidor → PaymentIntent → pago → webhook firmado.
4. M3 pide a M4 emitir; M4 verifica pago y lock, firma JWS ES256, marca VENDIDO en M2 y entrega a la wallet (M5).
5. Wallet (M5) guarda cifrado, verifica firma offline y muestra QR dinámico de 15 s.
6. Escáner enrolado (M1) valida en M6 → Válido / Replay / Falso / Ya ingresó → bitácora encadenada → dashboard de aforo.
