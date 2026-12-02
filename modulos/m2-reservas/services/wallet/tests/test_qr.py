"""RF-23/RF-24: implementación de referencia del QR dinámico (app/qr.py)."""
import hashlib
import hmac
import os

import pytest

from app import qr
from boletos_common.encoding import b64u, b64u_decode

MASTER = os.urandom(32)
IDH = "cd" * 32


def test_matematica_de_ventanas():
    assert qr.ventana(0) == 0
    assert qr.ventana(14.999) == 0
    assert qr.ventana(15) == 1
    assert qr.ventana(1_700_000_007) == 1_700_000_007 // 15
    assert qr.segundos_restantes(30) == 15
    assert qr.segundos_restantes(44.5) == pytest.approx(0.5)


def test_build_qr_formato_y_mac():
    sesion = qr.nueva_sesion(MASTER, IDH, now=1_700_000_000)
    assert sesion["exp"] == 1_700_000_000 + 12 * 3600
    jws = "aaa.bbb.ccc"
    contenido = qr.build_qr(jws, "t-1", sesion, now=1_700_000_031)
    partes = contenido.split("~")
    assert partes[:5] == ["B1", jws, sesion["session_id"], str(sesion["exp"]), str(1_700_000_031 // 15)]

    sk = qr.derivar_sk_session(MASTER, b64u_decode(sesion["session_id"]), IDH, sesion["exp"])
    esperado = b64u(hmac.new(sk, f"t-1|{1_700_000_031 // 15}".encode(), hashlib.sha256).digest())
    assert partes[5] == esperado

    leido = qr.parse_qr(contenido)
    assert (leido.jws, leido.exp, leido.w, leido.mac) == (jws, sesion["exp"], 1_700_000_031 // 15, esperado)


def test_el_qr_cambia_cada_ventana():
    sesion = qr.nueva_sesion(MASTER, IDH)
    a = qr.build_qr("a.b.c", "t", sesion, now=1000 * 15)
    b = qr.build_qr("a.b.c", "t", sesion, now=1000 * 15 + 14)
    c = qr.build_qr("a.b.c", "t", sesion, now=1001 * 15)
    assert a == b and a != c


def test_llave_ligada_a_identidad_y_exp():
    sid = os.urandom(16)
    base = qr.derivar_sk_session(MASTER, sid, IDH, 100)
    assert qr.derivar_sk_session(MASTER, sid, "ce" * 32, 100) != base   # otro usuario
    assert qr.derivar_sk_session(MASTER, sid, IDH, 101) != base         # exp alterado
    assert qr.derivar_sk_session(MASTER, os.urandom(16), IDH, 100) != base


@pytest.mark.parametrize("contenido", ["", "B2~a.b.c~s~1~2~m", "B1~a.b.c~s~1~2", "B1~a.b.c~s~x~2~m"])
def test_parse_qr_rechaza_formatos_invalidos(contenido):
    with pytest.raises(ValueError):
        qr.parse_qr(contenido)


def test_info_rechaza_inyeccion_de_separador():
    with pytest.raises(ValueError):
        qr.info_sesion("ab" * 31 + "|1", 5)
