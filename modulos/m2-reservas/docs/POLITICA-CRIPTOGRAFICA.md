# Política criptográfica del sistema

Qué primitivas se usan, con qué parámetros, para qué y dónde viven las llaves. Todo lo de aquí está implementado
y probado (pruebas unitarias por servicio + `scripts/e2e.py`).

## 1. Principios
1. **Solo primitivas estándar y bibliotecas auditadas**: `cryptography` (pyca) en el servidor y WebCrypto en el navegador.
   Ningún algoritmo propio.
2. **Una sola curva**: NIST P-256 (secp256r1) para firmas (ECDSA/ES256) e intercambio de llaves (ECDH). Simplifica la
   interoperabilidad navegador–servidor y está soportada por WebCrypto en todos los navegadores.
3. **Separación de llaves por propósito**: cada llave hace una sola cosa (firmar JWT, firmar boletos, firmar CRL de dispositivos,
   MAC del mapa, MAC del lock…). Comprometer una no compromete las demás.
4. **Cifrado autenticado siempre**: AES-256-GCM con nonce aleatorio de 96 bits; nunca cifrado sin autenticación.
5. **Comparaciones en tiempo constante** (`hmac.compare_digest`) para MAC, tokens y códigos.
6. **Minimización de datos**: el boleto lleva el hash de identidad del titular, nunca su correo ni su `user_id`.
7. **Secretos fuera del código**: variables de entorno en local, Azure Key Vault + identidad administrada en la nube.

## 2. Inventario de primitivas

| Uso | Algoritmo y parámetros | Módulo | RF |
|---|---|---|---|
| Contraseñas | Argon2id, 64 MiB, t=3, p=4, sal aleatoria. Alternativa documentada: PBKDF2-HMAC-SHA256, 600 000 iteraciones (se migra a Argon2id al iniciar sesión) | M1 | RF-07 |
| Token de acceso | JWT ES256 (ECDSA P-256 + SHA-256), 15 min, `kid` = huella RFC 7638 | M1 | RF-02, RF-08 |
| Refresh token | 32 bytes aleatorios; en BD solo su SHA-256; rotativo por familia; reúso → se revoca la familia; 7 días | M1 | RF-03, RF-04 |
| Hash de identidad | HMAC-SHA256(PEPPER, user_id) | M1 | RF-09 |
| PKI | Raíz ECDSA P-256 (10 años, pathLen=1) → intermedias services / devices / signing (5 años, pathLen=0) → entidades finales (1–2 años) con BasicConstraints, KeyUsage, EKU, SAN, SKI, AKI | M1 | RF-10–13 |
| Revocación | CRL X.509 firmada por cada intermedia, vigencia 1 día, regenerada en cada revocación | M1 | RF-14, RF-17 |
| Enrolamiento de escáner | Código de 8 caracteres, un solo uso, 10 min (guardado como HMAC); CSR PKCS#10 generado en el dispositivo | M1 | RF-16 |
| Bitácora de seguridad | Cadena SHA-256 + HMAC por entrada | M1 | RF-18 |
| `lock_token` | HMAC-SHA256(LOCK_HMAC_KEY, JSON canónico {evento, asientos, usuario, exp, jti}) | M2 | RF-45 |
| Mapa en vivo | Llave por conexión = HKDF-SHA256(MAP_HMAC_KEY, salt=conn_id, info="mapa\|"+evento); cada mensaje con HMAC-SHA256 | M2 | RF-46, RF-47 |
| Bloqueo de asientos | Redis `SET NX EX` atómico (todo o nada, script Lua) | M2 | RF-44 |
| Canal de pago | ECDH P-256 efímero → HKDF-SHA256 (salt 32 B, info "boletos-pagos-v1") → AES-256-GCM con AAD = handshake\|usuario; handshake de un solo uso, 5 min | M3 | RF-26, RF-27 |
| Webhook de pago | HMAC-SHA256 esquema Stripe (`t=…,v1=…`), tolerancia ±300 s, idempotencia por id de evento | M3 | RF-31, RF-32 |
| Boleto | JWS compacto ES256 (`typ: boleto+jws`), firma r\|\|s de 64 bytes, ECDSA determinista (RFC 6979); payload en JSON canónico con hash SHA-256 | M4 | RF-50–53, RF-56 |
| Llave del emisor | ECDSA P-256 generada por M4, certificada por la intermedia `signing` vía CSR | M4 | RF-12 |
| Wallet en el navegador | AES-GCM con llave no exportable guardada en IndexedDB | M5 | RF-21 |
| Verificación offline | ES256 con la JWK del emisor en caché (WebCrypto) | M5 | RF-22 |
| QR dinámico | SK_session = HKDF-SHA256(QR_MASTER_KEY, salt=session_id, info="qr\|"+identity_hash+"\|"+exp); MAC = HMAC-SHA256(SK_session, ticket_id\|ventana), ventana = ⌊t/15⌋ | M5 | RF-23, RF-24 |
| Escáner | Firma ECDSA P-256 de cada petición (`timestamp.body`), certificado de la intermedia `devices`, CRL, ±60 s | M6 | RF-34, RF-17 |
| Validación | Firma JWS + cadena del emisor hasta `signing` + MAC de ventana (actual o anterior) + inserción única | M6 | RF-35–38 |
| Bitácora de accesos | Cadena SHA-256 + HMAC (LEDGER_KEY); trigger de PostgreSQL que impide UPDATE/DELETE | M6 | RF-39 |
| Transporte | TLS (HTTPS del ingress de Azure); HSTS, CSP estricta y `frame-ancestors 'none'` en el gateway | Gateway | — |

