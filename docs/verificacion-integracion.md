# Verificación de la integración M1–M6

Referencia documental: **3 de diciembre de 2026**. Las suites se ejecutan dentro de Docker.
Los resultados siguientes son evidencias registradas de las tareas de integración; no representan
una nueva ejecución de todas las pruebas durante la actualización de documentación.

## Evidencia disponible

| Alcance | Último resultado registrado | Qué comprueba |
|---|---|---|
| Flujo general | Smoke 20/20 | M1, mapa firmado M2, compra individual/múltiple, M4, Wallet, puerta y retorno de ingreso |
| Tema automático | 29 recorridos del portal y 33 M6/Expo | Tema dinámico, contraste representativo ≥4.5:1, estado conservado, QR real en claro/oscuro |
| Cliente Expo | 12 pruebas; lint y tipos sin errores; exportaciones web/Android/iOS | Lógica cliente y paquetes; comprobación de UI con Expo web |
| Identidad de iconos | 3/3 Playwright | SVG común, PNG/ICO, CSP, Wallet sin conexión e iconos adaptativos Expo |
| Costo de selección | 23 recorridos existentes y 3 nuevos de precios | Suma/resta en centavos, móvil, precio de servidor, cancelación y conflicto con otro comprador |
| Privacidad M6 | 31/31 Playwright | HTTP y Socket.IO sin sesión bloqueados, logout tardío, revocación y cámara |
| Evento de la puerta | 12/12 pruebas aisladas y 17/17 navegador | Otro evento no consumido, evento ausente, caché y QR real de Wallet |
| Backend M4 | 70 aprobadas, 1 omitida | Emisión, JWT, contratos e integración M4 |
| M2 | 100/100 | Catálogo, bloqueo y aviso firmado a M4 |
| M5 | 217 pruebas | Cripto, JWS, PKI, almacenamiento e integración de sesión |
| M6 → M4 | 5/5 de ingresos y 9/9 PKI | Uso idempotente y confianza de la llave certificada |

Los conteos pertenecen a ejecuciones y alcances diferentes y se solapan; no deben sumarse como
si fueran una única suite actual. Los cambios posteriores se validan con los casos afectados.
Las referencias antiguas a dos errores de lint de Expo quedaron superadas por las comprobaciones
posteriores de lint/tipos y por la incorporación de `tsconfig` con `checkJs`.

Los informes/capturas se guardan en `artifacts/qa/`, excluido de Git: `portal-report.json`,
`m6-camera-report.json`, `theme-*.png`, `m6-*`, `admin-m1-*`, `checkout-selection-total-mobile.png`.
No se incluyen credenciales ni un boleto real de cliente como documentación pública.

Las guías [backend M4](backend-test-evidence.md), [frontend M4](frontend-test-evidence.md) y
[persistencia M4](release-verification.md) conservan evidencias históricas con su fecha original.

## Comprobaciones de esta actualización documental

- Configuración combinada Compose aceptada con `config --quiet`.
- Los 12 servicios permanentes se encontraron `running` y `healthy`; migradores y enrolamiento
  son tareas de una sola ejecución, no servicios que deban permanecer activos.
- Configuración de nginx del gateway aceptada por `nginx -t`.
- Rutas, variables, secretos y comandos contrastados con scripts, Compose y código activo.
- OpenAPI M4 actualizado con feed del titular, padrón M6 y PKI: YAML, referencias internas
  y presencia de las rutas nuevas validados dentro de Docker (18 rutas documentadas).
- 132 enlaces locales revisados en 25 documentos, incluidas sus anclas, sin errores.
  `git diff --check` aprobado.

No se ejecutan pagos ni se consume un boleto para comprobar una edición de documentación.

## Smoke del sistema

Después de arrancar con `run.ps1`:

```powershell
.\sistema.ps1 -Smoke
```

En Bash, el mismo script de prueba se ejecuta en Docker:

```bash
docker run --rm --network ticket-engine-integration \
  -v "$PWD/integracion/scripts:/e2e:ro" \
  -v "$PWD/.secrets/sistema/m1-admin-password:/secrets/m1-admin-password:ro" \
  node:22-alpine node /e2e/smoke.mjs
```

Requiere el proyecto Compose predeterminado y un administrador local. Crea cuentas/reservas,
pagos simulados y boletos y registra accesos. Úsalo en el entorno local de pruebas. Si cambiaste
el nombre de proyecto, adapta la red y los nombres de contenedores de los comandos siguientes.

## Navegador: portal y lector M6

Construye una vez la imagen de herramientas:

```powershell
docker compose --profile tools build browser-tests
```

Portal: comparte la red del gateway para usar un origen loopback seguro y alcanzar M1–M4.

```powershell
docker run --rm --network container:ticket-engine-gateway-1 `
  -v "${PWD}/docker/e2e/portal.config.js:/qa/portal.config.js:ro" `
  -v "${PWD}/docker/e2e/portal-tests:/qa/portal-tests:ro" `
  -v "${PWD}/artifacts/qa:/results" `
  -v "${PWD}/.secrets/sistema/m1-admin-password:/run/secrets/m1-admin-password:ro" `
  ticket-engine-browser-tests:dev npx playwright test --config portal.config.js
