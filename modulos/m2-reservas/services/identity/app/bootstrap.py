"""Arranque idempotente y seguro ante procesos concurrentes.

Todo el arranque (tablas, trigger de la bitácora, llave JWT, jerarquía de CA y usuarios iniciales) ocurre en
**una sola transacción** protegida por `pg_advisory_xact_lock`. Si dos réplicas arrancan a la vez, la segunda
espera a que la primera confirme y entonces encuentra todo creado (no genera una segunda raíz ni llaves
duplicadas). Si algo falla a medias, PostgreSQL deshace todo (el DDL también es transaccional en PostgreSQL).
"""
import logging

from sqlalchemy import select, text
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session

from boletos_common.config import env
from boletos_common.db import Base

from . import models, passwords, pki, security_log, tokens, validacion  # noqa: F401 - `models` registra las tablas

log = logging.getLogger("bootstrap")

_CANDADO_ARRANQUE = 0x4D31_424F_4F54_5331  # "M1BOOTS1"

# RF-18: la bitácora es de solo inserción incluso para quien tenga credenciales de la app en la BD.
_DDL_TRIGGER = [
    """
    CREATE OR REPLACE FUNCTION evento_seguridad_inmutable() RETURNS trigger AS $$
    BEGIN
      RAISE EXCEPTION 'La bitácora de seguridad es de solo inserción';
    END;
    $$ LANGUAGE plpgsql
    """,
    "DROP TRIGGER IF EXISTS trg_evento_seguridad_inmutable ON evento_seguridad",
    """
    CREATE TRIGGER trg_evento_seguridad_inmutable BEFORE UPDATE OR DELETE ON evento_seguridad
    FOR EACH ROW EXECUTE FUNCTION evento_seguridad_inmutable()
    """,
    "DROP TRIGGER IF EXISTS trg_evento_seguridad_sin_truncate ON evento_seguridad",
    """
    CREATE TRIGGER trg_evento_seguridad_sin_truncate BEFORE TRUNCATE ON evento_seguridad
    FOR EACH STATEMENT EXECUTE FUNCTION evento_seguridad_inmutable()
    """,
]


def inicializar(engine: Engine) -> None:
    with engine.begin() as conn:
        conn.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": _CANDADO_ARRANQUE})
        Base.metadata.create_all(conn)
        for ddl in _DDL_TRIGGER:
            conn.execute(text(ddl))
        # La sesión se une a la transacción externa: solo hacemos flush; `engine.begin()` confirma al final.
        with Session(bind=conn) as db:
            tokens.asegurar_llave_jwt(db)
            pki.asegurar_jerarquia(db)
            _sembrar_usuarios(db)
            db.flush()
    log.info("M1 inicializado")


def _sembrar_usuarios(db: Session) -> None:
    """Crea ADMIN_EMAIL (admin) y STAFF_EMAIL (staff) si no existen. No toca cuentas ya creadas."""
    for var, rol, nombre in (("ADMIN", "admin", "Administrador"), ("STAFF", "staff", "Personal de acceso")):
        email, password = env(f"{var}_EMAIL"), env(f"{var}_PASSWORD")
        if not email or not password:
            log.warning("%s_EMAIL/%s_PASSWORD no definidos: no se crea el usuario %s", var, var, rol)
            continue
        try:
            email = validacion.email(email)
        except ValueError:
            log.error("%s_EMAIL no es un correo válido; no se crea el usuario %s", var, rol)
            continue
        if db.scalar(select(models.Usuario.id).where(models.Usuario.email == email)):
            continue
        if (error := passwords.validar_politica(password)) is not None:
            # No se crean cuentas privilegiadas con contraseñas débiles, ni siquiera en el arranque.
            log.error("%s_PASSWORD no cumple la política (%s); no se crea el usuario %s", var, error, rol)
            continue
        u = models.Usuario(email=email, nombre=nombre, password_hash=passwords.hash_password(password), role=rol)
        db.add(u)
        db.flush()
        security_log.registrar(db, "user_created", sujeto=u.id, detalle={"role": rol, "origen": "bootstrap"})
        log.info("Usuario inicial %s creado con rol %s", email, rol)
