"""Auditoría de la bitácora de accesos (RF-39)."""
from fastapi import APIRouter, Depends, Query
from sqlalchemy.orm import Session

from boletos_common.auth import current_user

from . import bitacora
from .db import get_db
from .schemas import ID_PATTERN, VerificacionOut

router = APIRouter(tags=["auditoría"])
solo_personal = current_user("staff", "admin")


@router.get("/api/auditoria/bitacora")
def listar_bitacora(
    evento_id: str | None = Query(default=None, pattern=ID_PATTERN),
    limite: int = Query(default=200, ge=1, le=1000),
    _usuario: dict = Depends(solo_personal),
    db: Session = Depends(get_db),
):
    """Entradas más recientes primero, con sus campos de cadena (`prev_hash`, `entry_hash`, `mac`)."""
    return bitacora.listar(db, evento_id, limite)


@router.get("/api/auditoria/verificar", response_model=VerificacionOut, response_model_exclude_none=True)
def verificar_bitacora(_usuario: dict = Depends(solo_personal), db: Session = Depends(get_db)):
    """Recalcula toda la cadena. Requiere staff/admin (recorre la tabla completa: no se deja público)."""
    return bitacora.verificar(db)
