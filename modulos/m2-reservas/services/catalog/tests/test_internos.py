"""Endpoints internos (M3, M4, M6) y RF-48: liberación por pago fallido y VENDIDO definitivo."""
from __future__ import annotations

import uuid

import pytest
from conftest import estado_bd, ids_asientos
from sqlalchemy import text


def _bloquear(client, eid, ids, headers):
    resp = client.post("/api/asientos/bloquear", json={"evento_id": eid, "asiento_ids": ids}, headers=headers)
    assert resp.status_code == 200, resp.text
    return resp.json()


def _vendido(client, internal_headers, eid, asiento, ticket=None, **extra):
    return client.post("/internal/asientos/vendido",
                       json={"evento_id": eid, "asiento_id": asiento, "ticket_id": ticket or str(uuid.uuid4()),
                             **extra}, headers=internal_headers)


# ------------------------------------------------------------------ autenticación servicio a servicio ----------
RUTAS_INTERNAS = [
    ("post", "/internal/lock-tokens/verify", {"lock_token": "x"}),
    ("post", "/internal/asientos/liberar", {"evento_id": str(uuid.uuid4()), "asiento_ids": [str(uuid.uuid4())],
                                            "motivo": "pago_fallido"}),
    ("post", "/internal/asientos/vendido", {"evento_id": str(uuid.uuid4()), "asiento_id": str(uuid.uuid4()),
                                            "ticket_id": str(uuid.uuid4())}),
    ("get", f"/internal/eventos/{uuid.uuid4()}/capacidad", None),
]


@pytest.mark.parametrize("metodo,ruta,cuerpo", RUTAS_INTERNAS)
@pytest.mark.parametrize("headers", [{}, {"X-Internal-Key": "incorrecta"}, {"X-Internal-Key": ""}])
def test_internos_exigen_llave(client, metodo, ruta, cuerpo, headers):
    resp = getattr(client, metodo)(ruta, headers=headers, **({"json": cuerpo} if cuerpo else {}))
    assert resp.status_code == 401 and resp.json()["detail"] == "Llamada interna no autorizada"


def test_internos_no_aceptan_jwt_de_admin(client, admin_headers):
    resp = client.get(f"/internal/eventos/{uuid.uuid4()}/capacidad", headers=admin_headers)
    assert resp.status_code == 401


# ------------------------------------------------------------------ liberar por pago fallido (RF-48) ----------
def test_liberar_por_pago_fallido_contrato_minimo(client, evento, comprador, internal_headers, r):
    eid = evento["evento"]["id"]
    ids = ids_asientos(evento, 2)
    lock = _bloquear(client, eid, ids, comprador.headers)
    resp = client.post("/internal/asientos/liberar", json={"evento_id": eid, "asiento_ids": ids,
                                                           "motivo": "payment_intent.payment_failed"},
                       headers=internal_headers)
    assert resp.status_code == 200 and sorted(resp.json()["liberados"]) == sorted(ids)
    assert all(estado_bd(a)["estado"] == "DISPONIBLE" for a in ids)
    assert all(r.get(f"lock:{eid}:{a}") is None for a in ids)
    assert r.zcard(f"uheld:{eid}:{comprador.sub}") == 0  # el cupo anti-acaparamiento se recupera
    v = client.post("/internal/lock-tokens/verify", json={"lock_token": lock["lock_token"]},
                    headers=internal_headers).json()
    assert v["valid"] is False and v["lock_held"] is False