## 3. Gestión de llaves

| Llave / secreto | Dónde se genera | Dónde vive | Rotación |
|---|---|---|---|
| CA raíz | M1, al primer arranque | BD de M1 cifrada con AES-256-GCM (`PKI_KEK`); solo se usa para firmar intermedias | Nueva jerarquía (10 años) |
| CA intermedias | M1 | BD de M1 cifradas con `PKI_KEK` | Reemitir desde la raíz (5 años) |
| Llave de firma JWT | M1 | BD de M1 cifrada con `PKI_KEK`; pública en JWKS | Agregar nueva llave al JWKS; el `kid` permite convivencia |
| Llave del emisor de boletos | M4 (nunca sale de M4) | BD de M4 cifrada con `ISSUANCE_KEK`; certificado de M1 | Nuevo CSR → nuevo `kid`; validadores aceptan ambos |
| Llave del escáner | El navegador del escáner (no exportable) | IndexedDB del dispositivo | Revocar y volver a enrolar |
| KEK, PEPPER, llaves HMAC, QR_MASTER_KEY, LEDGER_KEY, secreto del webhook | Terraform (`random_bytes`) / `scripts/dev-infra.sh` | Azure Key Vault → identidad administrada → variables de entorno del contenedor | Cambiar el secreto y redesplegar |

Notas:
- El estado de Terraform contiene los secretos: se guarda local y privado, nunca en el repositorio.
- `QR_MASTER_KEY` es la única llave simétrica compartida entre dos módulos (M5 deriva, M6 verifica). Es una decisión
  consciente para que la puerta valide sin preguntar a la wallet.

## 4. Lo que el diseño **no** protege (y por qué)
- **HMAC del mapa (RF-46)**: el navegador recibe la llave por conexión, así que la firma garantiza integridad del mensaje
  frente a intermediarios, no autenticidad frente a quien tenga la llave. La autenticidad del servidor la da TLS.
- **QR dinámico**: una captura sirve como máximo durante su ventana (≤ 30 s). Si alguien la usa en ese lapso antes que el
  titular, entra él y el titular obtiene "Ya ingresó"; la bitácora registra ambos intentos.
- **Tokens de acceso**: un usuario desactivado conserva su JWT hasta 15 min (los endpoints de administración revisan la BD).
- **Bitácoras encadenadas**: detectan modificación o borrado intermedio; borrar las últimas entradas solo se detecta si el
  último hash se respalda fuera de la BD.
- **Validación sin red**: la firma del boleto se verifica offline, pero "Ya ingresó" requiere la BD de M6.
