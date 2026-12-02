#!/usr/bin/env python3
"""Enrola la llave EXISTENTE de firma de boletos del Módulo 4 en la PKI del Módulo 1.

Genera un CSR PKCS#10 firmado con la llave privada de M4 (perfil event-signing, CN m4-tickets), lo
envía a POST /pki/csr de M1 como administrador y guarda el certificado y la cadena junto a las llaves,
en un volumen aparte (la llave privada solo se lee; nunca se copia ni se reemplaza).

Se ejecuta con la imagen de M1 (Python + cryptography), servicio de una sola ejecución
«m4-pki-enroll» de docker-compose.sistema.yml:

  docker compose -f docker-compose.yml -f docker-compose.sistema.yml run --rm m4-pki-enroll

Es idempotente: si ya hay un certificado de esta llave, emitido por la raíz actual de M1, vigente por
más de M4_PKI_RENEW_DAYS y no revocado, no hace nada. Si M1 no responde, avisa y termina con 0 (M4
sigue firmando sin cadena, como antes). Si el certificado está revocado NO se vuelve a enrolar solo
(M4_PKI_FORCE=1 para hacerlo a propósito). Termina con 1 solo ante errores de integridad (pareja de
llaves rota, M1 devuelve un certificado de otra llave o una raíz distinta de M1_PKI_ROOT_SHA256).

Salida en M4_PKI_DIR (por defecto /pki, montado en M4 como /run/pki:ro):
  certificate.pem  certificado de M4 (hoja)
  ca-chain.pem     intermedia de Eventos + raíz, tal como las entrega M1
  root-sha256      huella SHA-256 (hex) de la raíz: ancla para M6 y para la Wallet
  enrollment.json  serie, sujeto, vigencia, kid y huella (sin secretos)

Variables: M1_URL (http://m1-auth:8000), M1_ADMIN_EMAIL (admin@example.com),
M1_ADMIN_PASSWORD_FILE (/run/secrets/m1-admin-password), M4_KEY_DIR (/keys), M4_PKI_DIR (/pki),
M4_PKI_CN (m4-tickets), M4_PKI_VALID_DAYS (400), M4_PKI_RENEW_DAYS (30), M1_PKI_ROOT_SHA256 (huella
de la raíz fijada en la ceremonia; vacía = se confía en la raíz que publica M1 al enrolar),
M1_WAIT_SECONDS (90), M4_PKI_FORCE (0).
"""

from __future__ import annotations

import base64
import datetime as dt
import hashlib
import json
import os
import sys
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID

EVENT_SIGNING_EKU = x509.ObjectIdentifier("1.3.6.1.4.1.55555.1.1")

M1 = os.environ.get("M1_URL", "http://m1-auth:8000").rstrip("/")
ADMIN_EMAIL = os.environ.get("M1_ADMIN_EMAIL", "admin@example.com")
ADMIN_PASSWORD_FILE = os.environ.get("M1_ADMIN_PASSWORD_FILE", "/run/secrets/m1-admin-password")
KEY_DIR = Path(os.environ.get("M4_KEY_DIR", "/keys"))
OUT = Path(os.environ.get("M4_PKI_DIR", "/pki"))
CN = os.environ.get("M4_PKI_CN", "m4-tickets")
VALID_DAYS = int(os.environ.get("M4_PKI_VALID_DAYS", "400"))
RENEW_DAYS = int(os.environ.get("M4_PKI_RENEW_DAYS", "30"))
ROOT_PIN = "".join(c for c in os.environ.get("M1_PKI_ROOT_SHA256", "").lower() if c in "0123456789abcdef")
WAIT_SECONDS = int(os.environ.get("M1_WAIT_SECONDS", "90"))
FORCE = os.environ.get("M4_PKI_FORCE", "0") == "1"


class Integrity(Exception):
    """Error de integridad: termina con 1."""


