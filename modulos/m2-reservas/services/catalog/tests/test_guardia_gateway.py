"""Guardia del gateway (boletos_common.app.GatewayGuard).

En Azure (entornos express) cada servicio tiene URL pública. Con GATEWAY_SHARED_KEY definida, el
servicio solo atiende a quien trae la llave del gateway o la llave interna. Sin ella no hace nada.
"""
from __future__ import annotations

import os

import pytest
from starlette.websockets import WebSocketDisconnect

LLAVE = "llave-del-gateway-de-pruebas-0123456789abcdef"


@pytest.fixture
def con_guardia(monkeypatch):
    monkeypatch.setenv("GATEWAY_SHARED_KEY", LLAVE)


def test_sin_llave_configurada_no_cambia_nada(client):
    assert client.get("/api/eventos").status_code == 200


def test_sin_llave_se_rechaza(client, con_guardia):
    r = client.get("/api/eventos")
    assert r.status_code == 403
    assert r.headers["cache-control"] == "no-store"
    assert "gateway" in r.json()["detail"]


@pytest.mark.parametrize("valor", ["", "otra", LLAVE[:-1], LLAVE + "x"])
def test_llave_incorrecta_se_rechaza(client, con_guardia, valor):
    assert client.get("/api/eventos", headers={"X-Gateway-Key": valor}).status_code == 403


def test_llave_del_gateway_pasa(client, con_guardia):
    assert client.get("/api/eventos", headers={"X-Gateway-Key": LLAVE}).status_code == 200


def test_llave_interna_pasa(client, con_guardia, internal_headers):
    assert client.get("/api/eventos", headers=internal_headers).status_code == 200


def test_llave_interna_no_sirve_como_llave_del_gateway(client, con_guardia):
    r = client.get("/api/eventos", headers={"X-Gateway-Key": os.environ["INTERNAL_API_KEY"]})
    assert r.status_code == 403


def test_health_queda_libre_para_las_sondas(client, con_guardia):
    assert client.get("/health").status_code == 200


def test_websocket_sin_llave_se_cierra(client, con_guardia):
    with pytest.raises(WebSocketDisconnect) as exc:
        with client.websocket_connect("/ws/eventos/00000000-0000-0000-0000-000000000000") as ws:
            ws.receive_text()
    assert exc.value.code == 1008
