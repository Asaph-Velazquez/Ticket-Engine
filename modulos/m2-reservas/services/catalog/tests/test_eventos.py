"""RF-41 (administración y generación de asientos), RF-42 (cartelera), RF-43 (detalle) y datos demo."""
from __future__ import annotations

from datetime import date, timedelta

import pytest
from conftest import Comprador, bearer, estado_bd, ids_asientos, payload_evento


# ------------------------------------------------------------------ RF-41: crear ------------------------------
def test_crear_evento_genera_zonas_y_asientos(client, admin_headers):
    r = client.post("/api/eventos", json=payload_evento(), headers=admin_headers)
    assert r.status_code == 201, r.text
    det = r.json()
    assert det["evento"]["estado"] == "BORRADOR"
    assert {z["nombre"]: z["precio_centavos"] for z in det["zonas"]} == {"VIP": 50_000, "GENERAL": 20_000}
    assert all(z["color"] == z["color"].upper() for z in det["zonas"])
    # 2 filas × 5 + 1 fila × 8 = 18 asientos, todos DISPONIBLE y versión 0
    assert len(det["asientos"]) == 18 == det["evento"]["capacidad"] == det["evento"]["disponibles"]
    assert {(a["fila"], a["numero"]) for a in det["asientos"]} == (
        {(f, n) for f in "AB" for n in range(1, 6)} | {("C", n) for n in range(1, 9)})
    assert all(a["estado"] == "DISPONIBLE" and a["version"] == 0 for a in det["asientos"])
    zona_vip = next(z["id"] for z in det["zonas"] if z["nombre"] == "VIP")
    assert all(a["zona_id"] == zona_vip for a in det["asientos"] if a["fila"] in "AB")
    # Nunca se exponen datos de bloqueo/venta de otros usuarios
    assert all("bloqueado_por" not in a and "ticket_id" not in a for a in det["asientos"])


@pytest.mark.parametrize("headers,codigo", [({}, 401), ("buyer", 403), ("staff", 403), ("organizer", 403)])
def test_crear_evento_solo_admin(client, headers, codigo):
    h = bearer(headers) if isinstance(headers, str) else headers
    assert client.post("/api/eventos", json=payload_evento(), headers=h).status_code == codigo


def test_crear_evento_token_alterado(client):
    h = bearer("admin")
    h["Authorization"] = h["Authorization"][:-4] + ("AAAA" if not h["Authorization"].endswith("AAAA") else "BBBB")
    assert client.post("/api/eventos", json=payload_evento(), headers=h).status_code == 401


@pytest.mark.parametrize("cambio", [
    {"hora_inicio": "22:00", "hora_fin": "19:00"},
    {"hora_inicio": "25:00"},
    {"fecha": "2026-02-30"},
    {"imagen_url": "javascript:alert(1)"},
    {"estado": "PUBLICADO"},  # mass assignment: el estado no se acepta del cliente
    {"zonas": []},
    {"zonas": [{"nombre": "X", "precio_centavos": "100", "color": "#000000", "filas": ["A"], "asientos_por_fila": 1}]},
    {"zonas": [{"nombre": "X", "precio_centavos": 100.5, "color": "#000000", "filas": ["A"], "asientos_por_fila": 1}]},
    {"zonas": [{"nombre": "X", "precio_centavos": 0, "color": "#000000", "filas": ["A"], "asientos_por_fila": 1}]},
    {"zonas": [{"nombre": "X", "precio_centavos": 100, "color": "rojo", "filas": ["A"], "asientos_por_fila": 1}]},
    {"zonas": [{"nombre": "X", "precio_centavos": 100, "color": "#000000", "filas": ["a"], "asientos_por_fila": 1}]},
    # Una fila no puede pertenecer a dos zonas (A-1 sería ambiguo)
    {"zonas": [{"nombre": "X", "precio_centavos": 100, "color": "#000000", "filas": ["A"], "asientos_por_fila": 1},
               {"nombre": "Y", "precio_centavos": 100, "color": "#000000", "filas": ["A"], "asientos_por_fila": 1}]},
    {"zonas": [{"nombre": "X", "precio_centavos": 100, "color": "#000000", "filas": ["A"], "asientos_por_fila": 1},
               {"nombre": "x", "precio_centavos": 100, "color": "#000000", "filas": ["B"], "asientos_por_fila": 1}]},
])
def test_crear_evento_validaciones(client, admin_headers, cambio):
    r = client.post("/api/eventos", json=payload_evento(**cambio), headers=admin_headers)
    assert r.status_code == 422, r.text


