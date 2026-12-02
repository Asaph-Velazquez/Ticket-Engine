"""Tablas de M4: llave_firma, boleto, verificacion_orden y outbox."""
from datetime import datetime

from boletos_common.db import Base
from sqlalchemy import JSON, Boolean, CheckConstraint, DateTime, Index, Integer, LargeBinary, String, Text, UniqueConstraint
from sqlalchemy.orm import Mapped, mapped_column


class LlaveFirma(Base):
    """Llave ECDSA P-256 del emisor. La privada se guarda cifrada con ISSUANCE_KEK (AES-256-GCM)."""

    __tablename__ = "llave_firma"

    kid: Mapped[str] = mapped_column(String(64), primary_key=True)   # huella RFC 7638
    llave_cifrada: Mapped[bytes] = mapped_column(LargeBinary)        # nonce||PKCS#8 cifrado||tag
    jwk_publica: Mapped[dict] = mapped_column(JSON)
    activa: Mapped[bool] = mapped_column(Boolean, default=True)
    certificado_pem: Mapped[str | None] = mapped_column(Text, nullable=True)
    cadena_pem: Mapped[str | None] = mapped_column(Text, nullable=True)
    serial: Mapped[str | None] = mapped_column(String(80), nullable=True)
    creado_en: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    certificado_en: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class Boleto(Base):
    """RF-53: boleto emitido con su payload canónico, hash, JWS y fechas."""

    __tablename__ = "boleto"
    __table_args__ = (
        # RF-55: un asiento de un evento solo puede tener UN boleto, aunque dos órdenes lo intenten a la vez.
        UniqueConstraint("evento_id", "asiento_id", name="uq_boleto_evento_asiento"),
        CheckConstraint("estado IN ('ACTIVO','USADO','CANCELADO')", name="ck_boleto_estado"),
        Index("ix_boleto_orden", "orden_id"),
    )

    ticket_id: Mapped[str] = mapped_column(String(36), primary_key=True)  # RF-51: uuid4
    orden_id: Mapped[str] = mapped_column(String(36))
    evento_id: Mapped[str] = mapped_column(String(64))
    asiento_id: Mapped[str] = mapped_column(String(64))
    usuario_id: Mapped[str] = mapped_column(String(64), index=True)
    identity_hash: Mapped[str] = mapped_column(String(64))
    payment_intent_id: Mapped[str] = mapped_column(String(255))
    payload_json: Mapped[str] = mapped_column(Text)          # JSON canónico exacto que se firmó
    payload_hash: Mapped[str] = mapped_column(String(64))    # RF-52: sha256 hex
    jws: Mapped[str] = mapped_column(Text)
    kid: Mapped[str] = mapped_column(String(64))
    estado: Mapped[str] = mapped_column(String(10), default="ACTIVO")
    emitido_en: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    valido_desde: Mapped[datetime] = mapped_column(DateTime(timezone=True))   # nbf
    expira_en: Mapped[datetime] = mapped_column(DateTime(timezone=True))      # exp
    actualizado_en: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class VerificacionOrden(Base):
    """Constancia de que el lock de la orden se verificó con M2 mientras seguía retenido.

    Al marcar VENDIDO el primer asiento, M2 puede soltar su llave en Redis y reportar `lock_held=false`
    para el resto del mismo lock; esta constancia evita rechazar los demás asientos de la MISMA orden.
    """

    __tablename__ = "verificacion_orden"

    orden_id: Mapped[str] = mapped_column(String(36), primary_key=True)
    usuario_id: Mapped[str] = mapped_column(String(64))
    evento_id: Mapped[str] = mapped_column(String(64))
    asiento_ids: Mapped[list] = mapped_column(JSON)
    verificado_en: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class Outbox(Base):
    """Patrón outbox: el aviso a M2/M5 se guarda en la MISMA transacción que el boleto.

    Si el servicio cae justo después del commit, el aviso no se pierde: el trabajador lo reintenta.
    """

    __tablename__ = "outbox"
    __table_args__ = (
        CheckConstraint("estado IN ('PENDIENTE','ENTREGADO','FALLIDO')", name="ck_outbox_estado"),
        Index("ix_outbox_pendientes", "estado", "proximo_intento"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    ticket_id: Mapped[str] = mapped_column(String(36), index=True)
    destino: Mapped[str] = mapped_column(String(40))     # catalogo.vendido | wallet.boleto | wallet.estado
    payload: Mapped[dict] = mapped_column(JSON)
    estado: Mapped[str] = mapped_column(String(10), default="PENDIENTE")
    intentos: Mapped[int] = mapped_column(Integer, default=0)
    proximo_intento: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    ultimo_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    creado_en: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    entregado_en: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
