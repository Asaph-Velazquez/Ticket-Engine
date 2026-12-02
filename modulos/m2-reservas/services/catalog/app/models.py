"""Modelo de datos de M2 (CONTRATOS §4): evento, zona, asiento.

Las restricciones viven también en la base de datos (CHECK, UNIQUE, llaves foráneas compuestas y un trigger),
no solo en Python: si mañana otro proceso o un script toca la tabla, las reglas de negocio críticas siguen
cumpliéndose ("defensa en profundidad").
"""
from __future__ import annotations

import uuid
from datetime import date, datetime, time

from sqlalchemy import (CheckConstraint, Date, DateTime, ForeignKey, ForeignKeyConstraint, Index, Integer, String,
                        Text, Time, UniqueConstraint, Uuid, func, text)
from sqlalchemy.orm import Mapped, mapped_column

from boletos_common.db import Base

# Estados del evento (RF-41)
BORRADOR, PUBLICADO, CANCELADO = "BORRADOR", "PUBLICADO", "CANCELADO"
# Estados del asiento (RF-44, RF-48)
DISPONIBLE, BLOQUEADO, VENDIDO = "DISPONIBLE", "BLOQUEADO", "VENDIDO"


def _uuid() -> str:
    return str(uuid.uuid4())


class Evento(Base):
    __tablename__ = "evento"
    __table_args__ = (
        CheckConstraint("estado IN ('BORRADOR','PUBLICADO','CANCELADO')", name="ck_evento_estado"),
        CheckConstraint("hora_fin > hora_inicio", name="ck_evento_horas"),
    )

    id: Mapped[str] = mapped_column(Uuid(as_uuid=False), primary_key=True, default=_uuid)
    nombre: Mapped[str] = mapped_column(String(120))
    descripcion: Mapped[str] = mapped_column(Text, default="")
    fecha: Mapped[date] = mapped_column(Date)
    hora_inicio: Mapped[time] = mapped_column(Time)
    hora_fin: Mapped[time] = mapped_column(Time)
    estado: Mapped[str] = mapped_column(String(12), default=BORRADOR)
    imagen_url: Mapped[str | None] = mapped_column(String(500), nullable=True)
    creado_en: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())


class Zona(Base):
    __tablename__ = "zona"
    __table_args__ = (
        UniqueConstraint("evento_id", "nombre", name="uq_zona_evento_nombre"),
        # Necesario para la llave foránea compuesta de `asiento` (ver abajo).
        UniqueConstraint("id", "evento_id", name="uq_zona_id_evento"),
        CheckConstraint("precio_centavos > 0", name="ck_zona_precio"),
        CheckConstraint("color ~ '^#[0-9A-F]{6}$'", name="ck_zona_color"),
    )

    id: Mapped[str] = mapped_column(Uuid(as_uuid=False), primary_key=True, default=_uuid)
    evento_id: Mapped[str] = mapped_column(Uuid(as_uuid=False), ForeignKey("evento.id"), index=True)
    nombre: Mapped[str] = mapped_column(String(60))
    # Montos SIEMPRE en centavos enteros (contrato §0): sin errores de redondeo de punto flotante.
    precio_centavos: Mapped[int] = mapped_column(Integer)
    color: Mapped[str] = mapped_column(String(7))