def test_crear_evento_demasiados_asientos(client, admin_headers):
    filas = [a + b for a in "ABCDEFGHIJ" for b in "ABCDEF"]  # 60 filas → en 2 zonas
    zonas = [{"nombre": "Z1", "precio_centavos": 100, "color": "#000000", "filas": filas[:30], "asientos_por_fila": 100},
             {"nombre": "Z2", "precio_centavos": 100, "color": "#000000", "filas": filas[30:], "asientos_por_fila": 100}]
    r = client.post("/api/eventos", json=payload_evento(zonas=zonas), headers=admin_headers)
    assert r.status_code == 422 and "5000" in r.text


def test_crear_evento_fecha_pasada(client, admin_headers):
    r = client.post("/api/eventos", json=payload_evento(fecha=(date.today() - timedelta(days=2)).isoformat()),
                    headers=admin_headers)
    assert r.status_code == 400 and "ya pasó" in r.json()["detail"]


# ------------------------------------------------------------------ RF-41: ciclo de vida ----------------------
def test_publicar_editar_cancelar(client, admin_headers, crear_evento):
    det = crear_evento(publicar=False)
    eid = det["evento"]["id"]
    r = client.put(f"/api/eventos/{eid}", json={"nombre": "Nombre editado", "descripcion": "Nueva"},
                   headers=admin_headers)
    assert r.status_code == 200 and r.json()["evento"]["nombre"] == "Nombre editado"
    assert client.put(f"/api/eventos/{eid}", json={}, headers=admin_headers).status_code == 422
    assert client.put(f"/api/eventos/{eid}", json={"hora_fin": "18:00"}, headers=admin_headers).status_code == 400
    assert client.put(f"/api/eventos/{eid}", json={"nombre": None}, headers=admin_headers).status_code == 400

    assert client.post(f"/api/eventos/{eid}/publicar", headers=bearer("buyer")).status_code == 403
    r = client.post(f"/api/eventos/{eid}/publicar", headers=admin_headers)
    assert r.status_code == 200 and r.json()["evento"]["estado"] == "PUBLICADO"
    assert client.post(f"/api/eventos/{eid}/publicar", headers=admin_headers).status_code == 409

    r = client.post(f"/api/eventos/{eid}/cancelar", headers=admin_headers)
    assert r.status_code == 200 and r.json()["evento"]["estado"] == "CANCELADO"
    assert client.post(f"/api/eventos/{eid}/cancelar", headers=admin_headers).status_code == 409
    assert client.put(f"/api/eventos/{eid}", json={"nombre": "Otro"}, headers=admin_headers).status_code == 409


def test_operaciones_admin_sobre_evento_inexistente(client, admin_headers):
    for ruta in ("/api/eventos/no-es-uuid/publicar", "/api/eventos/00000000-0000-4000-8000-000000000000/cancelar"):
        assert client.post(ruta, headers=admin_headers).status_code == 404


def test_cancelar_libera_bloqueos_y_bloquea_ventas(client, admin_headers, evento, comprador, internal_headers, r):
    eid = evento["evento"]["id"]
    ids = ids_asientos(evento, 2)
    lock = client.post("/api/asientos/bloquear", json={"evento_id": eid, "asiento_ids": ids},
                       headers=comprador.headers).json()
    assert client.post(f"/api/eventos/{eid}/cancelar", headers=admin_headers).status_code == 200
    assert all(estado_bd(a)["estado"] == "DISPONIBLE" for a in ids)
    assert all(r.get(f"lock:{eid}:{a}") is None for a in ids)
    v = client.post("/internal/lock-tokens/verify", json={"lock_token": lock["lock_token"]},
                    headers=internal_headers).json()
    assert v["valid"] is False and v["lock_held"] is False
    r2 = client.post("/api/asientos/bloquear", json={"evento_id": eid, "asiento_ids": ids}, headers=comprador.headers)
    assert r2.status_code == 409


def test_no_cambiar_horario_con_boletos_vendidos(client, admin_headers, evento, comprador, internal_headers):
    import uuid

    eid = evento["evento"]["id"]
    a = ids_asientos(evento, 1)[0]
    client.post("/api/asientos/bloquear", json={"evento_id": eid, "asiento_ids": [a]}, headers=comprador.headers)
    client.post("/internal/asientos/vendido", json={"evento_id": eid, "asiento_id": a, "ticket_id": str(uuid.uuid4())},
                headers=internal_headers)
    assert client.put(f"/api/eventos/{eid}", json={"hora_inicio": "18:00"}, headers=admin_headers).status_code == 409
    assert client.put(f"/api/eventos/{eid}", json={"descripcion": "ok"}, headers=admin_headers).status_code == 200


