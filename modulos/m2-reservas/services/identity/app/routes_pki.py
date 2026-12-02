"""Rutas de la PKI (RF-10 a RF-15)."""
from fastapi import APIRouter, Depends, Request, Response
from fastapi.responses import PlainTextResponse
from sqlalchemy.orm import Session

from boletos_common.auth import require_internal

from . import pki
from .database import get_db
from .deps import admin_actual, ip_cliente
from .errores import ErrorValidacion
from .models import Usuario
from .schemas import CertificadoEmitidoOut, CsrIn, EstadoCertificadoOut, RevocarIn

router = APIRouter(tags=["pki"])
PEM = "application/x-pem-file"


@router.get("/pki/ca-chain")
def ca_chain(response: Response, db: Session = Depends(get_db)):
    """RF-15: certificados públicos de la raíz y las intermedias (anclas de confianza para M4/M6 y el frontend)."""
    response.headers["Cache-Control"] = "public, max-age=300"
    return pki.cadena_ca(db)


@router.get("/pki/ca-chain.pem", response_class=PlainTextResponse)
def ca_chain_pem(db: Session = Depends(get_db)):
    c = pki.cadena_ca(db)
    texto = c["root"] + "".join(c["intermediates"][n] for n in pki.INTERMEDIAS)
    return PlainTextResponse(texto, media_type=PEM, headers={"Cache-Control": "public, max-age=300"})


@router.post("/internal/pki/csr", response_model=CertificadoEmitidoOut, dependencies=[Depends(require_internal)])
def firmar_csr(body: CsrIn, request: Request, db: Session = Depends(get_db)):
    """RF-12: firma el CSR de otro servicio (perfil `service` o `signing`). El solicitante generó su llave y nunca
    la envía. El perfil `device` no se acepta aquí: los escáneres solo se enrolan con un código de un solo uso."""
    if body.profile not in ("service", "signing"):
        raise ErrorValidacion("Perfil inválido: usa service o signing (los dispositivos se enrolan con código)")
    csr = pki.cargar_csr(body.csr_pem)
    fila, cadena = pki.emitir_certificado(db, body.profile, csr, dns_names=body.dns_names, nombre=body.name,
                                          actor="internal", ip=ip_cliente(request))
    db.commit()
    return {"serial": fila.serial, "certificate_pem": fila.certificado_pem, "chain_pem": cadena}


@router.post("/pki/revoke")
def revocar(body: RevocarIn, request: Request, admin: Usuario = Depends(admin_actual), db: Session = Depends(get_db)):
    """RF-14: revoca por serial y regenera en la misma transacción la CRL firmada de la intermedia emisora."""
    fila = pki.revocar(db, body.serial, body.reason, actor=admin.id, ip=ip_cliente(request))
    db.commit()
    return {"serial": fila.serial, "status": fila.estado, "ca": fila.emisor, "revocado_en": fila.revocado_en,
            "motivo": fila.motivo_codigo}


@router.get("/pki/crl")
def crl_todas(db: Session = Depends(get_db)):
    crls = {n: pki.obtener_crl(db, n) for n in pki.INTERMEDIAS}
    db.commit()  # por si alguna se regeneró al estar por vencer
    return crls


@router.get("/pki/crl/{ca}", response_class=PlainTextResponse)
def crl(ca: str, db: Session = Depends(get_db)):
    """CRL PEM firmada por la intermedia `ca` (services|devices|signing), válida 1 día."""
    pem = pki.obtener_crl(db, ca)
    db.commit()
    return PlainTextResponse(pem, media_type=PEM)


@router.get("/pki/certificates/{serial}", response_model=EstadoCertificadoOut)
def estado(serial: str, db: Session = Depends(get_db)):
    return pki.estado_certificado(db, serial)
