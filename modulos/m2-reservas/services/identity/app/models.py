"""Modelos de M1 (SQLAlchemy 2.0). Ningún secreto se guarda en claro:

- contraseñas → Argon2id (RF-07)
- refresh tokens → SHA-256 (RF-03)
- códigos de enrolamiento → HMAC-SHA256 (RF-16)
- llaves privadas (CA y JWT) → AES-256-GCM con PKI_KEK (RF-11)
"""
import uuid
from datetime import datetime, timezone

from sqlalchemy import (JSON, BigInteger, Boolean, CheckConstraint, DateTime, ForeignKey, Integer, LargeBinary,
                        String, Text)
from sqlalchemy.orm import Mapped, mapped_column

from boletos_common.db import Base


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def nuevo_id() -> str:
    return str(uuid.uuid4())


class Usuario(Base):
    """Cuenta de usuario (RF-01, RF-05)."""

    __tablename__ = "usuario"
    __table_args__ = (CheckConstraint("role IN ('buyer','staff','admin','organizer')", name="ck_usuario_role"),)

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=nuevo_id)
    # Se guarda normalizado en minúsculas; el UNIQUE evita duplicados incluso con registros simultáneos.
    email: Mapped[str] = mapped_column(String(320), unique=True, index=True)
    nombre: Mapped[str] = mapped_column(String(100))
    password_hash: Mapped[str] = mapped_column(String(255))
    role: Mapped[str] = mapped_column(String(16), default="buyer")
    activo: Mapped[bool] = mapped_column(Boolean, default=True)
    # RF-18: contador de intentos fallidos y fin del bloqueo temporal.
    intentos_fallidos: Mapped[int] = mapped_column(Integer, default=0)
    bloqueado_hasta: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    ultimo_login: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    creado_en: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    actualizado_en: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow, onupdate=utcnow)


class FamiliaRefresh(Base):
    """Una sesión (un login). Todos los refresh tokens rotados de esa sesión comparten familia (RF-03)."""

    __tablename__ = "familia_refresh"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=nuevo_id)
    usuario_id: Mapped[str] = mapped_column(ForeignKey("usuario.id", ondelete="CASCADE"), index=True)
    creada_en: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    revocada_en: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    motivo_revocacion: Mapped[str | None] = mapped_column(String(32), nullable=True)


class RefreshToken(Base):
    """Refresh token opaco. Solo se guarda su SHA-256: si se filtra la BD no se pueden usar (RF-03)."""

    __tablename__ = "refresh_token"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=nuevo_id)
    familia_id: Mapped[str] = mapped_column(ForeignKey("familia_refresh.id", ondelete="CASCADE"), index=True)
    token_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    padre_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    creado_en: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    expira_en: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    # Marca de un solo uso: si llega un token con `usado_en` ya puesto, es un reúso → se revoca la familia.
    usado_en: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class LlaveJWT(Base):
    """Llave ECDSA P-256 que firma los access tokens (RF-02, RF-08)."""

    __tablename__ = "llave_jwt"

    kid: Mapped[str] = mapped_column(String(64), primary_key=True)  # huella RFC 7638
    llave_privada_cifrada: Mapped[bytes] = mapped_column(LargeBinary)  # AES-256-GCM(PKI_KEK)
    jwk_publica: Mapped[dict] = mapped_column(JSON)
    activa: Mapped[bool] = mapped_column(Boolean, default=True)
    creada_en: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    retirada_en: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class AutoridadCertificadora(Base):
    """CA raíz o intermedia (RF-10, RF-11). La PK por nombre impide crear dos jerarquías."""

    __tablename__ = "autoridad_certificadora"
    __table_args__ = (CheckConstraint("nombre IN ('root','services','devices','signing')", name="ck_ca_nombre"),)

    nombre: Mapped[str] = mapped_column(String(16), primary_key=True)
    serial: Mapped[str] = mapped_column(String(64))
    certificado_pem: Mapped[str] = mapped_column(Text)
    llave_privada_cifrada: Mapped[bytes] = mapped_column(LargeBinary)
    # RF-14: CRL vigente firmada por esta CA, su número (monótono) y su próxima actualización.
    crl_pem: Mapped[str | None] = mapped_column(Text, nullable=True)
    crl_numero: Mapped[int] = mapped_column(Integer, default=0)
    crl_siguiente: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    creada_en: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class Certificado(Base):
    """Todo certificado emitido (CA o entidad final), para estado y CRL (RF-13, RF-14, RF-15)."""

    __tablename__ = "certificado"
    __table_args__ = (CheckConstraint("estado IN ('valid','revoked')", name="ck_certificado_estado"),)

    serial: Mapped[str] = mapped_column(String(64), primary_key=True)  # hexadecimal en minúsculas
    emisor: Mapped[str] = mapped_column(String(16), index=True)  # root|services|devices|signing
    perfil: Mapped[str] = mapped_column(String(16))  # root|intermediate|service|device|signing
    sujeto: Mapped[str] = mapped_column(String(255))
    certificado_pem: Mapped[str] = mapped_column(Text)
    no_antes: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    no_despues: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    estado: Mapped[str] = mapped_column(String(8), default="valid")
    revocado_en: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    motivo_codigo: Mapped[str | None] = mapped_column(String(32), nullable=True)
    motivo_texto: Mapped[str | None] = mapped_column(String(200), nullable=True)
    creado_en: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class Dispositivo(Base):
    """Escáner de acceso (RF-16, RF-17). `activo` solo es verdadero entre el enrolamiento y la revocación."""

    __tablename__ = "dispositivo"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=nuevo_id)
    nombre: Mapped[str] = mapped_column(String(64))
    activo: Mapped[bool] = mapped_column(Boolean, default=False)
    serial: Mapped[str | None] = mapped_column(ForeignKey("certificado.serial"), nullable=True)
    creado_por: Mapped[str | None] = mapped_column(String(36), nullable=True)
    creado_en: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)
    enrolado_en: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    revocado_en: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class CodigoEnrolamiento(Base):
    """Código de un solo uso para enrolar un dispositivo (RF-16). Solo se guarda su HMAC."""

    __tablename__ = "codigo_enrolamiento"

    id: Mapped[str] = mapped_column(String(36), primary_key=True, default=nuevo_id)
    dispositivo_id: Mapped[str] = mapped_column(ForeignKey("dispositivo.id", ondelete="CASCADE"), index=True)
    codigo_hash: Mapped[str] = mapped_column(String(64), unique=True, index=True)
    expira_en: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    usado_en: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    creado_en: Mapped[datetime] = mapped_column(DateTime(timezone=True), default=utcnow)


class EventoSeguridad(Base):
    """Bitácora de seguridad encadenada por hash (RF-18).

    `entry_hash = SHA-256(prev_hash || canonical(entrada))` y `mac = HMAC-SHA256(K_bitácora, entry_hash)`.
    Un trigger de PostgreSQL impide UPDATE/DELETE/TRUNCATE (ver bootstrap.py). `prev_hash` es UNIQUE para que
    la cadena no pueda bifurcarse ni siquiera ante un error de concurrencia.
    """

    __tablename__ = "evento_seguridad"

    id: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=True)
    ts: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    tipo: Mapped[str] = mapped_column(String(32), index=True)
    entrada: Mapped[dict] = mapped_column(JSON)
    prev_hash: Mapped[str] = mapped_column(String(64), unique=True)
    entry_hash: Mapped[str] = mapped_column(String(64), unique=True)
    mac: Mapped[str] = mapped_column(String(64))
