"""Rutas públicas de M3 (`/api/pagos/...`)."""
from fastapi import APIRouter, Depends, Header, HTTPException, Request, status
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import JSONResponse
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from sqlalchemy.orm import Session

from boletos_common.auth import current_user, decode_access_token, is_internal

from . import config, service
from .database import get_db
from .models import OrdenPago
from .schemas import ConfirmarSimuladoIn, HandshakeIn, IntentoIn, OrdenIn

router = APIRouter(tags=["pagos"])
# Comprar requiere el mismo rol que bloquear asientos en M2 (buyer/admin).
comprador = current_user("buyer", "admin")
_bearer = HTTPBearer(auto_error=False)


@router.post("/api/pagos/handshake", status_code=status.HTTP_201_CREATED)
def handshake(body: HandshakeIn, user: dict = Depends(comprador), db: Session = Depends(get_db)):
    """RF-26: intercambio ECDH P-256 → llave de sesión AES-256 derivada con HKDF-SHA256."""
    return service.crear_handshake(db, user["sub"], body.client_public_key)


@router.post("/api/pagos/ordenes")
def crear_orden(body: OrdenIn, user: dict = Depends(comprador), db: Session = Depends(get_db)):
    """RF-27/RF-28: recibe la orden cifrada con AES-256-GCM y calcula el total en servidor."""
    orden, nueva = service.crear_orden(db, user["sub"], str(body.handshake_id), body.iv, body.ciphertext)
    return JSONResponse(orden, status_code=status.HTTP_201_CREATED if nueva else status.HTTP_200_OK)


@router.post("/api/pagos/intentos")
def crear_intento(body: IntentoIn, user: dict = Depends(comprador), db: Session = Depends(get_db)):
    """RF-29/RF-30: PaymentIntent real (Stripe) o simulado."""
    return service.crear_intento(db, user["sub"], str(body.orden_id))


@router.post("/api/pagos/simulado/confirmar")
def confirmar_simulado(body: ConfirmarSimuladoIn, user: dict = Depends(comprador), db: Session = Depends(get_db)):
    """Simula a Stripe: construye el evento, lo firma y lo entrega al mismo manejador del webhook."""
    return service.confirmar_simulado(db, user["sub"], str(body.orden_id), body.numero_tarjeta)


@router.post("/api/pagos/webhook")
async def webhook(request: Request):
    """RF-31/RF-32/RF-33: webhook público. Se lee el cuerpo CRUDO porque la firma es sobre esos bytes;
    re-serializar el JSON cambiaría espacios u orden y la firma ya no coincidiría."""
    longitud = request.headers.get("content-length")
    if longitud and longitud.isdigit() and int(longitud) > config.WEBHOOK_MAX_BYTES:
        raise HTTPException(413, "Cuerpo del webhook demasiado grande")
    body = await request.body()
    return await run_in_threadpool(service.procesar_webhook, body, request.headers.get("stripe-signature"))


@router.get("/api/pagos/orden/{orden_id}")
def ver_orden(orden_id: str, db: Session = Depends(get_db),
              creds: HTTPAuthorizationCredentials | None = Depends(_bearer),
              x_internal_key: str | None = Header(default=None)):
    """Consulta de la orden por su dueño (Bearer) o por otro servicio (X-Internal-Key)."""
    if is_internal(x_internal_key):
        orden = db.get(OrdenPago, orden_id)
        if orden is None:
            raise HTTPException(404, "Orden no encontrada")
    else:
        if creds is None or creds.scheme.lower() != "bearer":
            raise HTTPException(401, "Falta token Bearer")
        claims = decode_access_token(creds.credentials)
        orden = service.orden_del_usuario(db, orden_id, str(claims.get("sub")))
    return service.orden_publica(orden, service.boletos_de(db, orden.id))
