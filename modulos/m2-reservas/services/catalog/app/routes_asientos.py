"""Rutas públicas de asientos: bloquear (RF-44, RF-45) y liberar por el dueño."""
from __future__ import annotations

from fastapi import APIRouter, Depends
from sqlalchemy.orm import Session

from . import servicio
from .db import get_db
from .deps import almacen, comprador
from .locks import AlmacenBloqueos
from .schemas import BloqueoIn, LockTokenIn

router = APIRouter(tags=["asientos"])


@router.post("/api/asientos/bloquear", summary="Bloquear de 1 a 6 asientos (todo o nada)")
def bloquear(datos: BloqueoIn, usuario: dict = Depends(comprador), db: Session = Depends(get_db),
             alm: AlmacenBloqueos = Depends(almacen)) -> dict:
    """El dueño del bloqueo es SIEMPRE el `sub` del JWT verificado; nunca un campo enviado por el cliente."""
    return servicio.bloquear(db, alm, evento_id=str(datos.evento_id),
                             asiento_ids=[str(a) for a in datos.asiento_ids], usuario_id=str(usuario["sub"]))


@router.post("/api/asientos/liberar", summary="Liberar un bloqueo propio")
def liberar(datos: LockTokenIn, usuario: dict = Depends(comprador), db: Session = Depends(get_db),
            alm: AlmacenBloqueos = Depends(almacen)) -> dict:
    return servicio.liberar_por_dueno(db, alm, datos.lock_token, str(usuario["sub"]))
