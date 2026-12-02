"""Registro, login, refresh rotativo, logout y JWKS (RF-01 a RF-04, RF-07, RF-08, RF-18)."""
from fastapi import APIRouter, Depends, HTTPException, Request, Response, status
from sqlalchemy import select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from . import passwords, security_log, settings, tokens, validacion
from .database import get_db
from .deps import ip_cliente, usuario_actual
from .errores import ErrorValidacion
from .models import FamiliaRefresh, RefreshToken, Usuario, utcnow
from .schemas import LoginIn, RefreshIn, RegistroIn, TokenOut, UsuarioDetalleOut, UsuarioOut

router = APIRouter(tags=["autenticación"])

_CREDENCIALES_INVALIDAS = "Correo o contraseña incorrectos"
_BLOQUEADA = "Cuenta bloqueada temporalmente por demasiados intentos fallidos; intenta más tarde"


def _sesion(db: Session, u: Usuario, familia: FamiliaRefresh | None = None, padre_id: str | None = None) -> TokenOut:
    """Emite access token ES256 + refresh opaco nuevo (en la familia dada o en una nueva)."""
    fam = familia or tokens.nueva_familia(db, u.id)
    refresh = tokens.nuevo_refresh(db, fam.id, padre_id)
    return TokenOut(access_token=tokens.emitir_access_token(db, u), token_type="Bearer",
                    expires_in=settings.ACCESS_TOKEN_TTL_SECONDS, refresh_token=refresh,
                    user=UsuarioOut.model_validate(u))


# --------------------------------------------------------------------------------------------- registro (RF-01)
@router.post("/api/auth/register", status_code=status.HTTP_201_CREATED, response_model=UsuarioOut)
def registrar(body: RegistroIn, request: Request, db: Session = Depends(get_db)):
    email = validacion.email(body.email)
    nombre = validacion.nombre(body.nombre)
    password = validacion.password(body.password)
    if db.scalar(select(Usuario.id).where(Usuario.email == email)):
        raise HTTPException(status.HTTP_409_CONFLICT, "Ya existe una cuenta con ese correo")
    # El rol NO lo decide el cliente: todo registro público es `buyer` (evita escalar privilegios por
    # asignación masiva de campos).
    u = Usuario(email=email, nombre=nombre, password_hash=passwords.hash_password(password), role="buyer")
    db.add(u)
    try:
        db.flush()
    except IntegrityError as exc:  # dos registros simultáneos con el mismo correo: gana el UNIQUE de la BD
        db.rollback()
        raise HTTPException(status.HTTP_409_CONFLICT, "Ya existe una cuenta con ese correo") from exc
    security_log.registrar(db, "user_created", actor=u.id, sujeto=u.id, ip=ip_cliente(request),
                           detalle={"role": "buyer", "origen": "registro"})
    db.commit()
    return u


