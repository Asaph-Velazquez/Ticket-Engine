# Módulo 2 — Cartelera, asientos y bloqueo (`services/catalog`)

> RF-41 a RF-48 · Puerto local 8002 · BD `catalog` + Redis · Fuente de verdad de rutas y payloads: `docs/CONTRATOS.md` §4.
> Este documento explica **qué hace el módulo, cómo lo hace y por qué**, para poder defenderlo ante el jurado.

## Índice
1. [Propósito](#1-propósito)
2. [Arquitectura](#2-arquitectura)
3. [Modelo de datos](#3-modelo-de-datos)
4. [Endpoints](#4-endpoints)
5. [Flujos principales](#5-flujos-principales)
6. [Política criptográfica](#6-política-criptográfica)
7. [Concurrencia y consistencia](#7-concurrencia-y-consistencia)
8. [Cobertura de requisitos (RF-41 a RF-48)](#8-cobertura-de-requisitos-rf-41-a-rf-48)
9. [Decisiones y diferencias respecto a CONTRATOS.md](#9-decisiones-y-diferencias-respecto-a-contratosmd)
10. [Cómo ejecutar y probar](#10-cómo-ejecutar-y-probar)
11. [Guía para el frontend: verificar el mapa con WebCrypto](#11-guía-para-el-frontend-verificar-el-mapa-con-webcrypto)
12. [Limitaciones conocidas](#12-limitaciones-conocidas)
13. [Preguntas probables del jurado](#13-preguntas-probables-del-jurado)

---

## 1. Propósito

M2 es el **inventario** del sistema. Responde tres preguntas:

1. **¿Qué eventos hay y cuánto cuestan?** El administrador crea eventos con zonas y precios, y M2 genera todos los asientos. El público consulta la cartelera y el detalle.
2. **¿Quién tiene apartado cada asiento?** Un comprador bloquea de 1 a 6 asientos por 10 minutos. El bloqueo es **todo o nada** y **nunca** se entrega un mismo asiento a dos personas. Como comprobante recibe un `lock_token` firmado.
3. **¿Cómo ve todo el mundo el mapa al instante?** Por WebSocket se manda un snapshot firmado y luego cada cambio firmado. La firma usa una llave distinta para cada conexión.

M2 **no llama** a ningún otro módulo. Los demás lo llaman a él:

| Quién | Para qué | Endpoint |
|---|---|---|
| Navegador | Cartelera, detalle, mapa, bloquear, liberar, WebSocket | `/api/eventos…`, `/api/asientos/…`, `/ws/eventos/{id}` |
| M3 (pagos) | Verificar el `lock_token`, obtener precios y total; liberar si el pago falla | `/internal/lock-tokens/verify`, `/internal/asientos/liberar` |
| M4 (emisión) | Verificar el lock antes de emitir; marcar VENDIDO | `/internal/lock-tokens/verify`, `/internal/asientos/vendido` |
| M6 (acceso) | Capacidad y vendidos para el aforo | `/internal/eventos/{id}/capacidad` |
| M1 (identidad) | *(M2 solo descarga su JWKS para validar los JWT ES256)* | — |

## 2. Arquitectura

```mermaid
flowchart LR
    NAV["Navegador / frontend"]
    M1["M1 identidad · JWKS"]
    M3["M3 pagos"]
    M4["M4 emisión"]
    M6["M6 acceso"]

    subgraph M2["M2 · services/catalog (1..N réplicas)"]
        RE["routes_eventos.py<br/>admin, cartelera, detalle, mapa"]
        RA["routes_asientos.py<br/>bloquear, liberar"]
        RI["routes_internal.py<br/>verify, liberar, vendido, capacidad"]
        RW["routes_ws.py<br/>WS /ws/eventos/{id}"]
        SV["servicio.py<br/>reglas y orden de operaciones"]
        CR["crypto.py<br/>lock_token, HMAC, HKDF"]
        LK["locks.py<br/>scripts Lua"]
        RT["realtime.py<br/>Hub de conexiones + bus"]
        SW["barrido.py<br/>expiración cada 3 s"]
    end

    PG[("PostgreSQL<br/>evento, zona, asiento")]
    RD[("Redis<br/>lock:*, uheld:*, rl:*<br/>canal eventos:*")]

    NAV -->|HTTPS + JWT| RE
    NAV -->|HTTPS + JWT| RA
    NAV -->|WSS| RW
    M3 -->|X-Internal-Key| RI
    M4 -->|X-Internal-Key| RI
    M6 -->|X-Internal-Key| RI
    RE --> SV
    RA --> SV
    RI --> SV
    SW --> SV
    RW --> RT
    SV --> CR
    SV --> LK
    SV --> RT
    SV --> PG
    LK --> RD
    RT -->|PUBLISH / PSUBSCRIBE| RD
    RE -.->|valida JWT con JWKS en caché| M1
```

| Archivo | Responsabilidad |
|---|---|
| `app/main.py` | `create_app("…","M2")`, lifespan (BD + trigger, semilla demo, tareas de fondo), manejo de Redis caído (503). |
| `app/config.py` | Variables de entorno y secretos (`env_secret`). Constante `MAX_ASIENTOS_POR_BLOQUEO = 6`. |
| `app/models.py` | Tablas SQLAlchemy 2.0, restricciones CHECK/UNIQUE/FK y el **trigger “VENDIDO definitivo”**. |
| `app/schemas.py` | Validación de entrada (Pydantic v2, `extra="forbid"`, enteros estrictos). |
| `app/crypto.py` | `lock_token` (emitir/verificar), firmas HMAC del mapa, HKDF por conexión, llave del bus. |
| `app/locks.py` | Scripts Lua: bloquear todo o nada y liberar con compare-and-delete. Límite de intentos. |
| `app/servicio.py` | Toda la lógica de negocio y el **orden de operaciones BD ↔ Redis** (§7). |
| `app/realtime.py` | Conexiones WebSocket locales (`Hub`) y bus Redis pub/sub entre réplicas. |
| `app/routes_*.py` | Rutas HTTP/WS: validan permisos y entrada, y delegan en `servicio.py`. |
| `app/barrido.py` | Tarea periódica de expiración (RF-48). |
| `app/seed.py` | Evento demo “Noche de Jazz ESCOM” (`DEMO_SEED=1`). |
| `app/deps.py`, `app/db.py` | Dependencias FastAPI, motor/sesiones de BD e inicialización idempotente. |

**Reparto de autoridad (la idea más importante del módulo):**

* **Redis** es la autoridad de los bloqueos **temporales**. La llave `lock:<evento>:<asiento>` existe mientras el bloqueo esté vigente. Redis la borra solo cuando vence el TTL.
* **PostgreSQL** es la autoridad del estado **definitivo** (VENDIDO) y la vista que leen la cartelera y el mapa. El barrido pone la BD al día con Redis cada ~3 s.

## 3. Modelo de datos

```mermaid
erDiagram
    EVENTO ||--o{ ZONA : tiene
    EVENTO ||--o{ ASIENTO : tiene
    ZONA ||--o{ ASIENTO : agrupa
    EVENTO {
        uuid id PK
        string nombre
        text descripcion
        date fecha
        time hora_inicio
        time hora_fin "CHECK fin posterior a inicio"
        string estado "BORRADOR, PUBLICADO o CANCELADO"
        string imagen_url "opcional, solo http o https"
        timestamptz creado_en
    }
    ZONA {
        uuid id PK
        uuid evento_id FK
        string nombre "UNIQUE por evento"
        int precio_centavos "CHECK mayor que 0"
        string color "hex RRGGBB en mayusculas"
    }
    ASIENTO {
        uuid id PK
        uuid evento_id FK
        uuid zona_id FK "FK compuesta con evento_id"
        string fila "1 o 2 letras"
        int numero "UNIQUE evento, fila, numero"
        string estado "DISPONIBLE, BLOQUEADO o VENDIDO"
        int version "sube en cada cambio"
        string bloqueado_por "sub del JWT, nunca se expone"
        uuid lock_jti "jti del bloqueo, extra al contrato"
        uuid ticket_id "UNIQUE, obligatorio si VENDIDO"
    }
```

Restricciones en la propia BD (defensa en profundidad: valen aunque un bug o un script se salte el código Python):

| Restricción | Qué garantiza |
|---|---|
| `fk_asiento_zona_evento` (FK compuesta `(zona_id, evento_id)`) | Un asiento no puede apuntar a una zona de **otro** evento ni “tomar prestado” su precio. |
| `uq_asiento_evento_fila_numero` | “A-7” identifica un único asiento físico por evento. |
| `ck_asiento_vendido_ticket` | No existe un VENDIDO sin `ticket_id`. |
| `ck_asiento_bloqueado_dueno` | No existe un BLOQUEADO sin dueño ni `lock_jti`. |
| `UNIQUE(ticket_id)` | Un boleto corresponde a un solo asiento. |
| **Trigger `trg_asiento_vendido_inmutable`** | Un VENDIDO **no puede** cambiar de estado, cambiar de `ticket_id` ni borrarse (RF-48). |
| Índice parcial `ix_asiento_bloqueados` (`WHERE estado='BLOQUEADO'`) | El barrido solo recorre los pocos asientos bloqueados. |

Llaves en Redis:

| Llave | Tipo / TTL | Contenido |
|---|---|---|
| `lock:<evento_id>:<asiento_id>` | string, `EX LOCK_TTL_SECONDS` (600) | `"<usuario_id>\|<jti>"`: dueño (`sub` del JWT) e instancia exacta del bloqueo. |
| `uheld:<evento_id>:<usuario_id>` | ZSET, TTL ≈ TTL del lock | Asientos que el usuario tiene bloqueados (score = expiración en ms). Sirve para el límite anti-acaparamiento. |
| `rl:bloqueo:<usuario_id>` | contador, 60 s | Intentos de bloqueo del último minuto (máx. 30 → 429). |
| canal `eventos:<evento_id>` | pub/sub | Cambios de asiento entre réplicas, autenticados con la llave del bus. |

## 4. Endpoints

| Método y ruta | Quién | RF | Notas |
|---|---|---|---|
| `POST /api/eventos` | admin | 41 | Crea el evento en BORRADOR con zonas y genera los asientos. 201 → `{evento, zonas, asientos}`. |
| `PUT /api/eventos/{id}` | admin | 41 | Campos generales (actualización parcial). No se permite si el evento está CANCELADO. Fecha y horas no cambian si ya hay vendidos. |
| `POST /api/eventos/{id}/publicar` | admin | 41 | Solo desde BORRADOR y si el evento no ha terminado. |
| `POST /api/eventos/{id}/cancelar` | admin | 41 | Suelta todos los bloqueos vivos. Los VENDIDO se conservan. |
| `GET /api/eventos` | público | 42 | Solo PUBLICADO, con `capacidad`, `disponibles` y `precio_desde`. `?todos=1` exige admin (401/403). |
| `GET /api/eventos/{id}` | público | 43 | `{evento, zonas, asientos[{id,zona_id,fila,numero,estado,version}]}`. Un BORRADOR da 404 si no eres admin. |
| `GET /api/eventos/{id}/mapa` | público | 46 | `{payload:{evento_id,version,ts,asientos[{id,estado,version}]}, sig, kid}`. |
| `WS /ws/eventos/{id}` | público | 47 | Mensajes `hello` → `snapshot` → `seat_update`… (§5.3). |
| `POST /api/asientos/bloquear` | buyer, admin | 44, 45 | `{evento_id, asiento_ids[1..6]}` → `{lock_token, exp, total_centavos, asientos}`. 409 si alguno está ocupado. |
| `POST /api/asientos/liberar` | dueño | 48 | `{lock_token}` → `{evento_id, liberados}`. Otro usuario → 403. Token alterado → 400. |
| `POST /internal/lock-tokens/verify` | M3, M4 | 45 | `{valid, motivo, payload, lock_held, evento, asientos[…precio_centavos, estado], total_centavos}`. |
| `POST /internal/asientos/liberar` | M3 | 48 | `{evento_id, asiento_ids, motivo, lock_token?, usuario_id?}` → `{evento_id, liberados, ignorados}`. |
| `POST /internal/asientos/vendido` | M4 | 48 | `{evento_id, asiento_id, ticket_id, lock_token?}`. Idempotente con el mismo `ticket_id`. Con otro → 409. |
| `GET /internal/eventos/{id}/capacidad` | M6 | — | `{evento_id, nombre, capacidad, vendidos}`. |
| `GET /health` | — | — | `{"status":"ok","modulo":"M2"}`. |

Todas las rutas `/internal/...` exigen `X-Internal-Key`. Esa dependencia está puesta **en el router**, así que no se puede agregar una ruta interna y olvidar la autenticación. Mensajes de error en español; `422` lo genera FastAPI.

## 5. Flujos principales

### 5.1 Bloqueo → pago → VENDIDO / liberación

```mermaid
sequenceDiagram
    autonumber
    actor C as Comprador
    participant M2 as M2 catalog
    participant R as Redis
    participant DB as PostgreSQL
    participant M3 as M3 pagos
    participant M4 as M4 emisión

    C->>M2: POST /api/asientos/bloquear con JWT
    M2->>R: límite de intentos (rl:bloqueo)
    M2->>DB: SELECT evento FOR SHARE, revisa PUBLICADO y que ningún asiento esté VENDIDO
    M2->>R: EVALSHA LUA_BLOQUEAR (todo o nada, SET NX EX)
    R-->>M2: OK y reloj de Redis
    M2->>DB: UPDATE asiento a BLOQUEADO, version+1, solo si no está VENDIDO, y COMMIT
    M2->>R: PUBLISH eventos:{id} (cambios firmados con la llave del bus)
    M2-->>C: lock_token, exp, total_centavos, asientos
    C->>M3: orden cifrada que contiene el lock_token
    M3->>M2: POST /internal/lock-tokens/verify
    M2-->>M3: valid, lock_held, precios y total desde la BD de M2
    alt pago aprobado
        M3->>M4: POST /internal/emision/boletos (uno por asiento)
        M4->>M2: POST /internal/lock-tokens/verify
        M4->>M2: POST /internal/asientos/vendido
        M2->>DB: SELECT asiento FOR UPDATE, UPDATE a VENDIDO, COMMIT
        M2->>R: borra lock (compare-and-delete) y PUBLISH VENDIDO
    else pago rechazado
        M3->>M2: POST /internal/asientos/liberar (con lock_token recomendado)
        M2->>R: compare-and-delete de las llaves de ESE bloqueo
        M2->>DB: UPDATE a DISPONIBLE donde lock_jti coincide, COMMIT
        M2->>R: PUBLISH DISPONIBLE
    end
```

### 5.2 Expiración (RF-48)

1. Redis borra `lock:…` al vencer el TTL. A partir de ese instante **cualquiera puede volver a bloquear el asiento**, aunque la BD aún diga BLOQUEADO: el `UPDATE` de bloqueo acepta filas BLOQUEADO viejas.
2. Cada ~3 s, `barrido.py` (en cualquier réplica) lee los BLOQUEADO y hace `MGET` de sus llaves. Si una llave no existe o ya no tiene el valor `usuario|jti` de esa fila, hace `UPDATE … SET DISPONIBLE WHERE version = <leída>` y publica el cambio.
3. Si dos réplicas barren el mismo asiento, solo una gana el `UPDATE` (la otra ve otra `version`) y solo la que ganó publica el cambio.

### 5.3 WebSocket y fan-out entre réplicas (RF-47)

```mermaid
sequenceDiagram
    autonumber
    participant B as Navegador
    participant W as Réplica 1 (WebSocket)
    participant R as Redis
    participant X as Réplica 2
    participant DB as PostgreSQL

    B->>W: WS /ws/eventos/{id}
    W->>DB: el evento existe y no es BORRADOR
    W->>W: conn_id = 16 bytes aleatorios y map_key = HKDF(MAP_HMAC_KEY, salt=conn_id, info="mapa|"+id)
    W->>W: registra la conexión ANTES de leer el snapshot
    W-->>B: hello con conn_id y map_key
    W->>DB: lee el snapshot
    W-->>B: snapshot con sig = HMAC(map_key, canonical(payload))
    Note over B: importKey(map_key) y verify antes de pintar
    X->>DB: cambio de asiento y COMMIT
    X->>R: PUBLISH eventos:{id} con payload y sig del bus
    R-->>W: mensaje (suscripción eventos:*)
    W->>W: verifica la firma del bus y firma con la map_key de cada conexión
    W-->>B: seat_update con payload y sig
    Note over B: descarta si la firma falla o si version no es mayor
```

Detalles de diseño:

* **Un solo camino de entrega.** Incluso la réplica que hizo el cambio lo recibe de vuelta por Redis. Así todas las réplicas entregan los cambios en el mismo orden y sin duplicados.
* **Registrar antes del snapshot.** Ningún cambio posterior al snapshot se pierde. Si llega uno que ya estaba incluido, el cliente lo descarta porque su `version` no es mayor.
* **Una cola por conexión** (512 mensajes) con un único escritor. Un cliente lento no frena a los demás: si su cola se llena o no lee en 5 s, se cierra con código 1013 y al reconectar recibe un snapshot nuevo.
* El canal es **de solo lectura**: lo que mande el cliente se ignora.
* Un evento inexistente o en BORRADOR se rechaza en el handshake (cierre 4404 antes de `accept` → HTTP 403). Hay un tope de 2000 conexiones por evento y réplica.

## 6. Política criptográfica

### 6.1 Inventario de llaves

| Llave | Dónde vive | Para qué | Quién la conoce |
|---|---|---|---|
| `LOCK_HMAC_KEY` (32 B) | Key Vault → env | Firmar y verificar `lock_token` (RF-45) | **Solo M2** |
| `LOCK_HMAC_KEY_PREVIOUS` (opcional) | env | Aceptar tokens viejos durante una rotación | Solo M2 |
| `MAP_HMAC_KEY` (32 B, maestra) | Key Vault → env | Firmar el mapa REST (RF-46); IKM de HKDF | **Solo servidores M2** |
| `map_key` por conexión | memoria + navegador | Firmar los mensajes de UNA conexión WS (RF-47) | M2 y ese navegador |
| Llave del bus | memoria de cada réplica | Autenticar mensajes en Redis pub/sub | Réplicas de M2 |
| `INTERNAL_API_KEY` | env | Autenticar llamadas `/internal/…` | Todos los módulos |
| JWKS de M1 (ES256) | M1, caché 5 min | Validar JWT de usuarios | Público (llaves públicas) |

Las tres llaves derivadas se obtienen con **HKDF-SHA256**, cada una con su propio `info`, así ninguna llave se reutiliza para dos propósitos:

```
map_key     = HKDF(IKM=MAP_HMAC_KEY, salt=conn_id (16 bytes), info="mapa|" + evento_id, L=32)
llave_bus   = HKDF(IKM=MAP_HMAC_KEY, salt="boletos-m2-bus",   info="bus|eventos",       L=32)
kid         = b64u( SHA-256("boletos-m2-kid|" + llave)[0:8] )      ← identificador público, no revela la llave
```

### 6.2 `lock_token` (RF-45)

```
payload    = {"v":1, "jti":uuid4, "evento_id", "asiento_ids":[ordenados], "usuario_id": sub del JWT, "exp": unix}
lock_token = b64u(canonical(payload)) + "." + b64u(HMAC-SHA256(LOCK_HMAC_KEY, canonical(payload)))
```

**Qué protege:**

* **Integridad y autenticidad.** Nadie fuera de M2 puede fabricar un token ni cambiar un solo bit (asientos, dueño, `exp`) sin que la MAC falle. Aquí el HMAC **sí** da autenticidad, porque la llave la tiene **un solo** servicio. M3 y M4 no verifican por su cuenta: le preguntan a M2.
* **Vínculo con el dueño.** `usuario_id` es el `sub` del JWT verificado, nunca un campo del cliente. Un token robado no sirve sin la cuenta de su dueño: liberarlo exige el JWT de ese usuario, y M3 compara `usuario_id` con el usuario de la orden.
* **Vigencia.** `exp` sale del **reloj de Redis**, el mismo que hace vencer las llaves, así token y bloqueo caducan juntos.
* **Instancia exacta.** El `jti` distingue dos bloqueos del mismo usuario sobre los mismos asientos. Un token viejo no puede soltar ni “resucitar” un bloqueo nuevo.

**Qué NO protege (dicho con honestidad):**

* **No es confidencial.** El payload es base64url y cualquiera que tenga el token puede leerlo. No contiene secretos (solo IDs y `exp`).
* **No es prueba de pago** ni garantiza que el asiento siga apartado: para eso está `lock_held`, que se calcula en el momento de verificar.
* **No lleva `kid`** (el formato lo fija el contrato). En una rotación, la verificación prueba la llave actual y después la anterior.

**Cómo se verifica** (`crypto.verificar_lock_token`), en este orden y a propósito:

1. Tamaño máximo (2048) y exactamente un `.`.
2. base64url **estricto**: alfabeto url-safe, sin `=`, y que al recodificar dé el mismo texto. `urlsafe_b64decode` acepta por defecto caracteres basura, y eso daría muchas representaciones del mismo token (maleabilidad).
3. **MAC en tiempo constante** (`hmac.compare_digest`) contra la llave actual y, si existe, la anterior.
4. **Solo entonces** se interpreta el JSON. Nunca se parsean datos que no firmamos (“verificar y luego interpretar”).
5. Los bytes firmados deben ser exactamente `canonical(payload)`, y el esquema debe ser exacto: sin campos extra, UUID válidos, 1–6 asientos únicos y ordenados, `exp` entero (no `bool`).
6. Al final se revisa `exp`.

En `/internal/lock-tokens/verify`, `valid` es **seguro por omisión**: solo es `true` si el token es auténtico, no expiró, el evento está PUBLICADO, los asientos existen **y** `lock_held` es verdadero. `motivo` explica el primer fallo.

### 6.3 Mapa REST firmado (RF-46)

`sig = b64u(HMAC-SHA256(MAP_HMAC_KEY, canonical(payload)))` y `kid = kid(MAP_HMAC_KEY)`.

* **Protege** la integridad del snapshot **entre quienes tienen `MAP_HMAC_KEY`**, es decir, los servidores de M2. Sirve para auditar (“este mapa lo emitió M2 y no se alteró”) y para detectar alteraciones en tránsito entre servicios.
* **No lo puede verificar el navegador**: no tiene la llave maestra y nunca debe tenerla. Para el navegador, el mapa verificable es el `snapshot` del WebSocket, firmado con su `map_key`.

### 6.4 WebSocket con llave por conexión (RF-47)

**Por qué una llave distinta por conexión (HKDF) y no la maestra:**

1. **La maestra nunca sale del servidor.** Si un navegador queda comprometido, se pierde solo su `map_key`. HKDF es unidireccional: con ella no se recupera la maestra ni se derivan las de otros.
2. **No se pueden trasplantar mensajes.** Un `seat_update` firmado para la conexión A no verifica en la conexión B (salt distinto).
3. **Separación por evento.** Con `info="mapa|"+evento_id`, la misma `conn_id` produce otra llave para otro evento.
4. **Anti-replay y anti-reordenamiento** dentro de la conexión: cada asiento lleva `version` y el cliente descarta todo lo que no sea más nuevo.

**La limitación más importante (hay que decirla tal cual):**
el HMAC lo puede verificar quien tiene la llave, **y también fabricarlo**. La `map_key` viaja **en el mismo canal** (mensaje `hello`) que los mensajes que protege. Por eso, frente a un atacante activo que controla el canal (MITM), el HMAC **no aporta autenticidad**: ese atacante cambiaría la `map_key` del `hello` y firmaría lo que quisiera. Lo único que protege la autenticidad frente a la red es **TLS** (`wss://`, terminado en el gateway o ingress de Azure). El HMAC por conexión protege la **integridad en tránsito** frente a lo que no ve el `hello` (corrupción, bugs de intermediarios, mensajes inyectados por componentes que no tienen la llave) y da las propiedades 1–4 de arriba.

Si se quisiera **autenticidad real verificable por el navegador**, la alternativa correcta es una firma **asimétrica** (ECDSA P-256 con una llave pública fija en el frontend). Además se firmaría una vez por cambio, no una vez por conexión. No se eligió porque el contrato fija HMAC; queda como trabajo futuro (§12).

**Bus entre réplicas.** Los mensajes en `eventos:<id>` llevan `sig = HMAC(llave_bus, canonical(payload))`. Quien tenga acceso a Redis pero no a `MAP_HMAC_KEY` no puede inyectar cambios falsos en todos los navegadores. Los mensajes con firma inválida, o cuyo `evento_id` no coincide con el canal, se descartan y se registran. *No impide re-publicar* un mensaje auténtico viejo, pero su `version` ya es vieja y los clientes lo descartan.

### 6.5 Comparaciones en tiempo constante

Una comparación con `==` termina en el primer byte distinto. El tiempo de respuesta filtraría cuántos bytes de una firma “van bien”, y con eso se podría construir una firma válida byte por byte. Por eso:

* Servidor: `hmac.compare_digest` en el `lock_token`, en el bus y en `X-Internal-Key` (`boletos_common.auth.require_internal`).
* Navegador: `crypto.subtle.verify("HMAC", …)`, que compara internamente en tiempo constante. **No** hay que calcular la firma y compararla con `===`.

### 6.6 Canonicalización y formatos

* Todo lo firmado usa `canonical_json` (llaves ordenadas, sin espacios, UTF-8).
* Los payloads que verifica el **navegador** contienen solo **texto ASCII y enteros** (IDs, estados, versiones y `ts` en segundos). Así la forma canónica es idéntica en Python y en JavaScript. Se evitan los flotantes, cuya representación difiere entre lenguajes.
* `sig` y `conn_id` en base64url sin padding (`b64u`). `map_key` en **base64 estándar** (el contrato dice `b64(…)`; en JS se decodifica con `atob`).

### 6.7 Aleatoriedad

`conn_id` = `secrets.token_bytes(16)`; `jti`, IDs y `ticket_id` = `uuid4` (generador del sistema operativo). Nunca se usa `random`.

### 6.8 Rotación de llaves

| Llave | Procedimiento | Efecto |
|---|---|---|
| `LOCK_HMAC_KEY` (rutina) | 1) `LOCK_HMAC_KEY_PREVIOUS = actual`, `LOCK_HMAC_KEY = nueva` y reiniciar réplicas. 2) Pasado `LOCK_TTL_SECONDS` (10 min), quitar `…_PREVIOUS`. | Los tokens nuevos se firman con la nueva. Los vivos siguen verificando hasta expirar. |
| `LOCK_HMAC_KEY` (compromiso) | Cambiarla **sin** `…_PREVIOUS`. | Todos los tokens vivos quedan inválidos al instante. Los usuarios vuelven a bloquear (los locks de Redis vencen solos). |
| `MAP_HMAC_KEY` | Cambiarla en todas las réplicas a la vez y reiniciar. | Las conexiones nuevas reciben llaves derivadas nuevas y el `kid` cambia. Mientras convivan réplicas con llaves distintas, los mensajes del bus de la otra versión se descartan; los clientes se resincronizan al reconectar. |
| `INTERNAL_API_KEY` | Compartida por los 6 módulos: se rota en todos a la vez. | — |

## 7. Concurrencia y consistencia

### 7.1 Por qué el script Lua “todo o nada” impide la doble reserva

Redis ejecuta los comandos **de uno en uno**, y un script Lua corre de forma **atómica**: mientras se ejecuta, ningún otro cliente intercala comandos. `LUA_BLOQUEAR` tiene dos fases dentro del mismo script:

1. **Leer:** `EXISTS` en cada `lock:…`. Si alguno existe, regresa `OCUPADO` **sin escribir nada**.
2. **Escribir:** `SET lock:… "<usuario>|<jti>" NX EX <TTL>` para todos (el `NX` sobra porque la fase 1 ya lo garantizó, pero se deja como cinturón de seguridad), más el registro en `uheld:…`.

Contraejemplo sin atomicidad (N `SET NX` sueltos): A pide {1,2} y B pide {2,1}.

| Paso | A | B |
|---|---|---|
| 1 | `SET 1 NX` ✔ | |
| 2 | | `SET 2 NX` ✔ |
| 3 | `SET 2 NX` ✘ | |
| 4 | | `SET 1 NX` ✘ |

Ambos quedan con bloqueos **parciales** que nadie pidió, o ambos deshacen y fallan (no gana nadie). Con `MULTI/EXEC` tampoco basta, porque dentro de la transacción no se puede decidir “escribo solo si todos están libres”. Con Lua, uno ve todo libre y lo toma todo, y el otro ve algo ocupado y no toma nada.

**Segunda barrera en la BD.** Después de Redis, el `UPDATE … WHERE estado <> 'VENDIDO' RETURNING` debe afectar **todas** las filas. Si no, se deshace el bloqueo de Redis y se responde 409. Esto cubre la carrera “se vendió justo entre mi lectura y mi escritura”.

**Pruebas:**
* `test_concurrencia_mismos_asientos_un_solo_ganador`: 30 hilos, mismos 3 asientos → 1×200 y 29×409.
* `test_concurrencia_traslapes_aleatorios_sin_doble_reserva`: 40 hilos, subconjuntos aleatorios. Ningún asiento queda en dos bloqueos y Redis y la BD coinciden con los ganadores.
* `test_concurrencia_script_lua_directo`: 50 hilos contra el script.
* `test_traslape_parcial_no_bloquea_nada`.
* En vivo (prueba de humo): 40 compradores por HTTP real contra **dos réplicas** → exactamente 1 ganador.

### 7.2 Orden de operaciones BD ↔ Redis

| Operación | 1º | 2º | 3º | Por qué ese orden |
|---|---|---|---|---|
| Bloquear | Redis (Lua) | BD (`UPDATE` condicional) | firmar token + publicar | Redis decide quién gana. El token solo existe si ambos confirmaron. |
| Liberar (dueño / M3) | Redis compare-and-delete con `usuario\|jti` | BD `WHERE lock_jti = jti` | publicar | Nunca se suelta el bloqueo de otra persona. |
| Vender (M4) | BD `FOR UPDATE` → VENDIDO → COMMIT | borrar lock en Redis | publicar | VENDIDO es lo definitivo. Si el proceso muere entre pasos, el lock vence solo y la BD ya dice VENDIDO. |
| Expirar (barrido) | Redis ya lo borró (TTL) | BD `WHERE version = leída` | publicar | No pisa un bloqueo nuevo que se haya creado en medio. |
| Cancelar evento | BD `FOR UPDATE` → CANCELADO | borrar locks del evento | reconciliar + publicar | Los bloqueos en curso (con `FOR SHARE`) terminan antes. Los que llegan después ven CANCELADO. |

**Siempre se publica por WebSocket después del COMMIT:** nunca se anuncia un cambio que podría revertirse.

### 7.3 Carreras analizadas

| # | Carrera | Resultado | Mecanismo | Prueba |
|---|---|---|---|---|
| 1 | Dos compradores, mismos asientos, al mismo tiempo | Gana exactamente uno | Lua atómico | `test_concurrencia_*` |
| 2 | Bloqueo mientras el asiento se está vendiendo | 409; Redis se deshace | `UPDATE … estado <> 'VENDIDO'` + rowcount | `test_vendido_es_definitivo` |
| 3 | El barrido lee un lock vencido y otro comprador bloquea en medio | El nuevo bloqueo se respeta | `UPDATE … WHERE version = leída` | `test_barrido_no_pisa_un_bloqueo_nuevo` |
| 4 | Un token viejo intenta liberar un bloqueo nuevo | No libera nada | compare-and-delete con `usuario\|jti` | `test_token_viejo_no_libera_bloqueo_nuevo` |
| 5 | El pago de A falla tarde, cuando B ya tiene el asiento | Con `lock_token`/`usuario_id` no se toca a B | liberación selectiva | `test_liberar_con_lock_token_no_toca_bloqueo_ajeno` |
| 6 | Cancelación del evento contra bloqueos en curso | Nadie bloquea un evento cancelado | `FOR SHARE` (bloqueo) / `FOR UPDATE` (cancelar) | `test_cancelar_libera_bloqueos_y_bloquea_ventas` |
| 7 | M4 vende asiento por asiento de una compra múltiple | El token sigue `lock_held` para los que faltan | VENDIDO con `lock_jti` del mismo token cuenta como retenido | `test_compra_multiple_lock_held_tras_vender_el_primero` |
| 8 | Dos `vendido` simultáneos del mismo asiento | Uno aplica; el otro es idempotente o 409 | `FOR UPDATE` + `UNIQUE(ticket_id)` + trigger | `test_vendido_es_definitivo` |
| 9 | Conectar al WS mientras cambian asientos | No se pierde ningún cambio | registro antes del snapshot + `version` | `test_ws_hello_snapshot_y_updates_firmados` |
| 10 | Varias réplicas barriendo a la vez | Un solo cambio y un solo aviso | `WHERE version = leída` | `test_barrido_directo_respeta_vigentes_y_vendidos` |
| 11 | Dos réplicas arrancando con `DEMO_SEED=1` | Un solo evento demo | `pg_advisory_xact_lock` | prueba de humo (2 réplicas) |

### 7.4 Fallos parciales

* **Muere el proceso entre el Lua y el UPDATE.** Queda una llave en Redis con la BD en DISPONIBLE, y no se emitió token. El asiento se ve libre pero da 409 hasta que vence el TTL. Es seguro: no hay doble reserva.
* **Muere entre el COMMIT de VENDIDO y el borrado en Redis.** La llave vence sola y la BD impide volver a bloquear.
* **Falla el `PUBLISH`.** La BD ya es correcta; los navegadores lo ven al reconectar (snapshot).
* **El barrido no corre.** El mapa muestra BLOQUEADO de más, pero **bloquear funciona**, porque Redis ya está libre y el `UPDATE` acepta BLOQUEADO viejos.
* **Redis caído.** El bloqueo responde **503** (falla cerrado). Nunca se bloquea “solo en la BD”, porque eso permitiría dobles reservas entre réplicas (`test_redis_caido_falla_cerrado`).
* **Redis reinicia sin persistencia.** Se pierden los bloqueos temporales: el barrido regresa los BLOQUEADO a DISPONIBLE y los tokens vivos pasan a `lock_held=false`. Nunca se pierde una venta, porque VENDIDO vive en PostgreSQL.

### 7.5 Anti-acaparamiento

* Máximo **6 asientos simultáneos por usuario y evento** (`MAX_ASIENTOS_POR_USUARIO`). Se revisa dentro del mismo script Lua (ZSET `uheld:`), así que es atómico aunque el usuario mande muchas peticiones en paralelo.
* Máximo **30 intentos de bloqueo por minuto** por usuario (`BLOQUEOS_POR_MINUTO`) → 429. Frena bots que “barren” el mapa.

## 8. Cobertura de requisitos (RF-41 a RF-48)

> El contrato no etiqueta RF-43. Aquí se asume “detalle del evento con zonas y asientos”; conviene confirmarlo con el listado oficial de RF.

| RF | Qué cubre | Código | Pruebas |
|---|---|---|---|
| RF-41 | Alta, edición, publicación y cancelación de eventos (admin); zonas, precios y generación de asientos | `servicio.crear_evento`, `crear_zonas_y_asientos`, `actualizar_evento`, `publicar_evento`, `cancelar_evento`; `routes_eventos.py`; `schemas.EventoIn` | `test_eventos.py`: `test_crear_evento_genera_zonas_y_asientos`, `test_crear_evento_solo_admin`, `test_crear_evento_validaciones`, `test_crear_evento_demasiados_asientos`, `test_crear_evento_fecha_pasada`, `test_publicar_editar_cancelar`, `test_cancelar_libera_bloqueos_y_bloquea_ventas`, `test_no_cambiar_horario_con_boletos_vendidos`, `test_seed_demo_idempotente` |
| RF-42 | Cartelera: solo PUBLICADO, con capacidad, disponibles y precio desde; `?todos=1` admin | `servicio.cartelera`; `GET /api/eventos` | `test_cartelera_solo_publicados`, `test_cartelera_agregados`, `test_cartelera_con_token_vencido_sigue_publica` |
| RF-43 *(inferido)* | Detalle del evento con zonas y asientos; BORRADOR invisible | `servicio.detalle_evento`, `obtener_evento_visible` | `test_detalle_borrador_solo_admin`, `test_detalle_publico`, `test_detalle_y_mapa_reflejan_bloqueo` |
| RF-44 | Bloqueo atómico todo o nada de 1–6 asientos con Redis `SET NX EX` + Lua; dueño = `sub` del JWT | `locks.LUA_BLOQUEAR`, `servicio.bloquear` | `test_bloqueo_feliz_y_token_verifica`, `test_bloqueo_roles`, `test_bloqueo_validaciones`, `test_asiento_ocupado_409`, `test_traslape_parcial_no_bloquea_nada`, `test_concurrencia_*` (3), `test_limite_por_usuario_anti_acaparamiento`, `test_limite_de_intentos_por_minuto`, `test_redis_caido_falla_cerrado` |
| RF-45 | `lock_token` HMAC-SHA256; verificación interna con `lock_held`, precios y total | `crypto.emitir_lock_token`, `verificar_lock_token`; `servicio.verificar_token` | `test_bloqueo_feliz_y_token_verifica`, `test_token_alterado_rechazado` (12 variantes), `test_token_expirado`, `test_rotacion_de_llave` |
| RF-46 | Snapshot del mapa firmado con `MAP_HMAC_KEY` | `servicio.construir_snapshot`, `routes_eventos.mapa_evento`, `crypto.firmar_payload`, `key_id` | `test_mapa_firmado_verifica_y_detecta_alteracion`, `test_funciones_de_firma_del_servicio` |
| RF-47 | WebSocket: `hello` con llave HKDF por conexión, `snapshot` y `seat_update` firmados; Redis pub/sub entre réplicas | `routes_ws.py`, `realtime.py`, `crypto.derivar_llave_conexion`, `llave_bus` | `test_ws_hello_snapshot_y_updates_firmados`, `test_ws_llaves_distintas_por_conexion`, `test_ws_llave_ligada_al_evento`, `test_ws_solo_recibe_su_evento`, `test_ws_evento_borrador_o_inexistente_rechazado`, `test_ws_mensajes_del_cliente_se_ignoran`, `test_bus_redis_otra_replica_y_mensaje_falso` |
| RF-48 | Liberación (dueño y pago fallido), expiración automática cada 3 s, VENDIDO definitivo | `servicio.liberar_por_dueno`, `liberar_interno`, `marcar_vendido`, `reconciliar`; `barrido.py`; trigger en `models.py` | `test_liberar_solo_dueno`, `test_token_viejo_no_libera_bloqueo_nuevo`, `test_liberar_por_pago_fallido_contrato_minimo`, `test_liberar_con_lock_token_no_toca_bloqueo_ajeno`, `test_vendido_es_definitivo`, `test_trigger_impide_revertir_vendido_en_bd`, `test_compra_multiple_lock_held_tras_vender_el_primero`, `test_venta_ajena_invalida_el_bloqueo_de_otro`, `test_expiracion_real_por_ttl_y_aviso_por_ws`, `test_barrido_directo_respeta_vigentes_y_vendidos`, `test_barrido_no_pisa_un_bloqueo_nuevo`, `test_tarea_de_barrido_activa` |
| (interno) | `X-Internal-Key` obligatoria; capacidad para M6 | `routes_internal.py` (dependencia en el router) | `test_internos_exigen_llave` (12 combinaciones), `test_internos_no_aceptan_jwt_de_admin`, `test_capacidad` |

## 9. Decisiones y diferencias respecto a CONTRATOS.md

Ninguna cambia rutas ni nombres de campos existentes. Todo lo agregado es **aditivo** u **opcional**.

| # | Decisión | Por qué |
|---|---|---|
| 1 | El valor de `lock:<evento>:<asiento>` es `"<usuario_id>\|<jti>"` (el contrato dice `<user_id>`). Es interno de M2. | Identifica la instancia exacta del bloqueo (compare-and-delete preciso, `lock_held` exacto). |
| 2 | Columna extra `asiento.lock_jti`. | Liga la fila de la BD con el bloqueo exacto; la usan el barrido, la liberación y `lock_held`. |
| 3 | `version` por asiento en el snapshot y en el detalle; `imagen_url` en la cartelera; `capacidad`, `disponibles`, `precio_desde` y `creado_en` en el detalle. | El cliente necesita la versión por asiento para ordenar los `seat_update`. |
| 4 | El `snapshot` del WS se firma con la `map_key` de la conexión (el contrato no lo especifica). | Es lo único que el navegador puede verificar. |
| 5 | `map_key` en base64 **estándar**. `conn_id` = b64u de 16 bytes. El salt de HKDF son esos 16 bytes. `ts` = segundos Unix (entero). | Lectura literal del contrato (`b64(…)`); enteros para que la canonicalización coincida en JS. |
| 6 | `valid` solo es `true` si además `lock_held` es verdadero, el token no expiró y el evento está PUBLICADO. Un token expirado → `valid:false`, motivo “El bloqueo expiró”. | Seguro por omisión: un consumidor que solo revise `valid` no se equivoca. |
| 7 | `lock_held` cuenta como retenidos los asientos ya **VENDIDO con el mismo `jti`**. | Compras de varios asientos: M4 marca uno por uno. |
| 8 | `/internal/asientos/liberar` acepta `lock_token` y `usuario_id` **opcionales**. Responde `{evento_id, liberados, ignorados}`. | Evita soltar el bloqueo de otra persona cuando el pago falla tarde. Sin ellos se comporta como dice el contrato. |
| 9 | `/internal/asientos/vendido` acepta `lock_token` **opcional**. Es idempotente con el mismo `ticket_id`; otro `ticket_id` → 409. Responde `{evento_id, asiento_id, estado, ticket_id, version}`. | Liga la venta al bloqueo pagado. Los reintentos de M4 son seguros. |
| 10 | Límite anti-acaparamiento de 6 asientos simultáneos por usuario y evento, y 30 intentos por minuto (429). | Sin esto, un bot con varias peticiones de 6 se apartaría todo el recinto. |
| 11 | Validaciones de evento: fecha no pasada, `hora_fin > hora_inicio` (no cruza medianoche), una fila en una sola zona, máximo 5000 asientos, precio ≥ 1 centavo, `imagen_url` solo http(s) (evita XSS con `javascript:`), `extra="forbid"` (evita mandar `estado` al crear). | Integridad de datos y seguridad. |
| 12 | `PUT` es parcial. No se edita un CANCELADO. No se cambian fecha ni horas si ya hay vendidos (los boletos de M4 llevan esos datos firmados). Zonas y precios no son editables. | Coherencia con boletos ya emitidos y con lo que el comprador vio. |
| 13 | BORRADOR → 404 para no admins (detalle, mapa, WS). `?todos=1` sin admin → 401/403 (no se ignora en silencio). | No revelar eventos no publicados. |
| 14 | Variables opcionales nuevas: `LOCK_HMAC_KEY_PREVIOUS`, `MAX_ASIENTOS_POR_USUARIO`, `BLOQUEOS_POR_MINUTO`, `SWEEP_INTERVAL_SECONDS`, `ZONA_HORARIA` (por defecto `America/Mexico_City`), `WS_MAX_CONEXIONES_POR_EVENTO`. | Rotación de llaves y ajustes de operación. |
| 15 | Redis caído → 503 en español. | Fallar cerrado. |
| 16 | Bloquear responde 200; crear evento responde 201. | El contrato no fija los códigos de éxito. |

**Recomendaciones para otros módulos:**

* **M3:** enviar `lock_token` en `/internal/asientos/liberar`. Basta con revisar `valid`, que ya implica `lock_held`. Comparar `payload.usuario_id` con el `sub` del comprador.
* **M4:** enviar `lock_token` en `/internal/asientos/vendido`. Si un pago se confirma **después** de `exp`, `verify` responde `valid:false` (expiró): M4/M3 deben decidir (reembolso o emitir de todos modos, apoyándose en `UNIQUE(evento_id, asiento_id)` de M4).

## 10. Cómo ejecutar y probar

```bash
scripts/dev-infra.sh                       # PostgreSQL + Redis locales y .env.dev (idempotente)
scripts/run-service.sh catalog             # http://127.0.0.1:8002  (documentación OpenAPI en /docs)

# Pruebas (BD catalog_test recreada en cada corrida, Redis base 15)
PYTHONPATH=common:services/catalog python3 -m pytest -q services/catalog/tests
```

Resultado actual: **86 pruebas, todas pasan (~8 s)**, estables en corridas repetidas. Organización:

| Archivo | Qué prueba |
|---|---|
| `tests/test_eventos.py` | RF-41/42/43, validaciones, ciclo de vida, semilla demo |
| `tests/test_bloqueos.py` | RF-44/45: camino feliz, roles, todo o nada, concurrencia, tokens alterados, liberación del dueño, rotación |
| `tests/test_internos.py` | `X-Internal-Key`, pago fallido, VENDIDO definitivo (incluido el trigger), compras múltiples, capacidad |
| `tests/test_mapa_ws.py` | RF-46/47: firma del mapa, HKDF, snapshot y updates firmados, aislamiento por conexión y evento, bus Redis |
| `tests/test_expiracion.py` | RF-48: expiración real por TTL con aviso por WS, barrido idempotente, carrera barrido vs. bloqueo nuevo |

Las pruebas verifican las firmas **con código independiente** (`hmac` + `cryptography` directamente), igual que lo haría el navegador. No reutilizan las funciones del servicio.

Variables de entorno de M2: `DATABASE_URL`, `REDIS_URL`, `INTERNAL_API_KEY`, `IDENTITY_URL`, `LOCK_HMAC_KEY`, `MAP_HMAC_KEY`, `LOCK_TTL_SECONDS` (600), `DEMO_SEED`, más las opcionales de §9 #14.

**Prueba de humo en vivo** (realizada): dos réplicas de uvicorn con la misma BD y Redis, y un stub de JWKS en lugar de M1. Se comprobaron 31 puntos:

* evento demo único aunque arrancaron dos réplicas a la vez;
* crear y publicar evento; mapa firmado;
* WS en la réplica 1 recibiendo, por Redis, los cambios hechos en la réplica 2, todos con firma válida;
* traslape parcial → 409; `verify`; token alterado; liberar con otro usuario → 403;
* VENDIDO; expiración real (TTL 4 s) anunciada por WS;
* 40 compradores concurrentes → 1 ganador.

## 11. Guía para el frontend: verificar el mapa con WebCrypto

```js
// JSON canónico idéntico a boletos_common.canonical_json (los payloads del mapa solo traen ASCII y enteros)
function canonical(v) {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v && typeof v === "object")
    return "{" + Object.keys(v).sort().map(k => JSON.stringify(k) + ":" + canonical(v[k])).join(",") + "}";
  return JSON.stringify(v);
}
const b64uBytes = s => Uint8Array.from(
  atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4)), c => c.charCodeAt(0));

let llave = null;            // CryptoKey de ESTA conexión (no exportable, solo "verify")
const versiones = {};        // asiento_id -> última versión pintada

ws.onmessage = async ({ data }) => {
  const m = JSON.parse(data);
  if (m.type === "hello") {
    const cruda = Uint8Array.from(atob(m.map_key), c => c.charCodeAt(0));   // map_key viene en base64 estándar
    llave = await crypto.subtle.importKey("raw", cruda, { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    return;
  }
  const ok = llave && await crypto.subtle.verify("HMAC", llave, b64uBytes(m.sig),
                                                 new TextEncoder().encode(canonical(m.payload)));
  if (!ok) return;                                   // firma inválida: se descarta sin pintar
  if (m.type === "snapshot") {
    for (const a of m.payload.asientos) { versiones[a.id] = a.version; pintar(a.id, a.estado); }
  } else if (m.type === "seat_update") {
    const p = m.payload;
    if (p.version <= (versiones[p.asiento_id] ?? -1)) return;   // viejo o repetido (anti-replay)
    versiones[p.asiento_id] = p.version; pintar(p.asiento_id, p.estado);
  }
};
ws.onclose = () => setTimeout(reconectar, 1000);      // 1013 = saturado: reconectar trae un snapshot nuevo
```

WebCrypto exige un contexto seguro (HTTPS o `localhost`). En producción la URL es `wss://…/ws/eventos/{id}`.

## 12. Limitaciones conocidas

* **Autenticidad del mapa frente a un MITM:** depende de TLS, no del HMAC (§6.4). Mejora posible: firmar con ECDSA P-256 y fijar la llave pública en el frontend.
* **Pago que se confirma después de `exp`:** `verify` lo reporta como expirado. La política (reembolso o emisión) corresponde a M3/M4.
* **Liberación interna sin `lock_token` ni `usuario_id`** (la forma mínima del contrato): en la carrera del §7.3 #5, podría soltar el bloqueo de quien tomó el asiento después. Por eso se recomienda que M3 mande el `lock_token`.
* **Redis con réplica asíncrona** (failover): un bloqueo recién creado podría perderse en el cambio de nodo. No habría doble **venta** (M4 tiene `UNIQUE(evento_id, asiento_id)` y M2 el trigger), pero sí un posible cobro que habría que reembolsar.
* **WebSocket:** no se valida `Origin`. No hace falta para el riesgo de CSWSH porque el canal es público, de solo lectura y sin cookies, pero se podría restringir a `PUBLIC_BASE_URL`. Tampoco hay límite de conexiones por IP; eso queda para el gateway o ingress.
* **Zonas y precios no editables** después de crear el evento: para corregirlos hay que crear otro evento en BORRADOR.
* Eventos que cruzan la medianoche no se soportan (`hora_fin > hora_inicio`).

## 13. Preguntas probables del jurado

**¿Cómo garantizan que dos personas no compren el mismo asiento?**
Con tres capas.
1. El script Lua es atómico: solo uno obtiene el bloqueo.
2. La BD solo cambia filas que no están VENDIDO y exige que cambien todas.
3. VENDIDO es definitivo por un trigger de PostgreSQL, y M4 tiene `UNIQUE(evento_id, asiento_id)`.

Hay pruebas con 30, 40 y 50 hilos, y en vivo con dos réplicas.

**¿Por qué HMAC y no una firma digital para el `lock_token`?**
Porque quien firma y quien verifica es el mismo servicio (M2). Con una sola parte, el HMAC da integridad y autenticidad, y es mucho más barato. M3 y M4 verifican preguntándole a M2, así que la llave no sale de M2.

**Si el navegador tiene la `map_key`, ¿no puede falsificar mensajes?**
Sí, pero solo para sí mismo: se engañaría a sí mismo. No puede afectar a otros usuarios porque cada conexión tiene su propia llave derivada. Contra un atacante de red, la protección real es TLS (§6.4).

**¿Para qué HKDF?**
Para derivar de una sola llave maestra muchas llaves independientes: una por conexión y evento, y una para el bus. Así la maestra nunca sale del servidor y comprometer una llave derivada no compromete las demás.

**¿Qué pasa si se cae Redis?**
El bloqueo responde 503: se falla cerrado y nunca se bloquea “solo en la BD”. Las ventas ya hechas no se afectan. Al volver Redis, el barrido limpia los BLOQUEADO huérfanos.

**¿Qué pasa si alguien manipula el `lock_token` para pagar menos?**
No puede. La MAC falla con cualquier cambio. Además, el total nunca sale del token ni del cliente: M2 lo calcula con los precios de su BD en cada verificación.

**¿Por qué `compare_digest`?**
Para que el tiempo de comparación no revele cuántos bytes de la firma son correctos (ataque de temporización).
