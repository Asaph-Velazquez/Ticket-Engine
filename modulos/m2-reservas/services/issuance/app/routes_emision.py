"""Rutas de emisión de M4: `/internal/emision/boletos` y `/api/emision/certificado`."""
from fastapi import APIRouter, Depends, HTTPException, status
from fastapi.responses import JSONResponse

from boletos_common.auth import require_internal

from . import emision
from .firma import EmisorNoListo, firmador
from .schemas import EmisionIn

router = APIRouter(tags=["emisión"])


@router.post("/internal/emision/boletos", dependencies=[Depends(require_internal)])
def emitir_boleto(body: EmisionIn):
    """RF-49 a RF-55: 201 boleto nuevo; 200 reintento con los mismos datos (mismo boleto y JWS)."""
    datos, nuevo = emision.emitir(body.orden_id, body.asiento_id)
    return JSONResponse(datos, status_code=status.HTTP_201_CREATED if nuevo else status.HTTP_200_OK)


@router.get("/api/emision/certificado")
def certificado():
    """Llave pública (JWK) y certificado del emisor para verificar boletos sin conexión (RF-22, RF-35)."""
    try:
        return firmador.certificado()
    except EmisorNoListo as exc:
        raise HTTPException(503, "El emisor aún no tiene certificado de la PKI") from exc
