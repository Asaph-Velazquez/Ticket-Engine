"""Dependencias compartidas por las rutas."""
from typing import Any

from fastapi import Depends, HTTPException, Request, status
from sqlalchemy.orm import Session

from boletos_common.auth import current_user

from .database import get_db
from .models import Usuario


def ip_cliente(request: Request) -> str | None:
    # No se confía en X-Forwarded-For (lo puede falsificar el cliente); se registra la IP de la conexión.
    return request.client.host if request.client else None


def usuario_actual(claims: dict[str, Any] = Depends(current_user()), db: Session = Depends(get_db)) -> Usuario:
    """Usuario del Bearer (firma ES256 verificada por `boletos_common.auth` con el JWKS local)."""
    u = db.get(Usuario, claims.get("sub"))
    if u is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Usuario del token no existe")
    return u


def admin_actual(claims: dict[str, Any] = Depends(current_user("admin")), db: Session = Depends(get_db)) -> Usuario:
    """RF-05/RF-06: además del claim `role` del JWT, M1 revisa en su BD que la cuenta siga activa y siga siendo
    admin. Así un admin degradado o desactivado pierde el acceso de inmediato, sin esperar a que caduque su token."""
    u = db.get(Usuario, claims.get("sub"))
    if u is None or not u.activo or u.role != "admin":
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Rol sin permiso para esta operación")
    return u
