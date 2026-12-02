"""Contrato §7: SK_session = HKDF-SHA256(QR_MASTER_KEY, salt=session_id, info="qr|"+identity_hash+"|"+exp, 32)."""
import base64
import hashlib
import hmac
import os
import time
import uuid

import pytest

from app import clients
from boletos_common.encoding import b64u_decode
from boletos_common.testing import make_token

IDENTITY_HASH = hashlib.sha256(b"usuario-de-prueba").hexdigest()


def hkdf_rfc5869(ikm: bytes, salt: bytes, info: bytes, length: int) -> bytes:
    """HKDF escrito a mano con hmac de la biblioteca estándar (RFC 5869 §2.2–2.3).

    Implementación independiente de `cryptography` para comprobar que el servicio aplica
    exactamente la fórmula del contrato y no otra variante.
    """
    prk = hmac.new(salt, ikm, hashlib.sha256).digest()           # Extract
    okm, t, i = b"", b"", 1
    while len(okm) < length:                                     # Expand
        t = hmac.new(prk, t + info + bytes([i]), hashlib.sha256).digest()
        okm += t
        i += 1
    return okm[:length]


def test_hkdf_de_referencia_cumple_vector_rfc5869():
    # RFC 5869, Test Case 1
    okm = hkdf_rfc5869(bytes([0x0B] * 22), bytes(range(13)), bytes(range(0xF0, 0xFA)), 42)
    assert okm.hex() == ("3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf"
                         "34007208d5b887185865")


def _auth(sub=None):
    return {"Authorization": f"Bearer {make_token(sub=sub or str(uuid.uuid4()))}"}


def test_sesion_qr_deriva_sk_segun_contrato(client, monkeypatch):
    pedidos = []
    monkeypatch.setattr(clients, "get_identity_hash", lambda uid: pedidos.append(uid) or IDENTITY_HASH)
    usuario = str(uuid.uuid4())
    antes = int(time.time())
    r = client.post("/api/wallet/sesion-qr", headers=_auth(usuario))
    assert r.status_code == 200, r.text
    s = r.json()
    assert pedidos == [usuario]  # el identity_hash se pide para el sub del JWT, no para un dato del cliente
    assert s["identity_hash"] == IDENTITY_HASH

    session_id = b64u_decode(s["session_id"])
    assert len(session_id) == 16
    assert antes + 12 * 3600 <= s["exp"] <= int(time.time()) + 12 * 3600

    master = base64.b64decode(os.environ["QR_MASTER_KEY"])
    info = ("qr|" + IDENTITY_HASH + "|" + str(s["exp"])).encode()
    esperado = hkdf_rfc5869(master, session_id, info, 32)
    assert b64u_decode(s["sk_session"]) == esperado


def test_cada_sesion_es_distinta(client, monkeypatch):
    monkeypatch.setattr(clients, "get_identity_hash", lambda uid: IDENTITY_HASH)
    a = client.post("/api/wallet/sesion-qr", headers=_auth()).json()
    b = client.post("/api/wallet/sesion-qr", headers=_auth()).json()
    assert a["session_id"] != b["session_id"] and a["sk_session"] != b["sk_session"]


def test_sesion_qr_exige_token(client):
    assert client.post("/api/wallet/sesion-qr").status_code == 401


def test_sesion_qr_identidad_caida(client, monkeypatch):
    def caido(uid):
        raise clients.ServicioNoDisponible("caído")

    monkeypatch.setattr(clients, "get_identity_hash", caido)
    assert client.post("/api/wallet/sesion-qr", headers=_auth()).status_code == 503


@pytest.mark.parametrize("malo", ["no-hex", "ab" * 31 + "|x", ""])
def test_sesion_qr_rechaza_identity_hash_malformado(client, monkeypatch, malo):
    # Un "|" dentro de identity_hash haría ambigua la cadena `info` de HKDF.
    monkeypatch.setattr(clients, "get_identity_hash", lambda uid: malo)
    assert client.post("/api/wallet/sesion-qr", headers=_auth()).status_code == 503
