"""Aforo en tiempo real (RF-40): capacidad y vendidos de M2, ingresados de la BD local de M6."""
from __future__ import annotations

import asyncio
import json
import threading
import time
from collections.abc import AsyncIterator, Awaitable, Callable

from sqlalchemy import func, select
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from . import clients
from .db import get_sessionmaker
from .models import Ingreso

CACHE_TTL = 2.0       # s: el SSE pregunta cada 2 s; con muchos tableros abiertos M2 recibe 1 consulta/2 s por evento
CACHE_MAX = 256       # el endpoint es público: el caché no puede crecer sin límite
INTERVALO_SSE = 2.0

_cache: dict[str, tuple[float, dict]] = {}
_cache_lock = threading.Lock()


def _capacidad(evento_id: str) -> dict:
    ahora = time.monotonic()
    with _cache_lock:
        hit = _cache.get(evento_id)
        if hit and ahora - hit[0] < CACHE_TTL:
            return hit[1]
    datos = clients.get_event_capacity(evento_id)  # NoEncontrado / ServicioNoDisponible se propagan
    with _cache_lock:
        if len(_cache) >= CACHE_MAX:
            _cache.clear()
        _cache[evento_id] = (ahora, datos)
    return datos


def calcular(db: Session, evento_id: str) -> dict:
    cap = _capacidad(evento_id)
    ingresados = db.scalar(select(func.count()).select_from(Ingreso).where(Ingreso.evento_id == evento_id)) or 0
    capacidad, vendidos = int(cap.get("capacidad", 0)), int(cap.get("vendidos", 0))
    return {
        "evento_id": evento_id,
        "nombre": cap.get("nombre"),
        "capacidad": capacidad,
        "vendidos": vendidos,
        "ingresados": ingresados,
        "porcentaje": round(ingresados * 100 / capacidad, 1) if capacidad > 0 else 0.0,
    }


def calcular_con_sesion(evento_id: str) -> dict:
    with get_sessionmaker()() as db:
        return calcular(db, evento_id)


async def flujo_sse(evento_id: str, desconectado: Callable[[], Awaitable[bool]],
                    intervalo: float = INTERVALO_SSE, max_eventos: int | None = None) -> AsyncIterator[str]:
    """Genera eventos SSE (`data: {...}`) cada `intervalo` s hasta que el cliente se desconecta."""
    yield "retry: 3000\n\n"
    enviados = 0
    while not await desconectado():
        try:
            datos = await run_in_threadpool(calcular_con_sesion, evento_id)
            yield f"data: {json.dumps(datos, ensure_ascii=False)}\n\n"
        except (clients.NoEncontrado, clients.ServicioNoDisponible) as exc:
            aviso = "Evento no encontrado" if isinstance(exc, clients.NoEncontrado) else "Cartelera no disponible"
            yield f"event: aviso\ndata: {json.dumps({'evento_id': evento_id, 'detalle': aviso}, ensure_ascii=False)}\n\n"
        enviados += 1
        if max_eventos is not None and enviados >= max_eventos:
            return
        await asyncio.sleep(intervalo)
