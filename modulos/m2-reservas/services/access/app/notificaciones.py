"""Aviso USADO a M4 y M5 tras un acceso válido (RF-38).

Se hace en segundo plano para no hacer esperar a la fila: la decisión de acceso ya quedó
confirmada en la BD de M6, que es la fuente de verdad del ingreso. Si M4 o M5 no responden,
se reintenta con espera exponencial y, si aún falla, las banderas de `ingreso` dejan el aviso
pendiente para el barrido periódico (patrón "bandeja de salida": el aviso sobrevive a un reinicio).
Los avisos son idempotentes en M4/M5, así que repetirlos no hace daño.
"""
from __future__ import annotations

import asyncio
import logging
import time
from datetime import datetime, timedelta, timezone

from sqlalchemy import or_, select, update
from starlette.concurrency import run_in_threadpool

from . import clients
from .config import notify_sweep_seconds
from .db import get_sessionmaker
from .models import Ingreso

log = logging.getLogger("notificaciones")

ESPERAS = (0.5, 1.0, 2.0)   # reintentos inmediatos: 0.5 s, 1 s, 2 s
MAX_INTENTOS = 20           # después de esto se deja de insistir (queda registrado en logs)
DESTINOS = {
    "notificado_emision": lambda: clients.notify_issuance_used,
    "notificado_wallet": lambda: clients.notify_wallet_used,
}


def _marcar(ticket_id: str, columna: str) -> None:
    with get_sessionmaker()() as db:
        db.execute(update(Ingreso).where(Ingreso.ticket_id == ticket_id).values({columna: True}))
        db.commit()


def _intentar(ticket_id: str, pendientes: set[str]) -> set[str]:
    for columna in list(pendientes):
        try:
            DESTINOS[columna]()(ticket_id)
        except Exception as exc:  # noqa: BLE001
            log.warning("Aviso USADO de %s a %s falló: %s", ticket_id, columna, exc)
            continue
        _marcar(ticket_id, columna)
        pendientes.discard(columna)
    return pendientes


def notificar_usado(ticket_id: str) -> None:
    """BackgroundTask de FastAPI tras un "Válido"."""
    pendientes = set(DESTINOS)
    for espera in (*ESPERAS, None):
        if not _intentar(ticket_id, pendientes):
            return
        if espera is not None:
            time.sleep(espera)
    with get_sessionmaker()() as db:
        db.execute(update(Ingreso).where(Ingreso.ticket_id == ticket_id)
                   .values(intentos_notificacion=Ingreso.intentos_notificacion + 1))
        db.commit()


def reintentar_pendientes(antiguedad: float = 30.0, limite: int = 50) -> int:
    """Un intento más para los avisos pendientes con más de `antiguedad` segundos."""
    corte = datetime.now(timezone.utc) - timedelta(seconds=antiguedad)
    with get_sessionmaker()() as db:
        filas = db.execute(
            select(Ingreso.ticket_id, Ingreso.notificado_emision, Ingreso.notificado_wallet)
            .where(or_(~Ingreso.notificado_emision, ~Ingreso.notificado_wallet))
            .where(Ingreso.intentos_notificacion < MAX_INTENTOS, Ingreso.ingresado_en < corte)
            .limit(limite)
        ).all()
    for f in filas:
        pendientes = {c for c in DESTINOS if not getattr(f, c)}
        if _intentar(f.ticket_id, pendientes):
            with get_sessionmaker()() as db:
                db.execute(update(Ingreso).where(Ingreso.ticket_id == f.ticket_id)
                           .values(intentos_notificacion=Ingreso.intentos_notificacion + 1))
                db.commit()
    return len(filas)


async def barrido_periodico() -> None:
    intervalo = notify_sweep_seconds()
    while intervalo > 0:
        await asyncio.sleep(intervalo)
        try:
            await run_in_threadpool(reintentar_pendientes)
        except Exception:  # noqa: BLE001
            log.exception("Falló el barrido de avisos pendientes")
