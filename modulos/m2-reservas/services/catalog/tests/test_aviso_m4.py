"""Integración general: al bloquear, M2 avisa a M4 (Ticket Engine) con el detalle de la reserva."""
from __future__ import annotations

import hashlib
import hmac
import json
import re
import threading

import pytest
from conftest import ids_asientos

from app import m4
from app.config import get_settings
from app.crypto import leer_lock_token

SECRETO = b"secreto-hmac-de-reservas-de-m4-para-pruebas"
ID_M4 = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$")  # formato de identificadores de M4


@pytest.fixture
def m4_capturado(monkeypatch):
    """M4 simulado: guarda cada POST y responde 202 como el Ticket Engine (pago aún pendiente)."""
    s = get_settings()
    monkeypatch.setattr(s, "ticket_engine_url", "http://ticket-engine:8080")
    monkeypatch.setattr(s, "reservation_hmac_secret", SECRETO)
    recibidos: list[dict] = []
    listo = threading.Event()

    class Resp:
        status_code = 202
        text = '{"status":"PENDING_PAYMENT"}'

    def post(url, content, timeout, headers):
        recibidos.append({"url": url, "cuerpo": content, "headers": headers})
        listo.set()
        return Resp()

    monkeypatch.setattr(m4.httpx, "post", post)
    return recibidos, listo


def test_bloqueo_envia_reserva_firmada_a_m4(client, evento, comprador, m4_capturado):
    recibidos, listo = m4_capturado
    det = client.get(f"/api/eventos/{evento["evento"]["id"]}").json()
    asiento = ids_asientos(det, 1)[0]
    resp = client.post("/api/asientos/bloquear", json={"evento_id": evento["evento"]["id"], "asiento_ids": [asiento]},
                       headers=comprador.headers)
    assert resp.status_code == 200, resp.text
    assert listo.wait(5), "M2 no avisó a M4"

    msg = recibidos[0]
    assert msg["url"] == "http://ticket-engine:8080/webhooks/reservations/confirmed"
    cuerpo = json.loads(msg["cuerpo"])
    jti = leer_lock_token(resp.json()["lock_token"], get_settings().lock_keys)["jti"]
    a = next(x for x in det["asientos"] if x["id"] == asiento)
    assert set(cuerpo) == {"reservationId", "eventId", "seatId", "eventName", "venue", "eventStartsAt", "eventEndsAt"}
    assert cuerpo["reservationId"] == jti and ID_M4.match(cuerpo["reservationId"])
    assert cuerpo["eventId"] == evento["evento"]["id"] and cuerpo["seatId"] == f"{a['fila']}-{a['numero']}"
    assert cuerpo["eventStartsAt"].endswith("Z") and cuerpo["eventStartsAt"] < cuerpo["eventEndsAt"]
    # Firma exacta del contrato de M4: hex(HMAC-SHA256(secreto, timestamp + "." + bytes del body)).
    ts = msg["headers"]["X-Reservation-Timestamp"]
    esperada = hmac.new(SECRETO, ts.encode() + b"." + msg["cuerpo"], hashlib.sha256).hexdigest()
    assert hmac.compare_digest(msg["headers"]["X-Reservation-Signature"], esperada)


def test_bloqueo_de_varios_asientos_envia_un_mensaje_por_asiento(client, evento, comprador, m4_capturado):
    recibidos, _ = m4_capturado
    det = client.get(f"/api/eventos/{evento["evento"]["id"]}").json()
    ids = ids_asientos(det, 2)
    resp = client.post("/api/asientos/bloquear", json={"evento_id": evento["evento"]["id"], "asiento_ids": ids},
                       headers=comprador.headers)
    assert resp.status_code == 200, resp.text
    for _ in range(50):
        if len(recibidos) >= 2:
            break
        threading.Event().wait(0.1)
    reservas = sorted(json.loads(m["cuerpo"])["reservationId"] for m in recibidos)
    jti = leer_lock_token(resp.json()["lock_token"], get_settings().lock_keys)["jti"]
    assert reservas == [f"{jti}:1", f"{jti}:2"] and all(ID_M4.match(r) for r in reservas)


def test_sin_url_de_m4_no_se_envia_nada(client, evento, comprador, monkeypatch):
    monkeypatch.setattr(get_settings(), "ticket_engine_url", "")
    llamadas = []
    monkeypatch.setattr(m4.httpx, "post", lambda *a, **k: llamadas.append(a))
    det = client.get(f"/api/eventos/{evento["evento"]["id"]}").json()
    resp = client.post("/api/asientos/bloquear",
                       json={"evento_id": evento["evento"]["id"], "asiento_ids": ids_asientos(det, 1)}, headers=comprador.headers)
    assert resp.status_code == 200 and llamadas == []
