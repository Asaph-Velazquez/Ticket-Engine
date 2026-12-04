# Contrato del backend — Ticket Engine integrado

Arquitectura: Saul Asaph. Criptografía: Jonathan Samuel. Emisión y persistencia:
Sunem Gizeht. API y webhook: Ricardo Carmona. QA/DevOps: Christopher Dominguez.

El contrato completo está en [openapi.yaml](openapi.yaml) y se sirve por HTTP en
`/openapi.yaml`. El backend usa Java para REST, autenticación de transporte y
criptografía; Kotlin para DTOs, validación del negocio, emisión y JDBC. Cada
M4 conserva su propia base; la integración con otros módulos es exclusivamente HTTP.
Este documento describe el emisor, no el arranque de todos los módulos. Para el despliegue
completo consulta [integración general](integracion-general.md).

## Módulos 3 y 2 → emisión

El boleto se emite al unir dos mensajes HTTP que comparten `reservationId`.
Pueden llegar en cualquier orden; el segundo en llegar dispara la firma. Ambos
quedan guardados de forma inmutable (`payment_confirmations`,
`reservation_details`) aunque falte su contraparte.

### Módulo 3: pago confirmado

`POST /webhooks/payments/confirmed` (alias `POST /api/tickets`):

```json
{
  "event": "payment.confirmed",
  "sourceModule": "M3_PAYMENTS",
  "targetModule": "M4_TICKET_ISSUANCE",
  "payload": {
    "paymentId": "pay_01J9X8K2M4N6P8Q0R2S4T6V8W0",
    "orderId": "ord_01J9X8J9A1B2C3D4E5F6G7H8J9",
    "reservationId": "res_778899",
    "buyerId": "usr_102938",
    "amountMinor": 125000,
    "currency": "MXN",
    "paymentStatus": "PAID",
    "paidAt": "2026-11-19T19:50:00Z"
  }
}
```

`event`, `sourceModule` y `targetModule` deben tener exactamente esos valores.
`paidAt` no puede estar más de 300 segundos en el futuro.

### Módulo 2: detalle de evento y asiento

`POST /webhooks/reservations/confirmed`:

```json
{
  "reservationId": "res_778899",
  "eventId": "id-del-evento",
  "seatId": "A-12",
  "eventName": "Noche de concierto",
  "venue": "Auditorio Central",
  "eventStartsAt": "2030-01-01T19:00:00Z",
  "eventEndsAt": "2030-01-01T22:00:00Z"
}
```

**`reservationId` es obligatorio**: es el campo que une este mensaje con el pago.

### Reglas comunes

Identificadores (`paymentId`, `orderId`, `reservationId`, `buyerId`, `eventId`,
`seatId`): `^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$`. Nombre y recinto: de 1 a 140
caracteres, sin controles. Montos: enteros en unidades mínimas de la moneda
ISO 4217, entre 0 y 9999999999999. Fechas normalizadas a segundos UTC; el fin
posterior al inicio y, para una reserva nueva, futuro y dentro de cinco años. No se
aceptan campos desconocidos, duplicados, nulos, tipos incompatibles ni JSON sobrante.

Cada módulo firma con **su propio secreto** HMAC:

| Módulo | Encabezados | Secreto |
|---|---|---|
| M3 | `X-Payment-Timestamp`, `X-Payment-Signature` | `.secrets/payment-hmac-secret` |
| M2 | `X-Reservation-Timestamp`, `X-Reservation-Signature` | `.secrets/reservation-hmac-secret` |

```text
signature = hex(HMAC-SHA256(
  UTF8(secreto),
  UTF8(timestamp + ".") || bytes_exactos_del_body
))
```

El secreto es texto UTF-8, no base64; se comparte por el gestor de secretos y
nunca va en el body. Ventana absoluta de 300 segundos. Se verifica antes de
deserializar; cualquier cambio de bytes requiere recalcular la firma.

Respuestas (iguales para ambos endpoints, cuerpo `{status, reservationId, ticket, replayed}`):

- `201 status=ISSUED, replayed=false`: este mensaje completó el par y emitió el boleto.
- `200 status=ISSUED, replayed=true`: mensaje repetido; mismo UUID y JWS exacto.
- `202 status=PENDING_RESERVATION` (M3) o `PENDING_PAYMENT` (M2), `ticket=null`:
  guardado; falta el mensaje del otro módulo.
