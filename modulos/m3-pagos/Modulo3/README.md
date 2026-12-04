# M3 · Boletera y pagos

Aplicación Laravel que conecta la compra con M1, M2, M4 y la Wallet M5. La entrada del cliente
es la cartelera del sistema Auditorio, no una compra sin evento. Consulta el
[README principal](../../../README.md) y la [integración completa](../../../docs/integracion-general.md).

## Arranque y acceso

Desde la raíz de Ticket-Engine ejecuta `.\run.ps1` o `./run.sh`. Compose construye PHP y sus
dependencias en Docker, migra la base y publica M3 a través del gateway. No hace falta instalar
PHP, Composer o Node en el host.

Abre [localhost:8088](http://localhost:8088/) y selecciona un evento publicado. Su ruta será
`/checkout?event=UUID`. Sin evento se vuelve a la cartelera; un ID inválido o no disponible
responde 404. M3 escucha internamente en `http://m3-pagos:8000`, sin puerto host independiente.

Para comprar, usa una cuenta `buyer` de M1, por ejemplo `comprador.demo@example.com`; el script
principal genera su contraseña local en `.secrets/sistema/demo-comprador-password`. Las cuentas
de administrador y puerta tienen otros recorridos.

## Compra y mapa de asientos

1. M3 obtiene de M2 el evento, zonas, precios y asientos. El mapa agrupa filas, admite teclado y
   mantiene el desplazamiento dentro del mapa en móvil.
2. Se eligen de uno a seis asientos. El desglose y total se actualizan en centavos desde el primer
   clic, incluso antes del login. Un precio desconocido muestra «Por confirmar» y bloquea continuar.
3. Tras entrar en M1, M3 solicita a M2 un bloqueo conjunto autenticado. El `lock_token` queda del
   lado del servidor; el precio confirmado por M2 determina el cobro.
4. El cliente abre una sesión ECDH P-256 + HKDF + AES-GCM y envía los metadatos cifrados. La pasarela
   simulada confirma el pago local o Stripe atiende el flujo cuando está configurado.
5. M3 avisa el pago a M4 con HMAC; M2 avisa por separado la reserva. M4 emite un JWS por asiento,
   y M3 marca los asientos vendidos en M2 con sus identificadores de boleto.
6. El cliente abre su Wallet e inicia sesión con la misma cuenta para descargar los boletos.

El WebSocket de M2 actualiza el mapa con HMAC verificado mediante WebCrypto. Si un asiento elegido
se ocupa por otra compra, se elimina y recalcula el total. Cambiar el precio en el DOM no altera
el importe validado por el backend. Cancelar la reserva limpia selección y costo.

La interfaz comparte Space Grotesk, DM Sans, acento lima, iconos y animaciones locales. Sigue
el tema claro/oscuro del navegador sin perder selección ni formulario y respeta movimiento reducido.

## Rutas principales

| Ruta | Uso |
|---|---|
| `GET /checkout?event=UUID` | Boletera del evento publicado |
| `POST /api/pagos/asientos/reservar` | Apartar con identidad M1 y precio de M2 |
| `POST /api/pagos/asientos/expirar` | Liberar la reserva del dueño autenticado |
| `POST /api/pagos/sesion` | Abrir el túnel cifrado |
| `POST /api/pagos/intentos` | Crear el intento de pago |
| `POST /api/pagos/simulado/confirmar` | Confirmar pago simulado del dueño de la orden |
| `POST /api/pagos/webhook` | Recibir webhook Stripe verificado |

Los contratos de salida a M4 están en [backend-contract.md](../../../docs/backend-contract.md).
Los pagos y reservas usan secretos HMAC distintos y timestamps; el JWT del comprador no los sustituye.

## Configuración y datos

| Variable | Predeterminado en Compose general |
|---|---|
| `M3_PAYMENT_GATEWAY` | `simulado` |
| `M3_MOCK_M1`, `M3_MOCK_M2`, `M3_MOCK_M4` | `false` |
| `STRIPE_KEY`, `STRIPE_SECRET`, `STRIPE_WEBHOOK_SECRET` | Configurar en privado si se usa Stripe |

`M3_MOCK_M2=true` está disponible para demostración aislada y no equivale a verificar el catálogo
real. Las URLs y secretos de M1/M2/M4 se inyectan desde Compose y los scripts de integración.
El webhook local de Stripe es `http://localhost:8088/api/pagos/webhook`; el proveedor necesita
alcanzarlo mediante el mecanismo de reenvío configurado para su entorno de prueba.

SQLite se guarda en `/app/database/data/modulo3.sqlite`, volumen `m3_data`. Las tablas de negocio
son `m3_orden_pago`, `m3_transaccion_pago` y `m3_evento_webhook`; una orden puede agrupar varios
asientos. No utiliza el esquema `payments` preparado en PostgreSQL de M1. Ver
[diagrama relacional](../../../docs/diagrama-relacional.md).

## Verificación y seguimiento

El smoke comprueba pagos simulados individuales y múltiples hasta Wallet y puerta. Playwright
cubre mapa, total, precios en centavos, conflicto, permisos, tema, móvil y navegación. Los
comandos y resultados registrados están en [verificación de integración](../../../docs/verificacion-integracion.md).

Quedan por comprobar los pagos externos configurados y la compensación cuando una reserva vence
entre cobro y venta. El canal `crypto_tunnel.log` tiene instrumentación de demostración sensible:
revisarla antes de procesar datos reales. El estado documentado no acredita un despliegue productivo.