```

M6 web, sin los casos que requieren el servidor temporal Expo:

```powershell
docker run --rm --network container:ticket-engine-m6-validator-1 `
  -v "${PWD}/docker/e2e/m6-camera.config.js:/qa/m6-camera.config.js:ro" `
  -v "${PWD}/docker/e2e/m6-tests:/qa/m6-tests:ro" `
  -v "${PWD}/artifacts/qa:/results" `
  -v "${PWD}/.secrets/sistema/m1-admin-password:/run/secrets/m1-admin-password:ro" `
  ticket-engine-browser-tests:dev npx playwright test --config m6-camera.config.js wallet-camera
```

Para Expo web, exporta primero con el contenedor indicado abajo y levanta la previsualización:

```powershell
docker run -d --name auditorio-expo-preview --network container:ticket-engine-m6-validator-1 `
  -v "${PWD}/modulos/m6/mobile-validator:/app:ro" -w /app node:22-alpine node tools/serve-preview.mjs
```

El servidor temporal escucha el puerto 4100 en ese espacio de red. Repite el comando de Playwright
M6 quitando el filtro `wallet-camera` para incluir `expo-operator.spec.js`. Al terminar:

```powershell
docker rm -f auditorio-expo-preview
```

Estas pruebas también crean compras y eventos de prueba. Ejecuta las suites con login en serie:
M1 limita intentos y puede responder 429; respeta `Retry-After` antes de repetir.

## Pruebas y paquetes por módulo

M4 dispone de herramientas Compose con base y llaves de prueba separadas:

```powershell
docker compose --profile tools run --build --rm tests
docker compose --profile tools run --build --rm frontend-tests
docker compose --profile tools run --no-deps --rm browser-tests
```

El último comando es la suite de la consola M4; las suites del portal/M6 usan los montajes y la
red indicados antes. El perfil `tools` no se inicia como parte del arranque normal.

Cliente Expo, desde la raíz:

```powershell
docker run --rm -v "${PWD}/modulos/m6/mobile-validator:/app" `
  -v ticket_engine_m6_expo_modules:/app/node_modules `
  -v ticket_engine_m6_npm_cache:/root/.npm -w /app node:22-alpine `
  sh -c "npm ci --ignore-scripts --no-audit --no-fund && npm run lint && npm run typecheck && npm test && npx expo export --platform all --output-dir /app/dist"
```

Exportar el paquete no instala una app ni sustituye una prueba en teléfono. La
[guía Expo](../modulos/m6/mobile-validator/README.md) explica Metro, LAN, cámaras y Expo Go.
Los tests de M2, M5 y backend M6 conservan sus propias configuraciones; ejecútalos en contenedores
con las dependencias de cada módulo, sin instalar herramientas en el host.

## Pendientes y alcance real

- **Dispositivo físico:** Expo Go con SDK compatible, permisos, lentes/linterna, red y tema del
  teléfono siguen pendientes de una comprobación manual. Las cámaras de navegador se probaron
  con dispositivos emulados y píxeles QR reales.
- **Wallet sin conexión:** se verificaron recursos cacheados, temas e iconos sin red. El login,
  refresh, sincronización y ciclo completo de boletos offline no están verificados de extremo a
  extremo. Verificar una firma local no confirma que un boleto siga sin utilizar.
- **Pagos externos:** el recorrido comprobado usa pasarela simulada. Stripe exige configurar sus
  claves/webhooks y validar el flujo en su entorno; no hay evidencia de un cobro real.
- **Escáner certificado en Expo:** la app no implementa enrolamiento/prueba de posesión del panel
  web; no utilizarla como compatible con `M6_REQUIRE_DEVICE=true`.
- **Múltiples despliegues M6:** el consumo es atómico en una misma base; la sincronización periódica
  con M4 no garantiza por sí sola exclusión instantánea entre bases independientes.

## Hallazgos conservados de la integración

Estos puntos requieren seguimiento antes de pasar de demo local a operación externa:

- M3 tiene instrumentación de `crypto_tunnel.log` que registra datos del túnel. Revisar y retirar
  los registros sensibles antes de manejar datos reales; la actualización documental no modifica
  ese comportamiento.
- Si una reserva vence entre el cobro y la confirmación de asiento vendido, M2 puede rechazar la
  venta. Revisar compensaciones/reembolso y la carrera entre bloqueo, pago y emisión.
- La CRL de M1 se cachea hasta una nueva revocación; su renovación y `nextUpdate` necesitan revisión
  para operación prolongada. La integración usa su tolerancia configurada; no confundirla con
  una publicación periódica de CRL garantizada.
- En el origen importado de M6 se detectaron material de demostración en `ledger_store.json` y
  dependencias versionadas. El almacén activo local ya no se versiona; revisar el historial del
  repositorio de origen y rotar cualquier llave que haya quedado expuesta.

Las pruebas de revocación de `integracion/scripts/revocacion.mjs` cambian el certificado confiable
de M4 y requieren reenrolarlo después. No forman parte de una comprobación de salud rutinaria.
Consulta [PKI y configuración](integracion-general.md) para la relación entre M1, M4, M5 y M6.