- `409 PAYMENT_CONFLICT`: el pago ya existe con otro contenido.
- `409 RESERVATION_CONFLICT`: la reserva ya existe con otro contenido.
- `409 RESERVATION_ALREADY_PAID`: otro `paymentId` ya pagó esa reserva.
- `409 SEAT_ALREADY_ISSUED`: otro pago ya emitió ese asiento del evento.
- `401 INVALID_PAYMENT_AUTH` / `INVALID_RESERVATION_AUTH`: firma o timestamp inválidos.
- `400 INVALID_REQUEST`: JSON o negocio inválidos.
- `413 BODY_TOO_LARGE`: body mayor a 32 KiB, incluso chunked.

Si la emisión falla (por ejemplo, asiento ya emitido) se revierte también el
mensaje recibido, para que el módulo emisor pueda corregir y reenviar.

Los mensajes de la misma reserva se serializan con
`pg_advisory_xact_lock(reservationId)`, de modo que si M2 y M3 llegan al mismo
tiempo uno ve al otro y se emite exactamente un boleto. La idempotencia se basa en
la huella SHA-256 de cada mensaje normalizado, `payment_id` único,
`reservation_id` único y `(event_id, seat_id)` único. La respuesta HTTP se envía
después de confirmar la transacción.

Se emite **un boleto por `paymentId` / `reservationId`**. Este servicio confía en
los mensajes autenticados; no consulta bases ajenas ni la pasarela bancaria.
En el checkout integrado una orden agrupa hasta seis asientos: M3/M2 asignan identificadores
de pago/reserva por boleto (`<pago>:n`, `<jti>:n`) y conservan la referencia a la orden común.

## Módulo 5 → Wallet

La Wallet del navegador utiliza **`GET /api/wallet/me/tickets`** con
`Authorization: Bearer <access_token de M1>`; mediante el gateway la ruta es
`/m4/api/wallet/me/tickets`. M4 verifica ES256, `kid`, issuer, audiencia y vigencia y toma el
comprador del `sub`. No acepta un ID de comprador arbitrario en esta ruta. Sin configuración
`TICKET_M1_JWKS_URL` responde `503 M1_DISABLED`; con token inválido, `401 UNAUTHORIZED`.

La respuesta del titular incluye `skSession`, derivada por M4 como
`base64url(HMAC-SHA256(qr-session-secret, "m5-qr-session-v1|" + ticketId))`. Solo debe entregarse
al titular autenticado y al padrón privado M6; nunca incluirla en el QR ni en recursos públicos.
La Wallet cifra ese campo al persistir. Detalle del cliente en
[API de M5](../modulos/m5-wallet/docs/api.md).

La ruta heredada de servicio es:

`GET /api/wallet/{buyerId}/tickets` con `Authorization: Bearer <ticket.wallet-token>`
(`.secrets/wallet-token`, distinto del token administrativo; ninguno abre las rutas
del otro). Devuelve hasta 200 boletos ordenados por fecha del evento:

```json
{
  "tickets": [
    {
      "ticketId": "3f6c1d2e-...",
      "event": "Noche de concierto",
      "date": "01/01/2030",
      "seat": "A-12",
      "titular": "usr_102938",
      "status": "ACTIVO",
      "signatureECDSA": "<JWS ES256 completo>"
    }
  ],
  "publicKeyJwk": { "kty": "EC", "crv": "P-256", "x": "...", "y": "..." }
}
```

- `date`: fecha de inicio en `America/Mexico_City` (`ticket.wallet-time-zone`), `dd/MM/yyyy`.
- `titular`: `buyerId` del Módulo 3; el nombre se resuelve con el Módulo 1.
- `status`: `USADO` si hay un ingreso reportado por M6; sin ingreso, `ACTIVO` mientras no
  termine el evento o `VENCIDO` después.
- `signatureECDSA`: el JWS compacto completo (`header.payload.firma`). La Wallet
  verifica `SHA256withECDSA` en formato P1363 sobre `header.payload` con `publicKeyJwk`.
- La ruta heredada de servicio omite `skSession`; la ruta `/me/tickets` sí la entrega.

## Módulo 6 → padrón privado

