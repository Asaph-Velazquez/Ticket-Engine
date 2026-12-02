"""Datos demo (DEMO_SEED=1, CONTRATOS §4): "Noche de Jazz ESCOM", publicado, hoy + 14 días, 19:00–22:00."""
from __future__ import annotations

import logging
import uuid
from datetime import time, timedelta

from sqlalchemy import select, text
from sqlalchemy.orm import Session

from .models import PUBLICADO, Evento
from .schemas import ZonaIn
from .servicio import crear_zonas_y_asientos, hoy_local

log = logging.getLogger("catalog.seed")

NOMBRE_DEMO = "Noche de Jazz ESCOM"
_ADVISORY_SEED = 0x4D32_5345_4544  # "M2SEED": dos réplicas arrancando a la vez no crean el evento dos veces

ZONAS_DEMO = [
    ZonaIn(nombre="PLATEA", precio_centavos=35_000, color="#C0392B", filas=list("ABCDEF"), asientos_por_fila=12),
    ZonaIn(nombre="PREFERENTE", precio_centavos=25_000, color="#2E86C1", filas=list("GHIJ"), asientos_por_fila=14),
    ZonaIn(nombre="BALCÓN", precio_centavos=15_000, color="#27AE60", filas=list("KLM"), asientos_por_fila=16),
]


def sembrar_demo(db: Session) -> bool:
    """Idempotente: si el evento demo ya existe no hace nada. Devuelve True si lo creó."""
    db.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": _ADVISORY_SEED})
    if db.scalar(select(Evento.id).where(Evento.nombre == NOMBRE_DEMO)):
        db.rollback()
        return False
    ev = Evento(id=str(uuid.uuid4()), nombre=NOMBRE_DEMO,
                descripcion="Concierto de jazz en el auditorio de ESCOM-IPN. Evento demo del sistema de boletos.",
                fecha=hoy_local() + timedelta(days=14), hora_inicio=time(19, 0), hora_fin=time(22, 0),
                estado=PUBLICADO)
    db.add(ev)
    db.flush()
    crear_zonas_y_asientos(db, ev.id, ZONAS_DEMO)
    db.commit()
    log.info("Evento demo creado: %s (%s)", NOMBRE_DEMO, ev.id)
    return True
