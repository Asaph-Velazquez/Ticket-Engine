"""Dependencias FastAPI compartidas por las rutas de M2."""
from __future__ import annotations

from typing import Any

from fastapi import Depends, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from boletos_common.auth import current_user, decode_access_token

from .locks import AlmacenBloqueos, get_almacen

_bearer = HTTPBearer(auto_error=False)

solo_admin = current_user("admin")
# RF-44: pueden bloquear compradores y administradores (staff/organizer no compran desde este flujo).
comprador = current_user("buyer", "admin")


def usuario_opcional(creds: HTTPAuthorizationCredentials | None = Depends(_bearer)) -> dict[str, Any] | None:
    """Para rutas PÚBLICAS: si el token falta o no es válido se trata como anónimo (no se rompe la cartelera por
    un token vencido). Solo sirve para "ver más" (admin); nunca concede permisos de escritura."""
    if creds is None:
        return None
    try:
        return decode_access_token(creds.credentials)
    except HTTPException:
        return None


def es_admin(usuario: dict[str, Any] | None) -> bool:
    return bool(usuario and usuario.get("role") == "admin")


def almacen() -> AlmacenBloqueos:
    return get_almacen()
