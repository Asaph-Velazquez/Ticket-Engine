"""Tarea de fondo de expiración (RF-48): cada ~3 s regresa a DISPONIBLE los BLOQUEADO cuyo lock ya no existe.

Redis ya "olvidó" el bloqueo por sí solo (TTL); esta tarea solo pone al día la BD y avisa a los mapas.
Puede correr en todas las réplicas a la vez: cada UPDATE está condicionado a la `version` leída, así que si dos
réplicas barren el mismo asiento, solo una lo cambia (y solo esa publica el aviso).
"""
from __future__ import annotations

import asyncio
import logging

from .db import get_session_factory
from .locks import get_almacen
from .servicio import barrer_expirados

log = logging.getLogger("catalog.barrido")


def barrer_una_vez() -> int:
    with get_session_factory()() as db:
        return barrer_expirados(db, get_almacen())


async def barrido_periodico(intervalo: float) -> None:
    while True:
        try:
            # La BD y Redis se usan con clientes síncronos: se ejecuta en un hilo para no bloquear el event loop
            # (que atiende los WebSocket).
            await asyncio.to_thread(barrer_una_vez)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001 - un fallo transitorio (BD/Redis caídos) no debe matar la tarea
            log.exception("Fallo en el barrido de bloqueos expirados")
        await asyncio.sleep(intervalo)
