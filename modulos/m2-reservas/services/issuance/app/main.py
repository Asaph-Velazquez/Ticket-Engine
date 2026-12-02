"""M4 — Emisión de boletos (RF-49 a RF-56)."""
import logging
import threading
from contextlib import asynccontextmanager

from boletos_common.app import create_app
from boletos_common.db import Base, ensure_database

from . import config, models, outbox  # noqa: F401 - models registra las tablas en Base.metadata
from .database import DATABASE_URL, engine
from .firma import firmador
from .routes_boletos import router as boletos_router
from .routes_emision import router as emision_router

log = logging.getLogger("emision")


@asynccontextmanager
async def lifespan(_app):
    config.issuance_kek()  # falla rápido si falta el secreto
    ensure_database(DATABASE_URL)
    Base.metadata.create_all(engine)
    # La llave se carga/genera de forma síncrona (solo depende de la BD); el certificado no, porque
    # depende de M1 y no queremos que M4 deje de arrancar si M1 está caído.
    firmador.cargar_o_generar()
    alto = threading.Event()
    if config.background_habilitado():
        if not firmador.listo():
            firmador.iniciar_hilo_certificado(alto)
        outbox.iniciar_trabajador()
    log.info("M4 listo (kid=%s, certificado=%s)", firmador.kid, "sí" if firmador.listo() else "pendiente")
    yield
    alto.set()
    outbox.detener_trabajador()


app = create_app("M4 — Emisión de boletos", "M4", lifespan=lifespan)
app.include_router(emision_router)
app.include_router(boletos_router)
