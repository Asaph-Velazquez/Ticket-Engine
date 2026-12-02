"""Administración de usuarios y roles (RF-05, RF-06). Solo admin."""
import uuid

from fastapi import APIRouter, Depends, HTTPException, Request, status
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from . import passwords, security_log, tokens, validacion
from .database import get_db
from .deps import admin_actual, ip_cliente
from .models import Usuario
from .schemas import ActualizarUsuarioIn, CrearUsuarioIn, UsuarioAdminOut

router = APIRouter(tags=["usuarios (admin)"])


def _buscar(db: Session, user_id: str, bloquear: bool = False) -> Usuario:
    try:
        uid = str(uuid.UUID(user_id))
    except ValueError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Usuario no encontrado") from exc
    u = db.get(Usuario, uid, with_for_update=bloquear or None, populate_existing=bloquear)
    if u is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Usuario no encontrado")
    return u


@router.get("/api/users", response_model=list[UsuarioAdminOut])
def listar(admin: Usuario = Depends(admin_actual), db: Session = Depends(get_db)):
    return db.scalars(select(Usuario).order_by(Usuario.creado_en)).all()


@router.post("/api/users", status_code=status.HTTP_201_CREATED, response_model=UsuarioAdminOut)
def crear(body: CrearUsuarioIn, request: Request, admin: Usuario = Depends(admin_actual),
          db: Session = Depends(get_db)):
    email = validacion.email(body.email)
    nombre = validacion.nombre(body.nombre)
    password = validacion.password(body.password)
    rol = validacion.rol(body.role)
    if db.scalar(select(Usuario.id).where(Usuario.email == email)):
        raise HTTPException(status.HTTP_409_CONFLICT, "Ya existe una cuenta con ese correo")
    u = Usuario(email=email, nombre=nombre, password_hash=passwords.hash_password(password), role=rol)
    db.add(u)
    try:
        db.flush()
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(status.HTTP_409_CONFLICT, "Ya existe una cuenta con ese correo") from exc
    security_log.registrar(db, "user_created", actor=admin.id, sujeto=u.id, ip=ip_cliente(request),
                           detalle={"role": rol, "origen": "admin"})
    db.commit()
    return u


@router.get("/api/users/{user_id}", response_model=UsuarioAdminOut)
def obtener(user_id: str, admin: Usuario = Depends(admin_actual), db: Session = Depends(get_db)):
    return _buscar(db, user_id)


@router.patch("/api/users/{user_id}", response_model=UsuarioAdminOut)
def actualizar(user_id: str, body: ActualizarUsuarioIn, request: Request, admin: Usuario = Depends(admin_actual),
               db: Session = Depends(get_db)):
    if body.nombre is None and body.role is None and body.activo is None:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "No hay cambios que aplicar")
    nombre = validacion.nombre(body.nombre) if body.nombre is not None else None
    rol = validacion.rol(body.role) if body.role is not None else None
    ip = ip_cliente(request)

    # Se bloquean las filas de todos los admins activos: dos admins que se degradan mutuamente al mismo tiempo
    # no pueden dejar el sistema sin ningún administrador.
    admins = db.scalars(select(Usuario).where(Usuario.role == "admin", Usuario.activo.is_(True))
                        .with_for_update().execution_options(populate_existing=True)).all()
    if admin.id not in {a.id for a in admins}:
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Rol sin permiso para esta operación")
    u = _buscar(db, user_id, bloquear=True)
    quita_admin = u.role == "admin" and u.activo and ((rol is not None and rol != "admin") or body.activo is False)
    if quita_admin and u.id == admin.id:
        raise HTTPException(status.HTTP_409_CONFLICT,
                            "No puedes quitarte el rol de administrador ni desactivar tu propia cuenta")
    if quita_admin and len(admins) <= 1:
        raise HTTPException(status.HTTP_409_CONFLICT, "Debe quedar al menos un administrador activo")

    if nombre is not None:
        u.nombre = nombre
    if rol is not None and rol != u.role:
        anterior, u.role = u.role, rol
        security_log.registrar(db, "role_changed", actor=admin.id, sujeto=u.id, ip=ip,
                               detalle={"de": anterior, "a": rol})
    if body.activo is False and u.activo:
        u.activo = False
        # RF-06: desactivar revoca todas sus sesiones (sus refresh dejan de servir de inmediato).
        n = tokens.revocar_sesiones_usuario(db, u.id, "desactivado")
        security_log.registrar(db, "user_deactivated", actor=admin.id, sujeto=u.id, ip=ip,
                               detalle={"sesiones_revocadas": n})
    elif body.activo is True and not u.activo:
        u.activo = True
        u.intentos_fallidos = 0
        u.bloqueado_hasta = None
        security_log.registrar(db, "user_reactivated", actor=admin.id, sujeto=u.id, ip=ip)
    db.commit()
    return u
