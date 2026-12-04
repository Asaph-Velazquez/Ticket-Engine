# Verificación de la Wallet

Estado de referencia: 3 de diciembre de 2026. Las pruebas de M5 y su integración ya están
implementadas; el plan no está pendiente de comenzar.

| Área | Casos cubiertos | Ubicación |
|---|---|---|
| Criptografía | AES-GCM, HMAC, firmas válidas/alteradas y JWS M4 | `tests/cripto/` |
| Persistencia | Cifrado, recuperación, corrupción, cuota y limpieza | `tests/storage/` |
| Wallet y sesión | Entrada/salida, visualización, estados, QR y renovación | `tests/integracion/` |
| PKI | Cadena, ancla, CRL y confianza de la llave de M4 | `tests/pki/` |
| Sistema | Compra M3/M2 → M4 → M5 → cámara M6; usado, evento incorrecto y temas | `docker/e2e/` en la raíz |

La evidencia registrada de M5 contiene 217 pruebas aprobadas. Los recorridos de sistema comprueban
QR reales en ambos temas, uso único y recursos visuales cacheados. Los conteos corresponden a
sus ejecuciones, no a una repetición automática al editar documentación.

El [README M5](../README.md) contiene el comando Docker para `npm test`. Para pruebas del portal,
lector y Expo consulta [verificación de integración](../../../docs/verificacion-integracion.md).
Los resultados/capturas de navegador se escriben en `artifacts/qa/`, fuera de Git.

## Pendientes delimitados

- Dispositivos físicos y navegadores móviles reales para el recorrido completo.
- Login, refresh, sincronización y recuperación de boletos sin conexión de extremo a extremo.
- Ciclo de pago externo configurado, separado de la pasarela simulada local.

El estado de uso local no acredita que otra puerta no haya consumido el boleto. La apertura sin
red de estilos/iconos y la verificación de firma no equivalen a autorización offline.
