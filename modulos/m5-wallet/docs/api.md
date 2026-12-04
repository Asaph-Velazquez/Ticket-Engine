# API consumida por la Wallet M5

Contrato efectivo del cliente integrado, 3 de diciembre de 2026. M5 es una aplicación estática;
no publica un backend propio. El gateway une M1 y M4 en `http://localhost:8088` para el navegador.
Consulta [configuración](integracion.md) y el [OpenAPI M4](../../../docs/openapi.yaml).

## Autenticación M1

| Método y ruta del gateway | Petición / resultado |
|---|---|
| `POST /auth/login` | `{email,password}` → access token ES256 y refresh token |
| `POST /auth/refresh` | `{refresh_token}` → par nuevo, refresh anterior invalidado |
| `GET /auth/me` | Bearer M1 → perfil de la cuenta |
| `POST /auth/logout` | Bearer M1 + `{refresh_token}` → revocación, 204 |

El access token dura 900 s y el refresh 7 días. La identidad es `sub`; el cliente no debe enviar
otro identificador para obtener boletos ajenos. La sesión renueva el token cuando corresponde;
401 invalida la sesión y 429 obliga a respetar `Retry-After`. Errores M1:
`application/problem+json`. El contrato completo está en [OpenAPI M1](../../m1-auth/openapi.yaml).

## Boletos del titular

```http
GET /m4/api/wallet/me/tickets
Authorization: Bearer <access_token de M1>
Accept: application/json
```

Respuesta ilustrativa; los marcadores de firma, clave y coordenadas no son datos utilizables:

```json
{
  "tickets": [
    {
      "ticketId": "11111111-1111-4111-8111-111111111111",
      "event": "Evento del auditorio",
      "date": "10/12/2026",
      "seat": "A-1",
      "titular": "UUID-del-comprador",
      "status": "ACTIVO",
      "signatureECDSA": "<JWS compacto ES256 completo>",
      "skSession": "<32 bytes en base64url>"
    }
  ],
  "publicKeyJwk": {"kty":"EC","crv":"P-256","x":"<x>","y":"<y>"}
}
```

- `signatureECDSA` es `header.payload.signature`. Verificar firma, claims y correspondencia de
  datos con la llave certificada; no verificarlo como una firma aislada del JSON visual.
- `titular` es el identificador del comprador, no un nombre garantizado por M4.
- `date` se expresa `dd/MM/yyyy` en la zona de Wallet, por defecto `America/Mexico_City`.
- M4 devuelve `ACTIVO`, `VENCIDO` o `USADO`, con prioridad de `USADO` si existe un ingreso.
- `skSession` es secreta por boleto: M4 la deriva; se cifra al persistir y nunca se incluye en QR.
- Devuelve hasta 200 boletos del comprador; no es un endpoint paginado del catálogo completo.
- Sin JWT válido responde 401; sin configuración de identidad M1, la ruta del titular no está
  disponible (503). El cliente conserva el error, no cambia a boletos demo como respaldo.

La ruta interna M4 es `/api/wallet/me/tickets`, sin el prefijo de gateway. La ruta heredada
`/api/wallet/{buyerId}/tickets` exige un token de servicio diferente y no entrega la clave QR.
No usar esa ruta desde la Wallet ni incrustar el token de servicio en JavaScript.

## Confianza y QR

El cliente consulta `/m4/pki/chain.pem` y `/m4/pki/crl`, con la huella raíz pública configurada
en `WALLET_ENV`. Los JWKS de M4 se publican en `/m4/.well-known/jwks.json`. El contenido público
no sustituye la validación de cadena/raíz ni permite descargar la llave privada.

```text
ventana = floor(Date.now() / 15000)
mac = base64url(HMAC-SHA256(base64urlDecode(skSession), UTF8(ticketId + "|" + ventana)))
textoQR = ticketId + "." + ventana + "." + mac
```

La Wallet no llama a `/api/access/validate`: el lector M6 recibe el QR y usa su propia sesión de
operador. El contrato de puerta está en [OpenAPI M6](../../m6/backend/openapi.yaml). Para el flujo
completo y `WRONG_EVENT`, ver [integración general](../../../docs/integracion-general.md).
