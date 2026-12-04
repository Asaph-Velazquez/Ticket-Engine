# Auditorio · Lector de acceso

App Expo SDK 58 para personal de puerta, con la identidad visual del sistema, fuentes
Space Grotesk y DM Sans incluidas localmente y una sola pantalla dedicada a atender clientes.
La Wallet y los simuladores de boletos permanecen en sus módulos; no se mezclan con este recorrido.

Es un cliente independiente del backend M6, no otra instancia del sistema completo. Arranca primero
M1–M6 desde el [README general](../../../README.md). El [README M6](../README.md) explica sesión,
evento y resultados; [verificación](../../../docs/verificacion-integracion.md) reúne comandos y evidencia.
La cuenta local preparada por los scripts es `puerta.demo@example.com` (`staff`), con contraseña en
`.secrets/sistema/demo-puerta-password`; usa los valores de tu entorno, sin precargarlos en la app.

1. Conecta con el backend de M6 y entra con tu cuenta `staff` o `admin` de M1 y la puerta asignada.
2. Comprueba el **evento autorizado**. Sin evento publicado o sin conexión no se activa la cámara.
3. Pulsa **Activar cámara**, permite su uso y encuadra el QR que el cliente abre en su Wallet.
4. Solo **Adelante** autoriza el paso. Los rechazos tienen texto y color propios.
5. Pulsa **Escanear siguiente**. Se evita repetir una autorización de la caché al reiniciar la cámara.

La cámara usa la trasera por defecto, permite elegir otra cámara y activar la linterna. Se apaga al salir,
cerrar sesión, configurar la conexión o enviar la app a segundo plano. Si una petición queda
interrumpida, se muestra **Lectura sin confirmar**; no hay reintentos automáticos de ingreso.
El resultado se desplaza a la vista del operador. Las animaciones respetan movimiento reducido.
Los tokens solo permanecen en memoria y no hay credenciales precargadas.

El lector sigue automáticamente el tema claro u oscuro del dispositivo, incluida la barra de
estado. La preferencia se aplica con `useColorScheme` y `expo-system-ui`, sin cerrar la sesión,
reiniciar la cámara ni borrar formularios o resultados. La vista web de Expo sigue el navegador.
`app.json` usa `userInterfaceStyle: automatic`; un binario nativo anterior requiere una nueva
compilación para incorporar esta configuración. Ambos temas se verificaron en Expo web y se
exportaron para Android/iOS; la comprobación en un teléfono físico sigue pendiente.

## Elegir cámara

Después de entrar, pulsa **Elegir cámara**. Se solicita permiso antes de consultar los dispositivos;
la vista de vídeo solo se inicia al pulsar **Activar cámara**.

- **Expo web:** lista todas las cámaras autorizadas por el navegador, incluidas webcams USB. La selección
  usa el identificador exacto del dispositivo. La lista cambia al conectar/desconectar equipos y puede
  consultarse de nuevo con **Actualizar cámaras**. Un dispositivo retirado no se sustituye silenciosamente.
- **iPhone/iPad:** frontal, trasera y las lentes que `expo-camera` expone para la cámara activa, usando
  sus nombres localizados e identificadores de lente. Activa la cámara para consultar esas lentes.
- **Android con Expo Camera:** frontal o trasera. Expo Go no expone un inventario de todas las cámaras
  físicas/USB de Android mediante esta API; no se muestran lentes inventadas.

Cambiar de cámara libera la anterior, apaga la linterna y conserva el resultado y la pausa entre boletos.
No se permite cambiar durante una validación. La implementación web procesa las imágenes localmente
con jsQR; se envía a M6 únicamente el texto leído, la puerta y el identificador del lector.
Las variantes nativa y web están separadas en `src/DeviceCamera.js` y `src/DeviceCamera.web.js`.

## Acceso a datos del panel

Antes de iniciar sesión solo se consulta la conectividad y la configuración de acceso. El aforo y
el canal Socket.IO se abren después del login con el Bearer de M6. Una respuesta 401 o revocación
cierra la sesión, limpia el aforo y el resultado y apaga la cámara. El servidor informa `expiresAt`
para cerrar también la vista al vencer el token. Cambiar de servidor conserva ese mismo bloqueo.

## Preparar Expo Go desde Docker

Ejecuta desde la raíz del repositorio. Sustituye la IP por la dirección real de tu computadora.
El teléfono y la computadora deben compartir la red; Docker debe poder recibir los puertos
4000 (M6) y 8081 (Metro) desde el teléfono.

```powershell
$auditorioIp = '192.168.1.10'
$env:M6_BIND = '0.0.0.0'
docker compose -f docker-compose.yml -f docker-compose.sistema.yml up -d --no-deps --wait m6-validator
docker run --rm -it --name auditorio-expo -p 8081:8081 `
  -e REACT_NATIVE_PACKAGER_HOSTNAME=$auditorioIp -e EXPO_NO_TELEMETRY=1 `
  -v "${PWD}/modulos/m6/mobile-validator:/app" `
  -v ticket_engine_m6_expo_modules:/app/node_modules `
  -v ticket_engine_m6_npm_cache:/root/.npm -w /app node:22-alpine `
  sh -c "npm ci --ignore-scripts --no-audit --no-fund && npx expo start --lan --port 8081"
```

Abre el QR de Metro con Expo Go compatible con SDK 58. La app intenta detectar el servidor desde
el host de Expo; puedes corregirlo en **Configurar conexión** con `http://IP-DE-LA-PC:4000`.
Cambiar el servidor cierra la sesión actual. No se abre automáticamente la cámara.

La publicación anterior afecta solo M6. El gateway sigue ligado a loopback; la Wallet necesita
publicación de red y HTTPS para abrirse en otro dispositivo. En navegador, las cámaras también
requieren HTTPS fuera de `localhost`. La conexión LAN nativa no equivale a un despliegue remoto TLS.

El símbolo `a↗` de la landing se incluye como icono/favicon de la app y en las capas adaptativas
de Android. Cambiar esos recursos o la configuración nativa requiere un nuevo binario instalado;
no cambia el icono de la aplicación contenedora Expo Go.

El perfil normal permite cuentas M1 sin exigir certificado del dispositivo. Si el backend exige
`M6_REQUIRE_DEVICE=true`, se necesita un lector enrolado: esta app informa esa condición y no
simula un registro de dispositivo. El panel web conserva su flujo de enrolamiento.

## Verificación

Dentro del contenedor de desarrollo, ejecuta `npm run lint`, `npm run typecheck`, `npm test` y
`npx expo install --check`. El proyecto tiene `checkJs` activado para revisar los tipos de la
implementación JavaScript. Los paquetes Android, iOS y web se generan con
`npx expo export --platform all`.

Las pruebas de `docker/e2e/m6-tests/expo-operator.spec.js` ejecutan el mismo código en Expo web:
acceso sin credenciales precargadas, cámara bloqueada sin evento, lectura de píxeles QR reales,
sesión de M1/M6, pausa, reingreso rechazado y liberación de cámara en segundo plano. Esto no
sustituye la prueba física con Expo Go en iOS/Android.