# ------------------------------------------------------------------------------------ login (RF-02, RF-18)
@router.post("/api/auth/login", response_model=TokenOut)
def login(body: LoginIn, request: Request, db: Session = Depends(get_db)):
    ip = ip_cliente(request)
    try:
        email = validacion.email(body.email)
    except ErrorValidacion:  # un correo mal formado se trata igual que uno inexistente
        email = body.email.strip().lower()
    # FOR UPDATE: serializa los intentos sobre la misma cuenta; sin esto, N intentos en paralelo leerían el mismo
    # contador y podrían rebasar el límite de 5 antes de que se aplique el bloqueo.
    u = db.scalar(select(Usuario).where(Usuario.email == email).with_for_update())
    ahora = utcnow()

    if u is None:
        passwords.verificacion_señuelo(body.password)  # mismo tiempo de respuesta que con un usuario real
        security_log.registrar(db, "login_fail", ip=ip, detalle={"email": email, "motivo": "usuario_inexistente"})
        db.commit()
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, _CREDENCIALES_INVALIDAS)

    if u.bloqueado_hasta is not None and u.bloqueado_hasta > ahora:
        # Durante el bloqueo ni siquiera se verifica la contraseña: así el atacante no gana información.
        restante = int((u.bloqueado_hasta - ahora).total_seconds()) + 1
        security_log.registrar(db, "login_fail", sujeto=u.id, ip=ip, detalle={"email": email, "motivo": "bloqueada"})
        db.commit()
        raise HTTPException(status.HTTP_423_LOCKED, _BLOQUEADA, headers={"Retry-After": str(restante)})
    if u.bloqueado_hasta is not None:  # el bloqueo ya venció: se reinicia el contador
        u.bloqueado_hasta = None
        u.intentos_fallidos = 0

    ok, requiere_rehash = passwords.verificar_password(body.password, u.password_hash)
    if not ok:
        u.intentos_fallidos = (u.intentos_fallidos or 0) + 1
        security_log.registrar(db, "login_fail", sujeto=u.id, ip=ip,
                               detalle={"email": email, "motivo": "password_incorrecto",
                                        "intento": u.intentos_fallidos})
        if u.intentos_fallidos >= settings.MAX_INTENTOS_FALLIDOS:
            u.bloqueado_hasta = ahora + settings.DURACION_BLOQUEO
            u.intentos_fallidos = 0
            security_log.registrar(db, "lockout", sujeto=u.id, ip=ip,
                                   detalle={"email": email, "hasta": u.bloqueado_hasta.isoformat(),
                                            "minutos": int(settings.DURACION_BLOQUEO.total_seconds() // 60)})
            db.commit()
            raise HTTPException(status.HTTP_423_LOCKED, _BLOQUEADA,
                                headers={"Retry-After": str(int(settings.DURACION_BLOQUEO.total_seconds()))})
        db.commit()
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, _CREDENCIALES_INVALIDAS)

    u.intentos_fallidos = 0
    if not u.activo:
        # Se revela "inactivo" solo a quien ya demostró conocer la contraseña.
        security_log.registrar(db, "login_fail", sujeto=u.id, ip=ip, detalle={"email": email, "motivo": "inactivo"})
        db.commit()
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Usuario inactivo")
    if requiere_rehash:  # RF-07: migración transparente de PBKDF2 (o Argon2 viejo) a Argon2id actual
        u.password_hash = passwords.hash_password(body.password)
    u.ultimo_login = ahora
    respuesta = _sesion(db, u)
    security_log.registrar(db, "login_ok", actor=u.id, sujeto=u.id, ip=ip,
                           detalle={"email": email, "rehash": bool(requiere_rehash)})
    db.commit()
    return respuesta


# ---------------------------------------------------------------------------------------------- refresh (RF-03)
@router.post("/api/auth/refresh", response_model=TokenOut)
def refresh(body: RefreshIn, request: Request, db: Session = Depends(get_db)):
    """Rotación de refresh tokens con detección de reúso (OAuth 2.0 Security BCP, RFC 9700 §4.14).

    Cada refresh es de un solo uso. Si llega uno que ya se usó, alguien tiene una copia (robo): como no sabemos
    si el atacante es quien lo usó primero o ahora, se revoca **toda la familia** y ambos deben iniciar sesión.
    """
    rt = db.scalar(select(RefreshToken).where(RefreshToken.token_hash == tokens.hash_refresh(body.refresh_token))
                   .with_for_update())  # FOR UPDATE: dos usos simultáneos del mismo token no pueden ganar ambos
    if rt is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Refresh token inválido")
    fam = db.get(FamiliaRefresh, rt.familia_id, with_for_update=True, populate_existing=True)
    if fam is None or fam.revocada_en is not None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Sesión revocada; inicia sesión de nuevo")
    if rt.usado_en is not None:
        tokens.revocar_familia(db, fam, "reuso")
        security_log.registrar(db, "refresh_reuse", actor=fam.usuario_id, sujeto=fam.id, ip=ip_cliente(request),
                               detalle={"token_id": rt.id, "usado_en": rt.usado_en.isoformat()})
        db.commit()
        raise HTTPException(status.HTTP_401_UNAUTHORIZED,
                            "Se detectó reúso del refresh token; la sesión se cerró por seguridad")
    if rt.expira_en <= utcnow():
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Refresh token expirado; inicia sesión de nuevo")
    u = db.get(Usuario, fam.usuario_id)
    if u is None or not u.activo:
        tokens.revocar_familia(db, fam, "usuario_inactivo")
        db.commit()
        raise HTTPException(status.HTTP_403_FORBIDDEN, "Usuario inactivo")
    rt.usado_en = utcnow()
    # El access token nuevo lleva el rol *actual* de la BD: un cambio de rol se refleja en el siguiente refresh.
    respuesta = _sesion(db, u, familia=fam, padre_id=rt.id)
    db.commit()
    return respuesta


# ----------------------------------------------------------------------------------------------- logout (RF-04)
@router.post("/api/auth/logout")
def logout(body: RefreshIn, request: Request, db: Session = Depends(get_db)):
    """Revoca la familia del refresh dado. Responde igual aunque el token no exista (idempotente, sin oráculo)."""
    rt = db.scalar(select(RefreshToken).where(RefreshToken.token_hash == tokens.hash_refresh(body.refresh_token)))
    if rt is not None:
        fam = db.get(FamiliaRefresh, rt.familia_id, with_for_update=True, populate_existing=True)
        if fam is not None and tokens.revocar_familia(db, fam, "logout"):
            security_log.registrar(db, "logout", actor=fam.usuario_id, sujeto=fam.id, ip=ip_cliente(request),
                                   detalle={"todas": False})
        db.commit()
    return {"ok": True, "detail": "Sesión cerrada"}


@router.post("/api/auth/logout-all")
def logout_all(request: Request, u: Usuario = Depends(usuario_actual), db: Session = Depends(get_db)):
    n = tokens.revocar_sesiones_usuario(db, u.id, "logout_all")
    security_log.registrar(db, "logout", actor=u.id, sujeto=u.id, ip=ip_cliente(request),
                           detalle={"todas": True, "sesiones_revocadas": n})
    db.commit()
    return {"ok": True, "sesiones_revocadas": n}


@router.get("/api/auth/me", response_model=UsuarioDetalleOut)
def me(u: Usuario = Depends(usuario_actual)):
    return u


# ------------------------------------------------------------------------------------------------- JWKS (RF-08)
@router.get("/.well-known/jwks.json", tags=["pki"])
def jwks(response: Response, db: Session = Depends(get_db)):
    """Llaves públicas para validar los JWT. Es información pública; los servicios la cachean 5 min."""
    response.headers["Cache-Control"] = "public, max-age=300"
    return tokens.jwks(db)
