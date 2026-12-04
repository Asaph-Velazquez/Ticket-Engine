# Integración general del sistema de boletaje

Referencia: **3 de diciembre de 2026**, rama `integracion-general`. Esta guía describe el
comportamiento del despliegue local de M1–M6. El [README principal](../README.md) concentra el
arranque y las cuentas; [verificación](verificacion-integracion.md) distingue evidencia registrada,
comprobaciones actuales y pendientes. El [diagrama relacional](diagrama-relacional.md) documenta
las tablas y sus relaciones reales.

## Arquitectura activa

```mermaid
flowchart LR
    C[Comprador] -->|8088| G[Gateway nginx]
    G -->|auth y administración M1| M1[M1 Identidad y PKI]
    G -->|eventos, asientos y WebSocket| M2[M2 Catálogo y reservas]
    G -->|checkout y pagos| M3[M3 Laravel]
    G -->|wallet| M5[M5 PWA]
    G -->|m4| M4[M4 Ticket Engine]
    M2 -->|reserva HMAC| M4
    M3 -->|pago HMAC| M4
    M3 -->|bloqueo y venta| M2
    M5 -->|JWT M1: boletos del titular| M4
    M4 -->|CSR y cadena| M1
    O[Personal: web o Expo] -->|4000| M6[M6 Puertas]
    M6 -->|login y dispositivos| M1
    M6 -->|evento y capacidad| M2
    M6 -->|padrón e ingresos| M4
    M1 --- DB12[(PostgreSQL boletera)]
    M2 --- DB12
    M3 --- DB3[(SQLite pagos)]
    M4 --- DB4[(PostgreSQL emisión)]
    M6 --- DB6[(PostgreSQL acceso)]
    M5 --- IDB[(IndexedDB cifrado)]
```

El comprador usa un solo origen, `http://localhost:8088`, para cartelera, checkout, autenticación,
Wallet y consultas M4. El lector tiene su backend en `http://localhost:4000`; Expo es otro cliente
de ese backend. Los módulos se comunican por la red Docker `ticket-engine-integration` y las bases
permanecen en redes privadas, sin puertos PostgreSQL o Redis publicados en el host.

| Módulo | Código activo | Persistencia |
|---|---|---|
| M1 | `modulos/m1-auth` | `m1-db`: base `boletera`, esquema `auth`; Redis de M1 |
| M2 | `modulos/m2-reservas/services/catalog` y `common/` | Misma base `boletera`, esquema `catalog`; Redis de M2 para bloqueos |
| M3 | `modulos/m3-pagos/Modulo3` | SQLite `/app/database/data/modulo3.sqlite`, volumen `m3_data` |
| M4 | `src/`, `DB/` y `frontend/` | Servicio `db`, base `ticket_engine`, esquema `public`, volumen `postgres_data` |
| M5 | `modulos/m5-wallet`, servido por gateway | IndexedDB `walletDB`: `tickets` y `keys`; caché del service worker |
| M6 | `modulos/m6/backend` y `mobile-validator` | `m6-db`, base `stc_modulo6`, volumen `m6_pgdata`; almacén auxiliar `m6_data` |

Los nombres de volúmenes de Compose reciben el prefijo del proyecto. `signing_keys` conserva la
llave privada de M4 y `m4_pki` su certificado/cadena. La base `boletera` también prepara esquemas
`payments`, `tickets`, `access` y `trust`, pero el despliegue actual no guarda allí los datos de
M3/M4/M6. `shared.v_usuarios` es una vista. No hay claves foráneas SQL entre bases diferentes.

## Arranque y operación

