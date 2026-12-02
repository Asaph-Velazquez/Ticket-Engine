"""Entrega en segundo plano de los avisos del outbox: M2 (VENDIDO) y M5 (wallet), con reintentos."""
import logging
import threading
from datetime import datetime, timedelta, timezone

from sqlalchemy import select

from . import clients, config
from .database import SessionLocal
from .models import Outbox

log = logging.getLogger("emision.outbox")


def _entregar(destino: str, payload: dict) -> None:
    if destino == "catalogo.vendido":
        clients.marcar_vendido(payload["evento_id"], payload["asiento_id"], payload["ticket_id"],
                               payload.get("lock_token"))
    elif destino == "wallet.boleto":
        clients.entregar_wallet(payload)
    elif destino == "wallet.estado":
        clients.estado_wallet(payload["ticket_id"], payload["estado"])
    else:
        raise ValueError(f"destino desconocido: {destino}")


def _backoff(intentos: int) -> timedelta:
    return timedelta(seconds=min(config.OUTBOX_TOPE_SEGUNDOS, 2 ** min(intentos, 12)))


def procesar_outbox(t: datetime | None = None, limite: int = config.OUTBOX_LOTE) -> dict:
    """Una pasada: toma filas vencidas, las entrega y registra el resultado."""
    t = t or datetime.now(timezone.utc)
    with SessionLocal() as db:
        # SKIP LOCKED + arrendamiento: varias réplicas pueden trabajar sin entregar dos veces la misma fila
        # al mismo tiempo, y sin mantener una transacción abierta durante las llamadas HTTP.
        filas = db.scalars(
            select(Outbox).where(Outbox.estado == "PENDIENTE", Outbox.proximo_intento <= t)
            .order_by(Outbox.id).limit(limite).with_for_update(skip_locked=True)
        ).all()
        tomadas = [(f.id, f.destino, dict(f.payload)) for f in filas]
        for f in filas:
            f.proximo_intento = t + timedelta(seconds=config.OUTBOX_ARRENDAMIENTO_SEGUNDOS)
        db.commit()

    entregados = fallidos = 0
    for fila_id, destino, payload in tomadas:
        error: Exception | None = None
        try:
            _entregar(destino, payload)
        except Exception as exc:  # noqa: BLE001 - cualquier falla se registra y se reintenta
            error = exc
        with SessionLocal() as db:
            f = db.get(Outbox, fila_id, with_for_update=True)
            f.intentos += 1
            if error is None:
                f.estado, f.entregado_en, f.ultimo_error = "ENTREGADO", datetime.now(timezone.utc), None
                entregados += 1
            else:
                fallidos += 1
                f.ultimo_error = str(error)[:500]
                permanente = isinstance(error, clients.ErrorServicio) and not error.reintentable
                if permanente or f.intentos >= config.OUTBOX_INTENTOS_MAX:
                    f.estado = "FALLIDO"
                    log.error("Aviso %s del boleto %s marcado FALLIDO: %s", destino, f.ticket_id, error)
                else:
                    f.proximo_intento = t + _backoff(f.intentos)
                    log.warning("Aviso %s del boleto %s falló (intento %d): %s", destino, f.ticket_id,
                                f.intentos, error)
            db.commit()
    return {"tomadas": len(tomadas), "entregados": entregados, "fallidos": fallidos}


class TrabajadorOutbox:
    def __init__(self, intervalo: float = config.OUTBOX_INTERVALO):
        self.intervalo = intervalo
        self._alto = threading.Event()
        self._despertar = threading.Event()
        self._hilo = threading.Thread(target=self._bucle, name="m4-outbox", daemon=True)

    def iniciar(self) -> None:
        self._hilo.start()

    def avisar(self) -> None:
        self._despertar.set()

    def detener(self) -> None:
        self._alto.set()
        self._despertar.set()
        self._hilo.join(timeout=5)

    def _bucle(self) -> None:
        while not self._alto.is_set():
            try:
                procesar_outbox()
            except Exception:  # noqa: BLE001 - el hilo no debe morir (p. ej. BD momentáneamente caída)
                log.exception("Error procesando el outbox")
            self._despertar.wait(self.intervalo)
            self._despertar.clear()


_trabajador: TrabajadorOutbox | None = None


def iniciar_trabajador() -> None:
    global _trabajador
    _trabajador = TrabajadorOutbox()
    _trabajador.iniciar()


def detener_trabajador() -> None:
    global _trabajador
    if _trabajador is not None:
        _trabajador.detener()
        _trabajador = None


def avisar() -> None:
    """Despierta al trabajador tras emitir para entregar sin esperar el intervalo."""
    if _trabajador is not None:
        _trabajador.avisar()
