"""Tablas de M3: handshake, orden_pago, transaccion_pago, evento_webhook y emision_boleto."""
from datetime import datetime

from boletos_common.db import Base
from sqlalchemy import (JSON, Boolean, CheckConstraint, DateTime, ForeignKey, Index, Integer, LargeBinary,
                        String, Text, UniqueConstraint, text)
from sqlalchemy.orm import Mapped, mapped_column

PENDIENTE = "PENDIENTE"
PAGADA = "PAGADA"
RECHAZADA = "RECHAZADA"


class Handshake(Base):
    """RF-26: sesión ECDH efímera. Solo se guarda la llave derivada K, cifrada con PAYMENTS_KEK.

    La llave privada efímera del servidor nunca se persiste: se descarta en cuanto se deriva K, lo que da
    secreto hacia adelante (si mañana se filtra la BD, no se pueden recalcular llaves de sesiones pasadas
    porque K se borra al usarse).
    """

    __tablename__ = "handshake"

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    usuario_id: Mapped[str] = mapped_column(String(64), index=True)
    # nonce||ct||tag de AES-256-GCM(PAYMENTS_KEK, K, AAD="handshake|id|usuario"). NULL una vez usado.
    clave_cifrada: Mapped[bytes | None] = mapped_column(LargeBinary, nullable=True)
    creado_en: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    expira_en: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
    usado_en: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class OrdenPago(Base):
    """RF-27/RF-28: orden creada a partir del texto claro descifrado y validada contra M2."""

    __tablename__ = "orden_pago"
    __table_args__ = (
        CheckConstraint("estado IN ('PENDIENTE','PAGADA','RECHAZADA')", name="ck_orden_estado"),
        CheckConstraint("total_centavos >= 0", name="ck_orden_total"),
        CheckConstraint("cantidad BETWEEN 1 AND 6", name="ck_orden_cantidad"),
        # Un mismo lock_token solo puede respaldar UNA orden viva: evita cobrar dos veces los mismos asientos.
        Index("ux_orden_lock_activa", "lock_hash", unique=True,
              postgresql_where=text("estado IN ('PENDIENTE','PAGADA')")),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    usuario_id: Mapped[str] = mapped_column(String(64), index=True)
    handshake_id: Mapped[str] = mapped_column(String(36), unique=True)
    email: Mapped[str] = mapped_column(String(320))
    tipo_boleto: Mapped[str] = mapped_column(String(40))
    cantidad: Mapped[int] = mapped_column(Integer)
    evento_id: Mapped[str] = mapped_column(String(64), index=True)
    asiento_ids: Mapped[list] = mapped_column(JSON)
    evento: Mapped[dict] = mapped_column(JSON)          # copia de lo que respondió M2 (para mostrar la orden)
    asientos: Mapped[list] = mapped_column(JSON)        # [{id, zona, fila, numero, precio_centavos}]
    total_centavos: Mapped[int] = mapped_column(Integer)  # RF-28: SIEMPRE calculado en servidor
    moneda: Mapped[str] = mapped_column(String(3))
    estado: Mapped[str] = mapped_column(String(12), default=PENDIENTE, index=True)
    lock_token: Mapped[str] = mapped_column(Text)
    lock_hash: Mapped[str] = mapped_column(String(64))  # sha256(lock_token) para el índice único
    lock_exp: Mapped[int] = mapped_column(Integer)
    creado_en: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    actualizado_en: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    pagado_en: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)
    # RF-33: liberación en M2 tras un rechazo; si M2 no responde se reintenta en segundo plano.
    asientos_liberados: Mapped[bool] = mapped_column(Boolean, default=False)
    liberacion_intentos: Mapped[int] = mapped_column(Integer, default=0)
    liberacion_proximo: Mapped[datetime | None] = mapped_column(DateTime(timezone=True), nullable=True)


class TransaccionPago(Base):
    """RF-29/RF-30: un PaymentIntent (real o simulado) por orden."""

    __tablename__ = "transaccion_pago"
    __table_args__ = (
        CheckConstraint("estado IN ('CREADO','EXITOSO','FALLIDO')", name="ck_tx_estado"),
        CheckConstraint("modo IN ('stripe','simulado')", name="ck_tx_modo"),
    )

    id: Mapped[str] = mapped_column(String(36), primary_key=True)
    # UNIQUE: pedir el intento dos veces devuelve el mismo, nunca dos cobros para una orden.
    orden_id: Mapped[str] = mapped_column(ForeignKey("orden_pago.id"), unique=True)
    payment_intent_id: Mapped[str] = mapped_column(String(255), unique=True)
    modo: Mapped[str] = mapped_column(String(10))
    monto_centavos: Mapped[int] = mapped_column(Integer)
    moneda: Mapped[str] = mapped_column(String(3))
    estado: Mapped[str] = mapped_column(String(10), default="CREADO")
    # El client_secret permite confirmar el pago desde el navegador: se guarda cifrado con PAYMENTS_KEK.
    client_secret_cifrado: Mapped[bytes] = mapped_column(LargeBinary)
    creado_en: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    actualizado_en: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class EventoWebhook(Base):
    """RF-32: la PK es el id del evento de Stripe → un evento repetido choca y no se reprocesa."""

    __tablename__ = "evento_webhook"

    id: Mapped[str] = mapped_column(String(255), primary_key=True)
    tipo: Mapped[str] = mapped_column(String(100))
    payment_intent_id: Mapped[str | None] = mapped_column(String(255), nullable=True)
    orden_id: Mapped[str | None] = mapped_column(String(36), nullable=True, index=True)
    resultado: Mapped[str] = mapped_column(String(60))
    payload_sha256: Mapped[str] = mapped_column(String(64))
    recibido_en: Mapped[datetime] = mapped_column(DateTime(timezone=True))


class EmisionBoleto(Base):
    """RF-33: registro por asiento de la llamada a M4. Si M4 falla, la orden PAGADA no se pierde:
    queda aquí PENDIENTE y el reconciliador (o un reintento manual) la vuelve a intentar."""

    __tablename__ = "emision_boleto"
    __table_args__ = (
        UniqueConstraint("orden_id", "asiento_id", name="uq_emision_orden_asiento"),
        CheckConstraint("estado IN ('PENDIENTE','EMITIDO','ERROR')", name="ck_emision_estado"),
    )

    id: Mapped[int] = mapped_column(Integer, primary_key=True, autoincrement=True)
    orden_id: Mapped[str] = mapped_column(ForeignKey("orden_pago.id"), index=True)
    asiento_id: Mapped[str] = mapped_column(String(64))
    estado: Mapped[str] = mapped_column(String(10), default=PENDIENTE, index=True)
    ticket_id: Mapped[str | None] = mapped_column(String(36), nullable=True)
    intentos: Mapped[int] = mapped_column(Integer, default=0)
    ultimo_error: Mapped[str | None] = mapped_column(Text, nullable=True)
    proximo_intento: Mapped[datetime] = mapped_column(DateTime(timezone=True))
    actualizado_en: Mapped[datetime] = mapped_column(DateTime(timezone=True))
