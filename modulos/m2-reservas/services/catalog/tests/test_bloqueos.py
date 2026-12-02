"""RF-44 (bloqueo atómico todo o nada) y RF-45 (lock_token firmado): camino feliz, ataques y concurrencia."""
from __future__ import annotations

import json
import random
import threading
import time
import uuid

import pytest
from conftest import Comprador, bearer, estado_bd, ids_asientos

from boletos_common.canonical import canonical_json
from boletos_common.encoding import b64u, b64u_decode


def _bloquear(client, eid, ids, headers):
    return client.post("/api/asientos/bloquear", json={"evento_id": eid, "asiento_ids": ids}, headers=headers)


def _verify(client, token, internal_headers):
    r = client.post("/internal/lock-tokens/verify", json={"lock_token": token}, headers=internal_headers)
    assert r.status_code == 200, r.text
    return r.json()


# ------------------------------------------------------------------ camino feliz ------------------------------
def test_bloqueo_feliz_y_token_verifica(client, evento, comprador, internal_headers, r):
    eid = evento["evento"]["id"]
    vip = ids_asientos(evento, 2, fila="A")
    gen = ids_asientos(evento, 1, fila="C")
    antes = int(time.time())
    resp = _bloquear(client, eid, vip + gen, comprador.headers)
    assert resp.status_code == 200, resp.text
    body = resp.json()
    assert set(body) == {"lock_token", "exp", "total_centavos", "asientos"}
    assert body["total_centavos"] == 2 * 50_000 + 20_000
    assert {a["id"] for a in body["asientos"]} == set(vip + gen)
    assert {a["zona"] for a in body["asientos"]} == {"VIP", "GENERAL"}
    assert antes + 600 - 2 <= body["exp"] <= antes + 600 + 2

    # Estructura exacta del contrato: b64u(canonical(payload)).b64u(HMAC)
    datos_b64, firma_b64 = body["lock_token"].split(".")
    payload = json.loads(b64u_decode(datos_b64))
    assert set(payload) == {"v", "jti", "evento_id", "asiento_ids", "usuario_id", "exp"}
    assert payload["v"] == 1 and payload["usuario_id"] == comprador.sub and payload["evento_id"] == eid
    assert payload["asiento_ids"] == sorted(vip + gen) and payload["exp"] == body["exp"]
    assert b64u_decode(datos_b64) == canonical_json(payload)
    assert len(b64u_decode(firma_b64)) == 32

    # Redis: una llave por asiento con TTL y dueño; BD: BLOQUEADO con versión 1
    for a in vip + gen:
        assert r.get(f"lock:{eid}:{a}") == f"{comprador.sub}|{payload['jti']}"
        assert 590 <= r.ttl(f"lock:{eid}:{a}") <= 600
        assert estado_bd(a) == {"estado": "BLOQUEADO", "version": 1, "bloqueado_por": comprador.sub,
                                "lock_jti": payload["jti"], "ticket_id": None}

    v = _verify(client, body["lock_token"], internal_headers)
    assert v["valid"] is True and v["lock_held"] is True and v["motivo"] is None
    assert v["payload"] == payload and v["total_centavos"] == body["total_centavos"]
    assert v["evento"] == {"id": eid, "nombre": evento["evento"]["nombre"], "fecha": evento["evento"]["fecha"],
                           "hora_inicio": "19:00", "hora_fin": "22:00"}
    assert all(a["estado"] == "BLOQUEADO" for a in v["asientos"])
    assert set(v["asientos"][0]) == {"id", "zona", "fila", "numero", "precio_centavos", "estado"}


def test_detalle_y_mapa_reflejan_bloqueo(client, evento, comprador):
    eid = evento["evento"]["id"]
    ids = ids_asientos(evento, 2)
    _bloquear(client, eid, ids, comprador.headers)
    det = client.get(f"/api/eventos/{eid}").json()
    estados = {a["id"]: a["estado"] for a in det["asientos"]}
    assert all(estados[a] == "BLOQUEADO" for a in ids)
    assert det["evento"]["disponibles"] == 16


