"""Rutas internas (solo servicio a servicio, `X-Internal-Key`; CONTRATOS §1.2). No se exponen en el gateway."""
from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from boletos_common.auth import require_internal

from . import servicio
from .db import get_db
from .deps import almacen
from .locks import AlmacenBloqueos
from .schemas import LiberarInternoIn, LockTokenIn, VendidoIn

# La dependencia va en el router: es imposible agregar una ruta interna y "olvidar" la autenticación.
router = APIRouter(tags=["interno"], dependencies=[Depends(require_internal)])


@router.post("/internal/lock-tokens/verify", summary="Verificar lock_token (M3, M4)")
def verificar(datos: LockTokenIn, db: Session = Depends(get_db), alm: AlmacenBloqueos = Depends(almacen)) -> dict:
    return servicio.verificar_token(db, alm, datos.lock_token)


@router.post("/internal/asientos/liberar", summary="Liberar por pago fallido (M3)")
def liberar(datos: LiberarInternoIn, db: Session = Depends(get_db), alm: AlmacenBloqueos = Depends(almacen)) -> dict:
    return servicio.liberar_interno(db, alm, evento_id=str(datos.evento_id),
                                    asiento_ids=[str(a) for a in datos.asiento_ids], motivo=datos.motivo,
                                    lock_token=datos.lock_token, usuario_id=datos.usuario_id)


@router.post("/internal/asientos/vendido", summary="Marcar VENDIDO definitivo (M4)")
def vendido(datos: VendidoIn, db: Session = Depends(get_db), alm: AlmacenBloqueos = Depends(almacen)) -> dict:
    return servicio.marcar_vendido(db, alm, evento_id=str(datos.evento_id), asiento_id=str(datos.asiento_id),
                                   ticket_id=str(datos.ticket_id), lock_token=datos.lock_token)


@router.get("/internal/eventos/{evento_id}/capacidad", summary="Capacidad y vendidos (M6)")
def capacidad(evento_id: str, db: Session = Depends(get_db)) -> dict:
    return servicio.capacidad(db, evento_id)
