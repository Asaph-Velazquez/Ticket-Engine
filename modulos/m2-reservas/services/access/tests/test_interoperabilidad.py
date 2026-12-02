"""El QR que genera la implementación de referencia de M5 (services/wallet/app/qr.py) lo acepta M6."""
import importlib.util
import os
import sys
import time

import pytest

import helpers
from conftest import REPO

RUTA_QR_WALLET = REPO / "services" / "wallet" / "app" / "qr.py"


@pytest.fixture(scope="module")
def qr_wallet():
    if not RUTA_QR_WALLET.exists():
        pytest.skip("services/wallet no está en este checkout")
    # Se carga por ruta con otro nombre: los dos servicios usan el paquete `app` y chocarían.
    spec = importlib.util.spec_from_file_location("wallet_qr_referencia", RUTA_QR_WALLET)
    modulo = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = modulo  # @dataclass lo necesita registrado
    spec.loader.exec_module(modulo)
    yield modulo
    sys.modules.pop(spec.name, None)


def test_qr_de_m5_es_valido_en_m6(qr_wallet, validar, pki, evento_id):
    b = helpers.emitir(pki, evento_id)
    sesion = qr_wallet.nueva_sesion(helpers.master_key(), b.payload["sub"])  # lo que respondería /sesion-qr
    contenido = qr_wallet.build_qr(b.jws, b.ticket_id, sesion)
    r = validar(contenido, evento_id)
    assert r.json()["veredicto"] == "Válido"


def test_formula_independiente_coincide_con_m5(qr_wallet):
    sid = os.urandom(16)
    idh, exp, now = "ab" * 32, int(time.time()) + 100, time.time()
    sesion = {"session_id": helpers.b64u(sid), "exp": exp,
              "sk_session": helpers.b64u(qr_wallet.derivar_sk_session(helpers.master_key(), sid, idh, exp))}
    assert qr_wallet.build_qr("h.p.s", "t-1", sesion, now=now) == helpers.construir_qr(
        "h.p.s", "t-1", idh, now=now, exp=exp, session_id=sid)


def test_qr_de_m5_con_ventana_vieja_es_replay(qr_wallet, validar, pki, evento_id):
    b = helpers.emitir(pki, evento_id)
    sesion = qr_wallet.nueva_sesion(helpers.master_key(), b.payload["sub"])
    viejo = qr_wallet.build_qr(b.jws, b.ticket_id, sesion, now=time.time() - 45)
    assert validar(viejo, evento_id).json()["veredicto"] == "Replay"
