# Documentación del sistema Auditorio

Estado de referencia: **3 de diciembre de 2026**, integración local Docker de M1–M6.
El [README principal](../README.md) es el punto de entrada para arrancar y conocer los accesos.

## Sistema completo

| Documento | Contenido |
|---|---|
| [Integración general](integracion-general.md) | Arquitectura, recorridos, APIs entre módulos, configuración, redes y operación |
| [Diagrama relacional](diagrama-relacional.md) | Almacenes activos, claves foráneas físicas y relaciones por API |
| [Verificación de integración](verificacion-integracion.md) | Comandos de prueba, evidencias registradas, comprobación documental y pendientes |

## Guías por módulo

| Módulo | Guía |
|---|---|
| M1 · Identidad y PKI | [README M1](../modulos/m1-auth/README.md) |
| M2 · Eventos y reservas | [README M2](../modulos/m2-reservas/README.md) |
| M3 · Boletera y pagos | [README M3](../modulos/m3-pagos/Modulo3/README.md) |
| M4 · Emisión | [Contrato backend](backend-contract.md), [OpenAPI](openapi.yaml), [criptografía](crypto-specification.md) |
| M5 · Wallet | [README M5](../modulos/m5-wallet/README.md), [integración](../modulos/m5-wallet/docs/integracion.md), [API consumida](../modulos/m5-wallet/docs/api.md) |
| M6 · Puertas | [README M6](../modulos/m6/README.md), [Expo y cámaras](../modulos/m6/mobile-validator/README.md), [OpenAPI](../modulos/m6/backend/openapi.yaml) |

## Documentos especializados de M4

[Arquitectura](architecture.md), [Docker](container-development.md) y
[consola React](frontend-guide.md) explican el emisor por separado. Su configuración base y su
token administrativo no sustituyen el despliegue general ni las cuentas de M1.

Las evidencias [backend](backend-test-evidence.md), [frontend](frontend-test-evidence.md) y
[persistencia](release-verification.md) conservan las condiciones y resultados de sus ejecuciones
originales. No son un conteo actualizado de todas las suites de M1–M6; para la integración actual
consulta [verificación de integración](verificacion-integracion.md).
