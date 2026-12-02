"""Mapa en tiempo real (RF-47): conexiones WebSocket locales + difusión entre réplicas con Redis pub/sub.

Flujo de un cambio de asiento:

1. Cualquier réplica que cambia un asiento (bloqueo, liberación, venta, expiración) hace COMMIT en PostgreSQL y
   luego publica en el canal `eventos:<evento_id>` un mensaje `{payload, sig}` autenticado con la llave del bus.
2. TODAS las réplicas (incluida la que publicó) están suscritas a `eventos:*`. Cada una verifica la firma del
   bus y reenvía el cambio a sus navegadores conectados a ese evento, firmándolo con la `map_key` de cada
   conexión.

Hay un único camino de entrega (siempre vía Redis), así el orden es el mismo para todos y no hay duplicados.
"""
from __future__ import annotations

import asyncio
import contextlib
import json
import logging
import time
from dataclasses import dataclass, field
from typing import Any

import redis
import redis.asyncio as aioredis
from starlette.websockets import WebSocket

from .config import get_settings
from .crypto import firmar_payload, llave_bus, verificar_payload

log = logging.getLogger("catalog.realtime")

CANAL_PREFIJO = "eventos:"
COLA_MAX = 512           # mensajes pendientes por conexión antes de considerarla "lenta"
TIMEOUT_ENVIO = 5.0      # s; un cliente que no lee no frena a los demás


def canal(evento_id: str) -> str:
    return f"{CANAL_PREFIJO}{evento_id}"


def payload_cambio(evento_id: str, asiento_id: str, estado: str, version: int) -> dict[str, Any]:
    """Payload firmado de `seat_update` (contrato §4). Solo enteros y texto ASCII: la forma canónica es idéntica
    en Python y en JavaScript (sin flotantes, cuya representación difiere entre lenguajes)."""
    return {"evento_id": evento_id, "asiento_id": asiento_id, "estado": estado, "version": int(version),
            "ts": int(time.time())}


# ---------------------------------------------------------------------------------------------------------------
# Publicación (código síncrono de los endpoints y del barrido)
# ---------------------------------------------------------------------------------------------------------------
def publicar_cambios(r: redis.Redis, evento_id: str, cambios: list[tuple[str, str, int]]) -> None:
    """Publica `(asiento_id, estado, version)` DESPUÉS del commit en BD.

    Si Redis falla aquí, el cambio ya es definitivo en la BD; los navegadores lo verán al reconectar (cada
    conexión empieza con un snapshot completo). Por eso solo se registra el error y no se revierte nada.
    """
    if not cambios:
        return
    k_bus = llave_bus(get_settings().map_key)
    try:
        pipe = r.pipeline(transaction=False)
        for asiento_id, estado, version in cambios:
            p = payload_cambio(evento_id, asiento_id, estado, version)
            pipe.publish(canal(evento_id), json.dumps({"payload": p, "sig": firmar_payload(k_bus, p)}))
        pipe.execute()
    except redis.RedisError:
        log.exception("No se pudo publicar %d cambio(s) del evento %s", len(cambios), evento_id)


# ---------------------------------------------------------------------------------------------------------------
# Conexiones locales
# ---------------------------------------------------------------------------------------------------------------
@dataclass(eq=False)
class Conexion:
    ws: WebSocket
    evento_id: str
    conn_id: str
    map_key: bytes
    cola: asyncio.Queue = field(default_factory=lambda: asyncio.Queue(maxsize=COLA_MAX))
    saturada: bool = False

    def mensaje(self, tipo: str, payload: dict[str, Any]) -> dict[str, Any]:
        # RF-47: cada mensaje se firma con la llave de ESTA conexión (derivada con HKDF en el hello).
        return {"type": tipo, "payload": payload, "sig": firmar_payload(self.map_key, payload)}


