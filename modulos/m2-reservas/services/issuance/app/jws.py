"""JWS compacto ES256 implementado con `cryptography` (RF-50, RF-52, RF-56).

No usamos una librería JWT genérica a propósito: así controlamos exactamente qué `alg` se acepta
(solo ES256, nunca `none` ni HS256 con la llave pública como secreto) y el formato de la firma.
"""
import base64
import hashlib
import json
import re
from typing import Any, Callable

from boletos_common.canonical import canonical_json
from boletos_common.encoding import b64u
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature, encode_dss_signature

_B64U = re.compile(r"^[A-Za-z0-9_-]+$")
_TAM_COORD = 32  # P-256: coordenadas y escalares de 32 bytes


class JWSInvalido(Exception):
    """El JWS no pasó una verificación; `str(exc)` es el motivo en español."""


def _b64u_decode_estricto(segmento: str) -> bytes:
    # Rechazamos caracteres fuera del alfabeto: `urlsafe_b64decode` los ignoraría en silencio y dos JWS
    # distintos podrían representar los mismos bytes.
    if not _B64U.fullmatch(segmento) or len(segmento) % 4 == 1:
        raise JWSInvalido("Formato JWS inválido")
    return base64.urlsafe_b64decode(segmento + "=" * (-len(segmento) % 4))


# --------------------------------------------------------------------------- JWK y kid


def _coordenadas(publica: ec.EllipticCurvePublicKey) -> tuple[str, str]:
    nums = publica.public_numbers()
    return b64u(nums.x.to_bytes(_TAM_COORD, "big")), b64u(nums.y.to_bytes(_TAM_COORD, "big"))


def thumbprint_rfc7638(publica: ec.EllipticCurvePublicKey) -> str:
    """kid = base64url(SHA-256(JSON de {crv,kty,x,y} en orden lexicográfico y sin espacios)).

    RFC 7638 exige solo los miembros obligatorios, ordenados y sin espacios: justo lo que produce
    `canonical_json`. Así el kid se deriva de la llave y cualquiera puede recalcularlo.
    """
    x, y = _coordenadas(publica)
    return b64u(hashlib.sha256(canonical_json({"crv": "P-256", "kty": "EC", "x": x, "y": y})).digest())


def jwk_publica(publica: ec.EllipticCurvePublicKey) -> dict:
    x, y = _coordenadas(publica)
    return {"kty": "EC", "crv": "P-256", "x": x, "y": y, "kid": thumbprint_rfc7638(publica),
            "alg": "ES256", "use": "sig"}


# --------------------------------------------------------------------------- firma


def firmar_compacto(privada: ec.EllipticCurvePrivateKey, header: dict, payload: dict) -> str:
    """`b64u(header).b64u(canonical(payload)).b64u(r||s)`.

    - ECDSA determinista (RFC 6979): el nonce k se deriva de la llave y el mensaje, no del RNG. Un k
      repetido o predecible revela la llave privada (el caso de la PS3); así ese riesgo desaparece.
    - JWS (RFC 7518 §3.4) pide la firma como r||s de 32+32 bytes, no el DER que da `cryptography`.
    """
    entrada = f"{b64u(canonical_json(header))}.{b64u(canonical_json(payload))}"
    der = privada.sign(entrada.encode("ascii"), ec.ECDSA(hashes.SHA256(), deterministic_signing=True))
    r, s = decode_dss_signature(der)
    return f"{entrada}.{b64u(r.to_bytes(_TAM_COORD, 'big') + s.to_bytes(_TAM_COORD, 'big'))}"


def payload_hash(payload: dict) -> str:
    """RF-52: sha256(canonical(payload)) en hex."""
    return hashlib.sha256(canonical_json(payload)).hexdigest()


# --------------------------------------------------------------------------- verificación


def verificar_compacto(token: str, buscar_llave: Callable[[str], ec.EllipticCurvePublicKey | None],
                       typ: str) -> tuple[dict, dict[str, Any]]:
    """Verifica estructura, header y firma. Devuelve (header, payload) o lanza JWSInvalido.

    La llave se elige SOLO por `kid` entre las nuestras; se ignoran `jwk`, `jku` o `x5u` del header
    porque dejarían al atacante elegir con qué llave se verifica su propia firma.
    """
    if not isinstance(token, str) or len(token) > 16_384:
        raise JWSInvalido("Formato JWS inválido")
    partes = token.split(".")
    if len(partes) != 3 or not all(partes):
        raise JWSInvalido("Formato JWS inválido")
    h_b64, p_b64, s_b64 = partes
    try:
        header = json.loads(_b64u_decode_estricto(h_b64))
    except (ValueError, UnicodeDecodeError) as exc:
        raise JWSInvalido("Encabezado JWS ilegible") from exc
    if not isinstance(header, dict):
        raise JWSInvalido("Encabezado JWS ilegible")
    if header.get("alg") != "ES256":
        raise JWSInvalido("Algoritmo no permitido (solo ES256)")
    if header.get("typ") != typ:
        raise JWSInvalido("Tipo de token (typ) inválido")
    if "crit" in header:
        raise JWSInvalido("Encabezado con extensiones críticas no soportadas")
    kid = header.get("kid")
    llave = buscar_llave(kid) if isinstance(kid, str) else None
    if llave is None:
        raise JWSInvalido("kid desconocido")

    firma = _b64u_decode_estricto(s_b64)
    if len(firma) != 2 * _TAM_COORD:
        raise JWSInvalido("Firma inválida")
    r = int.from_bytes(firma[:_TAM_COORD], "big")
    s = int.from_bytes(firma[_TAM_COORD:], "big")
    try:
        llave.verify(encode_dss_signature(r, s), f"{h_b64}.{p_b64}".encode("ascii"), ec.ECDSA(hashes.SHA256()))
    except (InvalidSignature, ValueError) as exc:
        raise JWSInvalido("Firma inválida") from exc

    try:
        payload = json.loads(_b64u_decode_estricto(p_b64))
    except (ValueError, UnicodeDecodeError) as exc:
        raise JWSInvalido("Payload ilegible") from exc
    if not isinstance(payload, dict):
        raise JWSInvalido("Payload ilegible")
    # Solo emitimos payload canónico; uno firmado pero no canónico no salió de este emisor tal cual.
    if b64u(canonical_json(payload)) != p_b64:
        raise JWSInvalido("Payload no canónico")
    return header, payload