def test_liberar_con_lock_token_no_toca_bloqueo_ajeno(client, evento, comprador, otro_comprador, internal_headers, r):
    """Carrera real: el bloqueo de A venció, B tomó el asiento, y el pago de A falla tarde. Con lock_token, M2 solo
    suelta el bloqueo de A, nunca el de B."""
    eid = evento["evento"]["id"]
    ids = ids_asientos(evento, 2)
    tok_a = _bloquear(client, eid, ids, comprador.headers)["lock_token"]
    client.post("/api/asientos/liberar", json={"lock_token": tok_a}, headers=comprador.headers)  # "venció"
    _bloquear(client, eid, ids, otro_comprador.headers)
    resp = client.post("/internal/asientos/liberar", json={"evento_id": eid, "asiento_ids": ids, "motivo": "fallo",
                                                           "lock_token": tok_a}, headers=internal_headers)
    assert resp.status_code == 200 and resp.json()["liberados"] == []
    assert all(estado_bd(a)["bloqueado_por"] == otro_comprador.sub for a in ids)
    assert all(r.get(f"lock:{eid}:{a}").startswith(otro_comprador.sub) for a in ids)
    # Igual con usuario_id
    resp = client.post("/internal/asientos/liberar", json={"evento_id": eid, "asiento_ids": ids, "motivo": "fallo",
                                                           "usuario_id": comprador.sub}, headers=internal_headers)
    assert resp.json()["liberados"] == [] and all(estado_bd(a)["estado"] == "BLOQUEADO" for a in ids)


def test_liberar_interno_con_token_falso(client, evento, internal_headers):
    eid = evento["evento"]["id"]
    resp = client.post("/internal/asientos/liberar", json={"evento_id": eid, "asiento_ids": ids_asientos(evento, 1),
                                                           "motivo": "x", "lock_token": "a.b"}, headers=internal_headers)
    assert resp.status_code == 400


# ------------------------------------------------------------------ VENDIDO definitivo (RF-48) ----------------
def test_vendido_es_definitivo(client, evento, comprador, otro_comprador, internal_headers, r):
    from app.barrido import barrer_una_vez

    eid = evento["evento"]["id"]
    a, b = ids_asientos(evento, 2)
    lock = _bloquear(client, eid, [a, b], comprador.headers)
    ticket = str(uuid.uuid4())
    resp = _vendido(client, internal_headers, eid, a, ticket, lock_token=lock["lock_token"])
    assert resp.status_code == 200 and resp.json()["estado"] == "VENDIDO" and resp.json()["version"] == 2
    assert estado_bd(a)["ticket_id"] == ticket and r.get(f"lock:{eid}:{a}") is None

    # Idempotente con el mismo ticket; otro ticket → 409
    assert _vendido(client, internal_headers, eid, a, ticket).status_code == 200
    assert _vendido(client, internal_headers, eid, a, str(uuid.uuid4())).status_code == 409
    # El mismo ticket no puede quedar en dos asientos
    assert _vendido(client, internal_headers, eid, b, ticket).status_code == 409

    # Nada lo regresa: liberación del dueño, liberación interna, barrido, ni borrar llaves en Redis
    client.post("/api/asientos/liberar", json={"lock_token": lock["lock_token"]}, headers=comprador.headers)
    client.post("/internal/asientos/liberar", json={"evento_id": eid, "asiento_ids": [a], "motivo": "x"},
                headers=internal_headers)
    r.delete(f"lock:{eid}:{a}")
    barrer_una_vez()
    assert estado_bd(a)["estado"] == "VENDIDO" and estado_bd(a)["ticket_id"] == ticket
    # Ni un nuevo bloqueo
    resp = client.post("/api/asientos/bloquear", json={"evento_id": eid, "asiento_ids": [a]},
                       headers=otro_comprador.headers)
    assert resp.status_code == 409 and r.get(f"lock:{eid}:{a}") is None


def test_trigger_impide_revertir_vendido_en_bd(client, evento, comprador, internal_headers):
    """Defensa en profundidad: aunque un bug intentara un UPDATE/DELETE directo, PostgreSQL lo rechaza."""
    from sqlalchemy.exc import IntegrityError

    from app.db import get_engine

    eid = evento["evento"]["id"]
    a = ids_asientos(evento, 1)[0]
    _bloquear(client, eid, [a], comprador.headers)
    _vendido(client, internal_headers, eid, a)
    for sql in ("UPDATE asiento SET estado='DISPONIBLE', ticket_id=NULL WHERE id=:a",
                "UPDATE asiento SET ticket_id=gen_random_uuid() WHERE id=:a",
                "DELETE FROM asiento WHERE id=:a"):
        with pytest.raises(IntegrityError, match="VENDIDO"):
            with get_engine().begin() as conn:
                conn.execute(text(sql), {"a": a})
    assert estado_bd(a)["estado"] == "VENDIDO"


