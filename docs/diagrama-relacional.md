# Diagrama relacional del sistema de boletaje

Estructura consultada en los contenedores Docker el 3 de diciembre de 2026. Se muestran las tablas
del negocio y sus campos principales; se omiten migraciones, colas y cachés del framework.
Los nombres de campos corresponden al esquema instalado. PK identifica la clave primaria y FK
una restricción de clave foránea existente en SQL.

## Cómo se conectan los módulos

Las líneas continuas representan claves foráneas SQL. Las discontinuas representan enlaces por
identificadores y APIs o sincronización; no implican una clave foránea entre bases distintas.

```mermaid
flowchart LR
    subgraph DB12["PostgreSQL · boletera"]
        U["M1 · auth.users<br/>id PK · email · role · status"]
        R["M1 · auth.refresh_tokens<br/>id PK · user_id FK"]
        E["M2 · catalog.evento<br/>id PK · nombre · fecha · estado"]
        Z["M2 · catalog.zona<br/>id PK · evento_id FK · precio_centavos"]
        A["M2 · catalog.asiento<br/>id PK · evento_id FK · zona_id FK · ticket_id"]
        R -->|user_id| U
        Z -->|evento_id| E
        A -->|evento_id| E
        A -->|"zona_id + evento_id"| Z
    end
    subgraph DB3["SQLite · modulo3.sqlite"]
        O["M3 · m3_orden_pago<br/>id PK · buyer_id · event_id · asientos · amount_minor"]
        P["M3 · m3_transaccion_pago<br/>id PK · orden_pago_id FK · status"]
        P -->|orden_pago_id| O
    end
    subgraph DB4["PostgreSQL · ticket_engine"]
        C["M4 · payment_confirmations<br/>payment_id PK · reservation_id · buyer_id"]
        D["M4 · reservation_details<br/>reservation_id PK · event_id · seat_id"]
        T["M4 · tickets<br/>ticket_id PK · payment_id · buyer_id · seat_id · status"]
        I["M4 · ticket_entries<br/>ticket_id PK/FK · gate_id · used_at"]
        I -->|ticket_id| T
        T -.->|payment_id| C
        T -.->|reservation_id| D
    end
    subgraph DB6["PostgreSQL · stc_modulo6"]
        K["M6 · pki_keys<br/>id PK · curve · certificate_fingerprint"]
        E6["M6 · events<br/>id PK · key_id FK · name · total_capacity"]
        T6["M6 · tickets<br/>ticket_id PK · event_id FK · status · used_at"]
        L["M6 · audit_ledger<br/>block_index PK · ticket_id · event_id · validation_result"]
        E6 -->|key_id| K
        T6 -->|event_id| E6
        L -.->|ticket_id| T6
    end
    W["M5 · IndexedDB walletDB<br/>tickets: ticketId · status · ciphertext"]
    O -.->|"buyer_id / JWT de M1"| U
    O -.->|"event_id / API"| E
    O -.->|"seat_id y asientos / bloqueo M2"| A
    O -.->|"confirmación de pago / webhook"| C
    D -.->|"seat_id / reserva"| A
    T -.->|"buyer_id / titular"| U
    T -.->|"ticketId / API Wallet"| W
    T -.->|"ticket_id / padrón M4"| T6
    E -.->|"id / sincronización M2"| E6
    T6 -.->|"ingreso confirmado / API M4"| I
```

`m3_orden_pago.asientos` contiene la lista de asientos de una orden múltiple. M3 conserva también
`seat_id` para el flujo de un asiento. No existe una tabla SQL independiente de líneas de orden.
Las reservas temporales de M2 usan Redis; no existe una tabla SQL de reservas en `catalog`.

## M1 y M2: claves foráneas físicas en boletera

```mermaid
erDiagram
    AUTH_USERS ||--o{ AUTH_REFRESH_TOKENS : "user_id"
    CATALOG_EVENTO ||--o{ CATALOG_ZONA : "evento_id"
    CATALOG_EVENTO ||--o{ CATALOG_ASIENTO : "evento_id"
    CATALOG_ZONA ||--o{ CATALOG_ASIENTO : "zona_id + evento_id"
    AUTH_USERS {
        uuid id PK
        varchar email
        varchar nombre
        varchar role
        varchar status
    }
    AUTH_REFRESH_TOKENS {
        uuid id PK
        uuid user_id FK
        uuid family_id
        timestamp expires_at
        timestamp revoked_at
    }
    CATALOG_EVENTO {
        uuid id PK
        varchar nombre
        date fecha
        time hora_inicio
        time hora_fin
        varchar estado
    }
    CATALOG_ZONA {
        uuid id PK
        uuid evento_id FK
        varchar nombre
        int precio_centavos
        varchar color
    }
    CATALOG_ASIENTO {
        uuid id PK
        uuid evento_id FK
        uuid zona_id FK
        varchar fila
        int numero
        varchar estado
        uuid ticket_id
    }
```