# ------------------------------------------------------------------ RF-42: cartelera --------------------------
def test_cartelera_solo_publicados(client, admin_headers, crear_evento, comprador):
    publicado = crear_evento()["evento"]
    borrador = crear_evento(publicar=False)["evento"]
    cancelado = crear_evento()["evento"]
    client.post(f"/api/eventos/{cancelado['id']}/cancelar", headers=admin_headers)

    for headers in ({}, comprador.headers, admin_headers):  # sin ?todos=1 nadie ve borradores
        ids = {e["id"] for e in client.get("/api/eventos", headers=headers).json()}
        assert publicado["id"] in ids and borrador["id"] not in ids and cancelado["id"] not in ids

    todos = {e["id"]: e for e in client.get("/api/eventos?todos=1", headers=admin_headers).json()}
    assert {publicado["id"], borrador["id"], cancelado["id"]} <= set(todos)
    assert todos[borrador["id"]]["estado"] == "BORRADOR"
    assert client.get("/api/eventos?todos=1").status_code == 401
    assert client.get("/api/eventos?todos=1", headers=comprador.headers).status_code == 403


def test_cartelera_agregados(client, evento, comprador):
    eid = evento["evento"]["id"]
    client.post("/api/asientos/bloquear", json={"evento_id": eid, "asiento_ids": ids_asientos(evento, 3)},
                headers=comprador.headers)
    fila = next(e for e in client.get("/api/eventos").json() if e["id"] == eid)
    assert fila["capacidad"] == 18 and fila["disponibles"] == 15 and fila["precio_desde"] == 20_000
    assert set(fila) >= {"id", "nombre", "descripcion", "fecha", "hora_inicio", "hora_fin", "estado", "capacidad",
                         "disponibles", "precio_desde"}


def test_cartelera_con_token_vencido_sigue_publica(client, evento):
    from boletos_common.testing import make_token

    h = {"Authorization": f"Bearer {make_token(ttl=-10)}"}
    assert client.get("/api/eventos", headers=h).status_code == 200


# ------------------------------------------------------------------ RF-43: detalle ----------------------------
def test_detalle_borrador_solo_admin(client, admin_headers, crear_evento):
    eid = crear_evento(publicar=False)["evento"]["id"]
    assert client.get(f"/api/eventos/{eid}").status_code == 404
    assert client.get(f"/api/eventos/{eid}", headers=Comprador().headers).status_code == 404
    assert client.get(f"/api/eventos/{eid}/mapa").status_code == 404
    assert client.get(f"/api/eventos/{eid}", headers=admin_headers).status_code == 200
    assert client.get("/api/eventos/no-es-uuid").status_code == 404


def test_detalle_publico(client, evento):
    det = client.get(f"/api/eventos/{evento['evento']['id']}").json()
    assert set(det) == {"evento", "zonas", "asientos"}
    assert set(det["asientos"][0]) >= {"id", "zona_id", "fila", "numero", "estado"}


# ------------------------------------------------------------------ DEMO_SEED ---------------------------------
def test_seed_demo_idempotente(client):
    from sqlalchemy import func, select

    from app.db import get_session_factory
    from app.models import Asiento, Evento, Zona
    from app.seed import NOMBRE_DEMO, sembrar_demo
    from app.servicio import hoy_local

    with get_session_factory()() as db:
        primera = sembrar_demo(db)
        segunda = sembrar_demo(db)
        assert primera is True and segunda is False
        evs = db.execute(select(Evento).where(Evento.nombre == NOMBRE_DEMO)).scalars().all()
        assert len(evs) == 1
        ev = evs[0]
        assert ev.estado == "PUBLICADO" and ev.fecha == hoy_local() + timedelta(days=14)
        assert (ev.hora_inicio.strftime("%H:%M"), ev.hora_fin.strftime("%H:%M")) == ("19:00", "22:00")
        zonas = {z.nombre: z for z in db.execute(select(Zona).where(Zona.evento_id == ev.id)).scalars()}
        assert {n: z.precio_centavos for n, z in zonas.items()} == {"PLATEA": 35_000, "PREFERENTE": 25_000,
                                                                    "BALCÓN": 15_000}
        conteo = dict(db.execute(select(Asiento.zona_id, func.count()).where(Asiento.evento_id == ev.id)
                                 .group_by(Asiento.zona_id)).all())
        assert conteo[zonas["PLATEA"].id] == 6 * 12
        assert conteo[zonas["PREFERENTE"].id] == 4 * 14
        assert conteo[zonas["BALCÓN"].id] == 3 * 16
    assert any(e["nombre"] == NOMBRE_DEMO for e in client.get("/api/eventos").json())
