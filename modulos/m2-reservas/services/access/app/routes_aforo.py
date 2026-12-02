"""Aforo público y su flujo SSE (RF-40)."""
from fastapi import APIRouter, Depends, HTTPException, Path, Request, status
from fastapi.responses import StreamingResponse
from sqlalchemy.orm import Session
from starlette.concurrency import run_in_threadpool

from . import aforo, clients
from .db import get_db, get_sessionmaker
from .schemas import ID_PATTERN, AforoOut

router = APIRouter(tags=["aforo"])
EventoId = Path(pattern=ID_PATTERN)


def _calcular_o_http(db: Session, evento_id: str) -> dict:
    try:
        return aforo.calcular(db, evento_id)
    except clients.NoEncontrado as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Evento no encontrado") from exc
    except clients.ServicioNoDisponible as exc:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Cartelera no disponible") from exc


def _validar_evento(evento_id: str) -> None:
    with get_sessionmaker()() as db:
        _calcular_o_http(db, evento_id)


@router.get("/api/aforo/{evento_id}", response_model=AforoOut)
def obtener_aforo(evento_id: str = EventoId, db: Session = Depends(get_db)):
    return _calcular_o_http(db, evento_id)


@router.get("/api/aforo/{evento_id}/stream")
async def flujo_aforo(request: Request, evento_id: str = EventoId):
    """Server-Sent Events: un `data: {...aforo...}` cada 2 s (RF-40)."""
    # Se valida el evento antes de abrir el flujo para responder 404/503 normales.
    await run_in_threadpool(_validar_evento, evento_id)
    return StreamingResponse(
        aforo.flujo_sse(evento_id, request.is_disconnected),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
