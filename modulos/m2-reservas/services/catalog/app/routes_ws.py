"""WebSocket del mapa en tiempo real (RF-47): `WS /ws/eventos/{id}`.

Secuencia que ve el cliente:
  1. `{"type":"hello","conn_id":..., "map_key": b64(HKDF-SHA256(MAP_HMAC_KEY, salt=conn_id, info="mapa|"+id))}`
  2. `{"type":"snapshot","payload":{evento_id, version, ts, asientos:[{id,estado,version}]},"sig":...}`
  3. `{"type":"seat_update","payload":{evento_id, asiento_id, estado, version, ts},"sig":...}` por cada cambio
  con `sig = b64u(HMAC-SHA256(map_key, canonical(payload)))`. El cliente verifica con WebCrypto antes de pintar y
  descarta cualquier `seat_update` cuya `version` no sea mayor a la que ya tiene para ese asiento.
"""
from __future__ import annotations

import asyncio
import contextlib
import logging
import secrets

from fastapi import APIRouter, WebSocket, WebSocketDisconnect
from fastapi.concurrency import run_in_threadpool

from boletos_common.encoding import b64u

from .config import get_settings
from .crypto import b64_estandar, derivar_llave_conexion
from .db import get_session_factory
from .models import BORRADOR, Evento
from .realtime import Conexion, escritor, hub
from .servicio import construir_snapshot, uuid_o_404

log = logging.getLogger("catalog.ws")
router = APIRouter()


def _evento_publico(evento_id: str) -> str | None:
    try:
        evento_id = uuid_o_404(evento_id)
    except Exception:  # noqa: BLE001
        return None
    with get_session_factory()() as db:
        ev = db.get(Evento, evento_id)
        return ev.id if ev is not None and ev.estado != BORRADOR else None


def _snapshot(evento_id: str) -> dict:
    with get_session_factory()() as db:
        return construir_snapshot(db, evento_id)


@router.websocket("/ws/eventos/{evento_id}")
async def ws_evento(websocket: WebSocket, evento_id: str) -> None:
    s = get_settings()
    evento_id = await run_in_threadpool(_evento_publico, evento_id)
    if evento_id is None:
        await websocket.close(code=4404, reason="Evento no encontrado")  # antes de accept → HTTP 403
        return
    if hub.total(evento_id) >= s.ws_max_conexiones:
        await websocket.close(code=1013, reason="Demasiadas conexiones; intenta más tarde")
        return
    await websocket.accept()

    # conn_id: 16 bytes de `secrets` (CSPRNG). Es público (va en el hello) y funciona como salt de HKDF.
    conn_bytes = secrets.token_bytes(16)
    map_key = derivar_llave_conexion(s.map_key, conn_bytes, evento_id)
    c = Conexion(ws=websocket, evento_id=evento_id, conn_id=b64u(conn_bytes), map_key=map_key)

    # Se registra ANTES de leer el snapshot: cualquier cambio posterior queda en la cola de la conexión y se envía
    # después del snapshot. Puede llegar algún cambio ya incluido en el snapshot; el cliente lo descarta por versión.
    hub.registrar(c)
    tarea: asyncio.Task | None = None
    try:
        await websocket.send_json({"type": "hello", "conn_id": c.conn_id, "map_key": b64_estandar(map_key)})
        snapshot = await run_in_threadpool(_snapshot, evento_id)
        await websocket.send_json(c.mensaje("snapshot", snapshot))
        tarea = asyncio.create_task(escritor(c))
        # Canal de solo lectura: lo que mande el cliente se ignora; solo se escucha para detectar el cierre.
        while True:
            msg = await websocket.receive()
            if msg["type"] == "websocket.disconnect":
                break
    except (WebSocketDisconnect, RuntimeError):
        pass
    finally:
        hub.quitar(c)
        if tarea is not None:
            tarea.cancel()
            with contextlib.suppress(asyncio.CancelledError, Exception):
                await tarea
