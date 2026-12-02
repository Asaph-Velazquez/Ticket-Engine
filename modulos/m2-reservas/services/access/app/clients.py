"""Llamadas de M6 a otros servicios. Funciones pequeñas para simularlas en pruebas (`monkeypatch`).

Todas lanzan `ServicioNoDisponible` si el servicio no responde o contesta con error, y
`NoEncontrado` cuando el recurso no existe (404).
"""
from urllib.parse import quote

import httpx

from boletos_common.config import service_url
from boletos_common.http import internal_client


class ServicioNoDisponible(RuntimeError):
    pass


class NoEncontrado(LookupError):
    pass


def _get_json(url: str, timeout: float = 5.0) -> dict:
    try:
        with internal_client(timeout=timeout) as c:
            r = c.get(url)
    except httpx.HTTPError as exc:
        raise ServicioNoDisponible(f"Sin respuesta de {url.split('/')[2]}") from exc
    if r.status_code == 404:
        raise NoEncontrado(url)
    if r.status_code != 200:
        raise ServicioNoDisponible(f"{url.split('/')[2]} respondió {r.status_code}")
    return r.json()


def _post_estado(url: str, estado: str) -> None:
    try:
        with internal_client() as c:
            r = c.post(url, json={"estado": estado})
    except httpx.HTTPError as exc:
        raise ServicioNoDisponible(str(exc)) from exc
    if r.status_code >= 300:
        raise ServicioNoDisponible(f"{url} respondió {r.status_code}")


# ---------------------------------------------------------------- M1 (PKI)

def fetch_ca_chain() -> dict:
    """M1 `GET /pki/ca-chain` → `{"root": pem, "intermediates": {"services","devices","signing"}}`."""
    return _get_json(f"{service_url('identity')}/pki/ca-chain")


def fetch_crls() -> dict:
    """M1 `GET /pki/crl` → `{"services": pem, "devices": pem, "signing": pem}` (CRL firmadas)."""
    return _get_json(f"{service_url('identity')}/pki/crl")


# ---------------------------------------------------------------- M4 (emisión)

def fetch_issuer_certificate() -> dict:
    """M4 `GET /api/emision/certificado` → `{kid, jwk, certificate_pem, chain_pem}`."""
    return _get_json(f"{service_url('issuance')}/api/emision/certificado")


def get_ticket_status(ticket_id: str) -> dict:
    """M4 `GET /internal/boletos/{ticket_id}` → `{ticket_id, estado, ...}`. Timeout corto: está en la fila."""
    return _get_json(f"{service_url('issuance')}/internal/boletos/{quote(ticket_id, safe='')}", timeout=2.0)


def notify_issuance_used(ticket_id: str) -> None:
    """M4 `POST /internal/boletos/{ticket_id}/estado {estado:"USADO"}` (RF-38)."""
    _post_estado(f"{service_url('issuance')}/internal/boletos/{quote(ticket_id, safe='')}/estado", "USADO")


# ---------------------------------------------------------------- M5 (wallet)

def notify_wallet_used(ticket_id: str) -> None:
    """M5 `POST /internal/wallet/boletos/{ticket_id}/estado {estado:"USADO"}` (RF-38)."""
    _post_estado(f"{service_url('wallet')}/internal/wallet/boletos/{quote(ticket_id, safe='')}/estado", "USADO")


# ---------------------------------------------------------------- M2 (cartelera)

def get_event_capacity(evento_id: str) -> dict:
    """M2 `GET /internal/eventos/{id}/capacidad` → `{evento_id, nombre, capacidad, vendidos}` (RF-40)."""
    return _get_json(f"{service_url('catalog')}/internal/eventos/{quote(evento_id, safe='')}/capacidad")