`GET /api/validator/tickets?limit=500&offset=0` exige
`Authorization: Bearer <ticket.validator-token>`, distinto de los tokens administrativo y Wallet.
`limit` admite 1–500 y `offset` debe ser no negativo. Devuelve
`{items,total,limit,offset,publicKeyJwk}`. Cada item incluye identificadores de boleto, evento,
asiento y comprador, nombre/recinto, fechas, JWS `token`, `skSession`, `status` `ISSUED`/`USED`
y `usedAt`/`usedGate`. No es una API pública del navegador.

M6 conserva el JWS original, comprueba PKI y sincroniza este padrón cada 10 s por defecto.
La clave privada del emisor nunca se entrega. El QR se valida contra la clave por boleto y el
evento de la puerta; el padrón por sí solo no autoriza entradas.

## Módulos 5 y 6 → llave pública y verificación

`GET /public-key` devuelve un JWK EC P-256; `GET /.well-known/jwks.json` devuelve
`{keys:[JWK]}`. `kid` es el thumbprint público SHA-256. No se publica la llave
privada ni se aceptan URLs de llave suministradas por el token.

El JWT tiene `alg=ES256`, `typ=JWT`, `kid` fijado al emisor. Perfil de claims:

```text
iss=ticket-engine                aud=ticket-wallet-access
sub=buyerId                      jti=ticketId (UUID)
iat=issuedAt epoch seconds       nbf=issuedAt epoch seconds
exp=eventEndsAt epoch seconds    schemaVersion=2
status=ISSUED                    paymentId, orderId, reservationId
eventId, seatId
eventName, venue                 eventStartsAt epoch seconds
amountMinor, currency
```

Los boletos v1 (previos a la integración, sin orderId/reservationId y con UUID)
siguen verificando.

`POST /verify` con `{ "token": "<JWS>" }` comprueba firma, encabezados, perfil,
emisor, audiencia, UUIDs, campos, estado y vigencia; no necesita consultar PostgreSQL.
Devuelve `200 {valid:true,reason:"VALID",payload:{...}}` para un boleto válido.
Para un token inválido devuelve `valid:false` y `payload:null` con razón
`INVALID_SIGNATURE_OR_FORMAT` o `INVALID_CLAIMS_OR_VALIDITY`.

Una firma válida por sí sola no autoriza entrada. El verificador offline del
Módulo6 debe descargar y fijar la llave por un canal confiable, conservarla
localmente, restringir algoritmo y `kid`, verificar los bytes exactos del JWS y
aplicar estas mismas reglas de claims/tiempo con un reloj confiable. El Módulo6
gestiona consumo único, puerta, evento esperado y auditoría. Un JWS estático no
reemplaza el QR dinámico anticopia del Módulo5.

ECDSA puede tener firmas matemáticamente equivalentes; la identidad es `jti` y
`paymentId`, nunca la firma o una cadena de token nueva. Se guarda y recupera el
JWS original. La [especificación criptográfica](crypto-specification.md) describe
canonicalización y formato ES256 sin doble hash.

## Módulo 6 → ingreso en puerta

Tras un `VALID`, el validador informa el ingreso para que el boleto deje de verse
`ACTIVO` en la Wallet y otras instancias de M6 lo vean usado:

`POST /api/validator/tickets/{ticketId}/entries` con `Authorization: Bearer <ticket.validator-token>`
(el mismo token del padrón; solo UUID canónico en minúsculas, cualquier otra forma
de la ruta cae en el control administrativo):

```json
{ "gateId": "PUERTA-NORTE-01", "scannerId": "SCANNER-EXPO-01", "usedAt": "2030-01-01T19:05:12.345Z" }
```

- `gateId`, `scannerId`: `^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$`. `usedAt`: ISO-8601 de texto,
  se guarda al milisegundo; no más de 300 s en el futuro ni antes de la emisión menos 300 s.
  JSON estricto como en los webhooks (sin campos desconocidos, duplicados, nulos ni sobrantes).
- `201` ingreso registrado, `200` el mismo ingreso repetido (devuelve el registro existente).
  Cuerpo: `{ticketId, gateId, scannerId, usedAt, recordedAt, replayed}`.
- `404 TICKET_NOT_FOUND`: el boleto no existe. `409 ENTRY_CONFLICT`: ya hay otro ingreso
  (otra puerta, escáner u hora); M4 conserva el primero. `400 INVALID_REQUEST`, `401 UNAUTHORIZED`.

