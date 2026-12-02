"""Conexión a PostgreSQL de M6 (motor perezoso: las pruebas fijan DATABASE_URL antes del primer uso)."""
from collections.abc import Iterator
from functools import lru_cache

from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker

from boletos_common.config import env
from boletos_common.db import make_engine, session_factory


def database_url() -> str:
    return env("DATABASE_URL", required=True) or ""


@lru_cache(maxsize=1)
def get_engine() -> Engine:
    return make_engine(database_url())


@lru_cache(maxsize=1)
def get_sessionmaker() -> sessionmaker[Session]:
    return session_factory(get_engine())


def get_db() -> Iterator[Session]:
    db = get_sessionmaker()()
    try:
        yield db
    finally:
        db.close()
