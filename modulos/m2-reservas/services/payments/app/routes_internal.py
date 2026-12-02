"""Rutas internas de M3 (solo tráfico entre servicios, exigen X-Internal-Key)."""
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy import select
from sqlalchemy.orm import Session

from boletos_common.auth import require_internal

from . import service
from .database import get_db
from .models import OrdenPago, TransaccionPago

router = APIRouter(tags=["interno"], dependencies=[Depends(require_internal)])


@router.get("/internal/ordenes/{orden_id}")
def orden_interna(orden_id: str, db: Session = Depends(get_db)):
    """M4 la consulta para decidir si emite (RF-49): no confía en quien le pide emitir."""
    orden = db.get(OrdenPago, orden_id)
    if orden is None:
        raise HTTPException(404, "Orden no encontrada")
    tx = db.scalar(select(TransaccionPago).where(TransaccionPago.orden_id == orden.id))
    return {"orden_id": orden.id, "usuario_id": orden.usuario_id, "estado": orden.estado,
            "payment_intent_id": tx.payment_intent_id if tx else None, "asiento_ids": orden.asiento_ids,
            "evento_id": orden.evento_id, "email": orden.email, "lock_token": orden.lock_token}


@router.post("/internal/ordenes/{orden_id}/reintentar-emision")
def reintentar_emision(orden_id: str):
    """Reintento manual de las emisiones fallidas de una orden PAGADA (RF-33)."""
    return service.reintentar_emision(orden_id)
