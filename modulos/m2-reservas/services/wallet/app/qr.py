"""Implementación de referencia del QR dinámico (RF-23, RF-24). Contrato §7.

Este módulo no depende de FastAPI ni de la base de datos: solo de la biblioteca estándar,
`cryptography` y `boletos_common.encoding`. Así lo pueden reutilizar las pruebas de M6 y las
pruebas de extremo a extremo, y sirve de especificación ejecutable para el código del navegador
(WebCrypto), que debe producir exactamente los mismos bytes.

Esquema:
  1. `SK_session = HKDF-SHA256(IKM=QR_MASTER_KEY, salt=session_id, info="qr|<identity_hash>|<exp>", L=32)`
  2. `w = floor(unix_time / 15)` (ventana de 15 s)
  3. `mac = b64u(HMAC-SHA256(SK_session, "<ticket_id>|<w>"))`
  4. contenido del QR: `B1~<jws>~<session_id>~<exp>~<w>~<mac>`

Por qué así:
  * El JWS (firmado por M4) prueba que el boleto es auténtico, pero es estático: una captura de
    pantalla serviría para siempre. El MAC por ventana lo vuelve dinámico (RF-24): una captura
    deja de servir en ≤ 30 s (ventana actual + la anterior).
  * `SK_session` depende de `identity_hash`, que es el `sub` del JWS. Por eso una sesión obtenida
    por otro usuario no puede producir MACs válidos para este boleto: M6 recalcula la llave con
    el `sub` del boleto, no con un dato que controle quien presenta el QR.
  * `exp` va dentro de `info` de HKDF: si alguien alarga `exp` en el QR, la llave derivada cambia
    y el MAC deja de coincidir. La expiración queda autenticada sin firmarla aparte.
  * HKDF (RFC 5869) en lugar de HMAC "a mano": es el KDF estándar para derivar llaves
    independientes a partir de una llave maestra, con `salt` aleatorio por sesión.
"""
from __future__ import annotations

import hashlib
import hmac
import math
import os
import re
import time
from dataclasses import dataclass

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from boletos_common.encoding import b64u, b64u_decode

PREFIJO = "B1"
SEPARADOR = "~"
VENTANA_SEGUNDOS = 15            # RF-24: el QR rota cada 15 s
DURACION_SESION = 12 * 3600      # Contrato §7: exp = ahora + 12 h
SESSION_ID_BYTES = 16            # 128 bits aleatorios: imposible de adivinar o repetir
SK_BYTES = 32                    # 256 bits para HMAC-SHA256

# identity_hash es el hex de HMAC-SHA256 (64 caracteres). Se valida antes de meterlo en `info`
# para que nadie pueda inyectar "|" y fabricar dos entradas distintas con el mismo `info`.
IDENTITY_HASH_RE = re.compile(r"^[0-9a-fA-F]{64}$")


def ventana(unix_time: float | None = None) -> int:
    """w = floor(unix_time / 15) (RF-24)."""
    t = time.time() if unix_time is None else unix_time
    return math.floor(t / VENTANA_SEGUNDOS)


def segundos_restantes(unix_time: float | None = None) -> float:
    """Segundos que le quedan a la ventana actual (para el contador/barra del navegador)."""
    t = time.time() if unix_time is None else unix_time
    return VENTANA_SEGUNDOS - (t % VENTANA_SEGUNDOS)


def info_sesion(identity_hash: str, exp: int) -> bytes:
    if not IDENTITY_HASH_RE.fullmatch(identity_hash):
        raise ValueError("identity_hash debe ser hexadecimal de 64 caracteres")
    if isinstance(exp, bool) or not isinstance(exp, int) or exp < 0:
        raise ValueError("exp debe ser un entero no negativo")
    return ("qr|" + identity_hash + "|" + str(exp)).encode("ascii")


def derivar_sk_session(master_key: bytes, session_id: bytes, identity_hash: str, exp: int) -> bytes:
    """SK_session = HKDF-SHA256(QR_MASTER_KEY, salt=session_id, info="qr|"+identity_hash+"|"+exp, 32)."""
    if len(session_id) != SESSION_ID_BYTES:
        raise ValueError("session_id debe medir 16 bytes")
    hkdf = HKDF(algorithm=hashes.SHA256(), length=SK_BYTES, salt=session_id, info=info_sesion(identity_hash, exp))
    return hkdf.derive(master_key)


def mac_ventana(sk_session: bytes, ticket_id: str, w: int) -> str:
    """mac = b64u(HMAC-SHA256(SK_session, ticket_id + "|" + str(w)))."""
    mensaje = (ticket_id + "|" + str(w)).encode("utf-8")
    return b64u(hmac.new(sk_session, mensaje, hashlib.sha256).digest())


def nueva_sesion(master_key: bytes, identity_hash: str, now: float | None = None) -> dict:
    """Crea una sesión de QR con la forma de la respuesta de `POST /api/wallet/sesion-qr`."""
    t = time.time() if now is None else now
    session_id = os.urandom(SESSION_ID_BYTES)
    exp = int(t) + DURACION_SESION
    sk = derivar_sk_session(master_key, session_id, identity_hash, exp)
    return {"session_id": b64u(session_id), "exp": exp, "identity_hash": identity_hash, "sk_session": b64u(sk)}


def build_qr(jws: str, ticket_id: str, session: dict, now: float | None = None, w: int | None = None) -> str:
    """Contenido del QR dinámico para la ventana actual (o para `w`, útil en pruebas).

    `session` es la respuesta de `/api/wallet/sesion-qr`: `{session_id, exp, sk_session, ...}`.
    """
    if SEPARADOR in jws:
        raise ValueError("El JWS no puede contener el separador '~'")
    w = ventana(now) if w is None else w
    sk = b64u_decode(session["sk_session"])
    mac = mac_ventana(sk, ticket_id, w)
    return SEPARADOR.join([PREFIJO, jws, session["session_id"], str(int(session["exp"])), str(w), mac])


@dataclass(frozen=True)
class QRDinamico:
    jws: str
    session_id: str
    exp: int
    w: int
    mac: str


def parse_qr(contenido: str) -> QRDinamico:
    """Separa los 6 campos del QR. No verifica nada criptográfico (eso lo hace M6)."""
    partes = contenido.split(SEPARADOR)
    if len(partes) != 6 or partes[0] != PREFIJO:
        raise ValueError("Formato de QR inválido")
    _, jws, session_id, exp, w, mac = partes
    if not (exp.isdigit() and w.isdigit()):
        raise ValueError("exp y w deben ser enteros")
    return QRDinamico(jws=jws, session_id=session_id, exp=int(exp), w=int(w), mac=mac)
