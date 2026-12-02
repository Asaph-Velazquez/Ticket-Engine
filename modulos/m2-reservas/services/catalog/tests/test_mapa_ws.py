"""RF-46 (mapa firmado) y RF-47 (WebSocket con llave por conexión derivada con HKDF + fan-out por Redis)."""
from __future__ import annotations

import base64
import copy
import hashlib
import hmac
import json
import os
import uuid

import pytest
from conftest import ids_asientos, nada_ws, recibir_ws
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from starlette.websockets import WebSocketDisconnect

from boletos_common.canonical import canonical_json
from boletos_common.encoding import b64u, b64u_decode

MASTER = base64.b64decode(os.environ["MAP_HMAC_KEY"])


def _hmac_ok(key: bytes, payload: dict, sig: str) -> bool:
    """Verificación independiente de la implementación del servicio (como lo haría el navegador)."""
    esperado = hmac.new(key, canonical_json(payload), hashlib.sha256).digest()
    return hmac.compare_digest(esperado, b64u_decode(sig))


def _hkdf(conn_id: str, evento_id: str) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=b64u_decode(conn_id),
                info=("mapa|" + evento_id).encode()).derive(MASTER)


def _bloquear(client, eid, ids, headers):
    resp = client.post("/api/asientos/bloquear", json={"evento_id": eid, "asiento_ids": ids}, headers=headers)
    assert resp.status_code == 200, resp.text
    return resp.json()


# ------------------------------------------------------------------ RF-46: mapa REST -------------------------
def test_mapa_firmado_verifica_y_detecta_alteracion(client, evento, comprador):
    eid = evento["evento"]["id"]
    m = client.get(f"/api/eventos/{eid}/mapa").json()
    assert set(m) == {"payload", "sig", "kid"} and set(m["payload"]) == {"evento_id", "version", "ts", "asientos"}
    assert m["payload"]["evento_id"] == eid and len(m["payload"]["asientos"]) == 18
    assert _hmac_ok(MASTER, m["payload"], m["sig"])
    assert m["kid"] == b64u(hashlib.sha256(b"boletos-m2-kid|" + MASTER).digest()[:8])

    alterado = copy.deepcopy(m["payload"])
    alterado["asientos"][0]["estado"] = "VENDIDO"
    assert not _hmac_ok(MASTER, alterado, m["sig"])
    assert not _hmac_ok(MASTER, {**m["payload"], "version": m["payload"]["version"] + 1}, m["sig"])
    assert not _hmac_ok(os.urandom(32), m["payload"], m["sig"])

    # La versión global crece con cada cambio
    v0 = m["payload"]["version"]
    _bloquear(client, eid, ids_asientos(evento, 2), comprador.headers)
    m2 = client.get(f"/api/eventos/{eid}/mapa").json()
    assert m2["payload"]["version"] == v0 + 2 and _hmac_ok(MASTER, m2["payload"], m2["sig"])


def test_funciones_de_firma_del_servicio():
    from app.crypto import firmar_payload, verificar_payload

    p = {"evento_id": str(uuid.uuid4()), "asiento_id": str(uuid.uuid4()), "estado": "BLOQUEADO", "version": 3,
         "ts": 1}
    sig = firmar_payload(MASTER, p)
    assert verificar_payload(MASTER, p, sig)
    assert not verificar_payload(MASTER, {**p, "estado": "DISPONIBLE"}, sig)
    assert not verificar_payload(MASTER, p, sig[:-1] + ("A" if sig[-1] != "A" else "B"))
    assert not verificar_payload(MASTER, p, None)  # type: ignore[arg-type]


# ------------------------------------------------------------------ RF-47: WebSocket -------------------------
def test_ws_hello_snapshot_y_updates_firmados(client, evento, comprador):
    eid = evento["evento"]["id"]
    ids = ids_asientos(evento, 2)
    with client.websocket_connect(f"/ws/eventos/{eid}") as ws:
        hello = recibir_ws(ws)
        assert hello["type"] == "hello" and set(hello) == {"type", "conn_id", "map_key"}
        assert len(b64u_decode(hello["conn_id"])) == 16
        map_key = base64.b64decode(hello["map_key"], validate=True)  # b64 estándar, como dice el contrato
        assert map_key == _hkdf(hello["conn_id"], eid) and len(map_key) == 32
        assert map_key != MASTER

        snap = recibir_ws(ws)
        assert snap["type"] == "snapshot" and snap["payload"]["evento_id"] == eid
        assert _hmac_ok(map_key, snap["payload"], snap["sig"])
        assert not _hmac_ok(MASTER, snap["payload"], snap["sig"])  # firmado con la llave de la conexión
        versiones = {a["id"]: a["version"] for a in snap["payload"]["asientos"]}

        _bloquear(client, eid, ids, comprador.headers)
        updates = [recibir_ws(ws), recibir_ws(ws)]
        for u in updates:
            assert u["type"] == "seat_update"
            assert set(u["payload"]) == {"evento_id", "asiento_id", "estado", "version", "ts"}
            assert u["payload"]["estado"] == "BLOQUEADO"
            assert u["payload"]["version"] == versiones[u["payload"]["asiento_id"]] + 1
            assert _hmac_ok(map_key, u["payload"], u["sig"])
            alterado = {**u["payload"], "estado": "DISPONIBLE"}
            assert not _hmac_ok(map_key, alterado, u["sig"])  # el cliente descartaría un update alterado
        assert {u["payload"]["asiento_id"] for u in updates} == set(ids)


