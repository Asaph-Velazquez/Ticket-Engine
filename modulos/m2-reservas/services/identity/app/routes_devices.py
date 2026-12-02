"""Enrolamiento y revocación de escáneres de acceso (RF-16, RF-17)."""
import hashlib
import hmac
import re
import secrets
import uuid

from fastapi import APIRouter, Body, Depends, HTTPException, Request, status
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from . import pki, security_log, settings, validacion
from .database import get_db
from .deps import admin_actual, ip_cliente
from .errores import ErrorValidacion
from .models import CodigoEnrolamiento, Certificado, Dispositivo, Usuario, utcnow
from .schemas import (CodigoEnrolamientoIn, CodigoEnrolamientoOut, DispositivoOut, EnroladoOut, EnrolarIn,
                      RevocarDispositivoIn)

router = APIRouter(tags=["dispositivos"])

# 31 símbolos: A-Z y 2-9 sin los ambiguos 0/O, 1/I/L (se dictan o teclean en el escáner sin confusión).
ALFABETO = "ABCDEFGHJKMNPQRSTUVWXYZ23456789"
LONGITUD_CODIGO = 8  # 31^8 ≈ 8.5·10^11 combinaciones; con 10 min de vida y un solo uso, adivinarlo es inviable
_FORMATO_CODIGO = re.compile(f"^[{ALFABETO}]{{{LONGITUD_CODIGO}}}$")
_CODIGO_INVALIDO = "Código de enrolamiento inválido, ya usado o expirado"


def _hash_codigo(codigo: str) -> str:
    """Huella del código que se guarda en BD (RF-16): HMAC-SHA256 con llave derivada de PEPPER.

    El contrato pide guardar solo su SHA-256; usamos HMAC-SHA256 (SHA-256 con llave) porque el código tiene solo
    ~40 bits de entropía: con un SHA-256 simple, quien lea la BD podría probar las 8.5·10^11 combinaciones en
    minutos con una GPU y enrolar un escáner falso. Sin la llave (que no está en la BD) eso no es posible.
    """
    return hmac.new(settings.llave_codigos_enrolamiento(), codigo.encode("ascii"), hashlib.sha256).hexdigest()


def _normalizar_codigo(codigo: str) -> str:
    return re.sub(r"[\s-]", "", codigo or "").upper()


def _salida(d: Dispositivo) -> dict:
    return {"device_id": d.id, "name": d.nombre, "activo": d.activo, "serial": d.serial,
            "enrolled_at": d.enrolado_en, "revoked_at": d.revocado_en}


@router.post("/api/devices/enrollment-codes", status_code=status.HTTP_201_CREATED,
             response_model=CodigoEnrolamientoOut)
def crear_codigo(body: CodigoEnrolamientoIn, request: Request, admin: Usuario = Depends(admin_actual),
                 db: Session = Depends(get_db)):
    nombre = validacion.nombre(body.device_name, maximo=64, campo="El nombre del dispositivo")
    disp = Dispositivo(nombre=nombre, activo=False, creado_por=admin.id)
    db.add(disp)
    db.flush()
    # `secrets.choice` usa el CSPRNG del sistema y elige de forma uniforme (sin sesgo de módulo).
    codigo = "".join(secrets.choice(ALFABETO) for _ in range(LONGITUD_CODIGO))
    expira = utcnow() + settings.ENROLAMIENTO_TTL
    db.add(CodigoEnrolamiento(dispositivo_id=disp.id, codigo_hash=_hash_codigo(codigo), expira_en=expira))
    security_log.registrar(db, "enrollment_code_created", actor=admin.id, sujeto=disp.id, ip=ip_cliente(request),
                           detalle={"device_name": nombre, "expira_en": expira.isoformat()})
    db.commit()
    # El código en claro solo existe en esta respuesta: el admin lo captura en el escáner.
    return {"code": codigo, "device_id": disp.id, "expires_at": expira}


