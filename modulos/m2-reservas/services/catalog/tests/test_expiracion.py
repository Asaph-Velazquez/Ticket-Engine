"""RF-48: expiración de bloqueos (TTL de Redis + barrido cada ~3 s) y sus carreras."""
from __future__ import annotations

import base64
import hashlib
import hmac
import time
import uuid

import pytest
from conftest import estado_bd, ids_asientos, recibir_ws

from boletos_common.canonical import canonical_json
from boletos_common.encoding import b64u_decode


def _bloquear(client, eid, ids, headers):
    resp = client.post("/api/asientos/bloquear", json={"evento_id": eid, "asiento_ids": ids}, headers=headers)
    assert resp.status_code == 200, resp.text
    return resp.json()


def _esperar(cond, timeout: float = 6.0) -> bool:
    fin = time.time() + timeout
    while time.time() < fin:
        if cond():
            return True
        time.sleep(0.1)
    return cond()


def test_expiracion_real_por_ttl_y_aviso_por_ws(client, evento, comprador, otro_comprador, internal_headers,
                                                monkeypatch, r):
    """TTL de 1 s: Redis olvida el lock solo, el barrido de fondo regresa el asiento a DISPONIBLE y lo anuncia."""
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "lock_ttl", 1)
    eid = evento["evento"]["id"]
    ids = ids_asientos(evento, 2)
    with client.websocket_connect(f"/ws/eventos/{eid}") as ws:
        key = base64.b64decode(recibir_ws(ws)["map_key"])
        recibir_ws(ws)
        lock = _bloquear(client, eid, ids, comprador.headers)
        assert [recibir_ws(ws)["payload"]["estado"] for _ in ids] == ["BLOQUEADO", "BLOQUEADO"]
        assert _esperar(lambda: all(estado_bd(a)["estado"] == "DISPONIBLE" for a in ids))
        avisos = [recibir_ws(ws) for _ in ids]
        for m in avisos:
            assert m["payload"]["estado"] == "DISPONIBLE" and m["payload"]["version"] == 2
            esperado = hmac.new(key, canonical_json(m["payload"]), hashlib.sha256).digest()
            assert hmac.compare_digest(esperado, b64u_decode(m["sig"]))
    assert all(r.get(f"lock:{eid}:{a}") is None for a in ids)
    v = client.post("/internal/lock-tokens/verify", json={"lock_token": lock["lock_token"]},
                    headers=internal_headers).json()
    assert v["valid"] is False and v["motivo"] == "El bloqueo expiró"
    # Otro comprador ya puede tomarlos
    monkeypatch.setattr(get_settings(), "lock_ttl", 600)
    _bloquear(client, eid, ids, otro_comprador.headers)


def test_barrido_directo_respeta_vigentes_y_vendidos(client, evento, comprador, otro_comprador, internal_headers, r):
    from app.barrido import barrer_una_vez

    eid = evento["evento"]["id"]
    vencido, vigente, vendido = ids_asientos(evento, 3)
    _bloquear(client, eid, [vencido], comprador.headers)
    _bloquear(client, eid, [vigente], otro_comprador.headers)
    _bloquear(client, eid, [vendido], otro_comprador.headers)
    client.post("/internal/asientos/vendido", json={"evento_id": eid, "asiento_id": vendido,
                                                    "ticket_id": str(uuid.uuid4())}, headers=internal_headers)
    r.delete(f"lock:{eid}:{vencido}")  # simula que el TTL venció
    barrer_una_vez()
    assert _esperar(lambda: estado_bd(vencido)["estado"] == "DISPONIBLE")  # (el barrido de fondo también corre)
    assert estado_bd(vencido)["bloqueado_por"] is None and estado_bd(vencido)["version"] == 2
    assert estado_bd(vigente)["estado"] == "BLOQUEADO" and estado_bd(vigente)["version"] == 1
    assert estado_bd(vendido)["estado"] == "VENDIDO"
    barrer_una_vez()  # repetir no cambia nada (idempotente)
    assert estado_bd(vencido)["version"] == 2 and estado_bd(vigente)["version"] == 1


@pytest.fixture
def sin_barrido_de_fondo(monkeypatch):
    """Pausa la tarea periódica para controlar el intercalado a mano (la tarea busca `barrer_una_vez` en cada
    vuelta, así que basta con sustituirla)."""
    import app.barrido

    monkeypatch.setattr(app.barrido, "barrer_una_vez", lambda: 0)
    time.sleep(0.7)  # deja terminar una vuelta que ya estuviera en curso


def test_barrido_no_pisa_un_bloqueo_nuevo(client, evento, comprador, otro_comprador, r, sin_barrido_de_fondo):
    """Carrera: el barrido leyó la fila (lock viejo de A) y, antes de actualizarla, B bloqueó el asiento. El UPDATE
    condicionado a la versión leída no debe deshacer el bloqueo de B."""
    from app.db import get_session_factory
    from app.locks import get_almacen
    from app.servicio import reconciliar

    eid = evento["evento"]["id"]
    a = ids_asientos(evento, 1)[0]
    _bloquear(client, eid, [a], comprador.headers)
    r.delete(f"lock:{eid}:{a}")  # el lock de A venció

    alm = get_almacen()
    valores_originales = alm.valores
    intercalado = {"hecho": False}

    def valores_con_carrera(evento_id, asiento_ids):
        # Justo después de que el barrido leyó la BD, B bloquea el asiento (Redis + BD).
        if not intercalado["hecho"] and a in asiento_ids:
            intercalado["hecho"] = True
            _bloquear(client, eid, [a], otro_comprador.headers)
        return valores_originales(evento_id, asiento_ids)

    alm.valores = valores_con_carrera
    try:
        with get_session_factory()() as db:
            reconciliar(db, alm, evento_id=eid, asiento_ids=[a])
    finally:
        alm.valores = valores_originales
    assert intercalado["hecho"]
    fila = estado_bd(a)
    assert fila["estado"] == "BLOQUEADO" and fila["bloqueado_por"] == otro_comprador.sub
    assert r.get(f"lock:{eid}:{a}").startswith(otro_comprador.sub)


def test_tarea_de_barrido_activa(client):
    nombres = {t.get_name() for t in client.app.state.tareas if not t.done()}
    assert {"bus-eventos", "barrido-expirados"} <= nombres
