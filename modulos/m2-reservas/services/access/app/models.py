"""Modelo de datos de M6 (SQLAlchemy 2.0)."""
from datetime import datetime

from sqlalchemy import BigInteger, Boolean, DateTime, Integer, String, func
from sqlalchemy.dialects.postgresql import JSONB
from sqlalchemy.orm import Mapped, mapped_column

from boletos_common.db import Base


class Ingreso(Base):
    """Un renglón por boleto que entró (RF-37).

    La llave primaria sobre `ticket_id` es la garantía de "un solo ingreso": aunque dos escáneres
    validen el mismo boleto en el mismo milisegundo, PostgreSQL solo deja insertar uno.
    """

    __tablename__ = "ingreso"

    ticket_id: Mapped[str] = mapped_column(String(64), primary_key=True)
    evento_id: Mapped[str] = mapped_column(String(64), index=True)
    device_id: Mapped[str] = mapped_column(String(128))
    operador_id: Mapped[str] = mapped_column(String(64))
    ingresado_en: Mapped[datetime] = mapped_column(DateTime(timezone=True), server_default=func.now())
    # Bandejas de salida del aviso USADO (RF-38): si M4/M5 no responden, se reintenta después.
    notificado_emision: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    notificado_wallet: Mapped[bool] = mapped_column(Boolean, default=False, server_default="false")
    intentos_notificacion: Mapped[int] = mapped_column(Integer, default=0, server_default="0")


class BitacoraAcceso(Base):
    """Bitácora encadenada por hash de TODOS los intentos de acceso (RF-39).

    `entrada` es el JSON que se encadena: `entry_hash = sha256(prev_hash + canonical(entrada))`,
    `mac = HMAC(LEDGER_KEY, entry_hash)`. `seq` va también dentro de `entrada`, así que el orden
    queda cubierto por el hash. `prev_hash` es UNIQUE: aunque fallara la serialización, la base
    de datos impediría que dos entradas cuelguen del mismo eslabón (bifurcar la cadena).
    Un trigger (ver bitacora.py) bloquea UPDATE, DELETE y TRUNCATE.
    """

    __tablename__ = "bitacora_acceso"

    seq: Mapped[int] = mapped_column(BigInteger, primary_key=True, autoincrement=False)
    entrada: Mapped[dict] = mapped_column(JSONB)
    prev_hash: Mapped[str] = mapped_column(String(64), unique=True)
    entry_hash: Mapped[str] = mapped_column(String(64), unique=True)
    mac: Mapped[str] = mapped_column(String(64))


class FirmaDispositivoUsada(Base):
    """Huellas de firmas de escáner ya vistas (anti-replay de peticiones firmadas, RF-34).

    La marca de tiempo deja una ventana de ±60 s; dentro de ella, una petición capturada podría
    reenviarse idéntica. Guardar la huella de cada firma aceptada cierra esa ventana.
    """

    __tablename__ = "firma_dispositivo_usada"

    huella: Mapped[str] = mapped_column(String(64), primary_key=True)
    usada_en: Mapped[datetime] = mapped_column(DateTime(timezone=True), index=True)