Efecto en las consultas (la tabla `tickets` no cambia):

- Wallet (`/api/wallet/me/tickets` y `/api/wallet/{buyerId}/tickets`): `status` es `USADO`
  si hay ingreso (prioridad sobre `VENCIDO`), `ACTIVO` o `VENCIDO` si no. Mismos campos que antes.
- Padrón del validador (`/api/validator/tickets`): `status` `USED` con `usedAt` y `usedGate`;
  sin ingreso, `status` `ISSUED` y ambos `null`.

Los ingresos viven en `ticket_entries` ([003-ticket-entries.sql](../DB/migrations/003-ticket-entries.sql)):
`ticket_id` es llave primaria y llave foránea a `tickets`, con la misma barrera de inmutabilidad
(triggers contra `UPDATE`/`DELETE`/`TRUNCATE`, rol de la aplicación solo con `SELECT`/`INSERT`).
La llave primaria serializa reportes simultáneos: exactamente uno registra el ingreso.

En M6 (`src/m4Usage.js`) el aviso va en segundo plano con reintentos y no retrasa la respuesta
en la puerta. Cada sincronización del padrón reenvía los ingresos locales que M4 aún no marca
`USED` y marca `USED` localmente los boletos que M4 ya reporta usados (anti-passback entre instancias).
La convergencia es periódica: no ofrece exclusión instantánea entre dos bases M6 independientes.
Los rechazos `WRONG_EVENT` y `EVENT_UNAVAILABLE` no generan un registro en esta ruta.

## Administración y demo

`GET /api/tickets?limit=20&offset=0`, `GET /api/tickets/{ticketId}` y
`GET /api/system` exigen `Authorization: Bearer <ticket.admin-token>`. El token
es opaco, de al menos32 bytes, se compara mediante digest de tamaño fijo y no es
un JWT del comprador. Estas rutas son internas; una integración de usuarios debe
validar autorización y propiedad mediante el Módulo1 antes de entregar boletos.

`POST /api/demo/tickets` recibe un DTO plano con todos los campos (orderId y
reservationId opcionales, derivados del paymentId si faltan), exige Bearer y `ticket.demo-enabled=true`.
Es una simulación administrativa de pago confirmado para el panel React. El valor
por defecto en la aplicación es `false`; producción debe mantenerlo deshabilitado.
Este endpoint no valida una transacción de dinero real.

La autenticación es deny-by-default: solo rutas públicas exactas por método pasan
sin Bearer; la emisión normal exige además su HMAC en el controlador. Variantes
con parámetros matrix, codificación alternativa y rutas desconocidas no eluden
el filtro. Las respuestas incluyen `Cache-Control:no-store`, `nosniff`,
`X-Frame-Options:DENY` y política de referencia restrictiva. No se registran tokens,
secretos ni bodies sensibles. Usar HTTPS del sistema global fuera del entorno local.

## Persistencia inmutable

La migración [001-tickets.sql](../DB/migrations/001-tickets.sql) es ejecutada
por un contenedor de migraciones con credencial bootstrap. La aplicación usa
`ticket_engine_app`, que solo tiene `SELECT` e `INSERT` en `tickets` y no puede
crear objetos en el esquema ni alterar la tabla. Triggers rechazan `UPDATE`,
`DELETE` y `TRUNCATE` incluso cuando los ejecuta el propietario de forma normal.
Un administrador privilegiado que desactive triggers o altere el esquema queda
fuera de esta barrera: limitar esa credencial al migrador y proteger respaldos.

Se persisten payload canónico, SHA-256, token original, `kid`, huella del request,
identificadores y fechas. No existen endpoints de modificación o eliminación.
No borrar boletos para reintentar pagos; usar la operación idempotente.

## Verificación Docker

```powershell
docker compose --profile tools run --rm secrets-init
docker compose --profile tools run --rm tests
docker compose up --build -d --wait
```

Pruebas en PostgreSQL de test aislado cubren emisión y reintentos, concurrencia,
conflicto de asiento, replay tras vencimiento con reloj inyectado, claims firmados
inválidos, HTTP/HMAC, límites y bloqueo de mutaciones tanto con runtime como con
el propietario. No requieren instalar JDK, Kotlin ni Gradle en el host.
