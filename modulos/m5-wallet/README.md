# M5 · Wallet del comprador y QR dinámico

PWA del sistema Auditorio para recibir boletos de M4, verificar su autenticidad, guardarlos
cifrados y presentar el QR que lee M6. Está integrada con M1/M4/M6; no es necesario usar boletos
simulados para probar el recorrido completo. Referencia: 3 de diciembre de 2026.

## Abrir la Wallet integrada

Desde la raíz de Ticket-Engine inicia `.\run.ps1` o `./run.sh`. Abre
[localhost:8088/wallet/](http://localhost:8088/wallet/) o **Abrir mi Wallet** en la cartelera.
Entra con la misma cuenta `buyer` utilizada en la compra. El script prepara
`comprador.demo@example.com`, con contraseña local en `.secrets/sistema/demo-comprador-password`.

El gateway sirve `env.js` con `authSimulado:false`, `seedDemo:false`, M1 en el mismo origen y
M4 bajo `/m4`. M4 verifica el JWT de M1 y solo entrega boletos del `sub` autenticado. El token
administrativo M4 y el token de servicio de Wallet no se incluyen en el navegador.

Sin `env.js` se conserva el modo aislado del equipo: autenticación simulada y emisor de prueba.
Sus credenciales y boletos no son las cuentas ni los boletos del despliegue general. No abras
`index.html` mediante `file://`; requiere servidor, módulos ES y WebCrypto.

## Funciones actuales

- Listado y detalle de pases con evento, fecha, asiento, titular y estado.
- Descarga desde `GET /m4/api/wallet/me/tickets` usando el access token M1.
- Verificación del JWS ES256 de M4, correspondencia de campos y confianza X.509 con cadena/CRL M1.
- Boletos cifrados con AES-GCM en IndexedDB; clave local no extraíble.
- QR `ticketId.ventana.mac`, HMAC-SHA256 y rotación de 15 segundos.
- Estados de boleto usado/vencido o firma inválida sin QR utilizable.
- Cierre de sesión con limpieza de boletos y clave AES local.
- PWA con recursos cacheados, fuentes locales, icono común, animaciones y movimiento reducido.
- Tema claro/oscuro automático, también para estilos cacheados; QR negro sobre blanco en ambos.

El service worker actual es **v25**. Cachea recursos de la interfaz e iconos de instalación,
no las respuestas autenticadas como si fueran archivos públicos. Las actualizaciones necesitan
que el navegador instale/active la nueva versión del worker.

## QR e ingreso

M4 deriva y entrega `skSession` al titular y al padrón privado de M6. La Wallet calcula la ventana
y el MAC; la clave nunca se codifica en el QR. `signatureECDSA` contiene el JWS completo de M4,
no solo una firma de 64 bytes del emisor de demostración.

M6 comprueba autenticidad, ventana ±1, evento autorizado y consumo único. Un boleto de otro evento
no se consume. Tras un acceso válido, M6 informa a M4 y la siguiente sincronización de la Wallet
muestra `USADO`. La Wallet no decide por sí sola si una persona puede pasar.

Una captura antigua pierde vigencia; una copia aún vigente puede competir por el primer uso.
La interfaz web no garantiza bloquear capturas del sistema operativo. La verificación local de
firma tampoco demuestra que el boleto no se haya usado en otra puerta.

## Almacenamiento, red y sesión

`walletDB` tiene `tickets` y `keys`. Solo identificador/estado y metadatos técnicos quedan en claro;
el contenido, incluida `skSession`, se cifra. El access token vive en memoria y el refresh de la
pestaña en `sessionStorage`. Borrar datos del sitio elimina el almacenamiento local: vuelve a
entrar y sincroniza con M4 para recuperar boletos. El almacenamiento del navegador no sustituye
la persistencia del emisor.

Fuera de `localhost` se necesita **HTTPS**. Publicar el gateway en la LAN y abrirlo por una IP
con HTTP no habilita por sí solo WebCrypto ni la autenticación remota. La apertura de recursos
cacheados/tema/iconos sin red está verificada; el ciclo completo de login, refresh, sincronización
y uso de boletos offline sigue pendiente de validación integral.

## Documentación y pruebas

- [Integración M5](docs/integracion.md), [API consumida](docs/api.md), [arquitectura](docs/architecture.md)
  y [almacenamiento](docs/storage.md).
- [Sistema completo](../../README.md), [integración general](../../docs/integracion-general.md)
  y [verificación](../../docs/verificacion-integracion.md).
- [Demo aislada de falsificación](docs/demo-falsificacion.md); no ejecutarla sobre datos de un cliente.

Las pruebas del módulo se ejecutan en Docker. Desde la raíz:

```powershell
docker run --rm -v "${PWD}/modulos/m5-wallet:/app" -v auditorio_wallet_test_modules:/app/node_modules `
  -w /app node:22-alpine sh -c "npm ci --ignore-scripts --no-audit --no-fund && npm test"
```

La evidencia registrada incluye 217 pruebas del módulo y recorridos reales de compra/Wallet/M6
con cámaras emuladas y QR en ambos temas. Los informes del sistema distinguen esos resultados
de las comprobaciones pendientes en dispositivos físicos.
