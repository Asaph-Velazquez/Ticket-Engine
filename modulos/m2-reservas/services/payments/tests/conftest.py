"""Configuración de pruebas de M3: BD propia `payments_test`, JWKS de prueba y dobles de M2/M4."""
import json
import os
import pathlib
import time
import uuid

import pytest
from sqlalchemy import create_engine, text

ROOT = pathlib.Path(__file__).resolve().parents[3]


def _cargar_env_dev() -> None:
    archivo = ROOT / ".env.dev"
    if not archivo.exists():
        return
    for linea in archivo.read_text().splitlines():
        linea = linea.strip()
        if linea and not linea.startswith("#") and "=" in linea:
            clave, _, valor = linea.partition("=")
            os.environ.setdefault(clave.strip(), valor.strip())


_cargar_env_dev()
DB_TEST = "payments_test"
os.environ["DATABASE_URL"] = f"postgresql+psycopg://postgres@127.0.0.1:5432/{DB_TEST}"
os.environ["PAYMENTS_WORKER"] = "0"          # el reconciliador se llama a mano en las pruebas
os.environ["STRIPE_SECRET_KEY"] = ""          # modo simulado por defecto
os.environ["STRIPE_PUBLISHABLE_KEY"] = ""
os.environ.setdefault("STRIPE_WEBHOOK_SECRET", "whsec_" + "a" * 48)
os.environ.setdefault("INTERNAL_API_KEY", "llave-interna-de-pruebas")
os.environ.setdefault("CATALOG_URL", "http://127.0.0.1:8002")
os.environ.setdefault("ISSUANCE_URL", "http://127.0.0.1:8004")

# Se recrea la BD de pruebas una vez por sesión.
_admin = create_engine("postgresql+psycopg://postgres@127.0.0.1:5432/postgres", isolation_level="AUTOCOMMIT")
with _admin.connect() as _c:
    _c.execute(text(f'DROP DATABASE IF EXISTS "{DB_TEST}" WITH (FORCE)'))
    _c.execute(text(f'CREATE DATABASE "{DB_TEST}"'))
_admin.dispose()

from boletos_common.encoding import b64u, b64u_decode  # noqa: E402
from boletos_common.testing import install_test_jwks, make_token  # noqa: E402
from cryptography.hazmat.primitives import hashes  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import ec  # noqa: E402
from cryptography.hazmat.primitives.ciphers.aead import AESGCM  # noqa: E402
from cryptography.hazmat.primitives.kdf.hkdf import HKDF  # noqa: E402
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import clients, service  # noqa: E402
from app.database import engine  # noqa: E402
from app.main import app  # noqa: E402

install_test_jwks()


@pytest.fixture(scope="session")
def client():
    with TestClient(app) as c:
        yield c


@pytest.fixture(autouse=True)
def _limpiar_bd(client):
    with engine.begin() as conn:
        conn.execute(text("TRUNCATE emision_boleto, evento_webhook, transaccion_pago, orden_pago, handshake "
                          "RESTART IDENTITY CASCADE"))
    yield


@pytest.fixture(autouse=True)
def _sin_esperas(monkeypatch):
    monkeypatch.setattr(service, "_dormir", lambda s: None)


class Usuario:
    def __init__(self, role: str = "buyer"):
        self.id = str(uuid.uuid4())
        self.token = make_token(role=role, sub=self.id)

    @property
    def headers(self) -> dict:
        return {"Authorization": f"Bearer {self.token}"}


@pytest.fixture
def usuario():
    return Usuario()


@pytest.fixture
def otro_usuario():
    return Usuario()


