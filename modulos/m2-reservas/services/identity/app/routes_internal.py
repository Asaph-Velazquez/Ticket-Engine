"""Rutas internas (solo servicio a servicio con `X-Internal-Key`; no se exponen en el gateway)."""
import hashlib
import hmac
import uuid

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.orm import Session

from boletos_common.auth import require_internal

from . import settings
from .database import get_db
from .models import Usuario
from .schemas import IdentityHashOut, UsuarioDetalleOut

router = APIRouter(tags=["interno"], dependencies=[Depends(require_internal)])


def _usuario(db: Session, user_id: str) -> Usuario:
    try:
        # Forma canónica del UUID (minúsculas con guiones): el HMAC depende de los bytes exactos, así que
        # "ABC..." y "abc..." deben producir el mismo identity_hash.
        uid = str(uuid.UUID(user_id))
    except ValueError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Usuario no encontrado") from exc
    u = db.get(Usuario, uid)
    if u is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Usuario no encontrado")
    return u


def identity_hash(user_id: str) -> str:
    """RF-09: `HMAC-SHA256(PEPPER, user_id)` en hex.

    El boleto lleva este seudónimo en `sub` en lugar del id o el correo: quien lea el QR no sabe quién es el
    comprador. Se usa HMAC con un secreto (PEPPER) y no un SHA-256 simple porque sin la llave nadie (ni otro
    servicio con una lista de ids) puede recalcularlo para vincular boletos con personas; solo M1 puede.
    """
    return hmac.new(settings.pepper(), user_id.encode("utf-8"), hashlib.sha256).hexdigest()


@router.get("/internal/users/{user_id}/identity-hash", response_model=IdentityHashOut)
def obtener_identity_hash(user_id: str, db: Session = Depends(get_db)):
    u = _usuario(db, user_id)
    return {"user_id": u.id, "identity_hash": identity_hash(u.id)}


@router.get("/internal/users/{user_id}", response_model=UsuarioDetalleOut)
def obtener_usuario(user_id: str, db: Session = Depends(get_db)):
    return _usuario(db, user_id)
