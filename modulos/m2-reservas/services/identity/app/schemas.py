"""Esquemas de entrada/salida (CONTRATOS §3).

Las reglas de negocio (política de contraseña, correo, nombre, rol) se validan en el código de las rutas para
responder **400 con mensaje en español** (CONTRATOS §0). Aquí solo se acotan tamaños para que una petición
gigante no consuma CPU/RAM (p. ej. una "contraseña" de 10 MB pasada a Argon2).
"""
from datetime import datetime

from pydantic import BaseModel, ConfigDict, Field


class _Salida(BaseModel):
    """Permite devolver directamente filas ORM desde las rutas."""

    model_config = ConfigDict(from_attributes=True)


# ------------------------------------------------------------------------------------------------- usuarios
class RegistroIn(BaseModel):
    email: str = Field(max_length=320)
    password: str = Field(max_length=1024)
    nombre: str = Field(max_length=300)


class LoginIn(BaseModel):
    email: str = Field(max_length=320)
    password: str = Field(max_length=1024)


class RefreshIn(BaseModel):
    refresh_token: str = Field(max_length=256)


class UsuarioOut(_Salida):
    id: str
    email: str
    nombre: str
    role: str


class UsuarioDetalleOut(UsuarioOut):
    activo: bool


class UsuarioAdminOut(UsuarioDetalleOut):
    creado_en: datetime
    ultimo_login: datetime | None = None
    bloqueado_hasta: datetime | None = None


class TokenOut(_Salida):
    access_token: str
    token_type: str = "Bearer"
    expires_in: int
    refresh_token: str
    user: UsuarioOut


class CrearUsuarioIn(RegistroIn):
    role: str = Field(max_length=16)


class ActualizarUsuarioIn(BaseModel):
    nombre: str | None = Field(default=None, max_length=300)
    role: str | None = Field(default=None, max_length=16)
    activo: bool | None = None


class IdentityHashOut(_Salida):
    user_id: str
    identity_hash: str


# ------------------------------------------------------------------------------------------------------ PKI
class CsrIn(BaseModel):
    csr_pem: str = Field(max_length=16384)
    profile: str = Field(max_length=16)
    dns_names: list[str] | None = Field(default=None, max_length=50)
    name: str | None = Field(default=None, max_length=128)


class CertificadoEmitidoOut(_Salida):
    serial: str
    certificate_pem: str
    chain_pem: str


class RevocarIn(BaseModel):
    serial: str = Field(max_length=64)
    reason: str | None = Field(default="unspecified", max_length=200)


class EstadoCertificadoOut(_Salida):
    serial: str
    status: str
    certificate_pem: str
    perfil: str
    emisor: str
    revocado_en: datetime | None = None
    motivo: str | None = None


# ------------------------------------------------------------------------------------------------ dispositivos
class CodigoEnrolamientoIn(BaseModel):
    device_name: str = Field(max_length=200)


class CodigoEnrolamientoOut(_Salida):
    code: str
    device_id: str
    expires_at: datetime


class RevocarDispositivoIn(BaseModel):
    reason: str | None = Field(default=None, max_length=200)


class EnrolarIn(BaseModel):
    code: str = Field(max_length=64)
    csr_pem: str = Field(max_length=16384)


class EnroladoOut(_Salida):
    device_id: str
    device_name: str
    certificate_pem: str
    chain_pem: str
    serial: str


class DispositivoOut(_Salida):
    device_id: str
    name: str
    activo: bool
    serial: str | None = None
    enrolled_at: datetime | None = None
    revoked_at: datetime | None = None
