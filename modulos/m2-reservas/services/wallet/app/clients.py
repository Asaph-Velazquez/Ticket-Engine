"""Llamadas de M5 a otros servicios. Funciones pequeñas para poder simularlas en pruebas."""
from urllib.parse import quote

import httpx

from boletos_common.config import service_url
from boletos_common.http import internal_client


class ServicioNoDisponible(RuntimeError):
    """El servicio remoto no respondió o respondió con error."""


class UsuarioNoEncontrado(LookupError):
    """M1 no conoce al usuario."""


def get_identity_hash(user_id: str) -> str:
    """M1 `GET /internal/users/{user_id}/identity-hash` → hex de HMAC-SHA256(PEPPER, user_id) (RF-09).

    M5 no conoce `PEPPER` (es secreto de M1); por eso pide el hash en lugar de calcularlo.
    """
    url = f"{service_url('identity')}/internal/users/{quote(user_id, safe='')}/identity-hash"
    try:
        with internal_client() as c:
            r = c.get(url)
    except httpx.HTTPError as exc:
        raise ServicioNoDisponible("No se pudo contactar al servicio de identidad") from exc
    if r.status_code == 404:
        raise UsuarioNoEncontrado("Usuario no encontrado en identidad")
    if r.status_code != 200:
        raise ServicioNoDisponible(f"Identidad respondió {r.status_code}")
    return str(r.json()["identity_hash"])
