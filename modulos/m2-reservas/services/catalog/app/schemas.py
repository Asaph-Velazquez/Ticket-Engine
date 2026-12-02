"""Esquemas de entrada (Pydantic v2). Validación estricta: `extra="forbid"` rechaza campos desconocidos (evita
"mass assignment", p. ej. que alguien mande `estado:"PUBLICADO"` al crear) y los enteros de dinero son estrictos
(no se aceptan "100" ni 100.5 ni true)."""
from __future__ import annotations

import re
import uuid
from datetime import date, datetime, time
from urllib.parse import urlparse

from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from .config import MAX_ASIENTOS_POR_BLOQUEO

_FECHA = r"^\d{4}-\d{2}-\d{2}$"
_HORA = r"^([01]\d|2[0-3]):[0-5]\d$"
_FILA = re.compile(r"^[A-Z]{1,2}$")
MAX_ASIENTOS_POR_EVENTO = 5000


class _Estricto(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)


def _a_fecha(v: str) -> date:
    try:
        return date.fromisoformat(v)
    except ValueError as exc:
        raise ValueError("Fecha inválida (formato YYYY-MM-DD)") from exc


def _a_hora(v: str) -> time:
    return datetime.strptime(v, "%H:%M").time()


def _validar_url_imagen(v: str | None) -> str | None:
    """Solo http(s): una URL `javascript:` o `data:` en <img src> o en un enlace del frontend sería un XSS."""
    if v in (None, ""):
        return None
    u = urlparse(v)
    if u.scheme not in ("http", "https") or not u.netloc:
        raise ValueError("imagen_url debe ser una URL http(s)")
    return v


class ZonaIn(_Estricto):
    nombre: str = Field(min_length=1, max_length=60)
    precio_centavos: int = Field(strict=True, ge=1, le=10_000_000)
    color: str = Field(pattern=r"^#[0-9A-Fa-f]{6}$")
    filas: list[str] = Field(min_length=1, max_length=40)
    asientos_por_fila: int = Field(strict=True, ge=1, le=100)

    @field_validator("color")
    @classmethod
    def _color_mayus(cls, v: str) -> str:
        return v.upper()

    @field_validator("filas")
    @classmethod
    def _filas(cls, v: list[str]) -> list[str]:
        v = [f.strip() for f in v]
        if not all(_FILA.fullmatch(f) for f in v):
            raise ValueError("Cada fila debe ser 1 o 2 letras mayúsculas (A, B, ..., AA)")
        if len(set(v)) != len(v):
            raise ValueError("Filas repetidas en la zona")
        return v


class EventoIn(_Estricto):
    """RF-41: alta de evento. Siempre nace en BORRADOR (el estado no se acepta del cliente)."""

    nombre: str = Field(min_length=3, max_length=120)
    descripcion: str = Field(default="", max_length=2000)
    fecha: str = Field(pattern=_FECHA)
    hora_inicio: str = Field(pattern=_HORA)
    hora_fin: str = Field(pattern=_HORA)
    imagen_url: str | None = Field(default=None, max_length=500)
    zonas: list[ZonaIn] = Field(min_length=1, max_length=20)

    @field_validator("imagen_url")
    @classmethod
    def _url(cls, v: str | None) -> str | None:
        return _validar_url_imagen(v)

    @field_validator("fecha")
    @classmethod
    def _fecha_valida(cls, v: str) -> str:
        _a_fecha(v)
        return v

    @model_validator(mode="after")
    def _coherencia(self) -> "EventoIn":
        if _a_hora(self.hora_fin) <= _a_hora(self.hora_inicio):
            raise ValueError("hora_fin debe ser posterior a hora_inicio")
        nombres = [z.nombre.casefold() for z in self.zonas]
        if len(set(nombres)) != len(nombres):
            raise ValueError("Nombres de zona repetidos")
        filas = [f for z in self.zonas for f in z.filas]
        if len(set(filas)) != len(filas):
            # Cada fila pertenece a una sola zona: "A-7" identifica un asiento físico sin ambigüedad.
            raise ValueError("Una misma fila no puede estar en dos zonas")
        total = sum(len(z.filas) * z.asientos_por_fila for z in self.zonas)
        if total > MAX_ASIENTOS_POR_EVENTO:
            raise ValueError(f"Máximo {MAX_ASIENTOS_POR_EVENTO} asientos por evento")
        return self

    def fecha_d(self) -> date:
        return _a_fecha(self.fecha)

    def inicio_t(self) -> time:
        return _a_hora(self.hora_inicio)

    def fin_t(self) -> time:
        return _a_hora(self.hora_fin)


class EventoUpdate(_Estricto):
    """PUT /api/eventos/{id}: solo campos generales. Zonas, precios y asientos NO se editan (cambiarlos con
    bloqueos o ventas vivas alteraría lo que el comprador vio y lo que se cobró)."""

    nombre: str | None = Field(default=None, min_length=3, max_length=120)
    descripcion: str | None = Field(default=None, max_length=2000)
    fecha: str | None = Field(default=None, pattern=_FECHA)
    hora_inicio: str | None = Field(default=None, pattern=_HORA)
    hora_fin: str | None = Field(default=None, pattern=_HORA)
    imagen_url: str | None = Field(default=None, max_length=500)

    @field_validator("imagen_url")
    @classmethod
    def _url(cls, v: str | None) -> str | None:
        return _validar_url_imagen(v)

    @field_validator("fecha")
    @classmethod
    def _fecha_valida(cls, v: str | None) -> str | None:
        if v is not None:
            _a_fecha(v)
        return v

    @model_validator(mode="after")
    def _algo(self) -> "EventoUpdate":
        if not self.model_fields_set:
            raise ValueError("No se indicó ningún campo a modificar")
        return self


def _ids_unicos(v: list[uuid.UUID]) -> list[uuid.UUID]:
    if len(set(v)) != len(v):
        raise ValueError("asiento_ids repetidos")
    return v


class BloqueoIn(_Estricto):
    """RF-44: de 1 a 6 asientos de un mismo evento."""

    evento_id: uuid.UUID
    asiento_ids: list[uuid.UUID] = Field(min_length=1, max_length=MAX_ASIENTOS_POR_BLOQUEO)

    @field_validator("asiento_ids")
    @classmethod
    def _unicos(cls, v: list[uuid.UUID]) -> list[uuid.UUID]:
        return _ids_unicos(v)


class LockTokenIn(_Estricto):
    lock_token: str = Field(min_length=1, max_length=4096)


class LiberarInternoIn(_Estricto):
    """RF-48: liberación por pago fallido (M3). `lock_token`/`usuario_id` son OPCIONALES y adicionales al
    contrato: si llegan, solo se suelta el bloqueo de esa compra y nunca el de otra persona."""

    evento_id: uuid.UUID
    asiento_ids: list[uuid.UUID] = Field(min_length=1, max_length=100)
    motivo: str = Field(min_length=1, max_length=200)
    lock_token: str | None = Field(default=None, max_length=4096)
    usuario_id: str | None = Field(default=None, min_length=1, max_length=64)

    @field_validator("asiento_ids")
    @classmethod
    def _unicos(cls, v: list[uuid.UUID]) -> list[uuid.UUID]:
        return _ids_unicos(v)


class VendidoIn(_Estricto):
    """RF-48: VENDIDO definitivo (M4). `lock_token` opcional: liga la venta al bloqueo exacto que se pagó."""

    evento_id: uuid.UUID
    asiento_id: uuid.UUID
    ticket_id: uuid.UUID
    lock_token: str | None = Field(default=None, max_length=4096)
