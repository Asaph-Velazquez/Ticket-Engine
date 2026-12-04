# Auditorio · Ticket Engine

Sistema de boletaje integrado: cartelera de varios eventos, administración, selección de asientos,
pagos, emisión de boletos firmados, Wallet y control de acceso por QR. Reúne M1–M6 mediante Docker;
el emisor M4 sigue siendo el servicio Java/Kotlin de este repositorio.

## Arrancar el sistema completo

Requiere Docker Desktop con contenedores Linux y Docker Compose. En Linux también puede usarse
Docker Engine con el plugin Compose. Las herramientas de Java, Kotlin, Python, PHP y Node se
ejecutan en contenedores; no hace falta instalarlas en el equipo.

Desde la raíz, en Windows:

```powershell
.\run.ps1
```

En macOS/Linux, con Bash y `curl`:

```bash
./run.sh
```

El primer arranque genera secretos locales, construye las imágenes, ejecuta migraciones y enrola
la llave de M4 en la PKI de M1. Espera a los servicios y prepara cuentas de demostración. Puede
tardar varios minutos. **Los scripts muestran las credenciales locales al terminar**; usa
`-SinCredenciales` o `--sin-credenciales` para mostrar solo las rutas de sus archivos.

| Acción | PowerShell | Bash |
|---|---|---|
| Reutilizar imágenes | `.\run.ps1 -NoBuild` | `./run.sh --no-build` |
| Seguir logs | `.\run.ps1 -Logs` | `./run.sh --logs` |
| Ocultar contraseñas en la salida | `.\run.ps1 -SinCredenciales` | `./run.sh --sin-credenciales` |
| Detener conservando datos | `.\run.ps1 -Down` | `./run.sh --down` |
| Ejecutar solo M4 | `.\run.ps1 -SoloM4` | `./run.sh --solo-m4` |

El despliegue completo combina [docker-compose.yml](docker-compose.yml) y
[docker-compose.sistema.yml](docker-compose.sistema.yml). Ejecutar únicamente `docker compose up`
usa la configuración base de M4. Conserva los volúmenes y `.secrets/` para mantener datos,
credenciales, firmas y QR verificables.

## Accesos y cuentas locales

