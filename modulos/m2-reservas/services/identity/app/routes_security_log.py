"""Consulta y verificación de la bitácora de seguridad (RF-18). Solo admin."""
from fastapi import APIRouter, Depends, Query
from sqlalchemy import select
from sqlalchemy.orm import Session

from . import security_log
from .database import get_db
from .deps import admin_actual
from .models import EventoSeguridad, Usuario

router = APIRouter(tags=["bitácora de seguridad (admin)"])


@router.get("/api/security-log")
def listar(limit: int = Query(200, ge=1, le=1000), tipo: str | None = Query(None, max_length=32),
           admin: Usuario = Depends(admin_actual), db: Session = Depends(get_db)):
    """Verifica la cadena completa y devuelve los eventos más recientes primero.

    Respuesta: `{integra, entradas, primer_error, head_hash, eventos:[{id, ts, tipo, actor, sujeto, ip, detalle,
    prev_hash, entry_hash, mac}]}`.
    """
    resultado = security_log.verificar(db)
    q = select(EventoSeguridad).order_by(EventoSeguridad.id.desc()).limit(limit)
    if tipo:
        q = q.where(EventoSeguridad.tipo == tipo)
    return {**resultado, "eventos": [security_log.a_dict(e) for e in db.scalars(q)]}


@router.get("/api/security-log/verificar")
def verificar(admin: Usuario = Depends(admin_actual), db: Session = Depends(get_db)):
    """`{integra, entradas, primer_error, head_hash}` (mismo formato que la verificación de M6)."""
    return security_log.verificar(db)
