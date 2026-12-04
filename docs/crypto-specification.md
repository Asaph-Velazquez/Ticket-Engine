# Firma digital de boletos — ES256

Alcance: criptografía del emisor M4. El protocolo actual de Wallet/QR, PKI compartida y puerta
se describe en [integración general](integracion-general.md). La firma JWS y la clave HMAC de QR
son mecanismos distintos; el QR dinámico no transporta la llave de sesión.

Responsable: Jonathan Samuel. QA: Christopher Dominguez.

## Algoritmo y formato interoperable

`TicketCryptoService` usa `java.security`, curva **secp256r1 (P-256)** y
`SHA256withECDSA`. Se valida el conjunto completo de parámetros EC, el escalar
privado, el punto público y que los dos archivos formen una pareja. Se crea un
objeto `Signature` por operación para permitir uso concurrente.

El token tiene formato JWS compacto / JWT con encabezado protegido exactamente:

```json
{"alg":"ES256","kid":"<huella JWK SHA-256>","typ":"JWT"}
```

Se firma `ASCII(base64url(header) + "." + base64url(payload))` con
`SHA256withECDSA`, que calcula SHA-256 internamente **una sola vez**. El proveedor
JCA devuelve DER; el servicio convierte estrictamente a la firma JOSE de 64 bytes
`R || S` (32 bytes por entero). Verificar realiza la conversión inversa y rechaza
enteros cero, negativos, fuera del orden y representaciones no válidas.

`payloadHash` es `hex(SHA-256(UTF8(payloadJson)))`, útil para la auditoría del
contenido inmutable. No se pasa este digest a `SHA256withECDSA`: produciría doble
hash y rompería ES256. La firma JWS protege tanto el encabezado como el payload.