class Unavailable(Exception):
    """M1 no disponible: aviso y salida 0."""


def log(msg: str) -> None:
    print(f"[m4-pki-enroll] {msg}", flush=True)


# --------------------------------------------------------------------------- HTTP
def http(method: str, path: str, body: dict | None = None, token: str | None = None) -> tuple[int, bytes]:
    data = json.dumps(body).encode() if body is not None else None
    req = urllib.request.Request(f"{M1}{path}", data=data, method=method)
    req.add_header("Accept", "application/json, application/x-pem-file, application/pkix-crl")
    if data is not None:
        req.add_header("Content-Type", "application/json")
    if token:
        req.add_header("Authorization", f"Bearer {token}")
    try:
        with urllib.request.urlopen(req, timeout=10) as res:
            return res.status, res.read(1024 * 1024)
    except urllib.error.HTTPError as exc:
        return exc.code, exc.read(64 * 1024)


def wait_for_chain() -> bytes:
    deadline = time.monotonic() + WAIT_SECONDS
    last = ""
    while True:
        try:
            status, body = http("GET", "/pki/ca-chain")
            if status == 200:
                return body
            last = f"HTTP {status}"
        except (urllib.error.URLError, OSError) as exc:
            last = type(exc).__name__
        if time.monotonic() >= deadline:
            raise Unavailable(f"M1 no publica su cadena en {M1}/pki/ca-chain ({last})")
        time.sleep(3)


# --------------------------------------------------------------------------- X.509
def load_certs(pem: bytes) -> list[x509.Certificate]:
    return x509.load_pem_x509_certificates(pem) if pem.strip() else []


def is_self_signed(cert: x509.Certificate) -> bool:
    if cert.subject != cert.issuer:
        return False
    try:
        cert.verify_directly_issued_by(cert)
        return True
    except Exception:  # noqa: BLE001
        return False


def root_of(certs: list[x509.Certificate]) -> x509.Certificate:
    roots = [c for c in certs if is_self_signed(c)]
    if len(roots) != 1:
        raise Integrity("La cadena de M1 no trae exactamente una raíz autofirmada")
    return roots[0]


def fingerprint(cert: x509.Certificate) -> str:
    return cert.fingerprint(hashes.SHA256()).hex()


def spki(key) -> bytes:
    return key.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)


def issuer_in(cert: x509.Certificate, cas: list[x509.Certificate]) -> x509.Certificate | None:
    for ca in cas:
        if ca.subject == cert.issuer:
            try:
                cert.verify_directly_issued_by(ca)
                return ca
            except Exception:  # noqa: BLE001
                continue
    return None


def chain_problem(leaf: x509.Certificate, cas: list[x509.Certificate], root: x509.Certificate, public_der: bytes) -> str | None:
    """None si el certificado sirve: misma llave, EKU de eventos y cadena hasta `root`."""
    if spki(leaf.public_key()) != public_der:
        return "el certificado no corresponde a la llave de M4"
    try:
        eku = leaf.extensions.get_extension_for_class(x509.ExtendedKeyUsage).value
    except x509.ExtensionNotFound:
        return "el certificado no tiene EKU"
    if EVENT_SIGNING_EKU not in eku:
        return "el certificado no es de firma de eventos"
    inter = issuer_in(leaf, cas)
    if inter is None:
        return "ninguna CA de la cadena firmó el certificado"
    if issuer_in(inter, [root]) is None:
        return "la intermedia no la firmó la raíz actual de M1"
    return None


def kid(public_key: ec.EllipticCurvePublicKey) -> str:
    n = public_key.public_numbers()
    b64 = lambda v: base64.urlsafe_b64encode(v.to_bytes(32, "big")).rstrip(b"=").decode()  # noqa: E731
    thumb = json.dumps({"crv": "P-256", "kty": "EC", "x": b64(n.x), "y": b64(n.y)}, separators=(",", ":"))
    return base64.urlsafe_b64encode(hashlib.sha256(thumb.encode()).digest()).rstrip(b"=").decode()