@router.post("/api/devices/enroll", response_model=EnroladoOut)
def enrolar(body: EnrolarIn, request: Request, db: Session = Depends(get_db)):
    """Público: el escáner genera su par de llaves P-256, manda su CSR y el código. Recibe su certificado `device`."""
    # El CSR se valida ANTES de consumir el código: un CSR mal hecho no quema el código del administrador.
    csr = pki.cargar_csr(body.csr_pem)
    codigo = _normalizar_codigo(body.code)
    if not _FORMATO_CODIGO.match(codigo):
        raise ErrorValidacion(_CODIGO_INVALIDO)
    ahora = utcnow()
    # FOR UPDATE: si dos peticiones usan el mismo código a la vez, solo la primera lo consume (un solo uso real).
    fila = db.scalar(select(CodigoEnrolamiento).where(CodigoEnrolamiento.codigo_hash == _hash_codigo(codigo))
                     .with_for_update())
    # Mismo mensaje para "no existe", "ya usado" y "expirado": no se da información a quien prueba códigos.
    if fila is None or fila.usado_en is not None or fila.expira_en <= ahora:
        raise ErrorValidacion(_CODIGO_INVALIDO)
    disp = db.get(Dispositivo, fila.dispositivo_id, with_for_update=True, populate_existing=True)
    if disp is None or disp.revocado_en is not None or disp.serial is not None:
        raise ErrorValidacion(_CODIGO_INVALIDO)
    fila.usado_en = ahora
    ip = ip_cliente(request)
    cert, cadena = pki.emitir_certificado(db, "device", csr, device_id=disp.id, nombre=disp.nombre,
                                          actor=f"device:{disp.id}", ip=ip)
    disp.serial = cert.serial
    disp.activo = True
    disp.enrolado_en = ahora
    security_log.registrar(db, "device_enrolled", actor=f"device:{disp.id}", sujeto=disp.id, ip=ip,
                           detalle={"serial": cert.serial, "device_name": disp.nombre})
    db.commit()
    return {"device_id": disp.id, "device_name": disp.nombre, "certificate_pem": cert.certificado_pem,
            "chain_pem": cadena, "serial": cert.serial}


@router.get("/api/devices", response_model=list[DispositivoOut])
def listar(admin: Usuario = Depends(admin_actual), db: Session = Depends(get_db)):
    return [_salida(d) for d in db.scalars(select(Dispositivo).order_by(Dispositivo.creado_en))]


@router.post("/api/devices/{device_id}/revoke", response_model=DispositivoOut)
def revocar(device_id: str, request: Request, body: RevocarDispositivoIn | None = Body(default=None),
            admin: Usuario = Depends(admin_actual), db: Session = Depends(get_db)):
    """RF-17: desactiva el escáner, invalida sus códigos pendientes y revoca su certificado (entra a la CRL de
    `devices`, que M6 consulta: a partir de ahí sus peticiones firmadas se rechazan)."""
    try:
        did = str(uuid.UUID(device_id))
    except ValueError as exc:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Dispositivo no encontrado") from exc
    disp = db.get(Dispositivo, did, with_for_update=True, populate_existing=True)
    if disp is None:
        raise HTTPException(status.HTTP_404_NOT_FOUND, "Dispositivo no encontrado")
    if disp.revocado_en is not None:
        raise HTTPException(status.HTTP_409_CONFLICT, "El dispositivo ya estaba revocado")
    ahora = utcnow()
    ip = ip_cliente(request)
    disp.activo = False
    disp.revocado_en = ahora
    db.execute(update(CodigoEnrolamiento)
               .where(CodigoEnrolamiento.dispositivo_id == disp.id, CodigoEnrolamiento.usado_en.is_(None))
               .values(usado_en=ahora))
    security_log.registrar(db, "device_revoked", actor=admin.id, sujeto=disp.id, ip=ip,
                           detalle={"serial": disp.serial, "via": "devices"})
    if disp.serial is not None:
        cert = db.get(Certificado, disp.serial)
        if cert is not None and cert.estado == "valid":
            motivo = (body.reason if body and body.reason else None) or "cessationOfOperation"
            pki.revocar(db, disp.serial, motivo, actor=admin.id, ip=ip)
    db.commit()
    return _salida(disp)
