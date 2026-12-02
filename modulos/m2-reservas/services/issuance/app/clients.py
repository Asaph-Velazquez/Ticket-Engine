"""Llamadas de M4 a M1 (identidad/PKI), M2 (catálogo), M3 (pagos) y M5 (wallet).

Funciones pequeñas para sustituirlas en pruebas. Los ids que van en la ruta se escapan para que un
valor como "../x" no cambie el endpoint interno al que se llama.
"""
from typing import Any
from urllib.parse import quote

import httpx
from boletos_common.config import service_url
from boletos_common.http import internal_client


class ErrorServicio(Exception):
    """Falla al hablar con otro servicio. `status=None` = sin respuesta (red, timeout)."""

    def __init__(self, servicio: str, status: int | None, detalle: str):
        super().__init__(f"{servicio}: {status if status is not None else 'sin respuesta'} - {detalle}")
        self.servicio = servicio
        self.status = status
        self.detalle = detalle

    @property
    def reintentable(self) -> bool:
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
    if resp.status_code == 204 or not resp.content:
        return {}
    try:
        return resp.json()
    except ValueError as exc:
        raise ErrorServicio(servicio, resp.status_code, "respuesta no es JSON") from exc


def _dict(servicio: str, datos: Any) -> dict:
    if not isinstance(datos, dict):
        raise ErrorServicio(servicio, 200, "respuesta inesperada")
    return datos


# --------------------------------------------------------------------------- M1


def firmar_csr(csr_pem: str, profile: str, name: str) -> dict:
    """M1 `POST /internal/pki/csr` → {serial, certificate_pem, chain_pem}. La llave privada nunca sale de M4."""
    return _dict("identidad", _llamar("identidad", "POST", f"{service_url('identity')}/internal/pki/csr",
                                      {"csr_pem": csr_pem, "profile": profile, "name": name}))


def identity_hash(usuario_id: str) -> str:
    """M1 `GET /internal/users/{id}/identity-hash` (RF-09): seudónimo del titular para el `sub` del boleto."""
    datos = _dict("identidad", _llamar(
        "identidad", "GET", f"{service_url('identity')}/internal/users/{_seg(usuario_id)}/identity-hash"))
    return str(datos.get("identity_hash") or "")


# --------------------------------------------------------------------------- M2


def verificar_lock(lock_token: str) -> dict:
    return _dict("catalogo", _llamar("catalogo", "POST", f"{service_url('catalog')}/internal/lock-tokens/verify",
                                     {"lock_token": lock_token}))


def marcar_vendido(evento_id: str, asiento_id: str, ticket_id: str, lock_token: str | None = None) -> None:
    """RF-48: M2 `POST /internal/asientos/vendido`. El `lock_token` (opcional en M2) liga la venta al bloqueo
    exacto que se pagó: M2 comprueba su HMAC y que el asiento esté incluido."""
    datos = {"evento_id": evento_id, "asiento_id": asiento_id, "ticket_id": ticket_id}
    if lock_token:
        datos["lock_token"] = lock_token
    _llamar("catalogo", "POST", f"{service_url('catalog')}/internal/asientos/vendido", datos)


# --------------------------------------------------------------------------- M3


def obtener_orden(orden_id: str) -> dict:
    """M3 `GET /internal/ordenes/{id}`: la fuente de verdad del estado del pago (RF-49)."""
    return _dict("pagos", _llamar("pagos", "GET", f"{service_url('payments')}/internal/ordenes/{_seg(orden_id)}"))


# --------------------------------------------------------------------------- M5


def entregar_wallet(datos: dict) -> None:
    _llamar("wallet", "POST", f"{service_url('wallet')}/internal/wallet/boletos", datos)


def estado_wallet(ticket_id: str, estado: str) -> None:
    _llamar("wallet", "POST", f"{service_url('wallet')}/internal/wallet/boletos/{_seg(ticket_id)}/estado",
            {"estado": estado})