# ------------------------------------------------------------------ autorización y validación -----------------
@pytest.mark.parametrize("role,codigo", [(None, 401), ("staff", 403), ("organizer", 403), ("admin", 200)])
def test_bloqueo_roles(client, evento, role, codigo):
    headers = {} if role is None else bearer(role)
    assert _bloquear(client, evento["evento"]["id"], ids_asientos(evento, 1), headers).status_code == codigo


def test_bloqueo_validaciones(client, evento, crear_evento, comprador):
    eid = evento["evento"]["id"]
    todos = ids_asientos(evento, 7)
    assert _bloquear(client, eid, todos[:7], comprador.headers).status_code == 422       # más de 6
    assert _bloquear(client, eid, [], comprador.headers).status_code == 422              # ninguno
    assert _bloquear(client, eid, [todos[0], todos[0]], comprador.headers).status_code == 422  # repetidos
    assert _bloquear(client, eid, ["no-uuid"], comprador.headers).status_code == 422
    otro = crear_evento()
    # Asiento de OTRO evento → 404 (no se puede mezclar el precio de otro evento)
    assert _bloquear(client, eid, [ids_asientos(otro, 1)[0]], comprador.headers).status_code == 404
    borrador = crear_evento(publicar=False)
    assert _bloquear(client, borrador["evento"]["id"], ids_asientos(borrador, 1), comprador.headers).status_code == 404
    # El dueño SIEMPRE es el sub del JWT: un campo usuario_id en el cuerpo se rechaza
    r = client.post("/api/asientos/bloquear", json={"evento_id": eid, "asiento_ids": todos[:1],
                                                    "usuario_id": str(uuid.uuid4())}, headers=comprador.headers)
    assert r.status_code == 422


# ------------------------------------------------------------------ todo o nada --------------------------------
def test_asiento_ocupado_409(client, evento, comprador, otro_comprador):
    eid = evento["evento"]["id"]
    ids = ids_asientos(evento, 2)
    assert _bloquear(client, eid, ids, comprador.headers).status_code == 200
    r = _bloquear(client, eid, ids, otro_comprador.headers)
    assert r.status_code == 409 and "no disponibles" in r.json()["detail"]
    # Ni el mismo dueño puede "re-bloquear" (no hay extensión silenciosa del TTL)
    assert _bloquear(client, eid, ids, comprador.headers).status_code == 409


def test_traslape_parcial_no_bloquea_nada(client, evento, comprador, otro_comprador, r):
    eid = evento["evento"]["id"]
    a, b, c = ids_asientos(evento, 3)
    assert _bloquear(client, eid, [a], comprador.headers).status_code == 200
    resp = _bloquear(client, eid, [a, b, c], otro_comprador.headers)
    assert resp.status_code == 409
    # b y c siguen libres en Redis y en la BD (no quedó un bloqueo parcial)
    for x in (b, c):
        assert r.get(f"lock:{eid}:{x}") is None
        assert estado_bd(x)["estado"] == "DISPONIBLE" and estado_bd(x)["version"] == 0
    assert r.zcard(f"uheld:{eid}:{otro_comprador.sub}") == 0
    assert _bloquear(client, eid, [b, c], otro_comprador.headers).status_code == 200


def test_limite_por_usuario_anti_acaparamiento(client, evento, comprador, otro_comprador):
    eid = evento["evento"]["id"]
    ids = ids_asientos(evento, 10)
    primero = _bloquear(client, eid, ids[:4], comprador.headers)
    assert primero.status_code == 200
    r = _bloquear(client, eid, ids[4:7], comprador.headers)  # 4 + 3 > 6
    assert r.status_code == 409 and "6" in r.json()["detail"]
    assert all(estado_bd(a)["estado"] == "DISPONIBLE" for a in ids[4:7])
    assert _bloquear(client, eid, ids[4:6], comprador.headers).status_code == 200  # 4 + 2 = 6 OK
    assert _bloquear(client, eid, ids[6:7], otro_comprador.headers).status_code == 200  # otro usuario: su propio cupo
    # Al liberar, el cupo se recupera
    client.post("/api/asientos/liberar", json={"lock_token": primero.json()["lock_token"]}, headers=comprador.headers)
    assert _bloquear(client, eid, ids[7:10], comprador.headers).status_code == 200


