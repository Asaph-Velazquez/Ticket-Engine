# Arquitectura actual de la Wallet

M5 es una PWA servida por el gateway del sistema Auditorio. La identidad viene de M1, los boletos
y el estado de ingreso de M4, y la autorización física la decide M6. No tiene base SQL ni backend
propio. Estado de referencia: 3 de diciembre de 2026.

```mermaid
flowchart LR
    UI[Interfaz M5] --> AUTH[auth.js: sesión M1]
    UI --> APP[app.js y wallet.js]
    APP --> API[api-m4.js]
    API -->|JWT del titular| M4[M4: boletos]
    APP --> PKI[pki-m4.js y cripto.js]
    PKI -->|cadena y CRL| M4
    APP --> ST[storage.js: AES-GCM]
    ST --- DB[(IndexedDB walletDB)]
    APP --> QR[qr-dinamico.js: HMAC 15 s]
    QR -->|pantalla del cliente| M6[Lector M6]
    SW[Service worker: recursos] --- UI
```

| Componente | Responsabilidad |
|---|---|
| `config.js`, `env.js` del gateway | Configuración integrada o modo de demostración explícito |
| `auth.js`, `login.js` | Access token en memoria, refresh por pestaña, perfil y logout |
| `api-m4.js` | Descargar/reconciliar boletos del usuario autenticado |
| `wallet.js`, `cripto.js`, `pki-m4.js` | Verificar JWS, datos y confianza en el emisor |
| `storage.js` | Cifrar boleto/clave QR, gestionar IndexedDB y limpiar al salir |
| `qr-dinamico.js` | Importar clave QR, rotar HMAC, contador y detener el QR |
| `sw.js`, `manifest.json` | Caché de recursos e instalación PWA |

M4 es la fuente de boletos y estado usado/vencido. El estado local es informativo; no autoriza
entrada ni actualiza por sí solo la base de M6. La clave AES local no extraíble protege los
registros en reposo, pero código que ejecute en el mismo origen conserva acceso a las APIs del
cliente: no equivale a protección contra un origen comprometido.

La interfaz usa recursos locales y responde a tema y movimiento reducido. El worker v25 cachea
los estilos claro/oscuro y los iconos. La caché de recursos y la verificación criptográfica local
no garantizan disponibilidad offline de login, refresh, sincronización o control de uso.

Consulta [integración](integracion.md), [API](api.md), [almacenamiento](storage.md) y
[pruebas del sistema](../../../docs/verificacion-integracion.md).
