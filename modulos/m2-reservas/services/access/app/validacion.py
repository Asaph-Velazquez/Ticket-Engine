"""Decisión del veredicto de acceso (RF-35 a RF-37) y su registro atómico.

Flujo (contrato §8):
  1. Formato / firma JWS / iss, aud, nbf, exp / evento   → "Falso"      (RF-35)
  2. MAC del QR no coincide                               → "Falso"      (RF-36)
     MAC correcto pero ventana vieja o sesión expirada    → "Replay"     (RF-36)
  3. INSERT único en `ingreso(ticket_id)`: conflicto      → "Ya ingresó" (RF-37)
     si no                                                → "Válido"     (RF-37, RF-38)
Cada intento, sea cual sea el veredicto, se agrega a la bitácora encadenada (RF-39).
"""
from __future__ import annotations

import hashlib
import hmac
import logging
from dataclasses import dataclass
from datetime import timezone

from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.orm import Session

from . import bitacora, clients
from .boleto_jws import BoletoInvalido, resumen_boleto, verificar_boleto


def _resumen_con_nombre(payload: dict) -> dict:
    """El JWS solo trae evt.id (minimización de datos en el QR); el nombre se toma del catálogo (M2, en caché)."""
    resumen = resumen_boleto(payload)
    if not resumen.get("evento"):
        try:
            from .aforo import _capacidad
            resumen["evento"] = _capacidad(str(payload["evt"]["id"])).get("nombre")
        except Exception:  # noqa: BLE001 - el nombre es solo informativo para el staff
            resumen["evento"] = None
    return resumen
from .config import qr_master_key
from .models import Ingreso
from .pki import Dispositivo
from .qr import FormatoQRInvalido, derivar_sk_session, mac_ventana, parse_qr, ventana

log = logging.getLogger("acceso")

VALIDO = "Válido"
REPLAY = "Replay"
FALSO = "Falso"
YA_INGRESO = "Ya ingresó"


@dataclass
class Evaluacion:
    veredicto: str
    motivo: str
    ticket_id: str | None = None
    evento_boleto: str | None = None
    boleto: dict | None = None
    ventana: int | None = None
    session_id: str | None = None
    candidato: bool = False  # pasó todas las verificaciones criptográficas; falta el INSERT único


def evaluar(contenido_qr: str, evento_id: str, now: float) -> Evaluacion:
    """Verificaciones sin efectos secundarios (pasos 1 y 2). Puede lanzar `PKINoDisponible`."""
    try:
        qr = parse_qr(contenido_qr)
    except FormatoQRInvalido as exc:
        return Evaluacion(FALSO, str(exc))

    # Paso 1 (RF-35): autenticidad del boleto.
    try:
        payload = verificar_boleto(qr.jws, evento_id, now)
    except BoletoInvalido as exc:
        ticket = exc.boleto.get("ticket_id") if exc.boleto else None
        return Evaluacion(FALSO, exc.motivo, ticket_id=ticket, boleto=exc.boleto,
                          ventana=qr.w, session_id=qr.session_id)

    ticket_id = payload["jti"]
    ev = Evaluacion(FALSO, "", ticket_id=ticket_id, evento_boleto=payload["evt"]["id"],
                    boleto=_resumen_con_nombre(payload), ventana=qr.w, session_id=qr.session_id)

    # Paso 2 (RF-36): código dinámico. La llave se deriva con el `sub` del boleto YA verificado,
    # así que solo una sesión emitida por M5 para el dueño del boleto produce un MAC válido.
    sk = derivar_sk_session(qr_master_key(), qr.session_id_bytes, payload["sub"], qr.exp)
    esperado = mac_ventana(sk, ticket_id, qr.w)
    # compare_digest: comparación en tiempo constante (no filtra cuántos caracteres coinciden).
    if not hmac.compare_digest(esperado.encode("ascii"), qr.mac.encode("ascii")):
        ev.motivo = "Código dinámico inválido (MAC no coincide)"
        return ev
    # El MAC es auténtico: si ya no está vigente, alguien está reutilizando un QR viejo (captura).
    if now >= qr.exp:
        ev.veredicto, ev.motivo = REPLAY, "La sesión del QR expiró"
        return ev
    actual = ventana(now)
    if qr.w not in (actual, actual - 1):
        ev.veredicto, ev.motivo = REPLAY, f"QR fuera de su ventana de 15 s (w={qr.w}, actual={actual})"
        return ev

    # Comprobación adicional (no está en el contrato): un boleto CANCELADO en M4 no debe entrar.
    # Es "mejor esfuerzo": si M4 no responde, la firma + el INSERT único siguen protegiendo el acceso.
    try:
        estado = clients.get_ticket_status(ticket_id).get("estado")
    except clients.NoEncontrado:
        ev.motivo = "El emisor no reconoce este boleto"
        return ev
    except Exception as exc:  # noqa: BLE001
        log.warning("No se pudo consultar el estado del boleto %s en M4: %s", ticket_id, exc)
        estado = None
    if estado == "CANCELADO":
        ev.motivo = "El boleto fue cancelado"
        return ev

    ev.veredicto, ev.motivo, ev.candidato = VALIDO, "Acceso permitido", True
    return ev


def registrar(db: Session, ev: Evaluacion, evento_id: str, contenido_qr: str,
              dispositivo: Dispositivo, operador: dict) -> Evaluacion:
    """Paso 3 + bitácora, en UNA transacción.

    El candado de la bitácora se toma ANTES del INSERT en `ingreso`: así todas las transacciones
    piden los candados en el mismo orden (no hay interbloqueos) y el ingreso y su entrada de
    bitácora se confirman juntos o no se confirma ninguno.
    """
    try:
        bitacora.bloquear(db)
        if ev.candidato:
            insertado = db.execute(
                pg_insert(Ingreso)
                .values(ticket_id=ev.ticket_id, evento_id=ev.evento_boleto, device_id=dispositivo.device_id,
                        operador_id=str(operador.get("sub")))
                .on_conflict_do_nothing(index_elements=[Ingreso.ticket_id])
                .returning(Ingreso.ticket_id)
            ).first()
            if insertado is None:
                previo = db.get(Ingreso, ev.ticket_id)
                ev.veredicto = YA_INGRESO
                cuando = previo.ingresado_en.astimezone(timezone.utc)
                ev.motivo = f"El boleto ya había ingresado ({cuando:%Y-%m-%d %H:%M:%S} UTC)"
        bitacora.agregar(db, {
            "evento_id": evento_id,
            "ticket_id": ev.ticket_id,
            "veredicto": ev.veredicto,
            "motivo": ev.motivo,
            "ventana": ev.ventana,
            "session_id": ev.session_id,
            "device_id": dispositivo.device_id,
            "device_serial": dispositivo.serial,
            "operador_id": operador.get("sub"),
            "operador_rol": operador.get("role"),
            # Se guarda la huella del QR, no el QR: basta para auditar sin almacenar el boleto completo.
            "qr_sha256": hashlib.sha256(contenido_qr.encode("utf-8")).hexdigest(),
        })
        db.commit()
    except Exception:
        db.rollback()
        raise
    log.info("Veredicto %s para ticket %s (dispositivo %s)", ev.veredicto, ev.ticket_id, dispositivo.device_id)
    return ev
