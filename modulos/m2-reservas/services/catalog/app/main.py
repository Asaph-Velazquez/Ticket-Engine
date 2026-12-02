"""M2 — Cartelera, asientos y bloqueo (`services/catalog`, puerto 8002). RF-41 a RF-48.

Arranque (lifespan):
  1. BD: crea base, tablas y trigger "VENDIDO definitivo" (idempotente, serializado con advisory lock).
  2. DEMO_SEED=1 → evento demo "Noche de Jazz ESCOM" (idempotente).
  3. Tareas de fondo: suscripción al bus Redis `eventos:*` (RF-47) y barrido de expirados cada ~3 s (RF-48).
"""
from __future__ import annotations

import asyncio
import contextlib
import logging
from contextlib import asynccontextmanager

import redis
from fastapi import Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse

from boletos_common.app import create_app

from . import routes_asientos, routes_eventos, routes_internal, routes_ws
from .barrido import barrido_periodico
from .config import get_settings
from .db import get_session_factory, inicializar_bd
from .realtime import escuchar_bus, hub
from .seed import sembrar_demo

log = logging.getLogger("catalog")


def _sembrar() -> None:
    with get_session_factory()() as db:
        sembrar_demo(db)


@asynccontextmanager
async def lifespan(app):
    s = get_settings()
    await run_in_threadpool(inicializar_bd)
    if s.demo_seed:
        await run_in_threadpool(_sembrar)

    hub.bus_listo = asyncio.Event()  # ligado al event loop de este servidor
    tareas = [asyncio.create_task(escuchar_bus(hub), name="bus-eventos")]
    if s.sweep_interval > 0:
        tareas.append(asyncio.create_task(barrido_periodico(s.sweep_interval), name="barrido-expirados"))
    try:
        await asyncio.wait_for(hub.bus_listo.wait(), timeout=5)
    except asyncio.TimeoutError:
        log.warning("El bus Redis aún no está listo; el mapa en tiempo real se activará al reconectar")
    app.state.tareas = tareas
    try:
        yield
    finally:
        for t in tareas:
            t.cancel()
        for t in tareas:
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await t


app = create_app("M2 · Cartelera, asientos y bloqueo", "M2", lifespan=lifespan,
                 description="Eventos, zonas y asientos; bloqueo atómico con Redis; lock_token y mapa firmados "
                             "con HMAC-SHA256; WebSocket con llaves por conexión (HKDF). RF-41 a RF-48.")


@app.exception_handler(redis.RedisError)
async def _redis_no_disponible(request: Request, exc: redis.RedisError) -> JSONResponse:
    # Sin Redis no hay forma segura de decidir quién gana un asiento: se falla CERRADO (503) en vez de bloquear
    # solo en la BD, que permitiría dobles reservas entre réplicas.
    log.error("Redis no disponible en %s %s: %s", request.method, request.url.path, type(exc).__name__)
    return JSONResponse({"detail": "El servicio de bloqueo de asientos no está disponible; intenta de nuevo"},
                        status_code=503)

app.include_router(routes_eventos.router)
app.include_router(routes_asientos.router)
app.include_router(routes_internal.router)
app.include_router(routes_ws.router)
