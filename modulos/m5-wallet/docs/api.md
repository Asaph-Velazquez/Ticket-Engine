# Contrato de API — Módulo 5 (APIs y Comunicaciones)

**Responsable:** Paloma Herrera Cid  
**Estándar:** OpenAPI 3.0.3  
**Estado:** Borrador de integración (`{URL_BASE}` y manejo seguro de tokens pendientes de confirmar con el equipo)

## Notas de integración
- **Autenticación (Módulo 1):** El login entrega un `access_token` (JWT firmado con **ES256**, vigencia de 900 s / 15 min) y un `refresh_token` (vigencia de 7 días). El `access_token` se envía en el encabezado `Authorization: Bearer <access_token>` en las peticiones protegidas.
- **Identidad en JWT:** `sub` corresponde al UUID del usuario e `idh` al hash del titular (evita exponer datos personales). Los datos legibles del perfil se consultan en `GET /auth/me`.
- **Renovación y cierre:** `POST /auth/refresh` rota el `refresh_token` y entrega uno nuevo (el anterior deja de servir, por lo que siempre debe conservarse el más reciente). `POST /auth/logout` invalida la sesión enviando `Authorization: Bearer <access_token>` y `{ "refresh_token": "..." }` (responde `204`).
- **Errores de auth:** Responden en formato `application/problem+json` (`401` credenciales inválidas, `422` campo faltante o formato incorrecto, `429` bloqueo temporal respetando la cabecera `Retry-After`).
- **Persistencia de boletos (Módulo 5):** Al recibir boletos del Módulo 4, no se guarda `skSession` en texto plano; se persisten cifrados con AES-GCM en IndexedDB mediante `storage.js`.

---

## Especificación OpenAPI 3.0

```yaml
openapi: 3.0.3
info:
  title: Contrato de API - Módulo 5 (Wallet)
  version: 1.0.0-draft
  description: >
    Contrato de integración para autenticación con Módulo 1 y recepción de boletos
    desde Módulo 4 hacia el Módulo 5.

servers:
  - url: "{URL_BASE}"
    description: URL base pendiente de confirmar con el equipo y los módulos
    variables:
      URL_BASE:
        default: "[https://api.boletera.local](https://api.boletera.local)"

paths:
  /auth/login:
    post:
      summary: Iniciar sesión (Módulo 1)
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required:
                - email
                - password
              properties:
                email:
                  type: string
                  format: email
                  example: "comprador@example.com"
                password:
                  type: string
                  example: "clave-segura-123"
      responses:
        "200":
          description: Sesión iniciada correctamente.
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/TokenPairResponse"
        "401":
          description: Correo o contraseña incorrectos (application/problem+json).
        "422":
          description: Falta un campo o tiene formato incorrecto (application/problem+json).
        "429":
          description: Demasiados intentos o cuenta bloqueada temporalmente; revisar cabecera Retry-After (application/problem+json).

  /auth/refresh:
    post:
      summary: Renovar sesión con refresh_token (Módulo 1)
      description: >
        Entrega un nuevo par de tokens; el refresh_token enviado deja de ser válido.
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required:
                - refresh_token
              properties:
                refresh_token:
                  type: string
      responses:
        "200":
          description: Sesión renovada.
          content:
            application/json:
              schema:
                $ref: "#/components/schemas/TokenPairResponse"
        "401":
          description: Refresh token inválido, expirado o revocado (application/problem+json).

  /auth/me:
    get:
      summary: Obtener información del usuario autenticado (Módulo 1)
      security:
        - BearerAuth: []
      responses:
        "200":
          description: Datos del perfil del usuario.
          content:
            application/json:
              schema:
                type: object
                properties:
                  sub:
                    type: string
                    format: uuid
                    example: "3f6b2c1e-8a4d-4e2b-9c7a-1d5e6f7a8b9c"
                  idh:
                    type: string
                    example: "9c1f4e7a..."
                  nombre:
                    type: string
                    example: "Usuario de prueba"
        "401":
          description: Token ausente, inválido o expirado (application/problem+json).

  /auth/logout:
    post:
      summary: Cerrar sesión (Módulo 1)
      security:
        - BearerAuth: []
      requestBody:
        required: true
        content:
          application/json:
            schema:
              type: object
              required:
                - refresh_token
              properties:
                refresh_token:
                  type: string
      responses:
        "204":
          description: Sesión cerrada sin contenido.
        "401":
          description: Token ausente, inválido o expirado (application/problem+json).

  /api/v1/wallet/tickets:
    get:
      summary: Obtener boletos del usuario para la Wallet (Módulo 4)
      security:
        - BearerAuth: []
      responses:
        "200":
          description: Lista de boletos del usuario.
          content:
            application/json:
              schema:
                type: object
                required:
                  - tickets
                properties:
                  status:
                    type: string
                    example: "success"
                  tickets:
                    type: array
                    items:
                      $ref: "#/components/schemas/Ticket"
        "401":
          description: No autorizado; access_token faltante, inválido o expirado.

components:
  securitySchemes:
    BearerAuth:
      type: http
      scheme: bearer
      bearerFormat: JWT

  schemas:
    TokenPairResponse:
      type: object
      required:
        - access_token
        - refresh_token
        - token_type
        - expires_in
      properties:
        access_token:
          type: string
          description: JWT firmado con ES256 (duración 900 s / 15 min).
        refresh_token:
          type: string
          description: Token de renovación (duración 7 días; rotativo).
        token_type:
          type: string
          example: "Bearer"
        expires_in:
          type: integer
          example: 900

    JwtClaims:
      type: object
      description: Claims incluidos dentro del JWT ES256 emitido por el Módulo 1.
      properties:
        sub:
          type: string
          format: uuid
          example: "3f6b2c1e-8a4d-4e2b-9c7a-1d5e6f7a8b9c"
        role:
          type: string
          example: "buyer"
        iss:
          type: string
          example: "[https://auth.boletera.local](https://auth.boletera.local)"
        aud:
          type: string
          example: "boletera-api"
        iat:
          type: integer
          example: 1795118100
        nbf:
          type: integer
          example: 1795118100
        exp:
          type: integer
          example: 1795119000
        jti:
          type: string
          example: "b7e1c9a2-4d3f-4a8e-9b6c-2f1e0d9c8b7a"
        idh:
          type: string
          example: "9c1f4e7a..."

    Ticket:
      type: object
      required:
        - ticketId
        - event
        - date
        - seat
        - titular
        - status
        - skSession
        - signatureECDSA
      properties:
        ticketId:
          type: string
          example: "BOL-001"
        event:
          type: string
          example: "Concierto de prueba"
        date:
          type: string
          example: "10/11/2026"
        seat:
          type: string
          example: "A12"
        titular:
          type: string
          example: "Usuario de prueba"
        status:
          type: string
          enum:
            - ACTIVO
            - USADO
            - CANCELADO
            - PENDIENTE_SINCRO
          example: "ACTIVO"
        skSession:
          type: string
          description: Clave de sesión; debe cifrarse con AES-GCM al guardar en IndexedDB.
          example: "SK_SESSION_TEST_9988776654321"
        signatureECDSA:
          type: string
          description: Firma digital del boleto emitida por el Módulo 4.
          example: "MEYCIQDx...mock_ecdsa_signature...=="