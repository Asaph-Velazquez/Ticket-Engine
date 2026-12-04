# Demo aislada de falsificación

Esta demostración didáctica usa el emisor local de M5 y firmas sobre datos visuales. El sistema
integrado usa el JWS de M4 y su PKI; para comprobarlo sigue los recorridos de
[verificación general](../../../docs/verificacion-integracion.md). No ejecutes esta demo sobre
boletos de un cliente ni sobre el origen de la Wallet integrada: comparten IndexedDB por origen.

## Preparar en Docker

Desde la raíz de Ticket-Engine, publica M5 en otro puerto sin el `env.js` del gateway:

```powershell
docker run --rm --name auditorio-wallet-demo -p 127.0.0.1:5500:80 `
  -v "${PWD}/modulos/m5-wallet:/usr/share/nginx/html:ro" nginx:1.27-alpine
```

Abre `http://localhost:5500/`. Sin `WALLET_ENV`, `config.js` habilita auth simulado y emisor local;
usa la cuenta didáctica definida en `auth-simulado.js`, distinta de M1. El puerto/origen separado
evita mezclar su almacenamiento con `/wallet/` en 8088. No necesita Node ni Python en el host.

## Comprobar la modificación

El emisor genera BOL-001/BOL-002 y BOL-003. Este último se firma con un asiento y después se
modifica conservando la firma original: la Wallet lo muestra inválido y no debe generar su QR.

Las funciones de consola de `src/js/demo-consola.js` permiten alterar/restaurar un boleto de prueba:

```javascript
await falsificar('BOL-002');
await restaurar('BOL-002');
```

La modificación de un campo firmado invalida la firma. Restaurar los datos originales permite
verificarla otra vez. Estas funciones no crean una firma M4 ni evitan consumo, tiempo o control
de evento de M6. Cerrar sesión limpia el almacén local y la siguiente sesión demo lo prepara de nuevo.

## Pruebas

Ejecuta en el contenedor Node descrito en el [README](../README.md) `npm run test:integracion`
o `npm test`. Los casos comprueban boleto alterado, ausencia de QR y restauración. La versión
actual del service worker es v25; las referencias a v4/v17 y merges del origen pertenecían a
etapas anteriores de la demo, no al estado integrado actual.
