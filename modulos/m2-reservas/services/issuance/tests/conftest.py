"""Configuración de pruebas de M4: BD `issuance_test`, PKI falsa (M1) y dobles de M2, M3 y M5."""
import copy
import hashlib
import hmac
import os
import pathlib
import time
import uuid
from datetime import date, datetime, timedelta, timezone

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
DB_TEST = "issuance_test"
os.environ["DATABASE_URL"] = f"postgresql+psycopg://postgres@127.0.0.1:5432/{DB_TEST}"
os.environ["ISSUANCE_BACKGROUND"] = "0"  # certificado y outbox se disparan a mano en las pruebas
os.environ.setdefault("INTERNAL_API_KEY", "llave-interna-de-pruebas")
for _svc, _port in (("IDENTITY", 8001), ("CATALOG", 8002), ("PAYMENTS", 8003), ("WALLET", 8005)):
    os.environ.setdefault(f"{_svc}_URL", f"http://127.0.0.1:{_port}")

_admin = create_engine("postgresql+psycopg://postgres@127.0.0.1:5432/postgres", isolation_level="AUTOCOMMIT")
with _admin.connect() as _c:
    _c.execute(text(f'DROP DATABASE IF EXISTS "{DB_TEST}" WITH (FORCE)'))
    _c.execute(text(f'CREATE DATABASE "{DB_TEST}"'))
_admin.dispose()

from cryptography import x509  # noqa: E402
from cryptography.hazmat.primitives import hashes, serialization  # noqa: E402
from cryptography.hazmat.primitives.asymmetric import ec  # noqa: E402
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402

from app import clients  # noqa: E402
from app.database import engine  # noqa: E402
from app.firma import firmador  # noqa: E402
from app.main import app  # noqa: E402

INTERNO = {"X-Internal-Key": os.environ["INTERNAL_API_KEY"]}


def _nombre(cn: str) -> x509.Name:
    return x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, cn)])


class PKIFalsa:
    """Imita M1 `/internal/pki/csr` con una raíz y una intermedia `signing` reales."""

    def __init__(self):
        ahora = datetime.now(timezone.utc)
        self.raiz_key = ec.generate_private_key(ec.SECP256R1())
        self.raiz = (x509.CertificateBuilder().subject_name(_nombre("Boletos Root CA"))
                     .issuer_name(_nombre("Boletos Root CA")).public_key(self.raiz_key.public_key())
                     .serial_number(x509.random_serial_number()).not_valid_before(ahora - timedelta(days=1))
                     .not_valid_after(ahora + timedelta(days=3650))
                     .add_extension(x509.BasicConstraints(ca=True, path_length=1), critical=True)
                     .sign(self.raiz_key, hashes.SHA256()))
        self.int_key = ec.generate_private_key(ec.SECP256R1())
        self.intermedia = (x509.CertificateBuilder().subject_name(_nombre("Boletos Signing CA"))
                           .issuer_name(self.raiz.subject).public_key(self.int_key.public_key())
                           .serial_number(x509.random_serial_number()).not_valid_before(ahora - timedelta(days=1))
                           .not_valid_after(ahora + timedelta(days=1825))
                           .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
                           .sign(self.raiz_key, hashes.SHA256()))
        self.llamadas = 0
        self.fallos = 0
        self.otra_llave = False

    def firmar_csr(self, csr_pem: str, profile: str, name: str) -> dict:
        self.llamadas += 1
        if self.fallos:
            self.fallos -= 1
            raise clients.ErrorServicio("identidad", None, "ConnectError")
        csr = x509.load_pem_x509_csr(csr_pem.encode())
        assert csr.is_signature_valid, "M1 verifica la firma del CSR"
        assert profile == "signing" and name == "emisor-boletos"
        publica = ec.generate_private_key(ec.SECP256R1()).public_key() if self.otra_llave else csr.public_key()
        ahora = datetime.now(timezone.utc)
        cert = (x509.CertificateBuilder().subject_name(_nombre(name)).issuer_name(self.intermedia.subject)
                .public_key(publica).serial_number(x509.random_serial_number())
                .not_valid_before(ahora - timedelta(minutes=1)).not_valid_after(ahora + timedelta(days=365))
                .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
                .add_extension(x509.KeyUsage(digital_signature=True, content_commitment=True, key_encipherment=False,
                                             data_encipherment=False, key_agreement=False, key_cert_sign=False,
                                             crl_sign=False, encipher_only=False, decipher_only=False), critical=True)
                .add_extension(x509.ExtendedKeyUsage([ExtendedKeyUsageOID.CODE_SIGNING]), critical=False)
                .add_extension(x509.SubjectAlternativeName(
                    [x509.UniformResourceIdentifier(f"urn:boletos:signer:{name}")]), critical=False)
                .sign(self.int_key, hashes.SHA256()))
        pem = lambda c: c.public_bytes(serialization.Encoding.PEM).decode()  # noqa: E731
        return {"serial": format(cert.serial_number, "x"), "certificate_pem": pem(cert),
                "chain_pem": pem(self.intermedia) + pem(self.raiz)}


PKI = PKIFalsa()


