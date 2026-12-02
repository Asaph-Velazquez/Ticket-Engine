# Integración de ramas en `integracion`

Fecha: 2 de diciembre de 2026. Todo el trabajo se hizo en la rama `integracion`; las demás ramas no se modificaron.

## 1. Ramas integradas

`integracion` partía de `045ba24` ("Repositorio propuesto"), el commit base de todas las ramas. Se integraron con dos merges `--no-ff`:

1. `origin/demo-falsificacion`, que ya contenía `cripto`, `back`, `main`, `apiRest`, `integrar-front` y `front` hasta `2f38eb0`, con sus conflictos resueltos por el equipo.
2. `origin/front`, con los 3 commits que aún no estaban en ninguna otra rama (`5bf9e8e`, `6f4deca` y `039f013`).

| Rama | Funcionalidad | Archivos que aporta |
|---|---|---|
| `cripto` | ECDSA P-256, AES-GCM, HMAC-SHA256 y QR `ticketId.ventana.mac` | `src/js/cripto.js`, `tests/cripto/test.mjs` |
| `back` | IndexedDB con Dexie: boletos cifrados, clave AES local, almacenamiento persistente, `clearWallet` y clave pública del emisor | `src/js/storage.js`, `src/js/vendor/dexie.*`, `docs/storage.md`, `tests/storage/*`, `package.json`, `package-lock.json` |
| `main` | Merge de PR #1 (back) y eliminación de `src/docs/` (duplicado de `docs/`) | — |
| `apiRest` | Contrato OpenAPI del Módulo 4 y endpoints de auth M1, mock de recepción de boletos, página de demostración | `docs/api.md`, `src/js/api-mock.js` y su página, que quedó como `demo-api.html` |
| `integrar-front` | Pantallas conectadas a storage, cripto y QR dinámico; emisor de prueba | `src/js/app.js`, `src/js/wallet.js`, `src/js/emisor-prueba.js`, `tests/integracion/test.mjs` |
| `front` (hasta `2f38eb0`) | Interfaz, PWA (manifest, service worker) y QRCode.js local | `index.html`, `src/css/styles.css`, `manifest.json`, `sw.js`, `src/img/icon.svg`, `src/js/vendor/qrcode*` |
| `front` (3 commits nuevos) | Rediseño estilo iOS (Manrope, iconos Lucide), barra del QR fluida, login con el Módulo 1 en modo simulado | `src/js/auth.js`, `src/js/auth-simulado.js`, `src/js/login.js`, `src/js/config.js`, `src/fonts/manrope.woff2` |
| `demo-falsificacion` | Caché offline de todos los módulos, boleto alterado BOL-003 y `falsificar()/restaurar()` en la consola | `src/js/demo-consola.js`, `docs/demo-falsificacion.md` |

Verificación: `git merge-base --is-ancestor origin/<rama> integracion` es verdadero para las 7 ramas, y ningún archivo de alguna rama falta en `integracion`.

## 2. Cambios realizados

### Archivos nuevos (de esta integración)
- `tests/integracion/sesion.mjs`: pruebas de la sesión (Módulo 1 simulado) junto con la wallet.
- `docs/integracion.md`: este documento.

### Conflictos (merge de `front`) y cómo se resolvieron
| Archivo | Conflicto | Resolución |
|---|---|---|
| `index.html` | front: rediseño, formulario de login real y boletos fijos en el HTML. demo: boletos dinámicos desde IndexedDB y estados de verificación | Diseño de front (login, barra de sesión, boleto con talón, iconos) con la `<template id="ticket-template">` y los ids que usa `app.js`. Se quitó el script clásico `qr-dinamico.js`, que ahora es un módulo importado por `app.js` |
| `src/css/styles.css` | Tema iOS de front contra estilos de estado de demo | Tema de front, más los estilos de demo (`[hidden]`, `.status-msg`, `.badge-pending`, `.badge-error`, boleto dañado) adaptados a las variables del tema. El boleto dañado se marca en la franja superior, porque el diseño nuevo no tiene borde izquierdo. Se omitió el `.btn-primary:disabled` de demo porque front ya define uno |
| `src/js/qr-dinamico.js` | front: animación por `requestAnimationFrame` con payload fijo. demo: módulo ES con HMAC-SHA256 real | Módulo de demo (HMAC, `initQR/stopQR/timeLeft/importQRKey` sin cambios de API) con la animación por cuadro de front (`scaleX` y texto del contador solo cuando cambia) |
| `sw.js` | Listas `APP_SHELL` distintas y `CACHE_VERSION` v4 / v16 | Unión de ambas listas (incluye `demo-consola.js` y los módulos de auth), `CACHE_VERSION = 'v17'`, y se conserva el filtro de peticiones con `Authorization` de front |

### Adaptaciones para que los módulos funcionen juntos
- **`src/js/login.js`**: usaba una función global `switchView()` de `qr-dinamico.js` que ya no existe. Ahora importa `enterWallet()`, `exitWallet()` y `showLogin()` de `app.js`.
- **`src/js/app.js`**: se quitó el listener de `#btn-login`, que el formulario reemplazó. Exporta `enterWallet()` (vuelve a ejecutar `initWallet()` y muestra "Mis boletos"), `exitWallet()` (detiene el QR y borra la wallet) y `showLogin()`.
- **`src/js/wallet.js`**: nueva función `closeWallet()`, que llama a `clearWallet()` de `storage.js` y, con el emisor de prueba, borra también su clave pública. Sin esto, después de cerrar sesión `initWallet()` no podía volver a guardar boletos y la wallet quedaba vacía. Con el Módulo 4 se usa `closeWallet({ demoIssuer: false })`.
- **Cerrar sesión** borra boletos y clave AES local (la intención documentada de `clearWallet`, que nadie llamaba). Si la sesión solo expira, la wallet se conserva para poder usarla sin conexión.
- **`package.json`**: `test:integracion` ejecuta también `sesion.mjs`.
- **`README.md`**: sección "Ejecución local" al día (qrcode.js local, usuario de prueba, cierre de sesión, versión de Node).

