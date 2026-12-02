"""Rutas de eventos: administración (RF-41), cartelera (RF-42), detalle (RF-43) y mapa firmado (RF-46)."""
from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy.orm import Session

from . import servicio
from .config import get_settings
from .crypto import firmar_payload, key_id
from .db import get_db
from .deps import almacen, es_admin, solo_admin, usuario_opcional
from .locks import AlmacenBloqueos
from .schemas import EventoIn, EventoUpdate

router = APIRouter(tags=["eventos"])


# ------------------------------------------------------------------ administración (RF-41) ---------------------
@router.post("/api/eventos", status_code=status.HTTP_201_CREATED, summary="Crear evento (admin)")
def crear_evento(datos: EventoIn, _admin: dict = Depends(solo_admin), db: Session = Depends(get_db)) -> dict:
    """Crea el evento en BORRADOR con sus zonas y genera todos los asientos (RF-41)."""
    ev = servicio.crear_evento(db, datos)
    return servicio.detalle_evento(db, ev)


@router.put("/api/eventos/{evento_id}", summary="Editar campos generales (admin)")
def editar_evento(evento_id: str, datos: EventoUpdate, _admin: dict = Depends(solo_admin),
                  db: Session = Depends(get_db)) -> dict:
    ev = servicio.actualizar_evento(db, evento_id, datos)
    return servicio.detalle_evento(db, ev)


@router.post("/api/eventos/{evento_id}/publicar", summary="Publicar evento (admin)")
def publicar_evento(evento_id: str, _admin: dict = Depends(solo_admin), db: Session = Depends(get_db)) -> dict:
    ev = servicio.publicar_evento(db, evento_id)
    return servicio.detalle_evento(db, ev)


@router.post("/api/eventos/{evento_id}/cancelar", summary="Cancelar evento (admin)")
def cancelar_evento(evento_id: str, _admin: dict = Depends(solo_admin), db: Session = Depends(get_db),
                    alm: AlmacenBloqueos = Depends(almacen)) -> dict:
    ev = servicio.cancelar_evento(db, alm, evento_id)
    return servicio.detalle_evento(db, ev)


# ------------------------------------------------------------------ lectura pública -----------------------------
@router.get("/api/eventos", summary="Cartelera")
def listar_eventos(todos: bool = False, usuario: dict | None = Depends(usuario_opcional),
                   db: Session = Depends(get_db)) -> list[dict[str, Any]]:
    """RF-42: solo eventos PUBLICADO. `?todos=1` (incluye BORRADOR y CANCELADO) exige rol admin."""
    if todos:
        if usuario is None:
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Falta token Bearer")
        if not es_admin(usuario):
            raise HTTPException(status.HTTP_403_FORBIDDEN, "Solo un administrador puede ver todos los eventos")
    return servicio.cartelera(db, todos=todos)


@router.get("/api/eventos/{evento_id}", summary="Detalle del evento")
def detalle_evento(evento_id: str, usuario: dict | None = Depends(usuario_opcional),
                   db: Session = Depends(get_db)) -> dict:
    ev = servicio.obtener_evento_visible(db, evento_id, es_admin=es_admin(usuario))
    return servicio.detalle_evento(db, ev)


@router.get("/api/eventos/{evento_id}/mapa", summary="Snapshot firmado del mapa")
def mapa_evento(evento_id: str, usuario: dict | None = Depends(usuario_opcional),
                db: Session = Depends(get_db)) -> dict:
    """RF-46: `sig = b64u(HMAC-SHA256(MAP_HMAC_KEY, canonical(payload)))`, `kid` identifica la llave.

    Ojo: el navegador NO puede verificar esta firma (no tiene la llave maestra). La pueden verificar los servicios
    que comparten MAP_HMAC_KEY. Para el navegador, el mapa verificable es el `snapshot` del WebSocket (RF-47).
    """
    ev = servicio.obtener_evento_visible(db, evento_id, es_admin=es_admin(usuario))
    payload = servicio.construir_snapshot(db, ev.id)
    master = get_settings().map_key
    return {"payload": payload, "sig": firmar_payload(master, payload), "kid": key_id(master)}