class CatalogoFalso:
    """Doble de M2: guarda locks emitidos y registra liberaciones."""

    EVENTO = {"id": str(uuid.uuid4()), "nombre": "Noche de Jazz ESCOM", "fecha": "2026-12-08",
              "hora_inicio": "19:00", "hora_fin": "22:00"}

    def __init__(self):
        self.locks: dict[str, dict] = {}
        self.liberados: list[dict] = []
        self.lock_held = True

    def crear_lock(self, usuario_id: str, precios: list[int] | None = None) -> tuple[str, list[str]]:
        precios = precios or [35000, 25000]
        asientos = [{"id": str(uuid.uuid4()), "zona": "PLATEA", "fila": "A", "numero": i + 1,
                     "precio_centavos": p, "estado": "BLOQUEADO"} for i, p in enumerate(precios)]
        payload = {"v": 1, "jti": uuid.uuid4().hex, "evento_id": self.EVENTO["id"],
                   "asiento_ids": [a["id"] for a in asientos], "usuario_id": usuario_id, "exp": int(time.time()) + 600}
        token = b64u(json.dumps(payload).encode()) + "." + b64u(os.urandom(32))
        self.locks[token] = {"payload": payload, "asientos": asientos}
        return token, payload["asiento_ids"]

    def verificar_lock(self, lock_token: str) -> dict:
        datos = self.locks.get(lock_token)
        if datos is None:
            return {"valid": False, "motivo": "firma inválida"}
        return {"valid": True, "payload": datos["payload"], "lock_held": self.lock_held, "evento": self.EVENTO,
                "asientos": datos["asientos"], "total_centavos": sum(a["precio_centavos"] for a in datos["asientos"])}

    def liberar_asientos(self, evento_id, asiento_ids, motivo, lock_token=None, usuario_id=None):
        self.liberados.append({"evento_id": evento_id, "asiento_ids": asiento_ids, "motivo": motivo,
                               "lock_token": lock_token, "usuario_id": usuario_id})


class EmisorFalso:
    """Doble de M4: registra cada llamada; puede fallar las primeras N veces."""

    def __init__(self):
        self.llamadas: list[tuple[str, str]] = []
        self.fallos_restantes = 0
        self.status_fallo = 503
        self.tickets: dict[tuple[str, str], str] = {}

    def emitir_boleto(self, orden_id: str, asiento_id: str) -> dict:
        self.llamadas.append((orden_id, asiento_id))
        if self.fallos_restantes:
            self.fallos_restantes -= 1
            raise clients.ErrorServicio("emision", self.status_fallo, "falla simulada")
        ticket = self.tickets.setdefault((orden_id, asiento_id), str(uuid.uuid4()))
        return {"ticket_id": ticket, "jws": "x.y.z", "payload_hash": "0" * 64, "estado": "ACTIVO"}


@pytest.fixture
def catalogo(monkeypatch):
    falso = CatalogoFalso()
    monkeypatch.setattr(clients, "verificar_lock", falso.verificar_lock)
    monkeypatch.setattr(clients, "liberar_asientos", falso.liberar_asientos)
    return falso


@pytest.fixture
def emisor(monkeypatch):
    falso = EmisorFalso()
    monkeypatch.setattr(clients, "emitir_boleto", falso.emitir_boleto)
    return falso


# --------------------------------------------------------------------------- lado del navegador


class SesionCliente:
    """Hace del lado del cliente lo que hará el navegador con WebCrypto: ECDH + HKDF + AES-GCM."""

    def __init__(self, client: TestClient, usuario: Usuario):
        self.privada = ec.generate_private_key(ec.SECP256R1())
        publica = self.privada.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
        resp = client.post("/api/pagos/handshake", json={"client_public_key": b64u(publica)}, headers=usuario.headers)
        assert resp.status_code == 201, resp.text
        self.hs = resp.json()
        servidor = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(),
                                                                b64u_decode(self.hs["server_public_key"]))
        compartido = self.privada.exchange(ec.ECDH(), servidor)
        self.k = HKDF(algorithm=hashes.SHA256(), length=32, salt=b64u_decode(self.hs["salt"]),
                      info=b"boletos-pagos-v1").derive(compartido)
        self.usuario = usuario

    def cifrar(self, claro: dict, aad_usuario: str | None = None) -> dict:
        iv = os.urandom(12)
        aad = f"{self.hs['handshake_id']}|{aad_usuario or self.usuario.id}".encode()
        ct = AESGCM(self.k).encrypt(iv, json.dumps(claro).encode(), aad)
        return {"handshake_id": self.hs["handshake_id"], "iv": b64u(iv), "ciphertext": b64u(ct)}


@pytest.fixture
def nueva_sesion(client):
    return lambda usuario: SesionCliente(client, usuario)


@pytest.fixture
def crear_orden(client, catalogo, nueva_sesion):
    """Crea una orden PENDIENTE completa y devuelve (orden_json, lock_token, asiento_ids)."""

    def _crear(usuario: Usuario, precios: list[int] | None = None):
        lock, asientos = catalogo.crear_lock(usuario.id, precios)
        sesion = nueva_sesion(usuario)
        body = sesion.cifrar({"lock_token": lock, "email": "comprador@boletos.mx", "tipo_boleto": "general",
                              "cantidad": len(asientos)})
        resp = client.post("/api/pagos/ordenes", json=body, headers=usuario.headers)
        assert resp.status_code == 201, resp.text
        return resp.json(), lock, asientos

    return _crear
