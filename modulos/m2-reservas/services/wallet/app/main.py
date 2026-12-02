"""M5 — Wallet. `uvicorn app.main:app --port 8005` desde services/wallet/."""
from contextlib import asynccontextmanager

from boletos_common.app import create_app
from boletos_common.config import env_secret
from boletos_common.db import Base, ensure_database

from . import models  # noqa: F401 - registra las tablas en Base.metadata
from .db import database_url, get_engine
from .routes import internal, public


@asynccontextmanager
async def lifespan(_app):
    # Falla rápido si falta el secreto compartido con M6 (mejor que fallar en la primera sesión QR).
    env_secret("QR_MASTER_KEY")
    ensure_database(database_url())
    Base.metadata.create_all(get_engine())  # idempotente: solo crea lo que no existe
    yield
    get_engine().dispose()


app = create_app("M5 — Wallet de boletos", "M5", lifespan=lifespan)
app.include_router(internal)
app.include_router(public)