La FK compuesta `(zona_id, evento_id) → zona(id, evento_id)` garantiza que la zona del asiento
pertenezca a ese mismo evento. `ticket_id` enlaza con M4 por la aplicación, sin FK entre bases.

## M3, M4 y M6: claves foráneas físicas

```mermaid
erDiagram
    M3_ORDEN_PAGO ||--o{ M3_TRANSACCION_PAGO : "orden_pago_id"
    M4_TICKETS ||--o| M4_TICKET_ENTRIES : "ticket_id"
    M6_PKI_KEYS o|--o{ M6_EVENTS : "key_id opcional"
    M6_EVENTS ||--o{ M6_TICKETS : "event_id"
    M3_ORDEN_PAGO {
        varchar id PK
        varchar reservation_id
        varchar buyer_id
        varchar event_id
        varchar seat_id
        text asientos
        int amount_minor
        varchar status
    }
    M3_TRANSACCION_PAGO {
        varchar id PK
        varchar orden_pago_id FK
        varchar stripe_payment_intent_id
        varchar status
    }
    M4_TICKETS {
        uuid ticket_id PK
        varchar payment_id
        varchar reservation_id
        varchar event_id
        varchar buyer_id
        varchar seat_id
        varchar status
    }
    M4_TICKET_ENTRIES {
        uuid ticket_id PK,FK
        varchar gate_id
        varchar scanner_id
        timestamp used_at
    }
    M6_PKI_KEYS {
        varchar id PK
        varchar curve
        varchar certificate_fingerprint
    }
    M6_EVENTS {
        varchar id PK
        varchar key_id FK
        varchar name
        int total_capacity
    }
    M6_TICKETS {
        varchar ticket_id PK
        varchar event_id FK
        varchar section
        varchar seat_row
        varchar seat_number
        varchar status
        timestamp used_at
    }
```

Un boleto de M4 tiene como máximo una fila en `ticket_entries`: `ticket_id` es a la vez PK y FK.
El registro de intentos de M6 (`audit_ledger`) no tiene FK hacia boletos; puede conservar intentos
rechazados que no corresponden a un boleto conocido.

## Otras tablas de negocio y almacenamiento local

| Ubicación | Tabla / almacén | Clave primaria | Relación relevante |
|---|---|---|---|
| M1 · `auth` | `devices` | `id` | `cert_serial` y `enrolled_by` son referencias de aplicación, sin FK SQL. |
| M1 · `auth` | `enrollment_codes` | `id` | `created_by` referencia de aplicación al administrador. |
| M1 · `auth` | `certificates` | `serial` | Certificados de usuarios, servicios y dispositivos; sin FK declaradas. |
| M1 · `auth` | `ca_keys` | `name` | Autoridades certificadoras; sin FK declaradas. |
| M1 · `auth` | `signing_keys` | `kid` | Claves de firma de JWT; sin FK declaradas. |
| M1 · `auth` | `audit_log` | `id` | `actor`, `target` y `correlation_id` describen acciones; sin FK. |
| M1 · `shared` | `v_usuarios` | — | Vista compartida, no una tabla adicional de usuarios. |
| M3 · SQLite | `m3_evento_webhook` | `id` | `stripe_payment_intent_id` enlaza por aplicación; sin FK. |
| M4 · PostgreSQL | `payment_confirmations` | `payment_id` | Relación de aplicación con `tickets.payment_id`. |
| M4 · PostgreSQL | `reservation_details` | `reservation_id` | Relación de aplicación con `tickets.reservation_id`. |
| M6 · PostgreSQL | `audit_ledger` | `block_index` | Cadena de auditoría mediante `prev_hash` y `block_hash`. |
| M5 · IndexedDB | `tickets` | `ticketId` | Copia local cifrada del boleto de M4. |
| M5 · IndexedDB | `keys` | `id` | Claves locales; sin FK relacionales. |

Los esquemas `payments`, `tickets`, `access` y `trust` de `boletera` están preparados pero sin
tablas. No sustituyen los almacenes activos de M3, M4 y M6. `shared` contiene la vista indicada.

Verificación: metadatos de columnas y PK/FK de PostgreSQL, `pg_get_constraintdef`, definición de
las tablas de SQLite en modo de solo lectura y esquema de Dexie en `modulos/m5-wallet/src/js/storage.js`.
No se consultaron filas de compradores ni valores criptográficos para construir este diagrama.
