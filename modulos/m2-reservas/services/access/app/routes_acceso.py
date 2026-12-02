"""Rutas del escáner: `POST /api/acceso/validar` y `GET /api/acceso/dispositivo` (RF-34 a RF-38)."""
import time

from fastapi import APIRouter, BackgroundTasks, Depends, HTTPException, status
from sqlalchemy.orm import Session

from boletos_common.auth import current_user

from . import validacion
from .db import get_db
from .dispositivo import dispositivo_firmado
from .notificaciones import notificar_usado
from .pki import Dispositivo, PKINoDisponible
from .schemas import DispositivoOut, ValidacionOut, ValidarIn

router = APIRouter(tags=["acceso"])


@router.post("/api/acceso/validar", response_model=ValidacionOut, response_model_exclude_none=True)
def validar(
    datos: ValidarIn,
    background: BackgroundTasks,
    # El orden importa: primero el JWT (barato y sin efectos), después la firma del dispositivo
    # (que consume la huella anti-replay). Se exigen AMBOS: personal autorizado + escáner enrolado.
    operador: dict = Depends(current_user("staff", "admin")),
    dispositivo: Dispositivo = Depends(dispositivo_firmado),
    db: Session = Depends(get_db),
):
    """Valida un QR dinámico en la puerta y devuelve Válido / Replay / Falso / Ya ingresó."""
    try:
        ev = validacion.evaluar(datos.qr, datos.evento_id, time.time())
    except PKINoDisponible as exc:
        # Sin material de confianza no se puede decidir: ni se deja pasar ni se acusa de "Falso".
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, str(exc)) from exc
    ev = validacion.registrar(db, ev, datos.evento_id, datos.qr, dispositivo, operador)
    if ev.veredicto == validacion.VALIDO:
        background.add_task(notificar_usado, ev.ticket_id)  # RF-38
    return {"veredicto": ev.veredicto, "motivo": ev.motivo, "boleto": ev.boleto}


@router.get("/api/acceso/dispositivo", response_model=DispositivoOut)
def probar_dispositivo(dispositivo: Dispositivo = Depends(dispositivo_firmado)):
    """Prueba de enrolamiento: si la firma y el certificado son válidos responde `valido: true`."""
    return DispositivoOut(device_id=dispositivo.device_id, valido=True, serial=dispositivo.serial)
