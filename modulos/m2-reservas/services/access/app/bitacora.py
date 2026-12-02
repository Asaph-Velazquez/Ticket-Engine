"""Bitácora de accesos encadenada por hash + HMAC (RF-39, contrato §8).

  entry_hash = sha256(prev_hash_hex + canonical(entrada))   (boletos_common.ledger.chain_hash)
  mac        = HMAC-SHA256(LEDGER_KEY, entry_hash)          (boletos_common.ledger.chain_mac)

Tres capas que se complementan:
  * Trigger de PostgreSQL: bloquea UPDATE/DELETE/TRUNCATE desde la aplicación o por error humano.
  * Cadena de hashes: si alguien con permisos de superusuario desactiva el trigger y edita, borra
    o reordena una entrada, todos los eslabones posteriores dejan de cuadrar.
  * HMAC con LEDGER_KEY: sin la llave (que solo tiene M6) no se puede "recalcular" la cadena
    completa después de alterarla, porque los MAC no coincidirían.

Concurrencia: cada inserción toma `pg_advisory_xact_lock` antes de leer el último eslabón.
Sin ese candado, dos validaciones simultáneas leerían el mismo `prev_hash` y la cadena se
bifurcaría; además `prev_hash` es UNIQUE como segunda barrera.
"""
from __future__ import annotations

from datetime import datetime, timezone

from sqlalchemy import select, text
from sqlalchemy.engine import Connection
from sqlalchemy.orm import Session

from boletos_common.ledger import GENESIS, chain_hash, chain_mac, verify_chain

from .config import ledger_key
from .models import BitacoraAcceso

# Llave arbitraria pero fija del candado consultivo (todas las réplicas de M6 usan la misma).
LOCK_BITACORA = 0x4D36_B17A  # "M6 bitácora"

DDL_INMUTABLE = [
    """
    CREATE OR REPLACE FUNCTION bitacora_acceso_solo_insercion() RETURNS trigger
    LANGUAGE plpgsql AS $$
    BEGIN
        RAISE EXCEPTION 'bitacora_acceso es de solo inserción (RF-39): % no permitido', TG_OP
            USING ERRCODE = 'insufficient_privilege';
    END
    $$
    """,
    """
    CREATE OR REPLACE TRIGGER trg_bitacora_acceso_inmutable
        BEFORE UPDATE OR DELETE ON bitacora_acceso
        FOR EACH ROW EXECUTE FUNCTION bitacora_acceso_solo_insercion()
    """,
    # Los triggers por renglón no se disparan con TRUNCATE: se necesita uno por sentencia.
    """
    CREATE OR REPLACE TRIGGER trg_bitacora_acceso_no_truncate
        BEFORE TRUNCATE ON bitacora_acceso
        FOR EACH STATEMENT EXECUTE FUNCTION bitacora_acceso_solo_insercion()
    """,
    "CREATE INDEX IF NOT EXISTS ix_bitacora_evento ON bitacora_acceso ((entrada->>'evento_id'))",
]


def instalar_trigger(conn: Connection) -> None:
    """Idempotente. El candado evita que dos réplicas ejecuten el DDL al mismo tiempo."""
    conn.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": LOCK_BITACORA})
    for sentencia in DDL_INMUTABLE:
        conn.execute(text(sentencia))


def bloquear(db: Session) -> None:
    """Candado consultivo de transacción: se libera solo al hacer COMMIT o ROLLBACK."""
    db.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": LOCK_BITACORA})


def agregar(db: Session, datos: dict) -> BitacoraAcceso:
    """Agrega una entrada dentro de la transacción actual (el llamador hace commit).

    `seq` y `ts` se asignan DESPUÉS de tomar el candado para que el orden de la cadena y las
    marcas de tiempo sean monótonos.
    """
    bloquear(db)  # reentrante: si el llamador ya lo tomó, no pasa nada
    ultimo = db.execute(
        select(BitacoraAcceso.seq, BitacoraAcceso.entry_hash).order_by(BitacoraAcceso.seq.desc()).limit(1)
    ).first()
    seq = ultimo.seq + 1 if ultimo else 1
    prev_hash = ultimo.entry_hash if ultimo else GENESIS
    entrada = {"seq": seq, "ts": datetime.now(timezone.utc).isoformat(), **datos}
    entry_hash = chain_hash(prev_hash, entrada)
    fila = BitacoraAcceso(seq=seq, entrada=entrada, prev_hash=prev_hash, entry_hash=entry_hash,
                          mac=chain_mac(ledger_key(), entry_hash))
    db.add(fila)
    db.flush()
    return fila


def listar(db: Session, evento_id: str | None, limite: int) -> list[dict]:
    q = select(BitacoraAcceso).order_by(BitacoraAcceso.seq.desc()).limit(limite)
    if evento_id:
        q = q.where(BitacoraAcceso.entrada["evento_id"].astext == evento_id)
    return [
        {**f.entrada, "prev_hash": f.prev_hash, "entry_hash": f.entry_hash, "mac": f.mac}
        for f in db.scalars(q)
    ]


def verificar(db: Session) -> dict:
    """Recorre toda la cadena en orden y comprueba hash, enlace y MAC de cada entrada.

    Usa una sola consulta (una sola foto consistente aunque haya inserciones concurrentes).
    Devuelve `primer_error` como el `seq` de la primera entrada que no cuadra.
    """
    filas = db.execute(
        select(BitacoraAcceso.seq, BitacoraAcceso.entrada, BitacoraAcceso.prev_hash,
               BitacoraAcceso.entry_hash, BitacoraAcceso.mac).order_by(BitacoraAcceso.seq)
    ).all()
    ok, _, indice = verify_chain(((f.entrada, f.prev_hash, f.entry_hash, f.mac) for f in filas), ledger_key())
    if ok:
        # El seq de la columna (que define el orden) debe coincidir con el seq firmado dentro de la entrada.
        for i, f in enumerate(filas):
            if f.entrada.get("seq") != f.seq:
                ok, indice = False, i
                break
    resultado = {"integra": ok, "entradas": len(filas), "ultimo_hash": filas[-1].entry_hash if filas else GENESIS}
    if not ok:
        resultado["primer_error"] = filas[indice].seq
    return resultado
