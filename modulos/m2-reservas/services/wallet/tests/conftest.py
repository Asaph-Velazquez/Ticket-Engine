"""Configuración de pruebas de M5: BD propia `wallet_test`, JWKS de prueba y servicios remotos simulados."""
import json
import os
import uuid
from pathlib import Path

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url

REPO = Path(__file__).resolve().parents[3]
TEST_DB = "postgresql+psycopg://postgres@127.0.0.1:5432/wallet_test"


def _cargar_env_dev() -> None:
    archivo = REPO / ".env.dev"
    if not archivo.exists():
        return
    for linea in archivo.read_text().splitlines():
        linea = linea.strip()
        if linea and not linea.startswith("#") and "=" in linea:
            k, v = linea.split("=", 1)
            os.environ.setdefault(k, v)


_cargar_env_dev()
os.environ["DATABASE_URL"] = TEST_DB
# Cualquier llamada real a otro servicio va a un puerto cerrado y falla rápido:
# las pruebas deben simularlas explícitamente sobre `app.clients`.
for _svc in ("IDENTITY", "CATALOG", "PAYMENTS", "ISSUANCE", "WALLET", "ACCESS"):
    os.environ[f"{_svc}_URL"] = "http://127.0.0.1:9"


def _recrear_bd() -> None:
    u = make_url(TEST_DB)
    admin = create_engine(u.set(database="postgres"), isolation_level="AUTOCOMMIT")
    with admin.connect() as conn:
        conn.execute(text(f'DROP DATABASE IF EXISTS "{u.database}" WITH (FORCE)'))
    admin.dispose()


@pytest.fixture(scope="session")
def client():
    from fastapi.testclient import TestClient

    from boletos_common.testing import install_test_jwks

    _recrear_bd()
    install_test_jwks()
    from app.main import app

    with TestClient(app) as c:  # ejecuta el lifespan: crea BD y tablas
        yield c


@pytest.fixture
def interno():
    return {"X-Internal-Key": os.environ["INTERNAL_API_KEY"]}


def jws_falso(ticket_id: str, sub: str = "ab" * 32) -> str:
    """JWS con la forma correcta (la wallet no verifica la firma; solo custodia el boleto)."""
    from boletos_common.encoding import b64u

    header = b64u(json.dumps({"alg": "ES256", "typ": "boleto+jws", "kid": "k"}).encode())
    payload = b64u(json.dumps({"v": 1, "jti": ticket_id, "sub": sub}).encode())
    return f"{header}.{payload}.{b64u(os.urandom(64))}"


def boleto(usuario_id: str | None = None, ticket_id: str | None = None, **extra) -> dict:
    ticket_id = ticket_id or str(uuid.uuid4())
    datos = {
        "usuario_id": usuario_id or str(uuid.uuid4()),
        "ticket_id": ticket_id,
        "jws": jws_falso(ticket_id),
        "estado": "ACTIVO",
        "resumen": {"evento": "Noche de Jazz ESCOM", "fecha": "2026-12-08", "inicio": "19:00",
                    "zona": "PLATEA", "fila": "A", "numero": 7},
    }
    datos.update(extra)
    return datos
