"""Esquemas de entrada/salida de M6 (contrato §8)."""
from typing import Literal

from pydantic import BaseModel, Field

ID_PATTERN = r"^[A-Za-z0-9-]{1,64}$"

Veredicto = Literal["Válido", "Replay", "Falso", "Ya ingresó"]


class ValidarIn(BaseModel):
    qr: str = Field(min_length=1, max_length=8192)
    evento_id: str = Field(pattern=ID_PATTERN)


class BoletoOut(BaseModel):
    ticket_id: str | None = None
    evento: str | None = None
    zona: str | None = None
    fila: str | None = None
    numero: int | str | None = None


class ValidacionOut(BaseModel):
    veredicto: Veredicto
    motivo: str
    boleto: BoletoOut | None = None


class DispositivoOut(BaseModel):
    device_id: str
    valido: bool
    serial: str


class VerificacionOut(BaseModel):
    integra: bool
    entradas: int
    primer_error: int | None = None
    ultimo_hash: str


class AforoOut(BaseModel):
    evento_id: str
    nombre: str | None
    capacidad: int
    vendidos: int
    ingresados: int
    porcentaje: float