def test_redis_caido_falla_cerrado(client, evento, comprador, monkeypatch):
    """Sin Redis no se bloquea "solo en la BD" (permitiría dobles reservas): 503 y nada cambia."""
    import redis

    from app.locks import get_almacen

    def caido(*a, **k):
        raise redis.ConnectionError("simulado")

    monkeypatch.setattr(get_almacen(), "bloquear", caido)
    a = ids_asientos(evento, 1)[0]
    resp = _bloquear(client, evento["evento"]["id"], [a], comprador.headers)
    assert resp.status_code == 503 and "no está disponible" in resp.json()["detail"]
    assert estado_bd(a)["estado"] == "DISPONIBLE"


def test_limite_de_intentos_por_minuto(client, evento, monkeypatch):
    from app.config import get_settings

    monkeypatch.setattr(get_settings(), "bloqueos_por_minuto", 3)
    u = Comprador()
    eid = evento["evento"]["id"]
    ids = ids_asientos(evento, 1)
    codigos = [_bloquear(client, eid, ids, u.headers).status_code for _ in range(4)]
    assert codigos[:3] == [200, 409, 409] and codigos[3] == 429


# ------------------------------------------------------------------ concurrencia -------------------------------
def test_concurrencia_mismos_asientos_un_solo_ganador(client, evento, r):
    """30 compradores distintos piden EXACTAMENTE los mismos 3 asientos al mismo tiempo → 1 ganador."""
    eid = evento["evento"]["id"]
    ids = ids_asientos(evento, 3, fila="C")
    usuarios = [Comprador() for _ in range(30)]
    barrera = threading.Barrier(len(usuarios))
    resultados: list[tuple[Comprador, int, dict]] = []
    candado = threading.Lock()

    def intento(u: Comprador):
        barrera.wait()
        resp = _bloquear(client, eid, ids, u.headers)
        with candado:
            resultados.append((u, resp.status_code, resp.json()))

    hilos = [threading.Thread(target=intento, args=(u,)) for u in usuarios]
    for h in hilos:
        h.start()
    for h in hilos:
        h.join(30)
    codigos = [c for _, c, _ in resultados]
    assert len(codigos) == 30 and codigos.count(200) == 1 and codigos.count(409) == 29
    ganador = next(u for u, c, _ in resultados if c == 200)
    assert all(r.get(f"lock:{eid}:{a}").startswith(ganador.sub + "|") for a in ids)
    assert all(estado_bd(a)["bloqueado_por"] == ganador.sub and estado_bd(a)["version"] == 1 for a in ids)


def test_concurrencia_traslapes_aleatorios_sin_doble_reserva(client, crear_evento, r):
    """40 compradores piden subconjuntos aleatorios (1–4) de 8 asientos. Invariante: ningún asiento queda en dos
    bloqueos exitosos, y Redis/BD coinciden con los ganadores."""
    det = crear_evento()
    eid = det["evento"]["id"]
    pool = ids_asientos(det, 8)
    rnd = random.Random(1234)
    pedidos = [(Comprador(), rnd.sample(pool, rnd.randint(1, 4))) for _ in range(40)]
    barrera = threading.Barrier(len(pedidos))
    exitosos: list[tuple[Comprador, list[str]]] = []
    otros: list[int] = []
    candado = threading.Lock()

    def intento(u, ids):
        barrera.wait()
        resp = _bloquear(client, eid, ids, u.headers)
        with candado:
            (exitosos.append((u, ids)) if resp.status_code == 200 else otros.append(resp.status_code))

    hilos = [threading.Thread(target=intento, args=p) for p in pedidos]
    for h in hilos:
        h.start()
    for h in hilos:
        h.join(30)
    assert len(exitosos) + len(otros) == 40 and set(otros) <= {409}
    assert exitosos, "al menos un pedido debe ganar"
    duenos: dict[str, str] = {}
    for u, ids in exitosos:
        for a in ids:
            assert a not in duenos, f"asiento {a} reservado dos veces"
            duenos[a] = u.sub
    for a in pool:
        val = r.get(f"lock:{eid}:{a}")
        fila = estado_bd(a)
        if a in duenos:
            assert val.split("|")[0] == duenos[a] and fila["estado"] == "BLOQUEADO" and fila["bloqueado_por"] == duenos[a]
        else:
            assert val is None and fila["estado"] == "DISPONIBLE"