| Pantalla | Dirección predeterminada | Acceso |
|---|---|---|
| Cartelera e inicio | [localhost:8088](http://localhost:8088/) | Público |
| Administración de eventos y M1 | [Administración](http://localhost:8088/admin/eventos) | Cuenta M1 con rol `admin` |
| Boletera M3 | `/checkout?event=ID`, desde la cartelera | Mapa público; compra con cuenta `buyer` |
| Wallet M5 | [Mi Wallet](http://localhost:8088/wallet/) | Cuenta del comprador en M1 |
| Lector y auditoría M6 | [localhost:4000](http://localhost:4000/) | Cuenta M1 `staff` o `admin` |
| Panel independiente M1 | [localhost:8000/ui/](http://localhost:8000/ui/) | Cuenta M1 `admin` |
| Consola técnica M4 | [localhost:8085](http://localhost:8085/) | Token de `.secrets/admin-token` |
| API M4 | [localhost:8084](http://localhost:8084/actuator/health) | Según la ruta y su contrato |

| Cuenta preparada por `run.ps1` / `run.sh` | Rol | Archivo local de contraseña |
|---|---|---|
| `admin@example.com` | `admin` | `.secrets/sistema/m1-admin-password` |
| `comprador.demo@example.com` | `buyer` | `.secrets/sistema/demo-comprador-password` |
| `puerta.demo@example.com` | `staff` | `.secrets/sistema/demo-puerta-password` |

Las contraseñas se generan para cada entorno: no hay una contraseña universal. No versiones
`.secrets/` ni pegues sus valores en documentación. Si una cuenta ya existía y falta su archivo
local, el script informa la situación y conserva su contraseña. El token de la consola M4 es
independiente de las cuentas de M1.

## Recorrido integrado

1. En **Administración**, crea un evento, define zonas, precios y asientos y publícalo. El mismo
   panel gestiona usuarios, escáneres, certificados y actividad de M1 con una sola sesión.
2. En la **cartelera**, el cliente elige el evento. La boletera muestra el mapa en vivo y el total
   acumulado al seleccionar de uno a seis asientos; M2 confirma disponibilidad y precio.
3. El comprador inicia sesión y confirma el pago. La pasarela local predeterminada es **simulada**.
   M4 une la reserva autenticada de M2 y el pago autenticado de M3 y emite un JWS ES256 por asiento.
4. En **Mi Wallet**, el comprador entra con esa misma cuenta. Descarga sus boletos de M4,
   verifica su firma y muestra un QR dinámico que rota cada 15 segundos.
5. El personal entra en **M6**, comprueba el evento de la puerta, elige cámara y lee el QR.
   Solo `VALID` autoriza el acceso. Un boleto de otro evento responde «Este boleto es para otro
   evento» sin consumirlo. El ingreso válido regresa a M4 y la Wallet lo muestra como `USADO`
   al sincronizar.

Todos los paneles siguen automáticamente el tema claro u oscuro del navegador. Expo sigue el
tema del dispositivo. La identidad incluye fuentes locales, iconos compartidos, GSAP y Three.js
en la landing, mapas animados y respeto por movimiento reducido.

## Módulos y almacenamiento

| Módulo | Implementación usada | Responsabilidad |
|---|---|---|
| [M1](modulos/m1-auth/README.md) | FastAPI, PostgreSQL y Redis | Identidad, roles, JWT, PKI y escáneres |
| [M2](modulos/m2-reservas/README.md) | `services/catalog`, PostgreSQL y Redis | Eventos, zonas, asientos, reservas y mapa firmado |
| [M3](modulos/m3-pagos/Modulo3/README.md) | Laravel y SQLite | Boletera, túnel cifrado, órdenes y pagos |
| M4 | Spring Boot, Java/Kotlin y PostgreSQL | Emisión inmutable, JWS, feed de Wallet e ingresos |
| [M5](modulos/m5-wallet/README.md) | PWA y IndexedDB cifrado | Wallet del comprador y QR dinámico |
| [M6](modulos/m6/README.md) | Node.js, PostgreSQL, web y Expo | Validación, evento autorizado, aforo y auditoría |

La base `boletera` de M1/M2 comparte los esquemas `auth` y `catalog`; M3, M4 y M6 tienen almacenes
propios. Las relaciones entre módulos se realizan mediante identificadores y APIs. Consulta el
[diagrama relacional](docs/diagrama-relacional.md) para distinguir claves foráneas reales de
referencias entre servicios.

## Verificación y uso móvil

Con el sistema iniciado, la prueba general se ejecuta dentro de Docker:

```powershell
.\sistema.ps1 -Smoke
```

La [guía de verificación](docs/verificacion-integracion.md) contiene los comandos de Playwright,
las pruebas por módulo, las evidencias registradas y sus límites. Los recorridos de compra y
validación crean datos y pagos simulados en el entorno local.

M6 incluye una [app Expo independiente](modulos/m6/mobile-validator/README.md) que usa el mismo
backend. Para un teléfono hay que publicar M6 en la LAN y arrancar Metro en Docker. La cámara web
y WebCrypto necesitan HTTPS fuera de `localhost`; abrir la Wallet por una IP con HTTP no basta.
La prueba física con Expo Go sigue pendiente. La Wallet cachea su interfaz para uso sin conexión;
eso no garantiza compra, login, sincronización ni autorización de ingreso sin red.

## Documentación técnica

- [Índice de documentación](docs/README.md).
- [Integración completa: arquitectura, contratos, configuración y operación](docs/integracion-general.md).
- [Pruebas del sistema y pendientes comprobados](docs/verificacion-integracion.md).
- [Contrato de M4](docs/backend-contract.md) y [OpenAPI M4](docs/openapi.yaml).
- [Firma ES256 y PKI](docs/crypto-specification.md).
- [Arquitectura interna de M4](docs/architecture.md), [operación M4 en Docker](docs/container-development.md)
  y [consola técnica](docs/frontend-guide.md).

Para usar **solo M4 con Neon**, configura las cadenas privadas de `.env` según `.env.example` y
ejecuta `.\run.ps1 -SoloM4 -Neon` o `./run.sh --solo-m4 --neon`. Ese override conecta únicamente
M4 al esquema `tickets`; no traslada a Neon las bases del sistema completo.
