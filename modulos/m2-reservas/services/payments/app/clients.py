"""Llamadas de M3 a otros servicios (M2, M4) y a Stripe.

Cada llamada es una función pequeña para que las pruebas la sustituyan con `monkeypatch`.
Los identificadores que van en la ruta se escapan con `quote(..., safe="")` para que un valor como
"../x" no pueda cambiar el endpoint interno al que se llama.
"""
import logging
from typing import Any
from urllib.parse import quote

import httpx
from boletos_common.config import service_url
from boletos_common.http import internal_client

from . import config

log = logging.getLogger(__name__)


class ErrorServicio(Exception):
    """Falla al hablar con otro servicio. `status=None` = no hubo respuesta (red, timeout)."""

    def __init__(self, servicio: str, status: int | None, detalle: str):
        super().__init__(f"{servicio}: {status if status is not None else 'sin respuesta'} - {detalle}")
        self.servicio = servicio
        self.status = status
        self.detalle = detalle

    @property
    def reintentable(self) -> bool:
        """Errores de red o del servidor se reintentan; un 4xx (p. ej. 409) no cambiará reintentando."""
        return self.status is None or self.status >= 500 or self.status in (408, 425, 429)


def _seg(valor: Any) -> str:
    return quote(str(valor), safe="")


def _llamar(servicio: str, metodo: str, url: str, json: dict | None = None) -> Any:
    try:
        with internal_client() as cliente:
            resp = cliente.request(metodo, url, json=json)
    except httpx.HTTPError as exc:
        raise ErrorServicio(servicio, None, type(exc).__name__) from exc
    if resp.status_code >= 400:
        try:
            detalle = str(resp.json().get("detail"))
        except Exception:  # noqa: BLE001
            detalle = resp.text[:200]
        raise ErrorServicio(servicio, resp.status_code, detalle)
    try:
        return resp.json()
    except ValueError as exc:
        raise ErrorServicio(servicio, resp.status_code, "respuesta no es JSON") from exc


# --------------------------------------------------------------------------- M2 (catálogo)


def verificar_lock(lock_token: str) -> dict:
    """M2 `POST /internal/lock-tokens/verify`: valida la firma HMAC del lock y devuelve precios oficiales."""
    datos = _llamar("catalogo", "POST", f"{service_url('catalog')}/internal/lock-tokens/verify",
                    {"lock_token": lock_token})
    if not isinstance(datos, dict):
        raise ErrorServicio("catalogo", 200, "respuesta de verificación inesperada")
    return datos


def liberar_asientos(evento_id: str, asiento_ids: list[str], motivo: str, *, lock_token: str | None = None,
                     usuario_id: str | None = None) -> None:
    """RF-33/RF-48: M2 `POST /internal/asientos/liberar` cuando el pago fue rechazado.

    `lock_token` y `usuario_id` son opcionales en M2 (adicionales al contrato): con ellos M2 suelta SOLO el
    bloqueo de esta compra. Sin ellos podría soltar el bloqueo de otra persona que tomó esos asientos después
    de que el nuestro expiró.
    """
    datos = {"evento_id": evento_id, "asiento_ids": asiento_ids, "motivo": motivo}
    if lock_token:
        datos["lock_token"] = lock_token
    if usuario_id:
        datos["usuario_id"] = usuario_id
    _llamar("catalogo", "POST", f"{service_url('catalog')}/internal/asientos/liberar", datos)


# --------------------------------------------------------------------------- M4 (emisión)


def emitir_boleto(orden_id: str, asiento_id: str) -> dict:
    """RF-33/RF-49: M4 `POST /internal/emision/boletos` (idempotente por orden+asiento)."""
    datos = _llamar("emision", "POST", f"{service_url('issuance')}/internal/emision/boletos",
                    {"orden_id": orden_id, "asiento_id": asiento_id})
    if not isinstance(datos, dict) or not isinstance(datos.get("ticket_id"), str):
        raise ErrorServicio("emision", 200, "respuesta de emisión sin ticket_id")
    return datos


# --------------------------------------------------------------------------- Stripe (modo real)


def stripe_crear_intento(*, monto_centavos: int, moneda: str, orden_id: str, usuario_id: str,
                         idempotency_key: str) -> dict:
    """RF-29: crea el PaymentIntent en Stripe.

    - `metadata.orden_id` permite que el webhook ubique la orden (además se cruza con payment_intent_id).
    - `idempotency_key` por orden: si la petición se repite (timeout, doble clic) Stripe devuelve el mismo
      PaymentIntent en vez de crear un segundo cobro.
    - El monto lo pone el servidor (RF-28); el navegador solo recibe el client_secret.
    """
    import stripe

    cliente = stripe.StripeClient(config.stripe_secret_key() or "")
    try:
        pi = cliente.v1.payment_intents.create(
            params={
                "amount": monto_centavos,
                "currency": moneda.lower(),
                "metadata": {"orden_id": orden_id, "usuario_id": usuario_id},
                "automatic_payment_methods": {"enabled": True},
                "description": f"Boletos - orden {orden_id}",
            },
            options={"idempotency_key": idempotency_key},
        )
    except stripe.StripeError as exc:
        raise ErrorServicio("stripe", getattr(exc, "http_status", None), type(exc).__name__) from exc
    return {"id": pi.id, "client_secret": pi.client_secret}


def stripe_cancelar_intento(payment_intent_id: str) -> None:
    """Tras un rechazo cancelamos el PaymentIntent para que no pueda cobrarse después de liberar asientos."""
    import stripe

    cliente = stripe.StripeClient(config.stripe_secret_key() or "")
    try:
        cliente.v1.payment_intents.cancel(payment_intent_id)
    except stripe.StripeError as exc:
        raise ErrorServicio("stripe", getattr(exc, "http_status", None), type(exc).__name__) from exc
