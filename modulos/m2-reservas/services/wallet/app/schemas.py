"""Esquemas de entrada/salida de M5 (contrato §7)."""
from typing import Literal

from pydantic import BaseModel, Field

Estado = Literal["ACTIVO", "USADO", "CANCELADO"]

# IDs uuid4 (o equivalentes): solo caracteres seguros para rutas y logs.
ID_PATTERN = r"^[A-Za-z0-9-]{1,64}$"
# JWS compacto: tres segmentos base64url separados por punto.
JWS_PATTERN = r"^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$"


class Resumen(BaseModel):
    """Datos de despliegue del boleto (no se usan para decisiones de seguridad)."""

    evento: str = Field(max_length=200)
    fecha: str = Field(max_length=32)
    inicio: str = Field(max_length=16)
    zona: str = Field(max_length=100)
    fila: str = Field(max_length=16)
    numero: int = Field(ge=0, le=1_000_000)


class BoletoEntrante(BaseModel):
    """`POST /internal/wallet/boletos` (RF-19)."""

    usuario_id: str = Field(pattern=ID_PATTERN)
    ticket_id: str = Field(pattern=ID_PATTERN)
    jws: str = Field(max_length=8192, pattern=JWS_PATTERN)
    estado: Estado = "ACTIVO"
    resumen: Resumen


class CambioEstado(BaseModel):
    estado: Estado


class RecepcionOut(BaseModel):
    ticket_id: str
    estado: Estado
    creado: bool


class BoletoOut(BaseModel):
    """Elemento de `GET /api/wallet/boletos` (RF-20)."""

    ticket_id: str
    jws: str
    estado: Estado
    resumen: dict
    recibido_en: str


class SesionQROut(BaseModel):
    """`POST /api/wallet/sesion-qr` (contrato §7)."""

    session_id: str
    exp: int
    identity_hash: str
    sk_session: str
