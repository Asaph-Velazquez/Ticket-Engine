"""Bitácora de seguridad encadenada por hash (RF-18).

Cada evento guarda:
- `entrada`: el objeto JSON del evento (lo que se hashea, en JSON canónico).
- `prev_hash`: el `entry_hash` del evento anterior (el primero apunta al GENESIS de 64 ceros).
- `entry_hash = SHA-256(prev_hash || canonical(entrada))` (`boletos_common.ledger.chain_hash`).
- `mac = HMAC-SHA256(K_bitácora, entry_hash)` con una llave derivada de PKI_KEK.

¿Por qué ambas cosas? La cadena de hashes detecta cualquier modificación, inserción o borrado intermedio,
porque cambiar un evento rompe el `prev_hash` de todos los siguientes. Pero quien tenga acceso de escritura a la
BD podría recalcular *toda* la cadena; el HMAC lo impide, porque sin la llave (que vive fuera de la BD) no puede
generar MAC válidos. Además, un trigger de PostgreSQL rechaza UPDATE/DELETE/TRUNCATE (defensa en profundidad).

Limitación conocida: truncar los *últimos* eventos deja una cadena válida más corta; para detectarlo se publica
`head_hash` (último hash) para que un auditor lo ancle externamente.
"""
import logging
from typing import Any

from sqlalchemy import select, text
from sqlalchemy.orm import Session

from boletos_common.ledger import GENESIS, chain_hash, chain_mac, verify_chain

from . import settings
from .models import EventoSeguridad, utcnow

log = logging.getLogger("bitacora")

TIPOS = {
    "login_ok", "login_fail", "lockout", "refresh_reuse", "logout", "user_created", "role_changed",
    "user_deactivated", "user_reactivated", "cert_issued", "cert_revoked", "enrollment_code_created",
    "device_enrolled", "device_revoked",
}

# Candado consultivo de PostgreSQL (transaccional) que serializa las inserciones: leer el último hash e insertar
# el nuevo debe ser atómico o dos transacciones concurrentes enlazarían al mismo `prev_hash`.
_CANDADO_BITACORA = 0x4D31_4249_5441_4331  # "M1BITAC1"


def registrar(db: Session, tipo: str, *, actor: str | None = None, sujeto: str | None = None,
              ip: str | None = None, detalle: dict[str, Any] | None = None) -> EventoSeguridad:
    """Agrega un evento en la transacción actual (se confirma junto con la operación que lo origina)."""
    if tipo not in TIPOS:
        raise ValueError(f"Tipo de evento desconocido: {tipo}")
    db.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": _CANDADO_BITACORA})
    prev = db.scalar(select(EventoSeguridad.entry_hash).order_by(EventoSeguridad.id.desc()).limit(1)) or GENESIS
    ts = utcnow()
    # Solo tipos JSON exactos (str/int/bool/None): sin flotantes, para que el JSON canónico sea reproducible.
    entrada = {
        "v": 1,
        "ts": ts.isoformat(),
        "tipo": tipo,
        "actor": actor,
        "sujeto": sujeto,
        "ip": ip,
        "detalle": detalle or {},
    }
    entry_hash = chain_hash(prev, entrada)
    evento = EventoSeguridad(ts=ts, tipo=tipo, entrada=entrada, prev_hash=prev, entry_hash=entry_hash,
                             mac=chain_mac(settings.llave_mac_bitacora(), entry_hash))
    db.add(evento)
    db.flush()
    log.info("evento=%s actor=%s sujeto=%s", tipo, actor, sujeto)
    return evento


def verificar(db: Session) -> dict[str, Any]:
    """Recorre toda la cadena en orden y valida enlaces, hashes y MAC."""
    filas = db.execute(
        select(EventoSeguridad.entrada, EventoSeguridad.prev_hash, EventoSeguridad.entry_hash, EventoSeguridad.mac)
        .order_by(EventoSeguridad.id)
    ).all()
    # `mac or ""`: si alguien borra el MAC, la comparación falla en vez de saltarse la verificación.
    ok, total, idx = verify_chain(((f[0], f[1], f[2], f[3] or "") for f in filas), settings.llave_mac_bitacora())
    return {
        "integra": ok,
        "entradas": total if ok else len(filas),
        "primer_error": idx,
        "head_hash": filas[-1][2] if filas else GENESIS,
    }


def a_dict(ev: EventoSeguridad) -> dict[str, Any]:
    e = ev.entrada or {}
    return {
        "id": ev.id,
        "ts": e.get("ts"),
        "tipo": ev.tipo,
        "actor": e.get("actor"),
        "sujeto": e.get("sujeto"),
        "ip": e.get("ip"),
        "detalle": e.get("detalle", {}),
        "prev_hash": ev.prev_hash,
        "entry_hash": ev.entry_hash,
        "mac": ev.mac,
    }
