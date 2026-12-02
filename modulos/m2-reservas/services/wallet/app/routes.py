"""Rutas de M5: recepción interna de boletos, listado del usuario y sesión del QR dinámico."""
import hmac
import json
import logging
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, status
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session

from boletos_common.auth import current_user, require_internal
from boletos_common.config import env_secret
from boletos_common.encoding import b64u_decode

from . import clients, qr
from .db import get_db
from .models import BoletoWallet
from .schemas import BoletoEntrante, BoletoOut, CambioEstado, RecepcionOut, SesionQROut

log = logging.getLogger("wallet")

internal = APIRouter(tags=["interno"], dependencies=[Depends(require_internal)])
public = APIRouter(tags=["wallet"])

# Transiciones permitidas. USADO y CANCELADO son terminales: un boleto que ya entró no puede
# "revivir" (p. ej. por un reintento tardío de M4 que todavía trae ACTIVO).
TRANSICIONES = {"ACTIVO": {"USADO", "CANCELADO"}, "USADO": set(), "CANCELADO": set()}


def _iso_utc(dt: datetime) -> str:
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _jti_del_jws(jws: str) -> str | None:
    """Lee el `jti` del payload SIN verificar la firma.

    M5 no decide nada con base en el boleto (la firma la verifica el navegador offline, RF-22, y
    M6 en el acceso, RF-35); esto es solo una comprobación de consistencia para no guardar un JWS
    que no corresponde al `ticket_id` declarado.
    """
    try:
        payload = json.loads(b64u_decode(jws.split(".")[1]))
    except (ValueError, IndexError):
        return None
    return payload.get("jti") if isinstance(payload, dict) else None


# ------------------------------------------------------------------ interno (solo M4 / M6)

@internal.post("/internal/wallet/boletos", response_model=RecepcionOut)
def recibir_boleto(datos: BoletoEntrante, db: Session = Depends(get_db)):
    """Recepción idempotente de un boleto emitido por M4 (RF-19).

    `INSERT ... ON CONFLICT DO NOTHING` sobre la llave primaria `ticket_id` hace que dos entregas
    simultáneas o repetidas produzcan un solo registro, sin carreras. Si el boleto ya existe con
    los mismos datos se responde 200 igual (idempotencia); si existe con OTRO dueño u OTRO JWS se
    responde 409: nunca se sobrescribe un boleto ya entregado.
    """
    if _jti_del_jws(datos.jws) != datos.ticket_id:
        raise HTTPException(status.HTTP_400_BAD_REQUEST, "El jti del JWS no coincide con ticket_id")

    stmt = (
        pg_insert(BoletoWallet)
        .values(
            ticket_id=datos.ticket_id, usuario_id=datos.usuario_id, jws=datos.jws,
            estado=datos.estado, resumen=datos.resumen.model_dump(),
        )
        .on_conflict_do_nothing(index_elements=[BoletoWallet.ticket_id])
        .returning(BoletoWallet.ticket_id)
    )
    creado = db.execute(stmt).scalar() is not None
    db.commit()

    boleto = db.get(BoletoWallet, datos.ticket_id)
    if not creado:
        mismo = boleto.usuario_id == datos.usuario_id and hmac.compare_digest(boleto.jws, datos.jws)
        if not mismo:
            log.warning("Recepción conflictiva para ticket %s", datos.ticket_id)
            raise HTTPException(status.HTTP_409_CONFLICT, "El boleto ya existe con otros datos")
    # En un reintento se conserva el estado guardado (p. ej. USADO) en lugar del que trae M4.
    return RecepcionOut(ticket_id=boleto.ticket_id, estado=boleto.estado, creado=creado)


@internal.post("/internal/wallet/boletos/{ticket_id}/estado", response_model=RecepcionOut)
def cambiar_estado(ticket_id: str, datos: CambioEstado, db: Session = Depends(get_db)):
    """Actualiza el estado (USADO lo avisa M6 tras un acceso válido; CANCELADO lo avisa M4)."""
    # FOR UPDATE: dos avisos simultáneos se aplican uno detrás de otro sobre el estado real.
    boleto = db.execute(
        select(BoletoWallet).where(BoletoWallet.ticket_id == ticket_id).with_for_update()
    ).scalar_one_or_none()
    if boleto is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Boleto no encontrado en la wallet")
    if boleto.estado != datos.estado:
        if datos.estado not in TRANSICIONES[boleto.estado]:
            raise HTTPException(
                status.HTTP_409_CONFLICT, f"Transición de estado no permitida: {boleto.estado} → {datos.estado}"
            )
        boleto.estado = datos.estado
    db.commit()
    return RecepcionOut(ticket_id=boleto.ticket_id, estado=boleto.estado, creado=False)


# ------------------------------------------------------------------ públicas (navegador)

@public.get("/api/wallet/boletos", response_model=list[BoletoOut])
def listar_boletos(user: dict = Depends(current_user()), db: Session = Depends(get_db)):
    """Boletos del usuario autenticado (RF-20).

    El filtro usa SIEMPRE el `sub` del JWT verificado, nunca un parámetro de la petición: así un
    usuario no puede listar boletos ajenos (control de acceso horizontal).
    """
    filas = db.scalars(
        select(BoletoWallet)
        .where(BoletoWallet.usuario_id == user["sub"])
        .order_by(BoletoWallet.recibido_en.desc(), BoletoWallet.ticket_id)
    ).all()
    return [
        BoletoOut(ticket_id=b.ticket_id, jws=b.jws, estado=b.estado, resumen=b.resumen,
                  recibido_en=_iso_utc(b.recibido_en))
        for b in filas
    ]


@public.post("/api/wallet/sesion-qr", response_model=SesionQROut)
def crear_sesion_qr(user: dict = Depends(current_user())):
    """Entrega al navegador la llave de sesión del QR dinámico (contrato §7, RF-23).

    La sesión no se guarda: M6 la puede recalcular con `QR_MASTER_KEY` a partir de
    `session_id`, `exp` y el `sub` del boleto, así que no hay estado compartido entre M5 y M6.
    `QR_MASTER_KEY` nunca sale del servidor; el navegador solo recibe la llave derivada, que sirve
    para un solo usuario y vence en 12 h.
    """
    try:
        identity_hash = clients.get_identity_hash(user["sub"])
    except clients.UsuarioNoEncontrado as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Usuario no encontrado") from exc
    except clients.ServicioNoDisponible as exc:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Identidad no disponible; intenta de nuevo") from exc
    if not qr.IDENTITY_HASH_RE.fullmatch(identity_hash):
        log.error("identity_hash con formato inesperado para el usuario %s", user["sub"])
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "Respuesta inválida del servicio de identidad")
    sesion = qr.nueva_sesion(env_secret("QR_MASTER_KEY"), identity_hash)
    return SesionQROut(**sesion)