def test_concurrencia_script_lua_directo():
    """El script Lua por sí solo (sin HTTP ni BD): 50 hilos, mismos 6 asientos → exactamente un ganador."""
    from app.locks import get_almacen

    alm = get_almacen()
    eid = str(uuid.uuid4())
    ids = sorted(str(uuid.uuid4()) for _ in range(6))
    barrera = threading.Barrier(50)
    ganadores = []

    def intento(i):
        barrera.wait()
        res = alm.bloquear(eid, ids, f"u{i}", str(uuid.uuid4()), 30, 6)
        if res.ok:
            ganadores.append(i)

    hilos = [threading.Thread(target=intento, args=(i,)) for i in range(50)]
    for h in hilos:
        h.start()
    for h in hilos:
        h.join(30)
    assert len(ganadores) == 1
    vals = alm.valores(eid, ids)
    assert {v.split("|")[0] for v in vals.values()} == {f"u{ganadores[0]}"}
    alm.forzar_liberacion(eid, ids)


# ------------------------------------------------------------------ RF-45: token alterado ----------------------
def _alterar_payload(token: str, **cambios) -> str:
    datos, firma = token.split(".")
    p = json.loads(b64u_decode(datos))
    p.update(cambios)
    return b64u(canonical_json(p)) + "." + firma  # se conserva la firma original


def test_token_alterado_rechazado(client, evento, comprador, otro_comprador, internal_headers):
    eid = evento["evento"]["id"]
    lock = _bloquear(client, eid, ids_asientos(evento, 2), comprador.headers).json()
    tok = lock["lock_token"]
    datos, firma = tok.split(".")
    otro_asiento = ids_asientos(evento, 5)[4]
    falsos = {
        "cambiar dueño": _alterar_payload(tok, usuario_id=otro_comprador.sub),
        "agregar asiento": _alterar_payload(tok, asiento_ids=sorted(json.loads(b64u_decode(datos))["asiento_ids"]
                                                                    + [otro_asiento])),
        "alargar exp": _alterar_payload(tok, exp=lock["exp"] + 3600),
        "firma cambiada": datos + "." + b64u(bytes(32)),
        "firma truncada": datos + "." + firma[:-2],
        "sin firma": datos,
        "tres partes (estilo JWT alg=none)": datos + "." + firma + ".",
        "firma de otra llave": datos + "." + b64u(__import__("hmac").new(b"x" * 32, b64u_decode(datos),
                                                                          "sha256").digest()),
        "caracteres fuera de base64url": datos + "." + firma[:-1] + "+",
        "padding": datos + "." + firma + "=",
        "basura": "esto-no-es-un-token",
        "gigante": "A" * 5000,
    }
    for nombre, falso in falsos.items():
        resp = client.post("/internal/lock-tokens/verify", json={"lock_token": falso}, headers=internal_headers)
        if nombre == "gigante":
            assert resp.status_code == 422  # tope de tamaño antes de procesar
            continue
        v = resp.json()
        assert v["valid"] is False and v["lock_held"] is False and v["payload"] is None, nombre
        assert v["asientos"] == [] and v["total_centavos"] == 0, nombre
    # El original sigue siendo válido
    assert _verify(client, tok, internal_headers)["valid"] is True


