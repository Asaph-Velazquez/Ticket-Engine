"""Esquemas Pydantic de entrada de M4."""
from typing import Literal

from pydantic import BaseModel, ConfigDict, Field

# Ids uuid4 como string (contrato §0); el patrón impide caracteres raros en rutas y consultas.
_ID = r"^[A-Za-z0-9-]{1,64}$"


class EmisionIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    orden_id: str = Field(pattern=_ID)
    asiento_id: str = Field(pattern=_ID)


class VerificarIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    jws: str = Field(min_length=1, max_length=16_384)


class EstadoIn(BaseModel):
    model_config = ConfigDict(extra="forbid")
    estado: Literal["USADO", "CANCELADO"]