## 3. Pruebas

| Prueba | Comando | Resultado |
|---|---|---|
| Criptografía | `npm run test:cripto` | 28/28 |
| Storage (fake-indexeddb) | `npm run test:storage` | 76/76 |
| Integración wallet | `node tests/integracion/test.mjs` | 45/45 |
| Integración sesión + wallet (nueva) | `node tests/integracion/sesion.mjs` | 23/23 |
| Suite completa | `npm test` | código de salida 0 |
| Sintaxis de todos los módulos | `node --check src/js/*.js sw.js` | sin errores |
| Storage en navegador (IndexedDB real, Chromium) | `tests/storage/navegador.html`, "Ejecutar prueba completa" | 20/20 |

Pruebas manuales en el navegador (Chromium, `python -m http.server 5500`), sin errores en la consola:
- Login simulado, "Mis boletos" con los boletos descifrados y "Hola, Usuario de prueba".
- BOL-001: firma ECDSA verificada, QR con HMAC (`BOL-001.<ventana>.<mac>`) que cambia de ventana cada 15 s y barra continua.
- BOL-003 (alterado): "Firma ECDSA no válida", sin QR.
- `falsificar('BOL-002')` lo vuelve inválido y `restaurar('BOL-002')` lo devuelve a su estado original.
- Al recargar, la sesión se restaura con el refresh_token.
- Cerrar sesión deja IndexedDB sin boletos ni claves. Al volver a entrar, se generan 3 boletos nuevos y verifican.

Errores encontrados y corregidos durante la integración: la referencia a `switchView()` global en `login.js`, el listener de `#btn-login` inexistente y la wallet vacía tras cerrar sesión (los tres descritos arriba).

### Pendientes y limitaciones
- **No probado**: el Módulo 1 real (solo el simulado), el Módulo 4 real (solo `emisor-prueba.js` y `api-mock.js`), la validación del QR en el Módulo 6, navegadores distintos de Chromium y dispositivos móviles reales.
- **`demo-api.html` comparte la base `walletDB`** con la wallet (viene así de `apiRest`). Su botón "Sincronizar" guarda un BOL-001 con firma simulada, que la wallet marca como INVÁLIDO. Para recuperarlo basta con cerrar sesión y volver a entrar.
- Con el Módulo 1 real y sin conexión, la sesión no puede renovarse al abrir la app y no se entra a la wallet (comportamiento de `front`).
- `.github/workflows/ci.yml` sigue siendo un marcador "Pendiente de configuración", como en todas las ramas.
- El service worker solo se registra en `https` o `localhost`.

## 4. Cómo ejecutar el proyecto

### Requisitos previos
- Python 3 (u otro servidor estático) para servir la app.
- Node.js 20 o superior y npm, solo para las pruebas (se probó con Node.js 26.14.0).
- Un navegador moderno (Chrome, Edge o Firefox).

### Instalación
```bash
git clone https://github.com/chocoroldemilky/wallet-qr-STC.git
cd wallet-qr-STC
git switch integracion
npm install --ignore-scripts   # solo para las pruebas: dexie y fake-indexeddb
```

### Variables de entorno
No hay archivo `.env`. La configuración del Módulo 1 está en `src/js/config.js`:
- `AUTH_SIMULADO = true` (por defecto): login simulado con `demo@wallet.local` / `demo1234`.
- Para el servidor real: `AUTH_BASE_URL = 'https://…'` y `AUTH_SIMULADO = false`.

### Backend y frontend
El proyecto es solo frontend: no hay backend propio. Los Módulos 1 y 4 se simulan en el navegador. Para iniciar la app:
```bash
python -m http.server 5500
```
Abrir `http://127.0.0.1:5500/` (también `http://localhost:5500/`). No abrir `index.html` con doble clic, porque los módulos ES no funcionan con `file://`.

Otras páginas:
- `http://127.0.0.1:5500/demo-api.html`: demostración de recepción de boletos del Módulo 4 (`apiRest`).
- `http://127.0.0.1:5500/tests/storage/navegador.html`: prueba de storage con IndexedDB real.

### Pruebas
```bash
npm test                    # todas
npm run test:cripto
npm run test:storage
npm run test:integracion    # wallet + sesión
```

## 5. Estado de Git

Commits en `integracion` sobre `045ba24`:
1. `merge: integrar origin/demo-falsificacion en integracion`
2. `merge: integrar origin/front (rediseño y login del Módulo 1) en integracion`
3. `feat(integracion): borrar la wallet al cerrar sesión y volver a llenarla al entrar`
4. `docs(integracion): documentar la integración de ramas y actualizar la ejecución local`

Las ramas `main`, `apiRest`, `back`, `cripto`, `demo-falsificacion`, `front` e `integrar-front` no se modificaron. No se hizo push.