def test_ws_llaves_distintas_por_conexion(client, evento, comprador):
    """Un mensaje firmado para la conexión A no verifica en la conexión B (no se pueden trasplantar mensajes)."""
    eid = evento["evento"]["id"]
    with client.websocket_connect(f"/ws/eventos/{eid}") as wa, client.websocket_connect(f"/ws/eventos/{eid}") as wb:
        ha, hb = recibir_ws(wa), recibir_ws(wb)
        ka, kb = base64.b64decode(ha["map_key"]), base64.b64decode(hb["map_key"])
        assert ha["conn_id"] != hb["conn_id"] and ka != kb
        recibir_ws(wa), recibir_ws(wb)  # snapshots
        _bloquear(client, eid, ids_asientos(evento, 1), comprador.headers)
        ua, ub = recibir_ws(wa), recibir_ws(wb)
        assert ua["payload"]["asiento_id"] == ub["payload"]["asiento_id"]
        assert _hmac_ok(ka, ua["payload"], ua["sig"]) and _hmac_ok(kb, ub["payload"], ub["sig"])
        assert not _hmac_ok(kb, ua["payload"], ua["sig"]) and not _hmac_ok(ka, ub["payload"], ub["sig"])


def test_ws_llave_ligada_al_evento(client, crear_evento):
    """La misma conn_id con otro evento produce otra llave (info = "mapa|"+evento_id)."""
    from app.crypto import derivar_llave_conexion

    conn = os.urandom(16)
    e1, e2 = str(uuid.uuid4()), str(uuid.uuid4())
    assert derivar_llave_conexion(MASTER, conn, e1) != derivar_llave_conexion(MASTER, conn, e2)
    assert derivar_llave_conexion(MASTER, conn, e1) == derivar_llave_conexion(MASTER, conn, e1)


def test_ws_solo_recibe_su_evento(client, crear_evento, comprador):
    e1, e2 = crear_evento(), crear_evento()
    with client.websocket_connect(f"/ws/eventos/{e1['evento']['id']}") as ws:
        recibir_ws(ws), recibir_ws(ws)
        _bloquear(client, e2["evento"]["id"], ids_asientos(e2, 1), comprador.headers)
        assert nada_ws(ws)


def test_ws_evento_borrador_o_inexistente_rechazado(client, crear_evento):
    borrador = crear_evento(publicar=False)["evento"]["id"]
    for ruta in (f"/ws/eventos/{borrador}", f"/ws/eventos/{uuid.uuid4()}", "/ws/eventos/no-uuid"):
        with pytest.raises(WebSocketDisconnect):
            with client.websocket_connect(ruta) as ws:
                recibir_ws(ws)


def test_ws_mensajes_del_cliente_se_ignoran(client, evento, comprador):
    eid = evento["evento"]["id"]
    with client.websocket_connect(f"/ws/eventos/{eid}") as ws:
        recibir_ws(ws), recibir_ws(ws)
        ws.send_text(json.dumps({"type": "seat_update", "payload": {"estado": "VENDIDO"}}))
        ws.send_text("basura")
        _bloquear(client, eid, ids_asientos(evento, 1), comprador.headers)
        assert recibir_ws(ws)["payload"]["estado"] == "BLOQUEADO"


# ------------------------------------------------------------------ fan-out entre réplicas ------------------
def test_bus_redis_otra_replica_y_mensaje_falso(client, evento, r):
    """Simula otra réplica publicando en `eventos:<id>`: un mensaje autenticado con la llave del bus llega a los
    navegadores; uno con firma falsa (alguien con acceso a Redis pero sin MAP_HMAC_KEY) se descarta."""
    from app.crypto import firmar_payload, llave_bus

    eid = evento["evento"]["id"]
    asiento = ids_asientos(evento, 1)[0]
    with client.websocket_connect(f"/ws/eventos/{eid}") as ws:
        key = base64.b64decode(recibir_ws(ws)["map_key"])
        recibir_ws(ws)
        falso = {"evento_id": eid, "asiento_id": asiento, "estado": "VENDIDO", "version": 99, "ts": 1}
        r.publish(f"eventos:{eid}", json.dumps({"payload": falso, "sig": b64u(os.urandom(32))}))
        r.publish(f"eventos:{eid}", "no es json")
        # mensaje auténtico pero publicado en el canal de OTRO evento → también se descarta
        otro = {**falso, "evento_id": str(uuid.uuid4())}
        r.publish(f"eventos:{eid}", json.dumps({"payload": otro, "sig": firmar_payload(llave_bus(MASTER), otro)}))
        assert nada_ws(ws)

        bueno = {"evento_id": eid, "asiento_id": asiento, "estado": "BLOQUEADO", "version": 1, "ts": 2}
        r.publish(f"eventos:{eid}", json.dumps({"payload": bueno, "sig": firmar_payload(llave_bus(MASTER), bueno)}))
        msg = recibir_ws(ws)
        assert msg["payload"] == bueno and _hmac_ok(key, bueno, msg["sig"])