Desde la raíz, `.\run.ps1` o `./run.sh` levantan el sistema completo con los dos archivos Compose.
Generan secretos en `.secrets/`, ejecutan migraciones y `m4-pki-enroll`, esperan los servicios y
preparan cuentas locales. Los valores se muestran por defecto; las opciones `-SinCredenciales`
y `--sin-credenciales` muestran solamente sus rutas. Las cuentas y accesos están en el
[README](../README.md#accesos-y-cuentas-locales).

`run.ps1 -SoloM4` / `run.sh --solo-m4` usa solo la configuración base. `-Neon` / `--neon` exige
ese modo y aplica `docker-compose.neon.yml`: esquema `tickets`, migraciones con `m4_owner` y
servicio con `m4_app`. No configura el resto de módulos en Neon.

```powershell
# Inspeccionar el despliegue completo sin alterar datos
docker compose -f docker-compose.yml -f docker-compose.sistema.yml config --quiet
docker compose -f docker-compose.yml -f docker-compose.sistema.yml ps
docker compose -f docker-compose.yml -f docker-compose.sistema.yml logs --tail 100 app m1-auth m2-catalog m3-pagos m6-validator gateway

# Detener conservando volúmenes y secretos
.\run.ps1 -Down
```

`config` sin `--quiet` puede mostrar configuración: no publiques salidas que contengan valores
privados. Tras modificar código incluido en una imagen, reconstruye el servicio; reiniciarlo
no copia cambios. La portada, Wallet y configuración de nginx se montan desde el repositorio.
Para cambios de nginx, valida y recarga:

```powershell
docker compose -f docker-compose.yml -f docker-compose.sistema.yml exec -T gateway nginx -t
docker compose -f docker-compose.yml -f docker-compose.sistema.yml exec -T gateway nginx -s reload
```

No uses `down -v` como rutina de apagado: perderías bases y llaves almacenadas en volúmenes.
Una copia de respaldo debe conservar bases, archivos de secretos y material de firma/PKI de
forma consistente. Redis de M2 no persiste sus bloqueos temporales tras una recreación.

## Pantallas, roles y sesión

| Pantalla | Ruta predeterminada | Autorización |
|---|---|---|
| Inicio y cartelera | `http://localhost:8088/` | Pública; solo eventos publicados |
| Administración unificada | `http://localhost:8088/admin/eventos` | M1 `admin` |
| Boletera | `http://localhost:8088/checkout?event=ID` | Mapa público, compra M1 `buyer` |
| Wallet | `http://localhost:8088/wallet/` | JWT del titular en M1 |
| Puertas | `http://localhost:4000/` | M1 `staff` o `admin`, sesión propia M6 |
| M1 independiente | `http://localhost:8000/ui/` | M1 `admin` |
| Consola técnica M4 | `http://localhost:8085/` | Bearer de `.secrets/admin-token` |

En administración, M1 se integra en el mismo panel con sesión compartida: usuarios, roles,
estados, escáneres, códigos de enrolamiento, certificados/revocaciones y actividad. Las secciones
admiten `#usuarios`, `#escaneres`, `#agregar-escaner`, `#certificados` y `#actividad`. El panel
independiente de M1 permanece disponible. Compartir sesión dentro de administración no equivale
a un inicio de sesión único automático entre todas las aplicaciones del navegador.

M1 emite JWT ES256 de acceso de 15 minutos y refresh rotativo. Los servicios verifican `kid`,
firma, `iss=https://auth.boletera.local`, `aud=boletera-api`, vigencia y rol. La consola técnica M4
usa otro token; no recibe el correo/contraseña de M1. M6 verifica el login en M1 y emite su sesión
de operador de hasta 8 horas, con sesión única y revalidación periódica de cuenta/rol.

M6 muestra solo el acceso antes del login. Boletos, evento, aforo, auditoría, simulador y conexión
operativa quedan bloqueados tanto en UI como por HTTP/Socket.IO. Una sesión guardada se verifica
antes de abrir el panel. Logout, vencimiento o revocación limpian datos, apagan cámara, abortan
peticiones y descartan respuestas tardías. Expo guarda el token en memoria; la web M6 conserva
su sesión por pestaña en `sessionStorage` y los datos del escáner enrolado en almacenamiento local.

## Recorrido del comprador y administración de eventos

1. El administrador crea un borrador, define fecha/horas, descripción, imagen opcional y zonas con
   precio en centavos, color, filas y lugares. M2 genera los asientos y publica el evento.
2. La landing explica el sistema, permite buscar entre eventos publicados y ofrece **Abrir mi Wallet**.
   Cada evento abre su checkout. Sin parámetro de evento se vuelve a la cartelera; un evento
   inexistente o no disponible no habilita una compra.
3. El mapa agrupa butacas por filas con navegación de teclado y desplazamiento contenido en móvil.
   M3 carga precios por zona y suma/resta en centavos desde el primer clic, antes del login.
   El total permanece visible junto a continuar. Si falta precio, muestra «Por confirmar».
4. El comprador entra en M1 y M3 solicita a M2 un bloqueo de uno a seis asientos. Un `lock_token`
   firmado liga reserva y titular; M2 usa un TTL predeterminado de 600 segundos. El total confirmado
   por el servidor reemplaza la estimación visual. Alterar el DOM no determina el cobro.
5. M3 verifica el bloqueo con M2 y abre su túnel ECDH P-256 + HKDF + AES-GCM para los metadatos.
   Confirma el pago simulado y avisa a M4; M2 envía por separado el detalle de la reserva.
6. M4 une ambos mensajes por `reservationId`, emite un boleto inmutable por asiento y M3 marca
   esos asientos `VENDIDO` en M2. Los reintentos idénticos de emisión son idempotentes.
7. La Wallet autentica al comprador y pide a M4 sus boletos. Verifica firma/cadena, guarda los
   datos cifrados y genera el QR únicamente cuando el boleto es válido y utilizable.

El mapa recibe snapshots/cambios por WebSocket y verifica su HMAC antes de aplicarlos. Si otro
comprador ocupa un asiento seleccionado, se elimina de la selección y se actualiza el costo.
Una compra múltiple comparte bloqueo y orden, pero genera un JWS por asiento. Cancelar un evento
lo retira de la cartelera y libera reservas; no ejecuta automáticamente reembolsos de ventas.

## Contratos entre servicios

| Conexión | Contrato utilizado |
|---|---|
| Navegador → M1 | Gateway `/auth/login`, `/auth/register`, `/auth/refresh`, `/auth/me`, `/auth/logout` |
| Navegador → M2 | `/api/eventos`, `/api/eventos/{id}`, `/api/asientos/*`, `/ws/eventos/*` |
| M3 → M2 | JWT del comprador para bloqueo; `X-Internal-Key` en operaciones internas de verificación/venta |
| M2 → M4 | `POST /webhooks/reservations/confirmed`, `X-Reservation-Timestamp` y `X-Reservation-Signature` |
| M3 → M4 | `POST /webhooks/payments/confirmed`, HMAC de pago según [contrato M4](backend-contract.md) |
| Wallet → M4 | `GET /m4/api/wallet/me/tickets`, `Authorization: Bearer <access_token M1>` |
| M6 → M4 | `GET /api/validator/tickets`, token de servicio; padrón sincronizado cada 10 s |
| M6 → M4 | `POST /api/validator/tickets/{ticketId}/entries`, mismo token, registro idempotente |
| M6 → M2 | Evento, zonas, asientos y capacidad; sincronización predeterminada cada 30 s |
| Lector → M6 | `POST /api/access/validate`, `Authorization: Bearer <jwtToken M6>` |

El gateway elimina `/m4` antes de reenviar a M4; internamente M4 usa las rutas sin ese prefijo.
Las rutas `/internal/*` de M2 no están publicadas en el gateway. El JWT del comprador no sustituye
el token administrativo, el de servicio Wallet ni el del validador. La ruta heredada
`/api/wallet/{buyerId}/tickets` es de servicio; la UI usa `/me/tickets` para que M4 derive la
identidad del `sub` y no de un identificador elegido por el navegador.

## Firma, PKI y QR dinámico

`signatureECDSA` transporta el **JWS compacto ES256 de M4**, no una firma de demostración sobre
los campos visuales de M5/M6. Ambos clientes verifican el JWS y su correspondencia con el boleto.
`m4-pki-enroll` genera un CSR con la llave de M4 existente y obtiene de M1 un certificado
`event-signing`. M4 publica JWKS con `x5c`, `/pki/chain`, `/pki/chain.pem` y `/pki/crl`.
M5/M6 comprueban cadena, huella raíz configurada, uso, vigencia y CRL. La llave privada nunca sale
del emisor. Los formatos originales de demo se conservan para pruebas aisladas.

M6 lee la huella del volumen de enrolamiento o del valor explícito configurado. La Wallet usa
`pkiRootSha256` en `integracion/gateway/env.js`, que actualmente contiene un valor fijo y no lo
reescriben los scripts de arranque. Al crear una raíz nueva hay que actualizar esa ancla pública
con la huella confiable del entorno. Una discrepancia de raíz no se resuelve omitiendo la PKI.

M4 deriva la clave de QR sin modificar la fila inmutable:

```text
skSession = base64url(HMAC-SHA256(qr-session-secret, "m5-qr-session-v1|" + ticketId))
ventana   = floor(Date.now() / 15000)
mac       = base64url(HMAC-SHA256(base64urlDecode(skSession), UTF8(ticketId + "|" + ventana)))
QR        = ticketId + "." + ventana + "." + mac
```

M6 admite ±1 ventana de 15 s. El QR no contiene `skSession`; M6 la obtiene mediante el padrón
privado de M4, y el titular mediante su feed autenticado. Rotar `qr-session-secret` invalida los QR
anteriores. El QR estático de la consola sandbox M4 codifica el JWS y no sustituye al QR dinámico
de la Wallet. No se garantiza impedir capturas: una copia todavía vigente puede competir por
el primer ingreso; ventana temporal y consumo único reducen su reutilización.

## Puertas, evento autorizado y cámaras

M6 valida firma/cadena, MAC, tiempo, estado y evento antes de consumir el boleto. El evento
operativo es `M2_EVENTO_ID` si se configura en el contenedor o el próximo publicado que selecciona
`m2Sync`; es el mismo usado para el aforo. Todas las puertas de una instancia comparten ese evento.
No se puede cambiar enviando otro `eventId` desde el teléfono.

| Resultado | Efecto |
|---|---|
| `VALID` | Autoriza, marca `USED`, audita e informa ingreso a M4 |
| `ALREADY_USED` | Rechaza un boleto ya utilizado |
| `REPLAY` | Rechaza un QR fuera de ventana |
| `FAKE` | Rechaza datos o autenticidad inválidos |
| `WRONG_EVENT` | «Este boleto es para otro evento»; no consume ni incrementa aforo |
| `EVENT_UNAVAILABLE` | Sin evento operativo válido; no autoriza usando un demo |
| Lectura sin confirmar | Estado del cliente ante fallo de conexión; requiere revisión, no autoriza |

Los rechazos de evento quedan auditados pero no registran entrada en M4. La caché de lecturas
incluye el evento. Con M2 temporalmente inaccesible se conserva el último evento sincronizado;
esto no equivale a confirmar que los cambios recientes de programación ya llegaron a la puerta.

La transición de M6 es atómica dentro de su base. El ingreso se propaga a M4 con reintentos y se
concilia en la sincronización; la Wallet muestra `USADO` al actualizar. No debe interpretarse esa
sincronización periódica como garantía de exclusión simultánea entre despliegues M6 con bases
independientes. Los sockets de otras puertas actualizan estadísticas, no muestran «Adelante» por
un acceso que validó otro lector.

El panel web solicita cámara después del login y de una acción del operador. Enumera cámaras
autorizadas, incluidas USB, selecciona por `deviceId`, libera la anterior y detecta desconexiones.
Procesa los píxeles localmente con jsQR y envía solo el texto leído. Se pausa tras cada resultado;
logout o segundo plano detienen la cámara. Expo web ofrece esa misma selección; iOS agrega las
lentes que expone Expo Camera; Android con esa API ofrece frontal/trasera, sin inventariar todos
los sensores físicos. La [guía Expo](../modulos/m6/mobile-validator/README.md) contiene el arranque.

`M6_REQUIRE_DEVICE=true` exige certificado de escáner y prueba de posesión de su llave P-256.
El administrador genera el código en M1; el panel web crea la llave no extraíble en IndexedDB,
enrola el dispositivo y firma un reto al entrar. Expo tiene login M1 pero aún no implementa ese
enrolamiento; no es compatible con el perfil obligatorio sin completar esa capacidad.

## Configuración del despliegue

| Variable / secreto | Uso actual |
|---|---|
| `SISTEMA_PORT` | Puerto del gateway, 8088 por defecto |
| `M1_PORT`, `M6_PORT` | Puertos M1/M6, 8000 y 4000 |
| `M6_BIND` | `127.0.0.1` por defecto; `0.0.0.0` permite publicar M6 en LAN |
| `M3_PAYMENT_GATEWAY` | `simulado` por defecto; `stripe` para integración Stripe configurada |
| `STRIPE_KEY`, `STRIPE_SECRET`, `STRIPE_WEBHOOK_SECRET` | Configuración privada Stripe, webhook `/api/pagos/webhook` |
| `M3_MOCK_M2` | `false`; `true` selecciona asientos simulados, fuera del flujo real M2 |
| `M6_REQUIRE_DEVICE` | `false`; exige escáner certificado si es `true` |
| `RECINTO` | Nombre compartido en reservas/puertas, predeterminado `Auditorio ESCOM` |
| `M1_PKI_ROOT_SHA256` | Ancla explícita; si falta se utiliza la huella generada por el enrolamiento |
| `.secrets/admin-token` | Consola administrativa técnica M4 |
| `.secrets/payment-hmac-secret`, `reservation-hmac-secret` | Autenticar los dos mensajes de emisión |
| `.secrets/validator-token` | Padrón e ingresos M6 → M4 |
| `.secrets/qr-session-secret` | Derivación de claves de QR, exclusiva de M4 |

`M2_EVENTO_ID` y los intervalos de sincronización son opciones del backend M6, pero el Compose
actual **no los interpola desde `.env`**. Para fijar un evento, añade un override local:

```yaml
# docker-compose.puerta.yml, usando el UUID publicado real de M2
services:
  m6-validator:
    environment:
      M2_EVENTO_ID: "UUID-DEL-EVENTO"
```

```powershell
docker compose -f docker-compose.yml -f docker-compose.sistema.yml -f docker-compose.puerta.yml up -d --no-deps --wait m6-validator
```

Conserva ese override en las siguientes operaciones que recreen M6. Cambiar un archivo `.env`
por sí solo no aplica una variable que no esté referenciada por Compose.

## Identidad visual y temas

La landing usa Space Grotesk y DM Sans locales, GSAP/ScrollTrigger y una escena Three.js. La escena
pausa cuando no se ve y tiene alternativa sin WebGL. Boletera, Wallet, administración, M1, M4 y
M6 mantienen tipografía, acentos lima, iconos y transiciones; respetan movimiento reducido.

Todas las interfaces web siguen `prefers-color-scheme` desde el arranque y al cambiar de tema,
sin borrar selección, formulario, sesión ni resultado. El tema claro usa superficies cálidas y
verde profundo para texto; los QR conservan negro sobre blanco. Expo usa `useColorScheme`,
`userInterfaceStyle: automatic` y `expo-system-ui` para fondo/barra del sistema. Los binarios
nativos anteriores requieren nueva compilación.

El símbolo `a↗` de la landing es el favicon común. El SVG maestro está en
`integracion/gateway/portada/icons/favicon.svg`; PNG, ICO y apple-touch-icon son variantes locales.
La Wallet cachea estilos de ambos temas e iconos en el service worker **v25**. Expo incluye icono,
favicon y capas adaptativas/monocroma Android con el mismo símbolo; el icono nativo se aplica al
siguiente binario instalado y no reemplaza el de la aplicación contenedora Expo Go. Las herramientas
reproducibles están en `docs/tools/generate-brand-symbol.py` y `export-brand-icons.cjs`.

La caché permite abrir recursos visuales sin red; no convierte login, sincronización o autorización
en operaciones offline garantizadas. La validación básica de firma local no confirma si el boleto
ya ingresó en otra puerta.

## Problemas frecuentes y límites operativos

| Situación | Comprobación |
|---|---|
| Solo aparecen M4 y su consola | Se arrancó Compose base; usa `run.ps1` / `run.sh` para M1–M6 |
| Checkout sin evento | Regresa a la cartelera y elige un evento publicado |
| No aparece el total | Comprueba precios por zona y carga de M2; el total aparece desde la selección |
| Wallet sin boletos | Entra con el mismo comprador del pago; verifica emisión M4 y sincroniza |
| Credenciales demo ausentes | Revisa salida del script y archivo local; una cuenta existente no se restablece automáticamente |
| `WRONG_EVENT` | Revisa el evento de M6 y el ID del boleto; no se corrige alterando el QR |
| `EVENT_UNAVAILABLE` | Publica/sincroniza el evento M2 y revisa el override de la puerta |
| Cámara web no disponible | Permisos y origen seguro; HTTPS fuera de `localhost` |
| Expo no conecta | IP de la PC, misma red, publicación M6 y puertos 4000/8081 accesibles |
| M1 devuelve 429 en pruebas | Respeta `Retry-After`; ejecuta suites de login en serie |
| Cambios de UI no aparecen | Reconstruye imágenes afectadas y permite actualizar el service worker |

El gateway se publica en loopback por defecto: para Wallet desde otro dispositivo necesitas
publicación de red y HTTPS, no solo cambiar `localhost` por la IP. M6 y Metro también requieren
publicar puertos para Expo. El backend necesita reloj correcto; el repositorio no instala un
servicio NTP. La [verificación](verificacion-integracion.md) registra lo aún no probado y los
hallazgos de demo que requieren atención antes de un despliegue externo.

## Procedencia del código integrado

| Carpeta | Repositorio de origen | Base importada |
|---|---|---|
| `modulos/m1-auth` | `AlexisGD-XisKoko/m1-auth` | `main` · `c4e1619` |
| `modulos/m2-reservas` | `Vxiex11/sistema-boletos` | `main` · `aa6047b` |
| `modulos/m3-pagos` | `andre11-ai/Modulo-3-Cripto` | `master` · `904ef7d` |
| `modulos/m5-wallet` | `chocoroldemilky/wallet-qr-STC` | `main` · `3281816` |
| `modulos/m6` | `MarinGalvanDiaz/Modulo-6-STC` | `integracion` · `2d9eb73` |

Estas referencias identifican la importación, no el estado actual del código: los ajustes de
integración posteriores viven en este repositorio. Del monorepo de M2 se usan únicamente catálogo
y `common/`; sus implementaciones de los otros cinco módulos no forman parte del Compose general.
