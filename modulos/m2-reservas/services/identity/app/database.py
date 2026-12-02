"""Motor y sesiones de SQLAlchemy (síncrono, psycopg 3)."""
from collections.abc import Iterator

from sqlalchemy.engine import Engine
from sqlalchemy.orm import Session, sessionmaker

from boletos_common.db import make_engine, session_factory

from . import settings

_engine: Engine | None = None
_factory: sessionmaker[Session] | None = None


def get_engine() -> Engine:
    """Crea el motor la primera vez que se necesita (así las pruebas fijan DATABASE_URL antes)."""
    global _engine, _factory
    if _engine is None:
        _engine = make_engine(settings.database_url())
        _factory = session_factory(_engine)
    return _engine


def SessionLocal() -> Session:  # noqa: N802 - nombre convencional de SQLAlchemy
    get_engine()
    assert _factory is not None
    return _factory()


def get_db() -> Iterator[Session]:
    """Dependencia FastAPI: una sesión por petición."""
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()
