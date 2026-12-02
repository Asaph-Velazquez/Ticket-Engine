"""Configuración de pruebas de M6: BD `access_test`, PKI desechable y servicios remotos simulados."""
import os
import uuid
from dataclasses import dataclass, field
from pathlib import Path

import pytest
from sqlalchemy import create_engine, text
from sqlalchemy.engine import make_url

REPO = Path(__file__).resolve().parents[3]
TEST_DB = "postgresql+psycopg://postgres@127.0.0.1:5432/access_test"


def _cargar_env_dev() -> None:
    archivo = REPO / ".env.dev"
    if archivo.exists():
        for linea in archivo.read_text().splitlines():
            linea = linea.strip()
            if linea and not linea.startswith("#") and "=" in linea:
                k, v = linea.split("=", 1)
                os.environ.setdefault(k, v)


_cargar_env_dev()
os.environ["DATABASE_URL"] = TEST_DB
os.environ["ACCESS_NOTIFY_RETRY_SECONDS"] = "0"  # sin barrido periódico durante las pruebas
os.environ.pop("PKI_ROOT_SHA256", None)
for _svc in ("IDENTITY", "CATALOG", "PAYMENTS", "ISSUANCE", "WALLET", "ACCESS"):
    os.environ[f"{_svc}_URL"] = "http://127.0.0.1:9"  # puerto cerrado: toda llamada real falla rápido

import helpers  # noqa: E402


def _recrear_bd() -> None:
    u = make_url(TEST_DB)
    admin = create_engine(u.set(database="postgres"), isolation_level="AUTOCOMMIT")
    with admin.connect() as conn:
        conn.execute(text(f'DROP DATABASE IF EXISTS "{u.database}" WITH (FORCE)'))
    admin.dispose()


@pytest.fixture(scope="session")
def pki() -> helpers.PKI:
    return helpers.crear_pki()


@pytest.fixture(scope="session")
def client():
    from fastapi.testclient import TestClient

    from boletos_common.testing import install_test_jwks

    _recrear_bd()
    install_test_jwks()
    from app.main import app

    with TestClient(app) as c:
        yield c


@dataclass
class Falsos:
    """Estado de los servicios simulados; cada prueba puede cambiarlo."""

    cadena: dict
    crls: dict
    certificado: dict
    capacidades: dict = field(default_factory=dict)
    estados: dict = field(default_factory=dict)
    avisos: list = field(default_factory=list)
    fallas_aviso: int = 0
    m4_caido: bool = False
    m1_caido: bool = False


@pytest.fixture(autouse=True)
def falsos(monkeypatch, pki):
    from app import clients
    from app.pki import almacen

    f = Falsos(cadena=pki.cadena(), crls=pki.crls(), certificado=pki.respuesta_certificado())

    def m1(dato):
        def _f():
            if f.m1_caido:
                raise clients.ServicioNoDisponible("M1 caído")
            return getattr(f, dato)
        return _f

    def certificado():
        if f.m4_caido:
            raise clients.ServicioNoDisponible("M4 caído")
        return f.certificado

    def estado(ticket_id):
        if f.m4_caido:
            raise clients.ServicioNoDisponible("M4 caído")
        return {"ticket_id": ticket_id, "estado": f.estados.get(ticket_id, "ACTIVO")}

    def aviso(destino):
        def _f(ticket_id):
            if f.fallas_aviso > 0:
                f.fallas_aviso -= 1
                raise clients.ServicioNoDisponible("falla simulada")
            f.avisos.append((destino, ticket_id))
        return _f

    def capacidad(evento_id):
        if evento_id not in f.capacidades:
            raise clients.NoEncontrado(evento_id)
        return f.capacidades[evento_id]

    monkeypatch.setattr(clients, "fetch_ca_chain", m1("cadena"))
    monkeypatch.setattr(clients, "fetch_crls", m1("crls"))
    monkeypatch.setattr(clients, "fetch_issuer_certificate", certificado)
    monkeypatch.setattr(clients, "get_ticket_status", estado)
    monkeypatch.setattr(clients, "notify_issuance_used", aviso("M4"))
    monkeypatch.setattr(clients, "notify_wallet_used", aviso("M5"))
    monkeypatch.setattr(clients, "get_event_capacity", capacidad)
    almacen.reset()
    yield f
    almacen.reset()


@pytest.fixture
def evento_id() -> str:
    return str(uuid.uuid4())


@pytest.fixture
def staff_token() -> str:
    from boletos_common.testing import make_token

    return make_token(role="staff", sub=str(uuid.uuid4()), email="staff@boletos.mx")


@pytest.fixture
def validar(client, pki, staff_token):
    """`validar(qr, evento_id, disp=None, token=None, **kw)` → respuesta HTTP de /api/acceso/validar."""

    def _validar(qr, evento_id, disp=None, token=None, **kw):
        p = helpers.peticion_validar(disp or pki.disp_ok, qr, evento_id, token or staff_token, **kw)
        return client.post("/api/acceso/validar", content=p.body, headers=p.headers)

    return _validar