@pytest.fixture(scope="session")
def client():
    original = clients.firmar_csr
    clients.firmar_csr = PKI.firmar_csr
    with TestClient(app) as c:
        firmador.asegurar_certificado()
        yield c
    clients.firmar_csr = original


@pytest.fixture
def pki(monkeypatch):
    monkeypatch.setattr(clients, "firmar_csr", PKI.firmar_csr)
    PKI.llamadas, PKI.fallos, PKI.otra_llave = 0, 0, False
    yield PKI
    PKI.fallos, PKI.otra_llave = 0, False


@pytest.fixture(autouse=True)
def _limpiar_bd(client):
    with engine.begin() as conn:
        conn.execute(text("TRUNCATE boleto, verificacion_orden, outbox RESTART IDENTITY"))
    yield


class Mundo:
    """Dobles de M2 (catálogo), M3 (pagos), M1 (identity_hash) y M5 (wallet)."""

    PEPPER = b"pepper-de-pruebas"

    def __init__(self):
        self.evento = {"id": str(uuid.uuid4()), "nombre": "Noche de Jazz ESCOM",
                       "fecha": (date.today() + timedelta(days=14)).isoformat(),
                       "hora_inicio": "19:00", "hora_fin": "22:00"}
        self.asientos: dict[str, dict] = {}
        self.ordenes: dict[str, dict] = {}
        self.locks: dict[str, dict] = {}
        self.lock_held = True
        self.vendidos: list[tuple] = []
        self.wallet: list[dict] = []
        self.estados_wallet: list[tuple] = []
        self.fallos_vendido = 0
        self.status_vendido = 503
        self.antes_de_identidad = None  # gancho para pruebas de concurrencia

    def nuevo_asiento(self, fila="A", numero=1, zona="PLATEA", precio=35000) -> str:
        aid = str(uuid.uuid4())
        self.asientos[aid] = {"id": aid, "zona": zona, "fila": fila, "numero": numero, "precio_centavos": precio,
                              "estado": "BLOQUEADO"}
        return aid

    def nueva_orden(self, n=2, estado="PAGADA", usuario_id=None, asiento_ids=None, lock_usuario=None) -> dict:
        usuario_id = usuario_id or str(uuid.uuid4())
        asiento_ids = asiento_ids or [self.nuevo_asiento(numero=i + 1) for i in range(n)]
        lock = "lock-" + uuid.uuid4().hex
        self.locks[lock] = {"v": 1, "jti": uuid.uuid4().hex, "evento_id": self.evento["id"],
                            "asiento_ids": list(asiento_ids), "usuario_id": lock_usuario or usuario_id,
                            "exp": int(time.time()) + 600}
        orden = {"orden_id": str(uuid.uuid4()), "usuario_id": usuario_id, "estado": estado,
                 "payment_intent_id": "pi_sim_" + uuid.uuid4().hex[:24], "asiento_ids": list(asiento_ids),
                 "evento_id": self.evento["id"], "email": "comprador@boletos.mx", "lock_token": lock}
        self.ordenes[orden["orden_id"]] = orden
        return orden

    # --- M3
    def obtener_orden(self, orden_id):
        if orden_id not in self.ordenes:
            raise clients.ErrorServicio("pagos", 404, "Orden no encontrada")
        return copy.deepcopy(self.ordenes[orden_id])

    # --- M2
    def verificar_lock(self, token):
        payload = self.locks.get(token)
        if payload is None:
            return {"valid": False, "motivo": "firma inválida"}
        asientos = [copy.deepcopy(self.asientos[a]) for a in payload["asiento_ids"]]
        return {"valid": True, "payload": copy.deepcopy(payload), "lock_held": self.lock_held,
                "evento": copy.deepcopy(self.evento), "asientos": asientos,
                "total_centavos": sum(a["precio_centavos"] for a in asientos)}

    def marcar_vendido(self, evento_id, asiento_id, ticket_id, lock_token=None):
        if self.fallos_vendido:
            self.fallos_vendido -= 1
            raise clients.ErrorServicio("catalogo", self.status_vendido, "falla simulada")
        assert lock_token in self.locks, "M4 debe mandar el lock_token de la compra"
        self.vendidos.append((evento_id, asiento_id, ticket_id))

    # --- M1
    def identity_hash(self, usuario_id):
        if self.antes_de_identidad:
            self.antes_de_identidad()
        return hmac.new(self.PEPPER, usuario_id.encode(), hashlib.sha256).hexdigest()

    # --- M5
    def entregar_wallet(self, datos):
        self.wallet.append(datos)

    def estado_wallet(self, ticket_id, estado):
        self.estados_wallet.append((ticket_id, estado))


@pytest.fixture
def mundo(monkeypatch):
    m = Mundo()
    for nombre in ("obtener_orden", "verificar_lock", "marcar_vendido", "identity_hash", "entregar_wallet",
                   "estado_wallet"):
        monkeypatch.setattr(clients, nombre, getattr(m, nombre))
    return m


@pytest.fixture
def emitir(client):
    def _emitir(orden_id, asiento_id):
        return client.post("/internal/emision/boletos", json={"orden_id": orden_id, "asiento_id": asiento_id},
                           headers=INTERNO)

    return _emitir