def test_token_expirado(client, evento, comprador, internal_headers):
    from app.config import get_settings
    from app.crypto import emitir_lock_token

    eid = evento["evento"]["id"]
    tok, _ = emitir_lock_token(get_settings().lock_keys[0], evento_id=eid, asiento_ids=ids_asientos(evento, 1),
                               usuario_id=comprador.sub, exp=int(time.time()) - 1)
    v = _verify(client, tok, internal_headers)
    assert v["valid"] is False and v["motivo"] == "El bloqueo expiró" and v["payload"] is not None


# ------------------------------------------------------------------ liberar (dueño) ----------------------------
def test_liberar_solo_dueno(client, evento, comprador, otro_comprador, internal_headers, r):
    eid = evento["evento"]["id"]
    ids = ids_asientos(evento, 2)
    tok = _bloquear(client, eid, ids, comprador.headers).json()["lock_token"]
    resp = client.post("/api/asientos/liberar", json={"lock_token": tok}, headers=otro_comprador.headers)
    assert resp.status_code == 403
    assert all(estado_bd(a)["estado"] == "BLOQUEADO" for a in ids)
    assert client.post("/api/asientos/liberar", json={"lock_token": tok}).status_code == 401
    resp = client.post("/api/asientos/liberar", json={"lock_token": _alterar_payload(tok, usuario_id=otro_comprador.sub)},
                       headers=otro_comprador.headers)
    assert resp.status_code == 400  # token falsificado para "ser" el dueño: la firma no cuadra

    resp = client.post("/api/asientos/liberar", json={"lock_token": tok}, headers=comprador.headers)
    assert resp.status_code == 200 and sorted(resp.json()["liberados"]) == sorted(ids)
    for a in ids:
        assert r.get(f"lock:{eid}:{a}") is None
        assert estado_bd(a) == {"estado": "DISPONIBLE", "version": 2, "bloqueado_por": None, "lock_jti": None,
                                "ticket_id": None}
    v = _verify(client, tok, internal_headers)
    assert v["valid"] is False and v["lock_held"] is False and v["motivo"] == "El bloqueo ya no está vigente"
    # Liberar dos veces es inofensivo
    assert client.post("/api/asientos/liberar", json={"lock_token": tok}, headers=comprador.headers).json()["liberados"] == []


def test_token_viejo_no_libera_bloqueo_nuevo(client, evento, comprador, otro_comprador, r):
    """A bloquea y libera; B bloquea los mismos asientos. El token viejo de A no puede soltar el bloqueo de B."""
    eid = evento["evento"]["id"]
    ids = ids_asientos(evento, 2)
    tok_a = _bloquear(client, eid, ids, comprador.headers).json()["lock_token"]
    client.post("/api/asientos/liberar", json={"lock_token": tok_a}, headers=comprador.headers)
    assert _bloquear(client, eid, ids, otro_comprador.headers).status_code == 200
    assert client.post("/api/asientos/liberar", json={"lock_token": tok_a},
                       headers=comprador.headers).json()["liberados"] == []
    assert all(estado_bd(a)["bloqueado_por"] == otro_comprador.sub for a in ids)
    assert all(r.get(f"lock:{eid}:{a}").startswith(otro_comprador.sub) for a in ids)


def test_rotacion_de_llave(client, evento, comprador, internal_headers, monkeypatch):
    """Con LOCK_HMAC_KEY_PREVIOUS, los tokens firmados con la llave anterior siguen verificando hasta expirar;
    los nuevos se firman con la llave nueva."""
    import os

    from app.config import get_settings

    eid = evento["evento"]["id"]
    tok = _bloquear(client, eid, ids_asientos(evento, 1), comprador.headers).json()["lock_token"]
    vieja = get_settings().lock_keys[0]
    nueva = os.urandom(32)
    monkeypatch.setattr(get_settings(), "lock_keys", (nueva,))
    assert _verify(client, tok, internal_headers)["motivo"] == "Firma del token inválida"
    monkeypatch.setattr(get_settings(), "lock_keys", (nueva, vieja))
    assert _verify(client, tok, internal_headers)["valid"] is True
