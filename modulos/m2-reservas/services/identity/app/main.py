"""M1 — Identidad, sesiones y PKI (RF-01 a RF-18).

Ejecutar desde `services/identity/`: `uvicorn app.main:app --port 8001` (o `scripts/run-service.sh identity`).
"""
from contextlib import asynccontextmanager

from fastapi import Request
from fastapi.responses import JSONResponse

from boletos_common.app import create_app
from boletos_common.auth import jwks_cache
from boletos_common.db import ensure_database

from . import bootstrap, settings, tokens
from .database import get_engine
from .errores import Conflicto, ErrorValidacion, NoEncontrado
from .routes_auth import router as auth_router
from .routes_devices import router as devices_router
from .routes_internal import router as internal_router
from .routes_pki import router as pki_router
from .routes_security_log import router as security_log_router
from .routes_users import router as users_router


@asynccontextmanager
async def lifespan(_app):
    ensure_database(settings.database_url())
    # Tablas + trigger de la bitácora + llave JWT + jerarquía de CA + usuarios iniciales, bajo candado (bootstrap.py).
    bootstrap.inicializar(get_engine())
    # M1 valida sus propios JWT leyendo el JWKS de su BD, sin hacerse una petición HTTP a sí mismo.
    jwks_cache.set_local_provider(tokens.jwks_proveedor_local)
    yield


app = create_app("M1 — Identidad, sesiones y PKI", "M1", lifespan=lifespan)


@app.exception_handler(ErrorValidacion)
def _error_validacion(_request: Request, exc: ErrorValidacion):
    return JSONResponse({"detail": str(exc)}, status_code=400)


@app.exception_handler(NoEncontrado)
def _no_encontrado(_request: Request, exc: NoEncontrado):
    return JSONResponse({"detail": str(exc)}, status_code=404)


@app.exception_handler(Conflicto)
def _conflicto(_request: Request, exc: Conflicto):
    return JSONResponse({"detail": str(exc)}, status_code=409)


for _router in (auth_router, users_router, internal_router, pki_router, devices_router, security_log_router):
    app.include_router(_router)
