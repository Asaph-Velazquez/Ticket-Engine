"""Aviso de reserva al Módulo 4 (Ticket Engine) — integración general.

En el sistema integrado, M4 emite el boleto cuando recibe dos mensajes con el mismo `reservationId`:
el pago (de M3) y el detalle de evento y asiento (de M2). Este módulo envía el segundo en cuanto el
bloqueo queda confirmado, con el contrato de M4 (`docs/backend-contract.md` del Ticket Engine):

    POST {TICKET_ENGINE_URL}/webhooks/reservations/confirmed
    X-Reservation-Timestamp: <unix>
    X-Reservation-Signature: hex(HMAC-SHA256(UTF8(secreto), UTF8(timestamp + ".") || body))
    {"reservationId","eventId","seatId","eventName","venue","eventStartsAt","eventEndsAt"}

* `reservationId` = `jti` del lock_token (un asiento por bloqueo, que es como compra M3). Si un
  bloqueo agrupa varios asientos se envía uno por asiento con `"<jti>:<n>"`.
* `seatId` = etiqueta física `FILA-NUMERO` (la misma que aparece en el boleto).
* Las fechas de M2 son hora local del recinto; M4 las recibe en UTC.
* Sin `TICKET_ENGINE_URL` no se envía nada (comportamiento original del módulo y de sus pruebas).
* El envío ocurre en segundo plano, con reintentos: un M4 lento o caído no frena el bloqueo. M4 es
  idempotente (el mismo contenido devuelve el mismo resultado), así que reintentar es seguro.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import logging
import threading
import time
from datetime import datetime, timezone
from typing import Any

import httpx

from .config import get_settings

log = logging.getLogger("catalog.m4")

_REINTENTOS = (0.0, 2.0, 5.0)


def _utc(ev, hora) -> str:
    from .servicio import _zona_horaria  # import tardío: servicio importa este módulo

    local = datetime.combine(ev.fecha, hora, tzinfo=_zona_horaria())
    return local.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def mensajes_reserva(ev, asientos: list[Any], jti: str) -> list[dict[str, str]]:
    """Un mensaje por asiento, ya en el formato exacto que valida M4."""
    s = get_settings()
    varios = len(asientos) > 1
    return [{
        "reservationId": f"{jti}:{n}" if varios else jti,
        "eventId": ev.id,
        "seatId": f"{a.fila}-{a.numero}",
        "eventName": ev.nombre[:140],
        "venue": s.recinto[:140],
        "eventStartsAt": _utc(ev, ev.hora_inicio),
        "eventEndsAt": _utc(ev, ev.hora_fin),
    } for n, a in enumerate(asientos, start=1)]


def firmar(secreto: bytes, timestamp: str, cuerpo: bytes) -> str:
    return hmac.new(secreto, timestamp.encode("ascii") + b"." + cuerpo, hashlib.sha256).hexdigest()


def _enviar(url: str, secreto: bytes, mensaje: dict[str, str]) -> None:
    cuerpo = json.dumps(mensaje, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    for espera in _REINTENTOS:
        if espera:
            time.sleep(espera)
        ts = str(int(time.time()))
        try:
            r = httpx.post(url, content=cuerpo, timeout=5, headers={
                "Content-Type": "application/json",
                "X-Reservation-Timestamp": ts,
                "X-Reservation-Signature": firmar(secreto, ts, cuerpo),
            })
        except httpx.HTTPError as exc:
            log.warning("M4 sin respuesta para la reserva %s: %s", mensaje["reservationId"], exc)
            continue
        if r.status_code < 300:
            log.info("Reserva %s enviada a M4 (HTTP %s)", mensaje["reservationId"], r.status_code)
            return
        if r.status_code < 500:
            # 400/401/409: reintentar con los mismos bytes no lo arregla.
            log.error("M4 rechazó la reserva %s: HTTP %s %s", mensaje["reservationId"], r.status_code, r.text[:300])
            return
    log.error("No se pudo entregar la reserva %s a M4 tras %d intentos", mensaje["reservationId"], len(_REINTENTOS))


def notificar_reserva(ev, asientos: list[Any], jti: str) -> None:
    """Llamar solo después del COMMIT del bloqueo."""
    s = get_settings()
    if not s.ticket_engine_url:
        return
    if not s.reservation_hmac_secret:
        log.error("TICKET_ENGINE_URL definida sin M4_RESERVATION_HMAC_SECRET: no se avisa a M4")
        return
    url = s.ticket_engine_url.rstrip("/") + "/webhooks/reservations/confirmed"
    for mensaje in mensajes_reserva(ev, asientos, jti):
        threading.Thread(target=_enviar, args=(url, s.reservation_hmac_secret, mensaje),
                         name="m2-aviso-m4", daemon=True).start()
