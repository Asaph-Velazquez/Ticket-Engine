# Almacenamiento local (storage.js)

Guarda los boletos en IndexedDB (con Dexie) cifrados con AES-GCM.

## Uso
Requiere `<script type="module">` y abrir la página con un servidor local.

```js
import { saveTickets, listTickets, getTicket, updateTicketStatus, deleteTicket } from "./storage.js";

await saveTickets(boletos, { syncedAt: Date.now() }); // boletos recibidos del Módulo 4
const lista = await listTickets();                    // [{ ticketId, status, ... }] sin descifrar
const boleto = await getTicket("BOL-001");            // boleto completo o null
await updateTicketStatus("BOL-001", "USADO");
await deleteTicket("BOL-001");
```

## Funciones
| Función | Regresa |
|---|---|
| `saveTicket(boleto)` | `{ ticketId, status }` |
| `saveTickets(boletos)` | cantidad guardada (todos o ninguno) |
| `getTicket(id)` | boleto descifrado o `null` |
| `listTickets({ status, decrypt })` | lista de boletos |
| `updateTicketStatus(id, status)` | `true` / `false` |
| `deleteTicket(id)` | `true` / `false` |
| `openStorage()` | `true` si IndexedDB está disponible; también pide almacenamiento persistente |
| `requestPersistence()` | `true` si el navegador no borrará los datos; `false` si no lo concede |
| `clearWallet()` | cantidad de boletos borrados (cerrar sesión) |
| `saveIssuerKey(jwk)` | `true`; solo acepta clave pública ECDSA P-256 |
| `getIssuerKey()` | JWK del emisor o `null` |

El boleto solo necesita `ticketId`. Si no trae `status`, se guarda como `ACTIVO`.
Estados locales: `ACTIVO`, `USADO`, `CANCELADO`, `PENDIENTE_SINCRO` y `VENCIDO`.
El feed actual de M4 devuelve `ACTIVO`, `USADO` o `VENCIDO`.

## Qué se guarda
- Tabla `tickets`: `ticketId` y `status` en claro; el resto del boleto cifrado (`iv`, `ciphertext`).
- Tabla `keys`: la clave AES, no extraíble, y la clave pública del emisor (`issuer-public-key`).

## Errores
Las funciones lanzan `StorageError` con un `code`:

| Código | Causa |
|---|---|
| `INVALID_INPUT` | Boleto sin `ticketId`, `status` inválido o clave del emisor que no es pública P-256 |
| `DB_UNAVAILABLE` | El navegador no permite usar IndexedDB |
| `QUOTA_EXCEEDED` | Sin espacio |
| `DECRYPT_FAILED` | Datos alterados o clave incorrecta |
| `CORRUPTED` | Registro o clave guardada dañados |
| `OPERATION_FAILED` | Otro error |

## Notas
- Si se borran los datos del sitio, se pierden los boletos y hay que volver a descargarlos.
- `clearWallet()` borra boletos y clave AES, pero conserva la clave del emisor.
- El navegador puede negar el almacenamiento persistente; la wallet sigue funcionando.
- El `status` local no sustituye la validación del Módulo 6.
- `api-m4.js` ya guarda los boletos con `saveTickets`; `sessionStorage` se usa para la sesión
  de la pestaña, no como almacén de boletos. Ver [integración actual](integracion.md).

## Pruebas
Ejecuta `npm run test:storage` dentro del contenedor Node indicado en el
[README](../README.md). Pruebas especializadas en [tests/storage/README.md](../tests/storage/README.md).
