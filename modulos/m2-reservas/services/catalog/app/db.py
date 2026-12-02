"""Conexión a PostgreSQL (SQLAlchemy 2.0 síncrono) e inicialización idempotente del esquema."""
from __future__ import annotations

from collections.abc import Iterator
from functools import lru_cache

from sqlalchemy import text
from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker

from boletos_common.db import Base, ensure_database, make_engine, session_factory

from . import models
from .config import get_settings

# Llave de pg_advisory_lock para serializar la inicialización cuando arrancan varias réplicas a la vez
# (create_all y CREATE OR REPLACE TRIGGER concurrentes pueden chocar). Valor arbitrario fijo: "M2INIT".
_ADVISORY_INIT = 0x4D32_494E_4954


@lru_cache
def get_engine() -> Engine:
    return make_engine(get_settings().database_url)


@lru_cache
def get_session_factory() -> sessionmaker[Session]:
    return session_factory(get_engine())


def get_db() -> Iterator[Session]:
    """Dependencia FastAPI: una sesión por petición, siempre cerrada al final."""
    db = get_session_factory()()
    try:
        yield db
    finally:
        db.close()


def inicializar_bd() -> None:
    """Crea la base, las tablas y el trigger de "VENDIDO definitivo". Seguro de repetir en cada arranque."""
    ensure_database(get_settings().database_url)
    with get_engine().begin() as conn:
        conn.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": _ADVISORY_INIT})
        Base.metadata.create_all(conn)
        for sql in models.SQL_TRIGGER_VENDIDO:
            conn.exec_driver_sql(sql)
