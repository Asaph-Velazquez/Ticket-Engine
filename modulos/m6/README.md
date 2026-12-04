# M6 · Control de acceso, lector QR y auditoría

Backend Node.js y clientes web/Expo para personal de puerta del sistema Auditorio. Lee el QR
que el comprador muestra en la Wallet M5, verifica el boleto firmado por M4, comprueba el evento
operativo y registra el ingreso. Referencia de integración: 3 de diciembre de 2026.

Consulta el [README general](../../README.md), la [arquitectura integrada](../../docs/integracion-general.md),
el [contrato OpenAPI M6](backend/openapi.yaml) y la [guía Expo](mobile-validator/README.md).

## Arranque y credenciales

Desde la raíz de Ticket-Engine inicia `.\run.ps1` o `./run.sh`. Se levantan M6 y su PostgreSQL,
M1 para identidad/PKI, M2 para programación/aforo y M4 para el padrón de boletos. Herramientas y
pruebas se ejecutan dentro de Docker, sin instalar Node en el host.

Abre [localhost:4000](http://localhost:4000/). Usa una cuenta M1 `staff` o `admin`, la puerta y el
identificador del lector. El script principal prepara `puerta.demo@example.com`; contraseña
local en `.secrets/sistema/demo-puerta-password`. No hay credenciales precargadas en el cliente.
Una cuenta `buyer` no puede validar entradas. La consola M4 tiene un token diferente.

La interfaz mantiene Space Grotesk, DM Sans, acento lima, iconos compartidos y transiciones.
Web sigue el tema del navegador; Expo el del dispositivo. Ambos respetan movimiento reducido,
con QR negro sobre blanco y colores/textos de resultado legibles en ambos temas.

## Operar la puerta

1. Inicia sesión y comprueba el **evento autorizado** del panel.
2. Elige una cámara y pulsa **Activar cámara**; acepta el permiso del dispositivo.
3. El cliente abre su boleto en **Mi Wallet** y muestra el QR dinámico.
4. Encuadra el QR. Solo **Adelante / `VALID`** autoriza el paso.
5. Revisa cualquier rechazo y pulsa **Escanear siguiente** para atender otra persona.

La cámara se pausa al mostrar el resultado, se libera al cambiar de cámara y se apaga al cerrar
sesión o pasar a segundo plano. Si una petición se interrumpe, el cliente muestra **Lectura sin
confirmar** y no autoriza ni reintenta automáticamente un ingreso.

Web y Expo web enumeran las cámaras autorizadas, incluidas USB, por `deviceId` exacto y actualizan
la lista al conectar/desconectar. Un dispositivo retirado no se reemplaza silenciosamente.
En iOS se pueden elegir las lentes que expone Expo Camera; en Android esa API permite
frontal/trasera, sin inventario de todos los sensores. La [guía móvil](mobile-validator/README.md)
detalla permisos, linterna y selección por plataforma.

La cámara web necesita HTTPS fuera de `localhost`. Para Expo nativo, publica M6 en la LAN y
arranca Metro en Docker; teléfono y PC deben compartir red. Exponer M6 por LAN no publica el
gateway ni habilita Wallet por HTTP en un móvil.

## Sesión privada y protección de datos

Antes del login solo se muestra el acceso y se consulta conectividad/configuración de autenticación.
No se consultan boletos, evento, aforo, auditoría ni Socket.IO privado. El contenido operativo queda
oculto y fuera del teclado. Una sesión web guardada se valida con `/api/auth/me` antes de abrirlo.

M6 valida las credenciales en M1 y el rol `staff/admin`, emite su propio JWT ES256 de operador
(hasta 8 horas), limita a una sesión por operador y revalida periódicamente la cuenta. Si ya hay
sesión en otro lector, se informa el conflicto; la liberación explícita revoca la anterior.
El logout, vencimiento o revocación limpian datos, apagan cámara, cancelan peticiones y descartan
respuestas tardías. Web guarda la sesión por pestaña; Expo mantiene el token en memoria.

Requieren `Authorization: Bearer <jwtToken M6>` de operador activo:

- `/api/tickets/*`, `/api/audit/*`, `/api/integration/*`.
- `/api/wallet/*`, `/api/simulator/*`, `/api/auth/session-status/*`.
- `/api/access/validate` en el perfil integrado con M1.

El health público devuelve solo `{ok:true,module:"M6"}`. Los detalles requieren sesión.
Socket.IO exige `auth: {authorization:"Bearer <jwtToken M6>"}`, verifica la sesión al conectar y
antes de emitir datos y desconecta sesiones inválidas. Otras puertas actualizan estadísticas;
su lectura no aparece como autorización local de este escáner.

## Evento autorizado

El servidor usa `M2_EVENTO_ID` si se configura en el contenedor o el próximo evento publicado
seleccionado por `m2Sync`. Es el mismo evento del aforo y lo comparten todas las puertas de una
instancia. El cliente no puede sustituirlo enviando `eventId` en una petición.

M6 compara el evento firmado en el JWS con el padrón de M4 y el evento operativo antes de cambiar
`ISSUED → USED`. La caché de ráfagas también se separa por evento.

| Estado | Significado |
|---|---|
| `VALID` | Autorizado y consumido por este ingreso |
| `ALREADY_USED` | Ya ingresó; no volver a autorizar |
| `REPLAY` | QR fuera de la ventana temporal |
| `FAKE` | Firma, datos, clave o autenticidad inválidos |
| `WRONG_EVENT` | «Este boleto es para otro evento» |
| `EVENT_UNAVAILABLE` | Sin evento operativo disponible para autorizar |

`WRONG_EVENT` y `EVENT_UNAVAILABLE` auditan el intento, pero no consumen el boleto, no incrementan
aforo y no informan entrada a M4. No se usa un evento demo como respaldo si la integración M2
carece de evento. Ante una caída temporal de M2 se conserva el último dato bueno, por lo que un
cambio reciente de programación puede seguir pendiente de sincronización.

El Compose actual no importa `M2_EVENTO_ID` automáticamente desde `.env`; la
[guía de configuración](../../docs/integracion-general.md) muestra el override para fijarlo.

## Contrato del QR y firma

La Wallet codifica tres segmentos separados por punto:

```text
ventana = floor(Date.now() / 15000)
mac = base64url(HMAC-SHA256(base64urlDecode(skSession), UTF8(ticketId + "|" + ventana)))
textoQR = ticketId + "." + ventana + "." + mac
```

La ventana dura 15 s y M6 admite ±1 ventana. `ticketId` no contiene puntos; clave y MAC usan
base64url sin relleno. `skSession` no aparece en el QR ni en endpoints públicos.
M4 la deriva con su secreto maestro y la entrega a M6 por el padrón privado; no existe una tabla
SQL compartida entre M4 y M6 de la que el lector pueda leer la llave directamente.

El boleto integrado contiene el **JWS ES256 compacto de M4**. M6 verifica `header.payload`,
claims y correspondencia con el boleto, además del certificado `event-signing`, cadena de M1,
raíz fijada, vigencia y CRL. No se vuelve a firmar el padrón importado con la llave demo de M6.
El formato original de firma P1363 sobre `{date,event,seat,ticketId,titular}` y el `QrEnvelope`
se conservan para pruebas aisladas; no sustituyen el contrato JWS integrado.

## Datos, sincronización y auditoría

M6 sincroniza el padrón M4 cada 10 s usando `.secrets/validator-token`. Guarda los boletos,
JWS, claves QR y metadatos necesarios en su propio PostgreSQL `stc_modulo6`, servicio `m6-db`.
Las tablas principales son `events`, `pki_keys`, `tickets` y `audit_ledger`; el volumen es
`m6_pgdata`, con almacén auxiliar en `m6_data`. Ver [diagrama relacional](../../docs/diagrama-relacional.md).

El evento, zonas, capacidad y vendidos vienen de M2 cada 30 s. El aforo de entradas lo lleva M6;
capacidad, vendidos, apartados y personas dentro son métricas diferentes.

Un `UPDATE` condicionado a `status='ISSUED'` consume atómicamente el boleto en la misma base.
Cada intento se añade a una cadena SHA-256 con `prevHash`/`blockHash`. Tras `VALID`, M6 informa
`POST /api/validator/tickets/{ticketId}/entries` a M4 en segundo plano con reintentos; el registro
es idempotente y la Wallet devuelve `USADO` al sincronizar. La convergencia periódica no garantiza
exclusión instantánea entre instancias M6 con bases independientes.

El servidor usa el reloj del host; el repositorio no configura NTP. Ni la exportación móvil ni
una firma verificada localmente garantizan autorización offline. Se necesita conexión al backend
para confirmar el consumo y presentar un resultado de ingreso.

## APIs operativas

| Método y ruta M6 | Uso |
|---|---|
| `GET /api/auth/config` | Modo de acceso, antes de iniciar sesión |
| `POST /api/auth/login` | Credenciales M1 + `gateId` / `scannerId` → sesión M6 |
| `GET /api/auth/me` | Comprobar la sesión actual |
| `POST /api/auth/logout` | Cerrar/revocar sesión |
| `POST /api/access/validate` | `{qrData,gateId,scannerId}`, con Bearer M6 |
| `GET /api/audit/dashboard` | Evento, aforo y resumen, con Bearer M6 |
| `GET /api/audit/verify-chain` | Verificar la cadena de auditoría, con Bearer M6 |
| `GET /api/integration/m4`, `POST /api/integration/m4/sync` | Estado/sincronización privada |
| `GET /api/openapi.yaml` | [Contrato OpenAPI](backend/openapi.yaml) público |

El login de este perfil usa M1; el PIN y PBKDF2 del modo demo independiente no son requisitos de
las cuentas integradas. El JWT que envía el lector en validación es el de **M6**, no el access
JWT del comprador ni el token de servicio de M4.

## Escáner certificado y Expo

`M6_REQUIRE_DEVICE=false` permite el login M1 sin certificado del dispositivo. Con `true`, el
panel web requiere un código generado por el administrador M1, enrola una llave P-256 no
extraíble en IndexedDB y firma un reto para demostrar posesión. El certificado se verifica con
cadena y CRL. La app Expo todavía no implementa ese enrolamiento y no simula su cumplimiento.

El símbolo `a↗`, temas y fuentes se incluyen en la app. Un binario anterior requiere compilarse
otra vez para incorporar iconos/configuración nativa; el icono de Expo Go no es el de una app
instalada. Metro, lint, tipos, pruebas y exportación se ejecutan en Docker según la
[guía Expo](mobile-validator/README.md).

## Pruebas y estado

Los comandos de Playwright, smoke, pruebas Expo y evidencias están en
[verificación de integración](../../docs/verificacion-integracion.md). Las regresiones incluyen
sesión privada, cámara, permisos, segundo plano, evento incorrecto, QR real de Wallet, anti-reingreso,
PKI y tema. El control de evento tiene su prueba aislada:

```powershell
docker run --rm -v "${PWD}/modulos/m6/backend:/work:ro" --workdir /work boletera-m6-validator:dev node --test test_event_access.js
```

El comando se ejecuta desde la raíz con la imagen M6 construida. La prueba física de Expo Go y
cámaras reales en iOS/Android sigue pendiente; las pruebas de Expo web y exportaciones no la sustituyen.
