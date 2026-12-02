"""Modelo de datos de M5 (SQLAlchemy 2.0)."""
from datetime import datetime

from sqlalchemy import CheckConstraint, DateTime, String, Text, func
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from boletos_common.db import Base

ESTADOS = ("ACTIVO", "USADO", "CANCELADO")


class BoletoWallet(Base):
    """Boleto entregado por M4 a la wallet de un usuario (RF-19, RF-20).

    `ticket_id` es la llave primaria: es lo que hace idempotente la recepción, porque M4 reintenta
    la entrega en segundo plano y un reintento nunca debe duplicar el boleto.
    """

    __tablename__ = "boleto_wallet"
    __table_args__ = (
        CheckConstraint("estado IN ('ACTIVO','USADO','CANCELADO')", name="ck_boleto_wallet_estado"),
    )

    ticket_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    usuario_id: Mapped[str] = mapped_column(String(64), index=True)
    # El JWS se guarda tal cual lo firmó M4: la wallet no puede (ni debe) modificarlo, solo custodiarlo.
    jws: Mapped[str] = mapped_column(Text)
    estado: Mapped[str] = mapped_column(String(16))
    resumen: Mapped[dict] = mapped_column(JSONB)
    recibido_en: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    actualizado_en: Mapped[datetime] = mapped_column(
        DateTime(timezone=True), server_default=func.now(), onupdate=func.now()
    )
