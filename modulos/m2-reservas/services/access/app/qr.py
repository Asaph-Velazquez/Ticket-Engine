"""Lado verificador del QR dinámico (RF-36). Misma fórmula que services/wallet/app/qr.py.

Formato: `B1~<jws>~<session_id>~<exp>~<w>~<mac>`. Cada campo se valida con una expresión regular
estricta ANTES de usarlo, porque todo el contenido del QR lo controla quien lo presenta.
"""
from __future__ import annotations

import hashlib
import hmac
import math
import re
from dataclasses import dataclass

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from boletos_common.encoding import b64u, b64u_decode

VENTANA_SEGUNDOS = 15

_B64U = r"[A-Za-z0-9_-]"
_QR_RE = re.compile(
    rf"^B1~(?P<jws>{_B64U}+\.{_B64U}+\.{_B64U}+)"
    rf"~(?P<sid>{_B64U}{{22}})"          # 16 bytes en base64url sin relleno
    r"~(?P<exp>0|[1-9][0-9]{0,11})"      # decimal canónico: sin ceros a la izquierda ni signo
    r"~(?P<w>0|[1-9][0-9]{0,11})"
    rf"~(?P<mac>{_B64U}{{43}})$"         # 32 bytes de HMAC-SHA256
)


class FormatoQRInvalido(ValueError):
    pass


@dataclass(frozen=True)
class QRDinamico:
    jws: str
    session_id: str
    session_id_bytes: bytes
    exp: int
    w: int
    mac: str


def parse_qr(contenido: str) -> QRDinamico:
    m = _QR_RE.fullmatch(contenido.strip())
    if m is None:
        raise FormatoQRInvalido("Formato de QR inválido")
    sid = b64u_decode(m["sid"])
    if len(sid) != 16:
        raise FormatoQRInvalido("session_id inválido")
    return QRDinamico(jws=m["jws"], session_id=m["sid"], session_id_bytes=sid,
                      exp=int(m["exp"]), w=int(m["w"]), mac=m["mac"])


def ventana(unix_time: float) -> int:
    """w = floor(unix_time / 15) (RF-24)."""
    return math.floor(unix_time / VENTANA_SEGUNDOS)


def derivar_sk_session(master_key: bytes, session_id: bytes, identity_hash: str, exp: int) -> bytes:
    """SK_session = HKDF-SHA256(QR_MASTER_KEY, salt=session_id, info="qr|"+identity_hash+"|"+str(exp), 32).

    M6 la recalcula con el `sub` del JWS ya verificado: la llave queda atada al dueño del boleto.
    """
    info = ("qr|" + identity_hash + "|" + str(exp)).encode("ascii")
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=session_id, info=info).derive(master_key)


def mac_ventana(sk_session: bytes, ticket_id: str, w: int) -> str:
    """b64u(HMAC-SHA256(SK_session, ticket_id + "|" + str(w)))."""
    return b64u(hmac.new(sk_session, (ticket_id + "|" + str(w)).encode("utf-8"), hashlib.sha256).digest())
