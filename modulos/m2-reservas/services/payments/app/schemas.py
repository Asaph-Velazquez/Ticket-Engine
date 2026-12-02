"""Esquemas Pydantic de entrada de M3."""
from uuid import UUID

from pydantic import BaseModel, ConfigDict, EmailStr, Field


class HandshakeIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    # 65 bytes en base64url sin padding = 87 caracteres.
    client_public_key: str = Field(min_length=80, max_length=100)


class OrdenIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    handshake_id: UUID
    iv: str = Field(min_length=1, max_length=32)
    ciphertext: str = Field(min_length=22, max_length=12_000)


class OrdenClaro(BaseModel):
    """Texto claro de la orden (RF-27).

    `extra="ignore"` a propósito: si el cliente agrega un "total" o "precio" se descarta, porque el total
    se calcula SIEMPRE con los precios de M2 (RF-28). `tipo_boleto` es informativo y no cambia el precio.
    """

    model_config = ConfigDict(extra="ignore")
    lock_token: str = Field(min_length=10, max_length=4096)
    email: EmailStr
    tipo_boleto: str = Field(min_length=1, max_length=40)
    cantidad: int = Field(ge=1, le=6, strict=True)


class IntentoIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    orden_id: UUID


class ConfirmarSimuladoIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    orden_id: UUID
    numero_tarjeta: str = Field(min_length=1, max_length=30)
