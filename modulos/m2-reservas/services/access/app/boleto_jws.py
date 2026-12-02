"""Verificación del boleto JWS ES256 emitido por M4 (RF-35, contrato §6 y §8).

Orden deliberado: primero el encabezado y la FIRMA, y solo después se confía en el payload.
Ningún dato del payload (ni el evento ni el dueño) se usa antes de saber que M4 lo firmó.
"""
from __future__ import annotations

import json
import re

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

from boletos_common.encoding import b64u_decode

from .pki import CertificadoInvalido, almacen

ISS = "boletos-emisor"
AUD = "boletos-acceso"
TYP = "boleto+jws"
TOLERANCIA_NBF = 60  # s de desfase de reloj aceptado para `nbf`

TICKET_ID_RE = re.compile(r"^[A-Za-z0-9-]{1,64}$")
IDENTITY_HASH_RE = re.compile(r"^[0-9a-fA-F]{64}$")


class BoletoInvalido(Exception):
    """El boleto no es auténtico o no sirve para este evento → veredicto "Falso"."""

    def __init__(self, motivo: str, boleto: dict | None = None):
        super().__init__(motivo)
        self.motivo = motivo
        self.boleto = boleto


def _json_segmento(segmento: str, nombre: str) -> dict:
    try:
        valor = json.loads(b64u_decode(segmento))
    except ValueError as exc:  # base64, UTF-8 o JSON inválidos
        raise BoletoInvalido(f"JWS mal formado ({nombre})") from exc
    if not isinstance(valor, dict):
        raise BoletoInvalido(f"JWS mal formado ({nombre})")
    return valor


def _entero(valor) -> bool:
    return isinstance(valor, int) and not isinstance(valor, bool)


def resumen_boleto(payload: dict) -> dict:
    """Datos para mostrar al staff (`boleto` en la respuesta). Solo de un payload ya verificado."""
    evt = payload.get("evt") if isinstance(payload.get("evt"), dict) else {}
    seat = payload.get("seat") if isinstance(payload.get("seat"), dict) else {}
    return {"ticket_id": payload.get("jti"), "evento": evt.get("nombre"), "zona": seat.get("zona"),
            "fila": seat.get("fila"), "numero": seat.get("numero")}


def verificar_boleto(jws: str, evento_id: str, now: float) -> dict:
    """Devuelve el payload si el boleto es auténtico, vigente y de `evento_id`; si no, `BoletoInvalido`.

    `PKINoDisponible` (M1/M4 caídos sin caché) se propaga: no es un veredicto, es un 503.
    """
    try:
        h_b64, p_b64, s_b64 = jws.split(".")
    except ValueError as exc:
        raise BoletoInvalido("JWS mal formado") from exc

    header = _json_segmento(h_b64, "encabezado")
    # Se fija el algoritmo: nunca se usa el `alg` que mande el token para elegir cómo verificar
    # (evita ataques "alg=none" o confusión de algoritmos).
    if header.get("alg") != "ES256":
        raise BoletoInvalido("Algoritmo de firma no permitido")
    if header.get("typ") != TYP:
        raise BoletoInvalido("Tipo de token incorrecto (se espera boleto+jws)")
    if "crit" in header:
        raise BoletoInvalido("Encabezado con extensiones críticas no soportadas")
    kid = header.get("kid")
    if not isinstance(kid, str) or not 1 <= len(kid) <= 128:
        raise BoletoInvalido("Encabezado sin kid válido")
    # `jku`, `x5u`, `jwk`… se ignoran a propósito: la llave SOLO sale del certificado de M4
    # validado contra la intermedia `signing` de M1, nunca de algo que venga en el propio token.

    try:
        firma = b64u_decode(s_b64)
    except ValueError as exc:
        raise BoletoInvalido("JWS mal formado (firma)") from exc
    if len(firma) != 64:
        raise BoletoInvalido("Firma ES256 con longitud incorrecta")

    try:
        llave = almacen.llave_emisor(kid, now)
    except CertificadoInvalido as exc:
        raise BoletoInvalido(f"Llave de firma no confiable: {exc}") from exc

    r, s = int.from_bytes(firma[:32], "big"), int.from_bytes(firma[32:], "big")
    try:
        llave.verify(encode_dss_signature(r, s), f"{h_b64}.{p_b64}".encode("ascii"), ec.ECDSA(hashes.SHA256()))
    except (InvalidSignature, ValueError) as exc:
        raise BoletoInvalido("Firma del boleto inválida (alterado o falsificado)") from exc

    # --- a partir de aquí el payload es auténtico: se validan sus claims
    payload = _json_segmento(p_b64, "payload")
    boleto = resumen_boleto(payload)
    if payload.get("v") != 1:
        raise BoletoInvalido("Versión de boleto no soportada")
    if payload.get("iss") != ISS:
        raise BoletoInvalido("Emisor (iss) incorrecto")
    if payload.get("aud") != AUD:
        raise BoletoInvalido("Audiencia (aud) incorrecta")
    if not isinstance(payload.get("jti"), str) or not TICKET_ID_RE.fullmatch(payload["jti"]):
        raise BoletoInvalido("Identificador de boleto (jti) inválido")
    if not isinstance(payload.get("sub"), str) or not IDENTITY_HASH_RE.fullmatch(payload["sub"]):
        raise BoletoInvalido("Titular (sub) inválido")
    nbf, exp = payload.get("nbf"), payload.get("exp")
    if not _entero(nbf) or not _entero(exp):
        raise BoletoInvalido("nbf/exp ausentes o inválidos")
    if now + TOLERANCIA_NBF < nbf:
        raise BoletoInvalido("El boleto todavía no es válido (nbf)", boleto)
    if now >= exp:
        raise BoletoInvalido("El boleto expiró (exp)", boleto)
    evt = payload.get("evt")
    if not isinstance(evt, dict) or evt.get("id") != evento_id:
        raise BoletoInvalido("El boleto pertenece a otro evento", boleto)
    return payload