class Hub:
    """Registro en memoria de las conexiones de ESTA réplica, agrupadas por evento (un solo event loop)."""

    def __init__(self) -> None:
        self._por_evento: dict[str, set[Conexion]] = {}
        # Se recrea en el lifespan para quedar ligado al event loop del servidor.
        self.bus_listo = asyncio.Event()

    def total(self, evento_id: str) -> int:
        return len(self._por_evento.get(evento_id, ()))

    def registrar(self, c: Conexion) -> None:
        self._por_evento.setdefault(c.evento_id, set()).add(c)

    def quitar(self, c: Conexion) -> None:
        conjunto = self._por_evento.get(c.evento_id)
        if conjunto is not None:
            conjunto.discard(c)
            if not conjunto:
                self._por_evento.pop(c.evento_id, None)

    def difundir(self, payload: dict[str, Any]) -> int:
        """Encola el cambio en cada conexión del evento. Nunca bloquea: si la cola de un cliente está llena,
        se marca como saturada y se cierra; al reconectar recibirá un snapshot fresco."""
        enviados = 0
        for c in list(self._por_evento.get(payload["evento_id"], ())):
            if c.saturada:
                continue
            try:
                c.cola.put_nowait(c.mensaje("seat_update", payload))
                enviados += 1
            except asyncio.QueueFull:
                # Se vacía la cola y se deja solo la señal de cierre (None) para el escritor.
                c.saturada = True
                while not c.cola.empty():
                    c.cola.get_nowait()
                c.cola.put_nowait(None)
        return enviados


hub = Hub()


async def escritor(c: Conexion) -> None:
    """Única tarea que escribe en el socket de una conexión: preserva el orden de los mensajes."""
    try:
        while True:
            msg = await c.cola.get()
            if msg is None:
                break
            await asyncio.wait_for(c.ws.send_json(msg), timeout=TIMEOUT_ENVIO)
    except Exception:  # noqa: BLE001 - cliente lento (timeout) o desconexión abrupta
        c.saturada = True
    if c.saturada:
        with contextlib.suppress(Exception):
            await c.ws.close(code=1013)  # "Try again later": el cliente reconecta y recibe snapshot


# ---------------------------------------------------------------------------------------------------------------
# Suscripción al bus (una tarea por réplica)
# ---------------------------------------------------------------------------------------------------------------
def procesar_mensaje_bus(canal_recibido: str, data: str, k_bus: bytes) -> dict[str, Any] | None:
    """Valida un mensaje del bus. Devuelve el payload o None si no es auténtico/coherente."""
    try:
        msg = json.loads(data)
        payload, sig = msg["payload"], msg["sig"]
        if not isinstance(payload, dict):
            return None
    except (ValueError, KeyError, TypeError):
        return None
    if not verificar_payload(k_bus, payload, sig):
        log.warning("Mensaje del bus con firma inválida descartado (canal %s)", canal_recibido)
        return None
    if canal_recibido != canal(str(payload.get("evento_id"))):
        log.warning("Mensaje del bus con evento distinto al canal descartado (%s)", canal_recibido)
        return None
    return payload


async def escuchar_bus(h: Hub) -> None:
    """Suscripción con reconexión automática (si Redis se reinicia, la réplica se recupera sola)."""
    k_bus = llave_bus(get_settings().map_key)
    espera = 0.5
    while True:
        cliente = aioredis.Redis.from_url(get_settings().redis_url, decode_responses=True)
        pubsub = cliente.pubsub()
        try:
            await pubsub.psubscribe(CANAL_PREFIJO + "*")
            h.bus_listo.set()
            espera = 0.5
            while True:
                msg = await pubsub.get_message(ignore_subscribe_messages=True, timeout=1.0)
                if msg is None or msg.get("type") != "pmessage":
                    continue
                payload = procesar_mensaje_bus(msg["channel"], msg["data"], k_bus)
                if payload is not None:
                    h.difundir(payload)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001
            h.bus_listo.clear()
            log.warning("Bus Redis no disponible; reintentando en %.1f s", espera, exc_info=True)
            await asyncio.sleep(espera)
            espera = min(espera * 2, 10.0)
        finally:
            with contextlib.suppress(Exception):
                await pubsub.aclose()
            with contextlib.suppress(Exception):
                await cliente.aclose()