class Asiento(Base):
    __tablename__ = "asiento"
    __table_args__ = (
        # Un asiento físico (fila + número) existe una sola vez por evento.
        UniqueConstraint("evento_id", "fila", "numero", name="uq_asiento_evento_fila_numero"),
        # La zona del asiento debe pertenecer al MISMO evento: impide que un asiento "tome prestado" el precio
        # de una zona de otro evento.
        ForeignKeyConstraint(["zona_id", "evento_id"], ["zona.id", "zona.evento_id"], name="fk_asiento_zona_evento"),
        CheckConstraint("estado IN ('DISPONIBLE','BLOQUEADO','VENDIDO')", name="ck_asiento_estado"),
        CheckConstraint("estado <> 'VENDIDO' OR ticket_id IS NOT NULL", name="ck_asiento_vendido_ticket"),
        CheckConstraint("estado <> 'BLOQUEADO' OR (bloqueado_por IS NOT NULL AND lock_jti IS NOT NULL)",
                        name="ck_asiento_bloqueado_dueno"),
        CheckConstraint("numero > 0", name="ck_asiento_numero"),
        CheckConstraint("version >= 0", name="ck_asiento_version"),
        Index("ix_asiento_evento_estado", "evento_id", "estado"),
        # Índice parcial: el barrido (RF-48) solo recorre los asientos BLOQUEADO, que son pocos.
        Index("ix_asiento_bloqueados", "evento_id", postgresql_where=text("estado = 'BLOQUEADO'")),
    )

    id: Mapped[str] = mapped_column(Uuid(as_uuid=False), primary_key=True, default=_uuid)
    evento_id: Mapped[str] = mapped_column(Uuid(as_uuid=False), ForeignKey("evento.id"))
    zona_id: Mapped[str] = mapped_column(Uuid(as_uuid=False))
    fila: Mapped[str] = mapped_column(String(2))
    numero: Mapped[int] = mapped_column(Integer)
    estado: Mapped[str] = mapped_column(String(10), default=DISPONIBLE)
    # Control de concurrencia optimista: sube en CADA cambio de estado. Sirve para (1) que los clientes del
    # WebSocket descarten mensajes viejos o repetidos y (2) que el barrido solo modifique la fila si nadie la
    # cambió entre que la leyó y la actualizó (UPDATE ... WHERE version = :leida).
    version: Mapped[int] = mapped_column(Integer, default=0)
    # Dueño del bloqueo (claim `sub` del JWT). Nunca se expone en respuestas públicas.
    bloqueado_por: Mapped[str | None] = mapped_column(String(64), nullable=True)
    # jti del lock_token vigente (o del que se usó para comprar). Columna adicional al contrato: liga la fila con
    # UNA instancia concreta de bloqueo, no solo con un usuario.
    lock_jti: Mapped[str | None] = mapped_column(Uuid(as_uuid=False), nullable=True)
    ticket_id: Mapped[str | None] = mapped_column(Uuid(as_uuid=False), nullable=True, unique=True)


# RF-48: "VENDIDO es definitivo" garantizado por la propia base de datos. Aunque un bug en el código intentara
# regresar un asiento vendido a DISPONIBLE, cambiar su ticket o borrarlo, PostgreSQL lo rechaza.
# (Sin '%' ni ':' en el cuerpo para poder ejecutarlo tal cual con el driver.)
SQL_TRIGGER_VENDIDO = [
    """
    CREATE OR REPLACE FUNCTION asiento_vendido_inmutable() RETURNS trigger AS $$
    BEGIN
      IF TG_OP = 'DELETE' THEN
        IF OLD.estado = 'VENDIDO' THEN
          RAISE EXCEPTION USING MESSAGE = 'Un asiento VENDIDO no puede borrarse', ERRCODE = 'check_violation';
        END IF;
        RETURN OLD;
      END IF;
      IF OLD.estado = 'VENDIDO' AND (NEW.estado IS DISTINCT FROM OLD.estado
                                     OR NEW.ticket_id IS DISTINCT FROM OLD.ticket_id) THEN
        RAISE EXCEPTION USING MESSAGE = 'Un asiento VENDIDO es definitivo', ERRCODE = 'check_violation';
      END IF;
      RETURN NEW;
    END
    $$ LANGUAGE plpgsql
    """,
    """
    CREATE OR REPLACE TRIGGER trg_asiento_vendido_inmutable
      BEFORE UPDATE OR DELETE ON asiento
      FOR EACH ROW EXECUTE FUNCTION asiento_vendido_inmutable()
    """,
]
