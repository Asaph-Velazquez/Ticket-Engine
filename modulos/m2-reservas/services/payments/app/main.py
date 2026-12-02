"""M3 — Pagos (RF-26 a RF-33)."""
import logging
from contextlib import asynccontextmanager

from boletos_common.app import create_app
from boletos_common.db import Base, ensure_database

from . import config, models  # noqa: F401 - registra las tablas en Base.metadata
from .database import DATABASE_URL, engine
from .routes_internal import router as internal_router
from .routes_pagos import router as pagos_router
from .service import Reconciliador

log = logging.getLogger("pagos")


@asynccontextmanager
async def lifespan(_app):
    # Falla rápido si faltan secretos: mejor no arrancar que aceptar webhooks sin poder verificarlos.
    config.payments_kek()
    config.webhook_secret()
    ensure_database(DATABASE_URL)
    Base.metadata.create_all(engine)
    log.info("M3 en modo %s", config.modo())
    reconciliador = None
    if config.worker_habilitado():
        reconciliador = Reconciliador()
        reconciliador.iniciar()
    yield
    if reconciliador is not None:
        reconciliador.detener()


app = create_app("M3 — Pagos", "M3", lifespan=lifespan)
app.include_router(pagos_router)
app.include_router(internal_router)
