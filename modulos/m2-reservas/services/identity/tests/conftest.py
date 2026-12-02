"""Configuración de pruebas de M1: BD propia `identity_test`, recreada en cada sesión de pruebas."""
import base64
import os
import pathlib
import uuid

import pytest
from sqlalchemy import create_engine, text

RAIZ_REPO = pathlib.Path(__file__).resolve().parents[3]
PG_BASE = "postgresql+psycopg://postgres@127.0.0.1:5432"
BD_PRUEBAS = "identity_test"


def _cargar_env(ruta: pathlib.Path) -> None:
    if not ruta.exists():
        return
    for linea in ruta.read_text().splitlines():
        linea = linea.strip()
        if linea and not linea.startswith("#") and "=" in linea:
            k, v = linea.split("=", 1)
            os.environ.setdefault(k.strip(), v.strip())


_cargar_env(RAIZ_REPO / ".env.dev")
# Si no hay .env.dev (p. ej. CI), secretos aleatorios de prueba.
for _var in ("PKI_KEK", "PEPPER"):
    os.environ.setdefault(_var, base64.b64encode(os.urandom(32)).decode())
os.environ.setdefault("INTERNAL_API_KEY", "llave-interna-de-pruebas")
os.environ["DATABASE_URL"] = f"{PG_BASE}/{BD_PRUEBAS}"
os.environ["ADMIN_EMAIL"] = "admin@boletos.mx"
os.environ["ADMIN_PASSWORD"] = "Admin-Boletos-2026"
os.environ["STAFF_EMAIL"] = "staff@boletos.mx"
os.environ["STAFF_PASSWORD"] = "Staff-Boletos-2026"
os.environ.setdefault("PUBLIC_BASE_URL", "http://localhost:5173")

ADMIN = (os.environ["ADMIN_EMAIL"], os.environ["ADMIN_PASSWORD"])
STAFF = (os.environ["STAFF_EMAIL"], os.environ["STAFF_PASSWORD"])
PASSWORD = "Contrasena-Segura-2026"
INTERNAL = {"X-Internal-Key": os.environ["INTERNAL_API_KEY"]}


def recrear_bd(nombre: str) -> str:
    eng = create_engine(f"{PG_BASE}/postgres", isolation_level="AUTOCOMMIT")
    with eng.connect() as c:
        c.execute(text(f'DROP DATABASE IF EXISTS "{nombre}" WITH (FORCE)'))
        c.execute(text(f'CREATE DATABASE "{nombre}"'))
    eng.dispose()
    return f"{PG_BASE}/{nombre}"


@pytest.fixture(scope="session")
def client():
    recrear_bd(BD_PRUEBAS)
    from fastapi.testclient import TestClient

    from app.main import app

    with TestClient(app) as c:
        yield c


@pytest.fixture(scope="session")
def engine(client):
    from app.database import get_engine

    return get_engine()


def bearer(token: str) -> dict:
    return {"Authorization": f"Bearer {token}"}


def login(client, email: str, password: str):
    return client.post("/api/auth/login", json={"email": email, "password": password})


@pytest.fixture(scope="session")
def admin_token(client) -> str:
    r = login(client, *ADMIN)
    assert r.status_code == 200, r.text
    return r.json()["access_token"]


@pytest.fixture(scope="session")
def admin_h(admin_token) -> dict:
    return bearer(admin_token)


@pytest.fixture
def nuevo_usuario(client):
    """Registra un comprador con correo único y devuelve (email, password, json_usuario)."""

    def _crear(password: str = PASSWORD, nombre: str = "Usuario de Prueba"):
        email = f"u-{uuid.uuid4().hex[:10]}@escom.ipn.mx"
        r = client.post("/api/auth/register", json={"email": email, "password": password, "nombre": nombre})
        assert r.status_code == 201, r.text
        return email, password, r.json()

    return _crear


@pytest.fixture
def sesion(client, nuevo_usuario):
    """Comprador recién registrado y con sesión iniciada: (email, password, respuesta_login)."""

    def _crear():
        email, password, _ = nuevo_usuario()
        r = login(client, email, password)
        assert r.status_code == 200, r.text
        return email, password, r.json()

    return _crear
