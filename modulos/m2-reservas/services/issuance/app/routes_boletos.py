"""Rutas de boletos de M4: verificación pública (RF-56) y consultas/estado internos."""
from fastapi import APIRouter, Depends, HTTPException
from sqlalchemy.orm import Session

from boletos_common.auth import require_internal

from . import emision
from .database import get_db
from .models import Boleto
from .schemas import EstadoIn, VerificarIn

router = APIRouter(tags=["boletos"])


@router.post("/api/boletos/verificar")
def verificar(body: VerificarIn):
    """RF-56: firma, header (alg, typ, kid), claims (iss, aud, nbf, exp) y estado en BD."""
    return emision.verificar(body.jws)


@router.get("/internal/boletos/{ticket_id}", dependencies=[Depends(require_internal)])
def boleto_interno(ticket_id: str, db: Session = Depends(get_db)):
    b = db.get(Boleto, ticket_id)
    if b is None:
        raise HTTPException(404, "Boleto no encontrado")
    return {"ticket_id": b.ticket_id, "estado": b.estado, "evento_id": b.evento_id, "asiento_id": b.asiento_id,
            "usuario_id": b.usuario_id}


@router.post("/internal/boletos/{ticket_id}/estado", dependencies=[Depends(require_internal)])
def cambiar_estado(ticket_id: str, body: EstadoIn):
    return emision.cambiar_estado(ticket_id, body.estado)
