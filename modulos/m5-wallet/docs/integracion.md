# Integración actual de M5 con Auditorio

Referencia: 3 de diciembre de 2026. El código importado desde `wallet-qr-STC` se adaptó a la rama
`integracion-general` de Ticket-Engine. Los merges históricos del repositorio de origen no son
instrucciones para arrancar el sistema actual.

## Configuración del gateway

La Wallet se sirve en `/wallet/`. Antes de los módulos ES carga `/wallet/env.js`, montado desde
`integracion/gateway/env.js`, que configura `window.WALLET_ENV`:

| Campo | Valor integrado |
|---|---|
| `authBaseUrl` | Origen del gateway |
| `authSimulado` | `false` |
| `m4BaseUrl` | Origen del gateway + `/m4` |
| `seedDemo` | `false` |
| `pkiRootSha256` | Huella pública de la raíz M1 confiable |

El archivo no contiene contraseñas ni tokens de servicio. La huella de M1 es un ancla pública,
pero debe corresponder a la raíz del entorno: **el archivo actual contiene una huella fija y los
scripts no la regeneran automáticamente**. Si se crea una PKI nueva, compara la raíz del
volumen `m4_pki` con el acta/configuración confiable y actualiza `pkiRootSha256`. No deshabilites
la validación para ocultar un desacuerdo de raíz.

Sin esta configuración se habilita el modo de prueba de `config.js`: auth simulado y emisor
local. Eso no acredita integración con servicios reales. `demo-api.html` también comparte la
base `walletDB`; usa perfiles/datos de prueba para no mezclar su contenido con una compra.

## Flujo y archivos

1. `auth.js` inicia sesión en M1, guarda el access token en memoria y el refresh en
   `sessionStorage`, renueva por rotación y consulta el perfil.
2. `app.js` entra a la Wallet; `api-m4.js` descarga los boletos del titular mediante
   `GET /m4/api/wallet/me/tickets`. El servidor obtiene la identidad del JWT verificado.
3. `pki-m4.js` descarga cadena/CRL de M4 y verifica el certificado contra la raíz fijada.
   `cripto.js`/`wallet.js` verifican JWS y campos antes de mostrar un QR.
4. `storage.js` persiste los boletos cifrados con AES-GCM y la llave pública del emisor.
   La sincronización elimina boletos que ya no pertenecen a la cuenta.
5. `qr-dinamico.js` genera HMAC de la ventana de 15 s usando `skSession`; M6 valida el texto
   leído, su evento y uso único. El contenido del QR no incluye la clave.
6. Logout detiene el QR, revoca la sesión y limpia boletos/clave AES. La expiración o pérdida
   de red no debe confundirse con un borrado voluntario de datos locales.

M4 devuelve `USADO` después de recibir el ingreso M6; la Wallet deja de ofrecer el QR al
sincronizar ese estado. No existe un WebSocket M6 → Wallet que autorice entradas desde la UI.

## Interfaz, PWA y alcance sin conexión

La interfaz comparte tipografía Space Grotesk/DM Sans, acento lima, icono `a↗` y transiciones con
la cartelera. Sigue el tema del navegador sin reiniciar el QR ni perder el boleto abierto.
El QR siempre mantiene fondo blanco. Se respeta movimiento reducido.

El worker v25 cachea shell, estilos de ambos temas, fuentes, librerías e iconos. Los recursos
funcionan sin CDN. Las respuestas con `Authorization` no se almacenan en la caché pública.
Se comprobaron recursos visuales, tema e iconos sin red; login/refresh y sincronización offline
no tienen una validación de extremo a extremo. M6 necesita alcanzar su backend para confirmar
un ingreso. HTTPS es obligatorio para Wallet fuera de loopback.

## Contratos y evidencia

La [API consumida](api.md) describe las rutas actuales; [arquitectura](architecture.md) y
[storage](storage.md) explican el cliente. El [README](../README.md) contiene el arranque y las
pruebas Docker. La evidencia combinada está en
[verificación de integración](../../../docs/verificacion-integracion.md): M1 y M4 reales,
QR real M5 → M6, anti-reingreso, PKI, tema y caché. Las pruebas físicas móviles siguen pendientes.
