"""Fixtures de pruebas de M2.

* BD propia `catalog_test` (se recrea en cada sesión de pruebas) y Redis base 15 (GUIA-SERVICIOS).
* Tokens de usuario con `boletos_common.testing` (JWKS de prueba, sin depender de M1).
* Un único TestClient por sesión: su lifespan arranca el bus pub/sub y el barrido (cada 0.5 s en pruebas).
"""
from __future__ import annotations

import base64
import json
import os
import pathlib
import uuid
from datetime import date, timedelta

import pytest

ROOT = pathlib.Path(__file__).resolve().parents[3]
PG_BASE = "postgresql+psycopg://postgres@127.0.0.1:5432"
TEST_DB = "catalog_test"


def _cargar_env() -> None:
    envf = ROOT / ".env.dev"
    if envf.exists():
        for linea in envf.read_text().splitlines():
            linea = linea.strip()
            if linea and not linea.startswith("#") and "=" in linea:
                k, v = linea.split("=", 1)
                os.environ.setdefault(k, v)
    # Sin .env.dev (p. ej. CI) se generan secretos aleatorios.
    for k in ("LOCK_HMAC_KEY", "MAP_HMAC_KEY"):
        os.environ.setdefault(k, base64.b64encode(os.urandom(32)).decode())
    os.environ.setdefault("INTERNAL_API_KEY", base64.urlsafe_b64encode(os.urandom(32)).decode())
    os.environ["DATABASE_URL"] = f"{PG_BASE}/{TEST_DB}"
    os.environ["REDIS_URL"] = "redis://127.0.0.1:6379/15"
    os.environ["DEMO_SEED"] = "0"
    os.environ["SWEEP_INTERVAL_SECONDS"] = "0.5"
    os.environ["LOCK_TTL_SECONDS"] = "600"
    os.environ.pop("LOCK_HMAC_KEY_PREVIOUS", None)


_cargar_env()


def _recrear_bd() -> None:
    from sqlalchemy import create_engine, text

    eng = create_engine(f"{PG_BASE}/postgres", isolation_level="AUTOCOMMIT")
    with eng.connect() as c:
        c.execute(text(f'DROP DATABASE IF EXISTS "{TEST_DB}" WITH (FORCE)'))
        c.execute(text(f'CREATE DATABASE "{TEST_DB}"'))
    eng.dispose()


def _limpiar_redis() -> None:
    import redis

    r = redis.Redis.from_url(os.environ["REDIS_URL"])
    for patron in ("lock:*", "uheld:*", "rl:*"):
        for k in r.scan_iter(patron, count=1000):
            r.delete(k)
    r.close()


@pytest.fixture(scope="session")
def client():
    _recrear_bd()
    _limpiar_redis()
    from boletos_common.testing import install_test_jwks
    from fastapi.testclient import TestClient

    from app.main import app

    install_test_jwks()
    with TestClient(app) as c:
        yield c


@pytest.fixture(scope="session")
def internal_headers() -> dict[str, str]:
    return {"X-Internal-Key": os.environ["INTERNAL_API_KEY"]}


def bearer(role: str = "buyer", sub: str | None = None) -> dict[str, str]:
    from boletos_common.testing import make_token

    return {"Authorization": f"Bearer {make_token(role=role, sub=sub)}"}


class Comprador:
    """Un usuario de prueba con su `sub` y sus headers."""

    def __init__(self, role: str = "buyer"):
        self.sub = str(uuid.uuid4())
        self.headers = bearer(role, self.sub)


@pytest.fixture
def comprador() -> Comprador:
    return Comprador()


@pytest.fixture
def otro_comprador() -> Comprador:
    return Comprador()


@pytest.fixture(scope="session")
def admin_headers() -> dict[str, str]:
    return bearer("admin")


def payload_evento(**cambios) -> dict:
    base = {
        "nombre": f"Evento de prueba {uuid.uuid4().hex[:6]}",
        "descripcion": "Prueba automatizada",
        "fecha": (date.today() + timedelta(days=30)).isoformat(),
        "hora_inicio": "19:00",
        "hora_fin": "22:00",
        "zonas": [
            {"nombre": "VIP", "precio_centavos": 50_000, "color": "#aa0000", "filas": ["A", "B"],
             "asientos_por_fila": 5},
            {"nombre": "GENERAL", "precio_centavos": 20_000, "color": "#00AA00", "filas": ["C"],
             "asientos_por_fila": 8},
        ],
    }
    base.update(cambios)
    return base


@pytest.fixture
def crear_evento(client, admin_headers):
    """Fábrica: crea (y por omisión publica) un evento nuevo. Devuelve el detalle completo."""

    def _crear(publicar: bool = True, **cambios) -> dict:
        r = client.post("/api/eventos", json=payload_evento(**cambios), headers=admin_headers)
        assert r.status_code == 201, r.text
        det = r.json()
        if publicar:
            r = client.post(f"/api/eventos/{det['evento']['id']}/publicar", headers=admin_headers)
            assert r.status_code == 200, r.text
            det = r.json()
        return det

    return _crear


@pytest.fixture
def evento(crear_evento) -> dict:
    return crear_evento()


def ids_asientos(det: dict, n: int, fila: str | None = None) -> list[str]:
    lista = [a for a in det["asientos"] if fila is None or a["fila"] == fila]
    return [a["id"] for a in lista[:n]]


def estado_bd(asiento_id: str) -> dict:
    """Lee la fila directamente de la BD (incluye columnas que nunca salen por la API)."""
    from sqlalchemy import select

    from app.db import get_session_factory
    from app.models import Asiento

    with get_session_factory()() as db:
        a = db.execute(select(Asiento).where(Asiento.id == asiento_id)).scalar_one()
        return {"estado": a.estado, "version": a.version, "bloqueado_por": a.bloqueado_por,
                "lock_jti": a.lock_jti, "ticket_id": a.ticket_id}


@pytest.fixture
def r():
    import redis

    cli = redis.Redis.from_url(os.environ["REDIS_URL"], decode_responses=True)
    yield cli
    cli.close()


def recibir_ws(ws, timeout: float = 5.0) -> dict:
    """`receive_json` del TestClient no tiene timeout: si un mensaje no llega, la prueba se colgaría."""
    import anyio

    async def _r():
        with anyio.fail_after(timeout):
            return await ws._send_rx.receive()

    msg = ws.portal.call(_r)
    if msg.get("type") == "websocket.close":
        raise AssertionError(f"El servidor cerró el WebSocket: {msg}")
    return json.loads(msg["text"])


def nada_ws(ws, timeout: float = 0.6) -> bool:
    """True si NO llega ningún mensaje en `timeout` segundos."""
    try:
        recibir_ws(ws, timeout)
    except TimeoutError:
        return True
    return False
