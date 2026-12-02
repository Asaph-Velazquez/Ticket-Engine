"""Autenticación del escáner por petición firmada (RF-34, contrato §8).

Headers:
  X-Device-Cert:      base64(DER) del certificado emitido por la intermedia `devices` de M1
  X-Device-Timestamp: segundos unix
  X-Device-Signature: base64url(r||s) de ECDSA-P256-SHA256 sobre `timestamp + "." + body`

Por qué así:
  * El certificado prueba QUE el dispositivo fue enrolado por un admin (RF-16); la firma prueba
    que quien manda la petición TIENE la llave privada (que nunca salió del escáner).
  * Se firma el cuerpo exacto: un intermediario no puede cambiar el QR o el evento sin invalidar
    la firma.
  * La marca de tiempo dentro del mensaje firmado limita a ±60 s el uso de una petición
    capturada, y la tabla de huellas de firma impide reenviarla incluso dentro de esa ventana.
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import re
import secrets
import time
from datetime import datetime, timedelta, timezone

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature
from fastapi import HTTPException, Request, status
from sqlalchemy import delete
from sqlalchemy.dialects.postgresql import insert as pg_insert
from starlette.concurrency import run_in_threadpool

from boletos_common.encoding import b64u_decode

from .db import get_sessionmaker
from .models import FirmaDispositivoUsada
from .pki import CertificadoInvalido, Dispositivo, PKINoDisponible, almacen

TOLERANCIA_RELOJ = 60                  # s (contrato §8)
RETENCION_HUELLAS = timedelta(minutes=10)  # > 2 × tolerancia: cubre toda la ventana aceptable
MAX_CERT_B64 = 8192
# Orden del grupo de P-256. (r, s) y (r, n−s) son firmas válidas del MISMO mensaje (maleabilidad
# de ECDSA); se normaliza s antes de calcular la huella para que esa variante cuente como repetida.
N_P256 = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551

_TS_RE = re.compile(r"^[0-9]{1,12}$")
_SIG_RE = re.compile(r"^[A-Za-z0-9_-]{86}$")  # 64 bytes en base64url sin relleno


def _rechazo(motivo: str) -> HTTPException:
    return HTTPException(status.HTTP_401_UNAUTHORIZED, f"Dispositivo no autenticado: {motivo}")


def _registrar_firma(huella: str, now: float) -> bool:
    """INSERT único de la huella; False si ya existía (petición repetida)."""
    with get_sessionmaker()() as db:
        nueva = db.execute(
            pg_insert(FirmaDispositivoUsada)
            .values(huella=huella, usada_en=datetime.fromtimestamp(now, tz=timezone.utc))
            .on_conflict_do_nothing(index_elements=[FirmaDispositivoUsada.huella])
            .returning(FirmaDispositivoUsada.huella)
        ).first()
        if secrets.randbelow(64) == 0:  # limpieza ocasional de huellas que ya no pueden reusarse
            limite = datetime.fromtimestamp(now, tz=timezone.utc) - RETENCION_HUELLAS
            db.execute(delete(FirmaDispositivoUsada).where(FirmaDispositivoUsada.usada_en < limite))
        db.commit()
        return nueva is not None


def verificar_peticion(cert_b64: str | None, ts: str | None, firma_b64u: str | None,
                       body: bytes, now: float) -> Dispositivo:
    if not cert_b64 or not ts or not firma_b64u:
        raise _rechazo("faltan X-Device-Cert, X-Device-Timestamp o X-Device-Signature")

    if not _TS_RE.fullmatch(ts):
        raise _rechazo("X-Device-Timestamp inválido")
    if abs(now - int(ts)) > TOLERANCIA_RELOJ:
        raise _rechazo("marca de tiempo fuera de tolerancia (±60 s)")

    if len(cert_b64) > MAX_CERT_B64:
        raise _rechazo("certificado demasiado grande")
    try:
        der = base64.b64decode(cert_b64, validate=True)
    except (binascii.Error, ValueError) as exc:
        raise _rechazo("X-Device-Cert no es base64 válido") from exc
    try:
        dispositivo = almacen.verificar_dispositivo(der, now)
    except CertificadoInvalido as exc:
        raise _rechazo(str(exc)) from exc
    except PKINoDisponible as exc:
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, str(exc)) from exc

    if not _SIG_RE.fullmatch(firma_b64u):
        raise _rechazo("X-Device-Signature debe ser r||s de 64 bytes en base64url")
    crudo = b64u_decode(firma_b64u)
    r, s = int.from_bytes(crudo[:32], "big"), int.from_bytes(crudo[32:], "big")
    # WebCrypto produce r||s (IEEE P1363); `cryptography` verifica DER, así que se re-codifica.
    mensaje = ts.encode("ascii") + b"." + body
    try:
        dispositivo.certificado.public_key().verify(encode_dss_signature(r, s), mensaje, ec.ECDSA(hashes.SHA256()))
    except (InvalidSignature, ValueError) as exc:
        raise _rechazo("firma de la petición inválida") from exc

    s_normal = min(s, N_P256 - s)
    huella = hashlib.sha256(f"{dispositivo.serial}|{r:x}|{s_normal:x}".encode()).hexdigest()
    if not _registrar_firma(huella, now):
        raise _rechazo("petición repetida (replay de una firma ya usada)")
    return dispositivo


async def dispositivo_firmado(request: Request) -> Dispositivo:
    """Dependencia FastAPI. Lee el cuerpo crudo (el mismo que FastAPI parsea después) y verifica."""
    body = await request.body()
    h = request.headers
    return await run_in_threadpool(
        verificar_peticion, h.get("x-device-cert"), h.get("x-device-timestamp"),
        h.get("x-device-signature"), body, time.time(),
    )