def revoked_in_crl(serial: int, issuer: x509.Certificate) -> bool | None:
    """True/False según la CRL de M1 firmada por `issuer`; None si no se pudo comprobar."""
    try:
        status, body = http("GET", "/pki/crl")
    except (urllib.error.URLError, OSError):
        return None
    if status != 200:
        return None
    text = body.decode("ascii", "replace")
    marker = "-----END X509 CRL-----"
    for block in text.split(marker):
        if "-----BEGIN X509 CRL-----" not in block:
            continue
        try:
            crl = x509.load_pem_x509_crl((block.strip() + "\n" + marker + "\n").encode())
        except ValueError:
            continue
        if crl.issuer != issuer.subject or not crl.is_signature_valid(issuer.public_key()):
            continue
        return crl.get_revoked_certificate_by_serial_number(serial) is not None
    return None


# --------------------------------------------------------------------------- archivos
def write_atomic(name: str, content: bytes) -> None:
    fd, tmp = tempfile.mkstemp(dir=OUT, prefix=f".{name}.")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(content)
        os.chmod(tmp, 0o444)
        os.replace(tmp, OUT / name)
    except BaseException:
        Path(tmp).unlink(missing_ok=True)
        raise


def load_keys() -> tuple[ec.EllipticCurvePrivateKey, bytes]:
    try:
        private = serialization.load_pem_private_key((KEY_DIR / "private.pem").read_bytes(), password=None)
        public = serialization.load_pem_public_key((KEY_DIR / "public.pem").read_bytes())
    except (OSError, ValueError) as exc:
        raise Integrity(f"No se pudieron leer las llaves de M4 en {KEY_DIR} ({type(exc).__name__})") from None
    if not isinstance(private, ec.EllipticCurvePrivateKey) or private.curve.name != "secp256r1":
        raise Integrity("La llave de M4 no es ECDSA P-256")
    if spki(private.public_key()) != spki(public):
        raise Integrity("private.pem y public.pem de M4 no forman una pareja")
    return private, spki(public)


# --------------------------------------------------------------------------- flujo
def current_enrollment(public_der: bytes, root: x509.Certificate) -> str:
    """'ok', 'revoked' o el motivo para (re)enrolar."""
    cert_file, chain_file = OUT / "certificate.pem", OUT / "ca-chain.pem"
    if not cert_file.exists() or not chain_file.exists():
        return "M4 aún no tiene certificado"
    try:
        leaf = x509.load_pem_x509_certificate(cert_file.read_bytes())
        cas = load_certs(chain_file.read_bytes())
    except ValueError:
        return "el certificado guardado está dañado"
    problem = chain_problem(leaf, cas, root, public_der)
    if problem:
        return problem
    left = leaf.not_valid_after_utc - dt.datetime.now(dt.UTC)
    if left < dt.timedelta(days=RENEW_DAYS):
        return f"el certificado vence en {left.days} días (renovación)"
    if revoked_in_crl(leaf.serial_number, issuer_in(leaf, cas)):
        return "revoked"
    return "ok"


def login() -> tuple[str, str]:
    try:
        password = Path(ADMIN_PASSWORD_FILE).read_text(encoding="utf-8").strip()
    except OSError:
        raise Unavailable(f"No hay contraseña del admin de M1 en {ADMIN_PASSWORD_FILE}") from None
    status, body = http("POST", "/auth/login", {"email": ADMIN_EMAIL, "password": password})
    del password
    if status != 200:
        raise Unavailable(f"El login del admin de M1 respondió HTTP {status}")
    data = json.loads(body)
    return data["access_token"], data.get("refresh_token", "")


