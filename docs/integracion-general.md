# Integración general del sistema de boletaje

Rama `integracion-general`. Reúne los seis módulos del sistema en un solo despliegue Docker.

El [diagrama relacional](diagrama-relacional.md) muestra las tablas activas, las claves foráneas
reales y las referencias entre módulos mediante APIs.

## Tema automático en web y móvil

Cartelera, administración con M1, boletera, Wallet, consola M4, panel M1 independiente y lector M6
siguen `prefers-color-scheme`. El tema claro usa fondos cálidos y texto oscuro, con verde profundo
para texto de acento y lima para marca y botones; el oscuro conserva la identidad anterior.
Los estilos se aplican desde la carga inicial y reaccionan a cambios del navegador sin recargar
ni perder formularios, selección, sesión, resultados o cámara. Los QR conservan negro sobre blanco
y el marco de la cámara conserva su acento lima.

La Wallet almacena los estilos de ambos temas en su service worker **v24**, por lo que el cambio
también funciona sin red. Sus metadatos admiten las dos preferencias; el manifiesto utiliza un
fondo claro de arranque, y la página decide el tema al abrirse.

Expo usa `useColorScheme`, un contexto con paletas y estilos estables y `userInterfaceStyle:
automatic`. Incluye `expo-system-ui` compatible con SDK 58 para la apariencia del sistema y el
fondo raíz; la barra de estado, campos, modales y resultados cambian con el dispositivo. Los
binarios nativos anteriores necesitan una nueva compilación para incorporar esta configuración.
Referencias: [React Native](https://reactnative.dev/docs/usecolorscheme) y
[configuración Expo SDK 58](https://docs.expo.dev/versions/v58.0.0/config/app/#userinterfacestyle).

Verificación en Docker: **29 recorridos del portal y 33 de M6/Expo aprobados**, 12 pruebas del
cliente móvil, lint y tipos sin errores y exportación web/Android/iOS. Incluye contraste mínimo
4.5:1 en textos representativos de ambos temas, preferencia cambiada al vuelo, selección y
formulario conservados, modal abierto, sesión y cámara continuas, Wallet sin conexión y QR real
leído desde la Wallet en ambos temas. Prueba física con Expo Go pendiente. Evidencia visual en
`artifacts/qa/theme-*.png`.

## Arranque

Solo se requiere Docker Desktop.

```powershell
.\sistema.ps1          # secretos + build + arranque de todos los servicios
.\sistema.ps1 -Smoke   # prueba extremo a extremo (cartelera -> compra -> Wallet -> puerta)
.\sistema.ps1 -Down    # detiene sin borrar volúmenes
```

| Dirección | Qué es |
|---|---|
| http://localhost:8088 | Landing con cartelera pública, selección de evento y acceso a Wallet |
| http://localhost:8088/admin/eventos | Administración unificada: eventos, usuarios, escáneres, certificados y actividad |
| http://localhost:8088/checkout?event=ID | Compra del evento elegido (M3), login de M1 y asientos de M2 |
| http://localhost:8088/api/eventos | Cartelera pública de M2 (JSON) |
| http://localhost:8088/wallet/ | Wallet (M5) |
| http://localhost:4000 | Validador de puertas y auditoría (M6) |
| http://localhost:8000/ui/ | Administración de M1 (`admin@example.com`, contraseña en `.secrets/sistema/m1-admin-password`) |
| http://localhost:8085 | Panel de M4 (token en `.secrets/admin-token`) |

La pasarela de pago por defecto es **simulada** (`M3_PAYMENT_GATEWAY=simulado`). Para Stripe Sandbox:
definir `M3_PAYMENT_GATEWAY=stripe`, `STRIPE_KEY`, `STRIPE_SECRET` y `STRIPE_WEBHOOK_SECRET` en `.env`
y reenviar los webhooks de Stripe a `http://localhost:8088/api/pagos/webhook`.
Con `M3_MOCK_M2=true` M3 vuelve a sus asientos simulados en lugar de M2.

### Inicio con cartelera y administración de eventos

La landing utiliza Space Grotesk y DM Sans con fondo oscuro y acentos lima. GSAP y ScrollTrigger
animan la entrada y las secciones; Three.js muestra una escultura 3D que responde al cursor.
Todos los recursos se sirven localmente desde `integracion/gateway/portada/`. El movimiento reducido
desactiva las animaciones; sin WebGL se conserva una composición CSS. La escena pausa su renderizado
cuando sale de la pantalla o la pestaña se oculta. Versiones y avisos: `portada/vendor/` y `portada/fonts/`.

La boletera y la Wallet comparten esa identidad: fondo oscuro, acentos lima, tipografías locales y
transiciones GSAP con respeto por el movimiento reducido. El checkout presenta las butacas agrupadas
por fila, con escenario, desplazamiento contenido y navegación mediante flechas del teclado. Los
estados libre, elegido, apartado y vendido conservan la lógica de M2 y la actualización en vivo.
La Wallet presenta los boletos como pases y mantiene el QR negro sobre blanco, sin animar su contraste.
Su service worker v23 incluye los nuevos estilos, fuentes y GSAP dentro de los recursos de aplicación.

La selección de asientos muestra el costo acumulado desde el primer clic, antes del login y de la
reserva. M3 obtiene de las zonas de M2 el precio en centavos y el nombre de la zona; el navegador
actualiza el desglose y el total al seleccionar, quitar o perder un asiento por el mapa firmado.
El importe aparece junto al botón de continuar, también en móvil, y en el resumen de la orden.
Al apartar se usa el importe confirmado por el servidor; el precio mostrado en el navegador no
determina el cobro. Cancelar la reserva limpia la selección y el total. Una selección sin precio
conocido muestra «Por confirmar» y no habilita continuar.

Verificación del costo: 23 recorridos existentes del portal y tres nuevos casos de precios aprobados
en Docker (estos últimos en 5.0 s): zonas de $350.00 y $150.50 suman $500.50, importes de un centavo,
quitar asientos, móvil, preselección, confirmación del servidor, cancelación y otro comprador que
aparta un lugar. Sintaxis PHP y JavaScript válida. Captura: `artifacts/qa/checkout-selection-total-mobile.png`.

Verificación de esta unificación: 11/11 pruebas del portal aprobadas (21.3 s), más el recorrido de
cámara con un QR mostrado por la Wallet real (6.4 s), ingreso registrado y reingreso rechazado.
Incluye revisión móvil y disponibilidad sin conexión de los recursos visuales; esta última prueba
no equivale a verificar la autenticación o la sincronización de boletos sin red. Evidencia visual:
`artifacts/qa/checkout-modern-*` y `artifacts/qa/wallet-modern-*`.

El recorrido del cliente empieza en `http://localhost:8088`: la landing explica cómo comprar y usar
la Wallet, muestra los eventos publicados de M2 con fecha, horario, descripción, imagen opcional y
precio desde, y permite buscarlos por nombre. **Abrir mi Wallet** está disponible en la cabecera y
al final de la página. Cada evento lleva a su propio mapa y proceso de compra.

Desde **Administrar eventos** (`/admin/eventos`), una cuenta con rol `admin` de M1 puede:

- Crear un borrador con nombre, descripción, fecha, horario e imagen opcional.
- Definir zonas con precio en MXN, color, filas y lugares por fila; M2 genera los asientos.
- Editar los datos generales y publicar el evento cuando esté listo.
- Cancelar un evento para retirarlo de la cartelera y liberar sus reservas. Los boletos ya vendidos
  requieren gestionar su reembolso por separado; la cancelación no los elimina.

El menú de administración también integra el panel de M1 con la misma identidad visual y una sola
sesión, sin abrir otro puerto ni pedir un segundo inicio de sesión:

- **Usuarios:** buscar cuentas, crear personal de puerta/compradores/administradores, cambiar roles,
  activar, desbloquear y desactivar cuentas.
- **Escáneres:** consultar dispositivos y generar códigos de un solo uso en **Agregar escáner**.
- **Certificados:** filtrar por tipo y estado, consultar vigencia y revocar con confirmación y motivo.
- **Actividad:** consultar la auditoría por acción y fecha; la rotación de llaves conserva su confirmación.

Los enlaces directos usan `/admin/eventos#usuarios`, `#escaneres`, `#agregar-escaner`, `#certificados`
y `#actividad`. Al cambiar de sección se comprueban los cambios pendientes en el formulario de eventos.
En móvil, el menú superior se desplaza horizontalmente y las tablas tienen su propio desplazamiento.
Los tokens permanecen solo en memoria y se renuevan desde la sesión común. Cerrar sesión o perder la
capacidad de renovarla oculta todo el panel y limpia los formularios y códigos de conexión.

La administración incluye iconos SVG animados al pasar el cursor o enfocar con teclado, tarjetas
escalonadas y transiciones breves al cambiar de sección, abrir el editor o actualizar filas de eventos
y tablas de M1. El icono de actualización gira mientras la petición está pendiente. Los recursos
`admin-motion.css` y `admin-motion.js` son locales, usan CSS y Web Animations sin nuevas dependencias
y respetan `prefers-reduced-motion`, incluso al cambiar esa preferencia durante el uso. Las listas
largas animan como máximo sus diez primeras filas y las acciones no esperan a terminar la transición.
El editor también evita el desplazamiento suave cuando se solicita movimiento reducido.

Verificación de animaciones: **23/23 pruebas Playwright aprobadas (34.1 s)** en Docker. Incluye CSP
sin violaciones, filtros, indicador de actualización, reducción de movimiento durante una petición,
editor con foco, todas las secciones de M1, navegación rápida, móvil y los recorridos existentes de
compra, Wallet, permisos y sesión. Capturas: `artifacts/qa/admin-motion-editor.png` y
`artifacts/qa/admin-motion-mobile.png`. El gateway sirve los archivos mediante el volumen existente.

El gateway publica las rutas de M1 bajo `/m1/ui/`, `/m1/admin/*`, `/m1/devices` y `/m1/pki/*`.
Los permisos se comprueban en el backend de M1; un comprador recibe 403 en sus APIs administrativas.
El panel original de `http://localhost:8000/ui/` continúa disponible. La integración reutiliza su interfaz
y lógica, con un adaptador de sesión y estilos limitados al panel, sin duplicar las funciones de M1.

Verificación de esta integración: **19/19 pruebas Playwright aprobadas (27.1 s)** en Docker,
incluyendo los 12 recorridos existentes y siete casos de M1: gestión de cuentas con sesión única,
renovación, cierre por vencimiento, móvil con descarte de cambios, recuperación de errores,
permisos del comprador y compatibilidad del panel independiente. La revisión final de móvil pasó
en 2.2 s tras ajustar el menú y el desplazamiento de las tablas. Capturas en
`artifacts/qa/admin-m1-users.png`, `admin-m1-mobile.png` y `admin-m1-activity.png`.
M1 reconstruido y actualizado en el Compose activo; gateway validado y recargado; 12 servicios healthy.

El panel conserva la identidad oscura y lima, con una distribución de trabajo compacta. El resumen
muestra cantidades de eventos publicados, borradores y cancelados; pulsar un contador filtra la lista.
Se puede buscar por nombre y ordenar por fecha, nombre o lugares libres. Las filas presentan estado,
horario, lugares libres/aforo y acciones disponibles. Los lugares libres no se convierten en una
estimación de ventas, porque también puede haber reservas activas.

El formulario calcula la capacidad a generar a medida que cambian las zonas y valida filas repetidas
y el límite de 5,000 lugares antes de guardar. Cerrar un formulario modificado, abrir otro evento o
salir de la sesión requiere confirmar el descarte. La actualización manual conserva la última lista
si falla la red, y la sesión se renueva con el refresh token mientras sea válido. Los tokens siguen
solo en memoria. Las cancelaciones mantienen su confirmación explícita.

Verificación del panel: suite de 12 pruebas del portal aprobada (22.3 s), con comprobación final de
los tres recorridos administrativos tras el ajuste del manejo de respuestas. Incluye filtros,
contadores, orden, capacidad, protección de cambios, recuperación de errores, permisos y publicación/
compra real con pasarela simulada. Vistas: `artifacts/qa/admin-utility-desktop.png`,
`admin-utility-mobile.png` y `admin-utility-editor.png`.

Las zonas y los precios quedan fijados al crear el evento. M2 impide cambiar fecha u horario si ya
hay boletos vendidos. Los borradores son privados y las escrituras requieren autorización admin en
el backend. La sesión del panel permanece en memoria; tras recargar o vencer el refresh token hay que iniciar sesión.

El checkout recibe el identificador elegido y lo conserva en el mapa en vivo, la solicitud de bloqueo,
el pago y la emisión. No comparte una selección mutable entre compradores. Sin evento en la URL,
el checkout integrado regresa a la cartelera; un identificador inválido, borrador o cancelado devuelve
404. Las llamadas API anteriores sin `eventId` conservan el evento predeterminado para compatibilidad.

Verificación del 2 de diciembre de 2026: **7/7 pruebas Playwright aprobadas (4.4 s)** del portal y
**20/20 pasos del smoke integrado aprobados**. Incluyen permisos admin/buyer, crear/editar/publicar/
cancelar, cartelera vacía y con error, búsqueda, diseño móvil, dos mapas simultáneos sin cruces y
compra real con pasarela simulada cuyo boleto aparece en la Wallet con el evento seleccionado.
Los eventos creados por estas pruebas se cancelan al terminar. Capturas e informe: `artifacts/qa/portal-*`.

Para repetir las pruebas con el sistema levantado:

```powershell
docker run --rm --network container:ticket-engine-gateway-1 `
  -v "${PWD}/docker/e2e/portal.config.js:/qa/portal.config.js:ro" `
  -v "${PWD}/docker/e2e/portal-tests:/qa/portal-tests:ro" `
  -v "${PWD}/artifacts/qa:/results" `
  -v "${PWD}/.secrets/sistema/m1-admin-password:/run/secrets/m1-admin-password:ro" `
  ticket-engine-browser-tests:dev npx playwright test --config portal.config.js
```

### Leer el QR de la Wallet con la cámara del navegador

La interfaz de M6 comparte la identidad del sistema (fondo oscuro, lima, Space Grotesk y DM Sans)
en Expo y en web, con prioridad para evento de puerta, cámara y resultado. El lector web muestra
únicamente la respuesta de su propia validación; los WebSocket de otras puertas actualizan el
aforo y la auditoría, sin mostrar una autorización ajena en el lector.

La app Expo se renovó como una pantalla operativa sin Wallet ni simuladores, con acceso M1,
dirección de servidor configurable, permiso de cámara, trasera por defecto, linterna y giro,
pausa entre boletos y liberación al entrar a segundo plano. Un fallo de red muestra «Lectura sin
confirmar» y no reintenta automáticamente. El cooldown se conserva incluso al reiniciar la cámara.
No guarda tokens en disco ni precarga credenciales. Las fuentes se empaquetan para operar sin CDN.
Las instrucciones de arranque con Docker y Expo Go están en `modulos/m6/mobile-validator/README.md`.

Verificación de esta interfaz: **22/22 pruebas Playwright aprobadas (22.2 s)** —19 del lector web
y 3 de Expo web— y **9/9 pruebas del cliente móvil**. Incluye QR reales de boletos emitidos por el
sistema, autorización, reingreso, evento distinto, permisos, segundo plano, fallos de red, identidad
visual y separación entre puertas. Lint y `tsc --noEmit` con `checkJs` pasan; se corrigieron los
errores anteriores del lector. `expo install --check` confirma las versiones compatibles del SDK 58
y se exportaron correctamente Android, iOS y web. La prueba física con Expo Go sigue pendiente.
Capturas: `artifacts/qa/m6-expo-login.png`, `m6-expo-valid.png`, `m6-operator-desktop.png`,
`m6-operator-mobile.png` y `m6-operator-capacity.png`.

1. Abre `http://localhost:4000` e inicia sesión con una cuenta `staff` o `admin` de M1 y tu puerta.
2. En **Lector**, pulsa **Activar cámara** y concede el permiso. Puedes elegir la cámara; por defecto se
   solicita la trasera en un teléfono y la disponible en una computadora.
   También puedes pulsar **Detectar cámaras** primero para dar permiso y elegir una cámara integrada
   o una webcam externa antes de iniciar la vista. La lista se actualiza al conectar/desconectar equipos.
3. El cliente abre su boleto en la Wallet. Encuadra el QR dinámico que muestra en pantalla.
4. El resultado aparece tanto arriba como junto a la cámara: entrada registrada, boleto ya usado,
   QR vencido o boleto no válido. Pulsa **Escanear siguiente** para atender a otra persona.

El lector decodifica los fotogramas localmente con jsQR 1.4.0 (Apache-2.0, copia y licencia en
`modulos/m6/backend/public/vendor/`), sin CDN. Solo envía el texto `ticketId.ventana.mac`, la puerta y
el identificador del lector a `POST /api/access/validate`, con el Bearer de la sesión del operador.
La cámara se libera al apagarla, cerrar sesión, cambiar a Aforo/Registro u ocultar/salir de la página.
Cambiar de cámara libera la anterior y conserva la pausa si ya se validó un boleto: hay que pulsar
**Escanear siguiente** para reanudar. Si se desconecta la cámara activa, se detiene la vista y se pide
elegir otra, sin cambiar silenciosamente a un dispositivo distinto.

En la app Expo el mismo control se abre con **Elegir cámara**. Expo web enumera todos los dispositivos
autorizados y usa `deviceId` exacto, con jsQR local. En iOS se ofrecen frontal/trasera y las lentes
disponibles de la cámara activa (`getAvailableLensesAsync`/`selectedLens`); en Android, Expo Camera
ofrece frontal/trasera. La selección no añade otro módulo nativo ni exige un development build.
La prueba física en Expo Go sigue pendiente.

Verificación del selector: **27/27 pruebas Playwright aprobadas (29.8 s)** y **12/12 del cliente móvil**,
con lint, tipos y exportación Android/iOS/web correctos. Incluye tres cámaras emuladas, selección USB
antes de activar, cambio/liberación de cámara, conexión/desconexión y pausa conservada en web y Expo web.
Capturas: `artifacts/qa/m6-camera-selection-web.png` y `m6-camera-selection-expo.png`.
Los permisos denegados, la ausencia de cámara y los fallos de conexión se explican en pantalla.

En la misma computadora, `localhost` permite usar la cámara. Para abrir el lector con la IP de la
computadora desde un teléfono se necesita HTTPS y exponer M6 en la LAN; HTTP con una IP no permite
la cámara. Véase la [documentación de getUserMedia](https://developer.mozilla.org/en-US/docs/Web/API/MediaDevices/getUserMedia).

Verificación del 2 de diciembre de 2026: **15/15 pruebas Playwright aprobadas (10.9 s)** en
`docker/e2e/m6-tests/wallet-camera.spec.js`. Incluye cámara emulada con fotogramas QR reales (el
decodificador no está simulado), autenticación, errores de permisos, selección/liberación de cámara,
pausa entre lecturas, sesión vencida y diseño móvil. El recorrido integrado compra un asiento con
la pasarela simulada, abre el QR en la Wallet real, lo decodifica por video/canvas, registra el ingreso
en M6, comprueba `USADO` en M4 y rechaza el segundo ingreso. No sustituye la prueba con una cámara física.

Para repetir la suite con el sistema levantado (crea cuentas y un boleto de prueba):

```powershell
docker run --rm --network container:ticket-engine-m6-validator-1 `
  -v "${PWD}/docker/e2e/m6-camera.config.js:/qa/m6-camera.config.js:ro" `
  -v "${PWD}/docker/e2e/m6-tests:/qa/m6-tests:ro" `
  -v "${PWD}/artifacts/qa:/results" `
  -v "${PWD}/.secrets/sistema/m1-admin-password:/run/secrets/m1-admin-password:ro" `
  ticket-engine-browser-tests:dev npx playwright test --config m6-camera.config.js wallet-camera
```

Para sumar los tres recorridos de Expo a la suite anterior, exporta su web a
`artifacts/qa/m6-operator-export` y sirve esa carpeta en el puerto 4100 dentro de la red de M6 con
`mobile-validator/tools/serve-preview.mjs` y omite el argumento `wallet-camera`.
Expo web incluye jsQR en su paquete y decodifica los píxeles de la cámara emulada;
la sesión y la validación utilizan los servicios M1/M6 reales.

La imagen de pruebas se construye con `docker compose --profile tools build browser-tests`.

## Origen de cada módulo

El código se copió en `modulos/` para poder aplicar los ajustes de integración.

| Carpeta | Repositorio | Rama / commit |
|---|---|---|
| `modulos/m1-auth` | github.com/AlexisGD-XisKoko/m1-auth | `main` @ `c4e1619` |
| `modulos/m2-reservas` | github.com/Vxiex11/sistema-boletos (se usa `services/catalog` + `common/`) | `main` @ `aa6047b` |
| `modulos/m3-pagos` | github.com/andre11-ai/Modulo-3-Cripto | `master` @ `904ef7d` |
| `modulos/m5-wallet` | github.com/chocoroldemilky/wallet-qr-STC | `main` @ `3281816` |
| `modulos/m6` | github.com/MarinGalvanDiaz/Modulo-6-STC | `integracion` @ `2d9eb73` |

El repositorio de M2 es un monorepo con versiones propias de los seis servicios; del sistema integrado
solo forma parte su Módulo 2 (`services/catalog`) con la librería `common/`. M5 fusionó sus ramas en
`main` (PR #6) y los ajustes de integración se aplicaron sobre esa versión.

## Arquitectura

```mermaid
flowchart LR
    B[Navegador] -->|:8088| G[Gateway nginx]
    G -->|/auth/*| M1[M1 Auth + PKI]
    G -->|/api/eventos, /api/asientos/*, /ws/eventos/*| M2[M2 Cartelera y bloqueo]
    G -->|/checkout, /api/pagos/*| M3[M3 Pagos]
    G -->|/wallet/| M5[M5 Wallet estática]
    G -->|/m4/*| M4[M4 Ticket Engine]
    M2 -->|JWKS| M1
    M3 -->|JWKS| M1
    M4 -->|JWKS| M1
    M3 -->|bloqueo con JWT del comprador, /internal/*| M2
    M2 -->|HMAC reserva| M4
    M3 -->|HMAC pago| M4
    M6[M6 Validador :4000] -->|token de servicio, cada 10 s| M4
    M1 --- DB1[(PostgreSQL boletera: esquemas auth y catalog)]
    M2 --- DB1
    M2 --- R2[(Redis M2)]
    M4 --- DB4[(PostgreSQL M4)]
    M3 --- DB3[(SQLite M3)]
    M6 --- DB6[(PostgreSQL M6)]
```

Un solo origen (`localhost:8088`) para el recorrido del comprador evita CORS y que el navegador
tenga que conocer direcciones internas. Cada base de datos vive en una red interna de Docker.

## Flujo extremo a extremo

1. **M1**: el comprador se registra o inicia sesión (`/auth/login`). Recibe un JWT ES256 de 15 min
   (`iss=https://auth.boletera.local`, `aud=boletera-api`, `sub`=id del usuario, `role=buyer`).
2. **M2 + M3**: el checkout muestra los asientos del evento a la venta en M2. Al elegir uno, M3 pide
   a M2 el bloqueo con el JWT del comprador (`POST /api/asientos/bloquear`, 10 min). M2 devuelve un
   `lock_token` HMAC ligado al `sub`; M3 lo guarda de su lado y usa su `jti` como `reservationId`.
   En ese momento M2 envía a M4 el detalle de evento y asiento de la reserva, firmado con HMAC.
   Antes de cobrar, M3 lo verifica con M2 (`/internal/lock-tokens/verify`): precio, evento y vigencia
   salen de la BD de M2, no del navegador. Luego abre el túnel ECDH P-256 + HKDF + AES-GCM y crea el pago.
3. **M3, M4 y M2**: al confirmarse el pago, M3 envía a M4 el pago firmado con HMAC-SHA256
   (contrato de `docs/backend-contract.md`). Con la reserva de M2 y el pago de M3, M4 emite el boleto
   inmutable con su JWS ES256 y M3 marca el asiento VENDIDO en M2 con el
   `ticket_id` de M4 (`/internal/asientos/vendido`). Si el pago falla o vence, M3 libera ese bloqueo.
4. **M5**: la Wallet inicia sesión en M1 y pide `GET /m4/api/wallet/me/tickets` con el JWT.
   M4 verifica el JWT contra el JWKS de M1 y entrega solo los boletos del `sub`, con el JWS y la
   `skSession`. La Wallet verifica el JWS con la llave pública de M4, guarda todo cifrado con
   AES-GCM en IndexedDB y muestra el QR `ticketId.ventana.mac` que cambia cada 15 s.
5. **M6**: descarga el padrón de M4 (`GET /api/validator/tickets`, token de servicio). En la puerta
   verifica el JWS (ECDSA P-256), el HMAC del QR con la `skSession`, la ventana de ±1 y el consumo
   único atómico (`VALID`, `REPLAY`, `FAKE`, `ALREADY_USED`), y sella cada lectura en su cadena de hashes.

## Decisiones de integración

**La firma del boleto es el JWS de M4.** M5 y M6 verificaban una firma propia sobre
`{date,event,seat,ticketId,titular}` canonizado. Ahora, cuando `signatureECDSA` es un JWS compacto,
ambos verifican ES256 sobre `header.payload` con la llave pública de M4 y comparan los claims con los
datos mostrados o registrados. Los boletos de demostración de M5 y M6 siguen funcionando con su formato.

**El portal del gateway envía CSP.** `/`, `/portal/` y `/admin/eventos` se sirven con
`Content-Security-Policy` desde `integracion/gateway/nginx.conf`: scripts, estilos, fuentes y
conexiones solo del mismo origen, sin código en línea, `object-src 'none'`, `base-uri 'none'` y
`frame-ancestors 'none'`. La cartelera admite portadas de eventos `https:`; la administración, que
guarda la sesión del administrador e incluye el panel de M1, solo imágenes propias o `data:`. Una
portada `http:` no se muestra (queda la letra inicial). `portal-tests/csp.spec.js` y la prueba de sesión
compartida de M1 fallan ante cualquier violación de la política.

**`SK_session` la deriva M4.** Ningún módulo la entregaba (M4 decía que era de M5; M6 suponía que M4
la guardaba). M5 es solo cliente y M6 la necesita para validar el QR. M4 la deriva sin tocar su
tabla inmutable:

```text
SK_session = base64url( HMAC-SHA256( qr-session-secret, "m5-qr-session-v1|" + ticketId ) )
```

Solo la reciben el titular autenticado con M1 y el validador con su token. El secreto maestro
(`.secrets/qr-session-secret`) nunca sale de M4. Rotarlo invalida los QR de todos los boletos.

**El titular se identifica con M1.** La ruta de servicio `GET /api/wallet/{buyerId}/tickets` exige un
token compartido que un navegador no puede guardar de forma segura. La nueva ruta
`GET /api/wallet/me/tickets` toma el `buyerId` del `sub` del JWT verificado (solo ES256, `kid` del JWKS
de M1, `iss`/`aud` exactos, `exp`/`nbf` con 60 s de tolerancia).

**M2 cumple el papel de M2 en el contrato de M4.** M4 emite al unir la reserva (de M2) y el pago (de M3).
Se adaptó M2 para enviar su mensaje a M4 al confirmar cada bloqueo, con el secreto de reservas de M4.
En el diseño original de su repositorio, M4 verificaba el `lock_token` y marcaba VENDIDO; aquí eso lo
hace M3, que es quien guarda el `lock_token` y recibe el `ticket_id` de M4. M3 compra un asiento por orden;
si un bloqueo de M2 agrupa varios asientos, M2 envía una reserva por asiento (`<jti>:1`, `<jti>:2`…).

## Cambios por módulo

### M4 (este repositorio)
- `config/M1JwtVerifier.java`: verificación del access token de M1 con su JWKS (caché 10 min).
- `crypto/QrSessionKeyDeriver.java`: derivación de la `SK_session`.
- `AdminAuthenticationFilter`: rutas `/api/wallet/me/tickets` (JWT de M1) y `/api/validator/tickets`
  (nuevo secreto `validator-token`). Los tres tokens deben ser distintos.
- `WalletService`/`WalletController`: `skSession` solo en la ruta del titular; padrón paginado para M6.
- Secretos nuevos en `docker/bootstrap.sh`: `validator-token` y `qr-session-secret` (se generan solos).
- Variables: `TICKET_M1_JWKS_URL` (vacía = ruta del titular deshabilitada, 503), `TICKET_M1_ISSUER`, `TICKET_M1_AUDIENCE`.
- Pruebas: `M1JwtVerifierTest` y `IntegrationRoutesEndToEndTest` (JWKS de M1 simulado con un servidor HTTP local).

### M1
Sin cambios de código. Se usa su `00_init.sql` (BD `boletera`, esquema y roles por módulo) con secretos
generados en `.secrets/sistema/`. `ENABLE_DEV_STUB=false` en el sistema integrado.

### M2
- `common/boletos_common/auth.py`: acepta por defecto los JWT del M1 oficial (`iss=https://auth.boletera.local`,
  `aud=boletera-api`), configurables con `JWT_ISSUER`/`JWT_AUDIENCE`.
- `app/m4.py` (nuevo): al confirmar un bloqueo envía `POST /webhooks/reservations/confirmed` a M4 con
  `X-Reservation-Timestamp`/`X-Reservation-Signature`, en segundo plano y con reintentos (M4 es idempotente).
  `reservationId` = `jti` del `lock_token`, `seatId` = `FILA-NUMERO`, fechas en UTC.
- `app/config.py`: `TICKET_ENGINE_URL` (vacía = sin aviso, como antes), `M4_RESERVATION_HMAC_SECRET[_FILE]`
  y `RECINTO` (M4 exige recinto y el modelo de M2 no lo guarda; M3 usa el mismo valor).
- Prueba nueva `tests/test_aviso_m4.py` (firma, formato, varios asientos, sin URL). Suite de M2: 100/100.
- Corre en la BD `boletera`, esquema `catalog` (ADR-0003 de M1), como `m2_owner` porque crea sus tablas
  y su trigger al arrancar. Redis propio en red interna. `DEMO_SEED=1` crea "Noche de Jazz ESCOM" (176 asientos).
- No se usa su `entrypoint.sh`: llega con CRLF al clonar en Windows y solo arranca el Redis embebido de Azure.
- Gateway: `/api/eventos`, `/api/asientos/*` y el WebSocket `/ws/eventos/*`. `/internal/*` nunca se expone.

### M3
- Banderas separadas: `M3_MOCK_M1`, `M3_MOCK_M2`, `M3_MOCK_M4` (por defecto heredan `M3_USE_MOCKS`).
- M1: rol `buyer` en minúsculas (M1 nunca emite `BUYER`), validación de `iss`/`aud`, solo ES256.
- M2: `M2CatalogClient` (cartelera, bloqueo con el JWT del comprador, verificación del `lock_token`,
  VENDIDO con el `ticket_id` de M4, liberación). Liberar (`/api/pagos/asientos/expirar`) exige el JWT del dueño.
  Con M2 real, M3 ya no envía la reserva a M4 (la envía M2); con `M3_MOCK_M2=true` sí.
- M4: la URL era `/api/webhooks/payment-confirmed` sin firma; ahora `/webhooks/payments/confirmed`
  y `/webhooks/reservations/confirmed` con sus HMAC; `paidAt` en UTC con `Z`.
- `PaymentOutcomeService` compartido por el webhook de Stripe y la nueva pasarela simulada
  (`POST /api/pagos/simulado/confirmar`, solo el dueño de la orden).
- Checkout con login de M1 (token solo en memoria); `X-Mock-Buyer-Id` solo se acepta con M1 simulado.
- 12 asientos simulados extra (`B-01`…`B-12`) para el modo simulado, `Dockerfile` y `docker-entrypoint.sh`.

### M5
- Base: su `main` actualizado (login con M1, rediseño y borrado de la wallet al cerrar sesión).
- `cripto.js`: `verifyJws`; `wallet.js`: verifica el JWS de M4 y que los claims coincidan con lo mostrado.
- `api-m4.js`: descarga de boletos de M4 al entrar (`enterWallet`); `config.js` lee `window.WALLET_ENV`
  (`env.js`, que sirve el gateway). Sin `env.js` conserva su modo de prueba.
- El formulario de login usa `method="post"`: si el JS falla, las credenciales no quedan en la URL.
- Estado `VENCIDO` (lo envía M4) y prueba `tests/cripto/jws.mjs`.

### M6

El panel de `http://localhost:4000` arranca con el formulario de acceso. El resto queda oculto e
inactivo hasta verificar la sesión: no consulta boletos, aforo, auditoría ni abre Socket.IO antes
de entrar. Al cerrar o perder la sesión limpia los datos, apaga la cámara, aborta las peticiones
y descarta respuestas tardías. Una sesión guardada se valida con `/api/auth/me` antes de mostrar
el panel. Un fallo al consultar la configuración mantiene el bloqueo y permite reintentar.

El servidor exige un Bearer de operador activo para `/api/tickets/*`, `/api/audit/*`,
`/api/integration/*`, `/api/wallet/*`, `/api/simulator/*` y `/api/auth/session-status/*`, incluso
en demo. El health público devuelve solo `ok` y `module`; sus detalles requieren sesión.
Socket.IO exige `auth.authorization`, verifica antes de emitir y desconecta sesiones vencidas
o revocadas. Expo consulta los datos y conecta el socket después del login, con su Bearer;
también limpia aforo, actividad y resultados al salir. Los scripts de integración envían sesión.

Iconos SVG y animaciones locales acompañan acciones, pestañas, entradas, resultados y filas.
El movimiento reducido se respeta al inicio y al cambiar la preferencia; las transiciones no
retrasan las acciones. Verificación: **31/31 Playwright (34.4 s)**, **20/20 pasos de smoke**,
**12/12 pruebas del cliente Expo**, lint y tipos sin errores, y exportación web/Android/iOS
aprobada en Docker. Incluye bloqueo HTTP/WebSocket sin sesión, restauración inválida, fallo de
configuración, respuesta tardía tras logout, revocación real, móvil y lectura QR de Wallet.
La prueba física con Expo Go sigue pendiente. Captura: `artifacts/qa/m6-private-login.png`.
- `m4Sync.js`: sincroniza el padrón de M4 cada 10 s (`/api/integration/m4`, `/api/integration/m4/sync`).
- `db.upsertM4Tickets`: guarda el JWS, la `skSession` y la llave de M4; conserva el estado de puerta.
  La migración de arranque ya no vuelve a firmar los boletos que vienen de M4.
- `cryptoEngine.verifyTicketSignature`: verificación del JWS ES256.
- `Dockerfile` (con `npm install`: su `package-lock.json` no coincide con `package.json`).
- Se dejó de versionar `backend/data/ledger_store.json` (ver hallazgos).

## Segunda fase: todos los módulos conectados entre sí

Cinco frentes que faltaban, desarrollados en paralelo y verificados juntos al final.

### 1. M6 usa las cuentas y los dispositivos de M1
- Los operadores de puerta entran con su cuenta `staff` o `admin` de M1 (`POST /api/auth/login` de M6 reenvía a
  M1, verifica el JWT con su JWKS y exige el rol). M6 emite entonces su propia sesión de puerta (8 h, sesión única
  por operador) y cada 5 min revalida con el refresh token de M1: si M1 desactiva la cuenta o cambia el rol, la
  sesión cae. Un comprador (`buyer`) recibe 403.
- `POST /api/access/validate` exige sesión de operador cuando `M1_BASE_URL` está definida.
- Registro de escáneres: el admin de M1 genera un código; el escáner (panel web, llave P-256 no extraíble en
  IndexedDB) envía CSR + código vía `POST /api/auth/device/enroll`; al iniciar sesión firma un reto y M6 valida su
  certificado con la cadena y la CRL de M1. `M6_REQUIRE_DEVICE=true` lo vuelve obligatorio. La app Expo entra con
  cuenta de M1 pero no puede enrolarse (React Native no trae WebCrypto).
- Archivos: `m6/backend/src/m1Client.js` (nuevo), `authService.js`, rutas de auth en `server.js`, panel y App Expo.

### 2. El aforo de M6 sale de M2
- `m6/backend/src/m2Sync.js` lee de M2 el evento a la venta (o `M2_EVENTO_ID`), sus zonas y la capacidad cada
  30 s; si M2 cae conserva el último dato bueno. Cada boleto de M4 queda en la zona real de su asiento.
- El panel muestra el evento de M2, zonas con su color, capacidad, vendidos (M2) y personas dentro (M6).
- La validación en puerta usa ese mismo evento: compara el ID firmado del boleto con el evento
  operativo de M2 antes de marcarlo como usado. Un QR auténtico de otra función responde
  `WRONG_EVENT` y muestra **«Este boleto es para otro evento»** en web y Expo; el intento queda en
  auditoría, conserva el boleto sin utilizar y no modifica el aforo ni informa un ingreso a M4.
  Si no hay evento publicado de M2 sincronizado, responde `EVENT_UNAVAILABLE` sin recurrir al demo.
  Todas las puertas de una instancia comparten el evento configurado para su aforo. El cuerpo de la
  petición del teléfono no puede sustituirlo. La caché de cámara también se separa por evento.
- Verificación del control de evento: **12/12 pruebas aisladas** de M6 y **17/17 pruebas del lector**
  aprobadas en Docker (suite de navegador: 16.9 s). Incluye boleto del evento correcto, otra función,
  ID no firmado, intentos simultáneos, evento no disponible, cambio de evento con caché y QR real de
  Wallet sin consumirlo al rechazar. Regresiones M4: 5/5 de ingresos y 9/9 de PKI aprobadas.
  Captura: `artifacts/qa/m6-wrong-event.png`.
- Expo: paquete Android generado correctamente con Metro (652 módulos) y revisión de compilación de
  JavaScript aprobada con `tsc --allowJs --noEmit` en una copia temporal en Docker. No hay `tsconfig`
  en el proyecto móvil para una comprobación completa de tipos. `expo lint` detecta 2 errores de
  `react-hooks/set-state-in-effect` y 13 avisos que también aparecen en el archivo original de Git;
  los cambios de esta tarea no añaden errores. Informes en `artifacts/qa/m6-mobile-*.log`.
  La prueba física en Expo Go sigue pendiente.

### 3. El ingreso en puerta regresa a M4 y a la Wallet
- M4: tabla nueva de solo inserción `ticket_entries` (`DB/migrations/003-ticket-entries.sql`) y
  `POST /api/validator/tickets/{ticketId}/entries` (token del validador; idempotente; 404/409). La Wallet devuelve
  `status: "USADO"` y el padrón del validador `USED` con puerta y hora (anti-passback entre varias instancias de M6).
- M6 informa cada VALID en segundo plano con reintentos y concilia en cada sincronización (`src/m4Usage.js`).
- M5 muestra el boleto como utilizado y no genera QR.

### 4. La llave de M4 la certifica la PKI de M1
- El servicio de una sola ejecución `m4-pki-enroll` (`integracion/scripts/m4-pki-enroll.py`) genera un CSR con la
  llave existente de M4 (nunca la reemplaza), lo firma M1 con el perfil `event-signing` y guarda certificado y
  cadena en el volumen `m4_pki`. Es idempotente y renueva antes de vencer.
- M4 publica `x5c` en su JWKS y `GET /pki/chain`, `/pki/chain.pem`, `/pki/crl` (reenvío de la CRL de M1).
- M6 y la Wallet (mismo verificador X.509 en JS) aceptan la llave de M4 solo si encadena hasta la raíz de M1
  fijada por su huella, tiene el uso de firma de eventos, está vigente y no aparece en la CRL. Revocar el
  certificado de M4 en M1 vuelve FAKE sus boletos en la puerta y los marca inválidos en la Wallet.
  Reenrolar: `docker compose -f docker-compose.yml -f docker-compose.sistema.yml run --rm -e M4_PKI_FORCE=1 m4-pki-enroll`.

### 5. Checkout con mapa en vivo y varios asientos
- El checkout de M3 se conecta al WebSocket de M2 y verifica con WebCrypto la firma HMAC de cada mensaje antes de
  repintar; reconecta con espera creciente.
- Se compran de 1 a 6 asientos en una orden: un bloqueo de M2, un boleto de M4 por asiento
  (`paymentId` `<pago>:n`, `reservationId` `<jti>:n`) y cada asiento VENDIDO con su `ticket_id`.

## Verificación

- `.\sistema.ps1 -Smoke` (`integracion/scripts/smoke.mjs`): 20/20 pasos. Comprador y operador staff en M1;
  cartelera y mapa en vivo firmado de M2; compra de 1 asiento y de 2 asientos en una orden (3 boletos en M4,
  3 asientos VENDIDO y repintados en el mapa); JWS y `skSession` en la Wallet; certificado de M4 que encadena con
  la raíz de M1; M6 exige sesión y rechaza al comprador; `REPLAY` / `FAKE` / `VALID` / `ALREADY_USED`; el ingreso
  vuelve a M4 (Wallet `USADO`); aforo de M6 con el evento y la zona de M2; cerrar sesión revoca el token.
- `integracion/scripts/revocacion.mjs` (fase `revocar`, reenrolar, fase `despues`): revocar en M1 el certificado de
  M4 hace FAKE sus boletos en M6; tras reenrolar, el mismo boleto vuelve a ser VALID.
- Pruebas por módulo sobre el código combinado: M4 Gradle 70 aprobadas (1 omitida), M2 pytest 100/100, M5
  `npm test` 217 (cripto, JWS, PKI, storage, integración y sesión), M6 `test_m4_usage.js` 5/5 y `test_m4_pki.js` 9/9.
- En el navegador: Wallet con la cadena de M1 y boleto `USADO`; panel de M6 con login de M1 y aforo de M2.
- Sin verificar: el modo sin conexión de la Wallet (el navegador integrado de la app no registra el service worker),
  la app Expo de M6 en un teléfono y el pago con Stripe real (se usa la pasarela simulada).

## Hallazgos para los equipos

- **M6:** su repositorio versiona `backend/data/ledger_store.json`, que contiene la llave privada PKI
  de desarrollo, y también `backend/node_modules`. Conviene quitarlos del historial y rotar esa llave.
- **M6 (resuelto):** boletos, auditoría, simulador, exportación y sincronización ahora exigen una
  sesión activa de operador. Los scripts de smoke y revocación envían el Bearer de M6.
- **M1:** la CRL se sirve desde caché hasta la siguiente revocación, así que su `nextUpdate` queda vencido tras
  24 h sin revocaciones (M5 y M6 toleran 168 h). La TTP no publica CRL de la raíz.
- **M3:** el log `crypto_tunnel.log` escribe en claro los metadatos del comprador y parte de la llave
  AES derivada. Es útil para exponer el túnel, pero no debe quedarse así fuera de la demo.
- **M2:** su repositorio trae versiones propias de los seis módulos con otro contrato (`iss=boletos-identity`,
  rutas `/api/auth/*`, etc.). Hay que acordar cuál es la versión oficial de cada módulo; aquí solo se usa su M2.
- **M2:** si el bloqueo vence entre el cobro y la emisión, M2 rechaza el VENDIDO (otro comprador pudo tomar
  el asiento) y queda en el log de M3. Conviene volver a verificar el `lock_token` justo antes de cobrar.
- La Wallet exige HTTPS fuera de `localhost` (regla de `auth.js`): para probar desde un celular en la LAN
  hace falta TLS en el gateway.
