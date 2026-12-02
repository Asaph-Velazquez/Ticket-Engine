"""M6 — Validación en acceso. `uvicorn app.main:app --port 8006` desde services/access/."""
import asyncio
import contextlib
from contextlib import asynccontextmanager

from boletos_common.app import create_app
from boletos_common.db import Base, ensure_database

from . import models  # noqa: F401 - registra las tablas en Base.metadata
from .bitacora import instalar_trigger
from .config import ledger_key, qr_master_key
from .db import database_url, get_engine
from .notificaciones import barrido_periodico
from .routes_acceso import router as acceso
from .routes_aforo import router as aforo
from .routes_auditoria import router as auditoria


@asynccontextmanager
async def lifespan(_app):
    # Falla rápido si faltan los secretos: mejor no arrancar que validar sin poder registrar.
    qr_master_key()
    ledger_key()
    ensure_database(database_url())
    engine = get_engine()
    Base.metadata.create_all(engine)
    with engine.begin() as conn:
        instalar_trigger(conn)  # RF-39: bitácora de solo inserción
    tarea = asyncio.create_task(barrido_periodico())  # RF-38: reintento de avisos USADO pendientes
    try:
        yield
    finally:
        tarea.cancel()
        with contextlib.suppress(asyncio.CancelledError):
            await tarea
        engine.dispose()


app = create_app("M6 — Validación en acceso", "M6", lifespan=lifespan)
app.include_router(acceso)
app.include_router(auditoria)
app.include_router(aforo)
