from collections.abc import Iterator

from sqlalchemy import create_engine, text
from sqlalchemy.engine import Engine, make_url
from sqlalchemy.orm import DeclarativeBase, Session, sessionmaker


class Base(DeclarativeBase):
    pass


def ensure_database(url: str) -> None:
    """Crea la base de datos si no existe (útil en local; en Azure la crea Terraform)."""
    u = make_url(url)
    admin = create_engine(u.set(database="postgres"), isolation_level="AUTOCOMMIT", pool_pre_ping=True)
    try:
        with admin.connect() as conn:
            exists = conn.execute(text("SELECT 1 FROM pg_database WHERE datname=:n"), {"n": u.database}).scalar()
            if not exists:
                conn.execute(text(f'CREATE DATABASE "{u.database}"'))
    except Exception:  # noqa: BLE001 - sin permisos para crear: se asume que ya existe
        pass
    finally:
        admin.dispose()


def make_engine(url: str) -> Engine:
    # Pool por servicio (5 + 10). Con 6 servicios no debe rebasar el límite de conexiones de PostgreSQL B1ms;
    # ajustable con DB_POOL_SIZE / DB_MAX_OVERFLOW si se escala el servidor de base de datos.
    import os
    return create_engine(url, pool_pre_ping=True, pool_size=int(os.environ.get("DB_POOL_SIZE", "5")),
                         max_overflow=int(os.environ.get("DB_MAX_OVERFLOW", "10")), pool_timeout=10, future=True)


def session_factory(engine: Engine) -> sessionmaker[Session]:
    return sessionmaker(bind=engine, expire_on_commit=False, future=True)


def get_db_dependency(factory: sessionmaker[Session]):
    def _get_db() -> Iterator[Session]:
        db = factory()
        try:
            yield db
        finally:
            db.close()

    return _get_db
