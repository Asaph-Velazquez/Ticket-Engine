# M2 · Eventos, asientos y reservas

Componente de catálogo del sistema Auditorio. Este directorio procede de un monorepo que contiene
sus propias versiones de M1–M6; **el despliegue general usa únicamente `services/catalog` y
`common/` de este directorio**. Los demás módulos activos están descritos en el
[README principal](../../README.md) y la [guía de integración](../../docs/integracion-general.md).

## Ejecutar el componente integrado

Desde la raíz de Ticket-Engine: `.\run.ps1` o `./run.sh`. No se usan los scripts `dev-up.sh`,
`azure-up.sh` ni el Compose interno de este monorepo para arrancar la integración general.
Las herramientas Python/Node y las pruebas se ejecutan dentro de Docker.

- Cartelera pública: [localhost:8088](http://localhost:8088/).
- Administración: [localhost:8088/admin/eventos](http://localhost:8088/admin/eventos), rol M1 `admin`.
- API pública: `GET http://localhost:8088/api/eventos`.
- Servicio interno: `http://m2-catalog:8000`, sin puerto directo en el host.

## Funciones actuales

El administrador crea eventos en borrador, zonas con precio en centavos, color, filas y número
de asientos; M2 genera el mapa. Puede editar datos generales, publicar y cancelar eventos.
La cartelera muestra múltiples eventos publicados y cada compra conserva el ID elegido.
La cancelación retira el evento y libera reservas; no procesa automáticamente reembolsos.

M3 permite comprar de uno a seis asientos usando un bloqueo conjunto ligado al comprador.
El mapa distingue lugares libres, apartados y vendidos; los cambios llegan por WebSocket firmado.
Los precios y disponibilidad finales se confirman en el servidor, no en el navegador.

| Contrato | Consumidor |
|---|---|
| `/api/eventos`, `/api/eventos/{id}` | Landing, checkout y sincronización M6 |
| `/api/asientos/*` | Bloqueo autenticado con JWT M1 |
| `/ws/eventos/{id}` | Mapa en vivo con verificación HMAC |
| `/internal/lock-tokens/verify` | M3 verifica titular, importe y vigencia antes del pago |
| `/internal/asientos/vendido` | M3 confirma el asiento con el `ticket_id` emitido por M4 |
| `/internal/eventos/{id}/capacidad` | M6 consulta capacidad y vendidos |

Las operaciones internas exigen `X-Internal-Key` y no se publican en el gateway. Al bloquear,
M2 avisa a M4 por `POST /webhooks/reservations/confirmed` con timestamp y HMAC de reservas.
En una reserva múltiple se envía un detalle por asiento; M4 lo correlaciona con el pago de M3.
El TTL predeterminado del bloqueo es `LOCK_TTL_SECONDS=600`.

## Persistencia y configuración

M2 guarda `evento`, `zona` y `asiento` en `catalog` de PostgreSQL `boletera`, compartido con el
esquema `auth` de M1. En el Compose actual usa `m2_owner` porque crea sus tablas/trigger al arrancar.
Su Redis privado conserva bloqueos temporales y no tiene persistencia configurada. Consulta las
claves foráneas reales en el [diagrama relacional](../../docs/diagrama-relacional.md).

El JWT oficial es ES256 con issuer `https://auth.boletera.local` y audiencia `boletera-api`.
`TICKET_ENGINE_URL`, el secreto HMAC de reservas y la clave interna se inyectan por Compose y
los scripts de integración. `RECINTO` aporta el recinto común, que el modelo de evento no almacena.
`DEMO_SEED=1` prepara el evento local de demostración de 176 asientos.

M6 usa este catálogo para seleccionar el evento de puerta y su aforo. Un boleto de otro evento
es rechazado sin consumirlo; la selección del evento operativo se configura en el backend M6,
no desde el QR ni desde el móvil.

## Documentación y pruebas

- [Integración y verificación del sistema](../../docs/verificacion-integracion.md).
- [Diseño de M2](docs/MODULO-2.md), [contratos originales](docs/CONTRATOS.md) y
  [política criptográfica](docs/POLITICA-CRIPTOGRAFICA.md).
- [Matriz de requerimientos del monorepo original](docs/MATRIZ-RF.md).
- [Despliegue original Azure/Docker](docs/DESPLIEGUE.md), conservado como referencia del origen;
  no sustituye el Compose general de Ticket-Engine.

La evidencia registrada incluye 100 pruebas de M2 y el flujo general de reservas, mapa firmado,
pago y asientos vendidos. Las pruebas específicas están en `services/catalog/tests/`, incluida
`test_aviso_m4.py` para el aviso HMAC de integración.