Referencias: [RFC 7515, firma JWS](https://www.rfc-editor.org/rfc/rfc7515.html),
[RFC 7518, ES256](https://www.rfc-editor.org/rfc/rfc7518.html),
[algoritmos Java 21](https://docs.oracle.com/en/java/javase/21/docs/specs/security/standard-names.html).

## Serialización canónica del perfil Ticket Engine v1

`canonicalJson(Map<String,Object>)` y `sign(...)` aplican el mismo perfil:

- Objetos con llaves de texto ordenadas lexicográficamente por unidades UTF-16.
- Texto Unicode válido, sin normalización que pudiera cambiar identificadores.
- Enteros de 64 bits, booleanos, listas ordenadas y objetos anidados.
- No se permiten `null`, flotantes, decimales, enteros arbitrariamente grandes
  ni objetos serializados por reflexión. Montos monetarios deben usar unidades
  mínimas enteras definidas por el contrato del módulo.
- JSON UTF-8 compacto sin espacios; se usa el escape JSON estándar de Jackson.
- Payload máximo: 16 KiB. Token máximo: 24 000 caracteres. Anidación máxima: 12.

Este es un perfil restringido propio, no una implementación general de RFC 8785.
El verificador exige el mismo payload canónico; no reserializa el token antes de
verificar su firma. Un consumidor externo debe verificar los bytes exactos del
signing input mediante una implementación ES256 estándar.

## Verificación y validación de negocio

`verify(token)` comprueba firma, algoritmo, `kid`, `typ`, estructura compacta,
base64url sin relleno y con codificación canónica, JSON sin campos duplicados,
ausencia de JSON sobrante, límites y serialización del payload. Se rechazan
encabezados adicionales como `jku`, `x5u`, `crit` o `b64`.

El servicio criptográfico **no decide la vigencia ni el contexto de uso**.
La capa de aplicación debe exigir y validar `iss`, `aud`, `sub`, `jti`, `iat`,
`nbf`, `exp`, identificadores y estado de pago, usando su `Clock` inyectado.
Comprobar solo la firma no autoriza el acceso a un evento.

## Llaves y recuperación

Producción carga una llave privada **PKCS#8 PEM** (`BEGIN PRIVATE KEY`) y una
llave pública **SubjectPublicKeyInfo PEM** (`BEGIN PUBLIC KEY`) mediante
`load(Path, Path)`. No genera otra llave si faltan archivos ni los reemplaza
durante un reinicio. Deben montarse como secretos fuera de la imagen y Git.
Se rechazan curvas distintas, llaves mezcladas y formatos incompatibles.

No hay getters ni exportación de la llave privada. La API JWK contiene solo
`kty`, `crv`, `alg`, `use`, `kid`, `x`, `y`, `key_ops`; nunca contiene `d`.
El `kid` es el thumbprint SHA-256 base64url del objeto público `{crv,kty,x,y}`
conforme a [RFC 7638](https://www.rfc-editor.org/rfc/rfc7638.html).

Se deben respaldar los secretos y mantener las llaves públicas históricas antes
de rotar una llave con boletos vigentes. Esta clase gestiona una sola pareja;
la rotación requiere un key ring explícito, sin invalidar boletos emitidos.
Las pruebas generan parejas efímeras únicamente dentro de sus contenedores.

## API Java para la capa Kotlin

```java
new TicketCryptoService(PrivateKey privateKey, PublicKey publicKey);
TicketCryptoService.load(Path privatePkcs8Pem, Path publicSpkiPem);
String keyId();
Map<String, Object> publicJwk();
String sha256Hex(byte[] payload);
String canonicalJson(Map<String, Object> claims);
SignedTicket sign(Map<String, Object> claims);
Map<String, Object> verify(String token);
// SignedTicket record: token(), payloadJson(), payloadHash()
```

`verify` devuelve `IllegalArgumentException` con mensaje genérico si el token es
inválido. La capa HTTP debe traducirlo a su error de validación sin exponer llaves
ni token en logs. Los errores de configuración de llave deben impedir el arranque.

## Pruebas en Docker

```powershell
docker compose --profile tools run --rm tests gradle --no-daemon --project-cache-dir /tmp/gradle-project test --tests '*crypto*'
```

Se cubren vector SHA-256 `abc`, canonicalización, payload no soportado, formato
ES256 y verificación independiente con JCA `SHA256withECDSAinP1363Format`, firmas
y payload alterados, algoritmo no permitido, otra llave, curva incorrecta, JWK
público, restauración PEM, JSON/base64 malformados y uso concurrente.

Resultado realizado: **13 pruebas aprobadas**, `BUILD SUCCESSFUL` dentro del
contenedor Gradle. No se instalaron ni ejecutaron herramientas de lenguaje en
el host. `git diff --check` también pasó.

## Certificado de la PKI del Módulo 1 (integración, punto 4)

La llave P-256 de M4 **no cambia**: el Módulo 1 la certifica. El servicio de una sola ejecución
`m4-pki-enroll` (`docker-compose.sistema.yml`, script `integracion/scripts/m4-pki-enroll.py`, imagen de M1)
lee `/keys/private.pem` en solo lectura, genera un CSR PKCS#10 (CN `m4-tickets`), lo envía a
`POST /pki/csr` de M1 con el perfil `event-signing` como administrador y guarda en el volumen `m4_pki`
`certificate.pem`, `ca-chain.pem` (intermedia de Eventos + raíz de la TTP), `root-sha256` y
`enrollment.json`. Es idempotente, renueva 30 días antes del vencimiento, no vuelve a enrolar un
certificado revocado sin `M4_PKI_FORCE=1` y, si M1 no responde, termina sin error.

M4 monta ese volumen en `/run/pki:ro` (`TICKET_PKI_CERTIFICATE`, `TICKET_PKI_CHAIN`). `CertificateChainService`
lo carga al arrancar y cuando cambian los archivos (revisión cada 10 s, sin reiniciar), y lo rechaza si no
es de la llave de firma, si es de CA, si le falta `digitalSignature` o el EKU `1.3.6.1.4.1.55555.1.1`, o si
ninguna CA de la cadena lo firmó. Sin certificado aceptado M4 firma igual que antes y lo registra.

| Ruta pública | Contenido |
|---|---|
| `GET /.well-known/jwks.json` | la JWK con `x5c` (hoja, intermedia, raíz) y `x5t#S256` cuando hay certificado |
| `GET /pki/chain` | JSON: estado, serie, vigencia, huellas, PEM, `x5c` y revocación conocida (404 sin enrolar, 503 rechazado) |
| `GET /pki/chain.pem` | `application/pem-certificate-chain` |
| `GET /pki/crl` | CRL de M1 reenviada (`TICKET_PKI_CRL_URL`), solo las que firma una CA de la cadena |

Los verificadores fijan la **raíz por huella SHA-256** y comprueban firma de cada eslabón, BasicConstraints,
KeyUsage, EKU de firma de eventos, vigencias, CRL vigente y número de serie no revocado, además de que la
llave certificada sea la del JWS: M6 en `src/m4Pki.js` (ancla `M6_PKI_ROOT_SHA256[_FILE]`, CRL directa de
M1, boletos FAKE si falla) y la Wallet en `src/js/pki-cadena.js` + `pki-m4.js` (ancla
`window.WALLET_ENV.pkiRootSha256`, boleto INVALIDO con el motivo si falla).
Pruebas: `CertificateChainServiceTest` y `PkiRoutesEndToEndTest` (PKI de prueba en memoria, `TestPki`).