def enroll(private: ec.EllipticCurvePrivateKey, public_der: bytes, root: x509.Certificate) -> None:
    csr = (
        x509.CertificateSigningRequestBuilder()
        .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, CN)]))
        .sign(private, hashes.SHA256())
    )
    access, refresh = login()
    try:
        status, body = http("POST", "/pki/csr", {
            "csr_pem": csr.public_bytes(serialization.Encoding.PEM).decode(),
            "profile": "event-signing",
            "valid_days": VALID_DAYS,
        }, token=access)
    finally:
        if refresh:  # cierra la sesión del admin (revoca la familia del refresh token)
            try:
                http("POST", "/auth/logout", {"refresh_token": refresh}, token=access)
            except (urllib.error.URLError, OSError):
                pass
    if status != 200:
        detail = body[:300].decode("utf-8", "replace")
        raise Unavailable(f"POST /pki/csr respondió HTTP {status}: {detail}")
    data = json.loads(body)
    leaf = x509.load_pem_x509_certificate(data["certificate_pem"].encode())
    cas = load_certs(data["ca_chain_pem"].encode())
    if fingerprint(root_of(cas)) != fingerprint(root):
        raise Integrity("M1 devolvió una cadena con una raíz distinta de /pki/ca-chain")
    problem = chain_problem(leaf, cas, root, public_der)
    if problem:
        raise Integrity(f"Certificado devuelto por M1 rechazado: {problem}")
    write_atomic("ca-chain.pem", data["ca_chain_pem"].encode())
    write_atomic("certificate.pem", leaf.public_bytes(serialization.Encoding.PEM))
    log(f"Certificado emitido: serie {data['serial_number']}, {leaf.subject.rfc4514_string()}, "
        f"vence {leaf.not_valid_after_utc.isoformat()}")


def save_metadata(root: x509.Certificate) -> None:
    leaf = x509.load_pem_x509_certificate((OUT / "certificate.pem").read_bytes())
    meta = {
        "serial_number": format(leaf.serial_number, "x"),
        "subject": leaf.subject.rfc4514_string(),
        "issuer": leaf.issuer.rfc4514_string(),
        "not_before": leaf.not_valid_before_utc.isoformat(),
        "not_after": leaf.not_valid_after_utc.isoformat(),
        "kid": kid(leaf.public_key()),
        "certificate_sha256": fingerprint(leaf),
        "root_sha256": fingerprint(root),
        "root_subject": root.subject.rfc4514_string(),
        "m1_url": M1,
    }
    write_atomic("root-sha256", (fingerprint(root) + "\n").encode())
    write_atomic("enrollment.json", (json.dumps(meta, indent=2) + "\n").encode())


def main() -> int:
    try:
        private, public_der = load_keys()
        OUT.mkdir(parents=True, exist_ok=True)
        os.chmod(OUT, 0o755)
        root = root_of(load_certs(wait_for_chain()))
        if ROOT_PIN and fingerprint(root) != ROOT_PIN:
            raise Integrity("La raíz que publica M1 no coincide con M1_PKI_ROOT_SHA256")
        state = "forzado (M4_PKI_FORCE=1)" if FORCE else current_enrollment(public_der, root)
        if state == "ok":
            log("M4 ya está enrolado con un certificado vigente de esta llave; no se cambia nada.")
        elif state == "revoked":
            log("AVISO: el certificado de M4 está REVOCADO en la CRL de M1. No se vuelve a enrolar solo: "
                "revise la causa y use M4_PKI_FORCE=1 (o rote la llave) si corresponde.")
        else:
            log(f"Enrolando la llave existente de M4 ({state}).")
            enroll(private, public_der, root)
        save_metadata(root)
        log(f"Raíz de M1 (ancla para M5/M6): sha256 {fingerprint(root)}")
        return 0
    except Unavailable as exc:
        log(f"AVISO: {exc}. M4 sigue firmando con su llave sin certificado del Módulo 1.")
        return 0
    except Integrity as exc:
        log(f"ERROR: {exc}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