def test_compra_multiple_lock_held_tras_vender_el_primero(client, evento, comprador, internal_headers):
    """M4 marca los asientos uno por uno; el lock_token debe seguir verificando para los que faltan."""
    eid = evento["evento"]["id"]
    a, b = ids_asientos(evento, 2)
    tok = _bloquear(client, eid, [a, b], comprador.headers)["lock_token"]
    _vendido(client, internal_headers, eid, a)  # sin lock_token: usa el jti vigente del asiento
    v = client.post("/internal/lock-tokens/verify", json={"lock_token": tok}, headers=internal_headers).json()
    assert v["valid"] is True and v["lock_held"] is True
    assert {x["id"]: x["estado"] for x in v["asientos"]} == {a: "VENDIDO", b: "BLOQUEADO"}
    _vendido(client, internal_headers, eid, b, lock_token=tok)
    v = client.post("/internal/lock-tokens/verify", json={"lock_token": tok}, headers=internal_headers).json()
    assert v["valid"] is True and all(x["estado"] == "VENDIDO" for x in v["asientos"])


def test_venta_ajena_invalida_el_bloqueo_de_otro(client, evento, comprador, otro_comprador, internal_headers):
    """Si el asiento se vende con el lock_token de A mientras B lo tiene bloqueado (A pagó tarde), el token de B
    deja de servir para comprar (lock_held=false)."""
    eid = evento["evento"]["id"]
    a = ids_asientos(evento, 1)[0]
    tok_a = _bloquear(client, eid, [a], comprador.headers)["lock_token"]
    client.post("/api/asientos/liberar", json={"lock_token": tok_a}, headers=comprador.headers)
    tok_b = _bloquear(client, eid, [a], otro_comprador.headers)["lock_token"]
    assert _vendido(client, internal_headers, eid, a, lock_token=tok_a).status_code == 200
    v = client.post("/internal/lock-tokens/verify", json={"lock_token": tok_b}, headers=internal_headers).json()
    assert v["valid"] is False and v["lock_held"] is False


def test_vendido_validaciones(client, evento, crear_evento, comprador, internal_headers):
    eid = evento["evento"]["id"]
    a = ids_asientos(evento, 1)[0]
    otro = crear_evento()
    assert _vendido(client, internal_headers, otro["evento"]["id"], a).status_code == 404  # asiento de otro evento
    tok = _bloquear(client, otro["evento"]["id"], ids_asientos(otro, 1), comprador.headers)["lock_token"]
    assert _vendido(client, internal_headers, eid, a, lock_token=tok).status_code == 400  # token no incluye el asiento
    resp = client.post("/internal/asientos/vendido", json={"evento_id": eid, "asiento_id": a, "ticket_id": "no-uuid"},
                       headers=internal_headers)
    assert resp.status_code == 422


# ------------------------------------------------------------------ capacidad (M6) ----------------------------
def test_capacidad(client, evento, comprador, internal_headers):
    eid = evento["evento"]["id"]
    ids = ids_asientos(evento, 3)
    _bloquear(client, eid, ids, comprador.headers)
    for a in ids[:2]:
        _vendido(client, internal_headers, eid, a)
    resp = client.get(f"/internal/eventos/{eid}/capacidad", headers=internal_headers)
    assert resp.json() == {"evento_id": eid, "nombre": evento["evento"]["nombre"], "capacidad": 18, "vendidos": 2}
    assert client.get("/internal/eventos/no-uuid/capacidad", headers=internal_headers).status_code == 404
