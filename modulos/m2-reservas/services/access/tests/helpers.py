"""Utilidades de prueba de M6: PKI desechable, emisor M4 falso, QR dinámico y peticiones firmadas.

El QR se construye aquí con HKDF/HMAC escritos con la biblioteca estándar (no con app.qr),
para que las pruebas comprueben la FÓRMULA del contrato y no solo que M6 coincide consigo mismo.
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import os
import secrets
import time
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

from cryptography import x509
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature
from cryptography.hazmat.primitives.serialization import Encoding
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

from boletos_common.canonical import canonical_json
from boletos_common.encoding import b64u

AHORA = lambda: datetime.now(timezone.utc)  # noqa: E731


def _pem(cert: x509.Certificate) -> str:
    return cert.public_bytes(Encoding.PEM).decode()


def _ku(**kw) -> x509.KeyUsage:
    base = dict(digital_signature=False, content_commitment=False, key_encipherment=False, data_encipherment=False,
                key_agreement=False, key_cert_sign=False, crl_sign=False, encipher_only=False, decipher_only=False)
    base.update(kw)
    return x509.KeyUsage(**base)


@dataclass
class Par:
    cert: x509.Certificate
    key: ec.EllipticCurvePrivateKey

    @property
    def pem(self) -> str:
        return _pem(self.cert)

    @property
    def uri(self) -> str:
        san = self.cert.extensions.get_extension_for_class(x509.SubjectAlternativeName).value
        return san.get_values_for_type(x509.UniformResourceIdentifier)[0]


def crear_ca(cn: str, emisor: Par | None = None, path_len: int = 0) -> Par:
    key = ec.generate_private_key(ec.SECP256R1())
    nombre = x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, cn)])
    b = (x509.CertificateBuilder()
         .subject_name(nombre)
         .issuer_name(emisor.cert.subject if emisor else nombre)
         .public_key(key.public_key())
         .serial_number(x509.random_serial_number())
         .not_valid_before(AHORA() - timedelta(days=1))
         .not_valid_after(AHORA() + timedelta(days=365))
         .add_extension(x509.BasicConstraints(ca=True, path_length=path_len), critical=True)
         .add_extension(_ku(key_cert_sign=True, crl_sign=True), critical=True)
         .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False))
    if emisor:
        b = b.add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(emisor.key.public_key()), critical=False)
    return Par(b.sign(emisor.key if emisor else key, hashes.SHA256()), key)


def crear_hoja(ca: Par, uri: str, eku, ku: x509.KeyUsage | None = None, vence_en: timedelta = timedelta(days=365),
               es_ca: bool = False) -> Par:
    key = ec.generate_private_key(ec.SECP256R1())
    b = (x509.CertificateBuilder()
         .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, uri)]))
         .issuer_name(ca.cert.subject)
         .public_key(key.public_key())
         .serial_number(x509.random_serial_number())
         .not_valid_before(AHORA() - timedelta(days=2))
         .not_valid_after(AHORA() + vence_en)
         .add_extension(x509.BasicConstraints(ca=es_ca, path_length=None), critical=True)
         .add_extension(ku or _ku(digital_signature=True), critical=True)
         .add_extension(x509.ExtendedKeyUsage([eku]), critical=False)
         .add_extension(x509.SubjectAlternativeName([x509.UniformResourceIdentifier(uri)]), critical=False)
         .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
         .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(ca.key.public_key()), critical=False))
    return Par(b.sign(ca.key, hashes.SHA256()), key)


def crear_crl(ca: Par, revocados: list[int] = (), vence_en: timedelta = timedelta(days=1)) -> str:
    b = (x509.CertificateRevocationListBuilder()
         .issuer_name(ca.cert.subject)
         .last_update(AHORA() - timedelta(minutes=5))
         .next_update(AHORA() + vence_en))
    for serial in revocados:
        b = b.add_revoked_certificate(
            x509.RevokedCertificateBuilder().serial_number(serial).revocation_date(AHORA()).build())
    return b.sign(ca.key, hashes.SHA256()).public_bytes(Encoding.PEM).decode()


def thumbprint(key: ec.EllipticCurvePrivateKey) -> str:
    n = key.public_key().public_numbers()
    jwk = {"crv": "P-256", "kty": "EC", "x": b64u(n.x.to_bytes(32, "big")), "y": b64u(n.y.to_bytes(32, "big"))}
    return b64u(hashlib.sha256(canonical_json(jwk)).digest())


@dataclass
class PKI:
    """Raíz → intermedias devices/signing (como M1) + una CA impostora con LOS MISMOS nombres."""

    raiz: Par
    devices: Par
    signing: Par
    impostora_devices: Par
    impostora_signing: Par
    disp_ok: Par
    disp_revocado: Par
    disp_ajeno: Par
    disp_sin_clientauth: Par
    disp_vencido: Par
    m4: Par
    m4_impostor: Par
    otro_firmante: Par

    @property
    def kid_m4(self) -> str:
        return thumbprint(self.m4.key)

    def cadena(self) -> dict:
        return {"root": self.raiz.pem,
                "intermediates": {"services": self.signing.pem, "devices": self.devices.pem, "signing": self.signing.pem}}

    def crls(self, revocados_devices=None, revocados_signing=()) -> dict:
        if revocados_devices is None:
            revocados_devices = [self.disp_revocado.cert.serial_number]
        return {"devices": crear_crl(self.devices, revocados_devices),
                "signing": crear_crl(self.signing, list(revocados_signing)),
                "services": crear_crl(self.signing)}

    def respuesta_certificado(self, par: Par | None = None) -> dict:
        par = par or self.m4
        return {"kid": thumbprint(par.key), "jwk": {}, "certificate_pem": par.pem, "chain_pem": self.signing.pem}


def crear_pki() -> PKI:
    raiz = crear_ca("Boletos Root CA", path_len=1)
    devices = crear_ca("Boletos Devices CA", raiz)
    signing = crear_ca("Boletos Signing CA", raiz)
    raiz_mala = crear_ca("Boletos Root CA", path_len=1)
    imp_dev = crear_ca("Boletos Devices CA", raiz_mala)
    imp_sig = crear_ca("Boletos Signing CA", raiz_mala)
    uri = lambda: f"urn:boletos:device:{uuid.uuid4()}"  # noqa: E731
    signer = "urn:boletos:signer:emisor-boletos"
    ku_firma = _ku(digital_signature=True, content_commitment=True)
    return PKI(
        raiz=raiz, devices=devices, signing=signing, impostora_devices=imp_dev, impostora_signing=imp_sig,
        disp_ok=crear_hoja(devices, uri(), ExtendedKeyUsageOID.CLIENT_AUTH),
        disp_revocado=crear_hoja(devices, uri(), ExtendedKeyUsageOID.CLIENT_AUTH),
        disp_ajeno=crear_hoja(imp_dev, uri(), ExtendedKeyUsageOID.CLIENT_AUTH),
        disp_sin_clientauth=crear_hoja(devices, uri(), ExtendedKeyUsageOID.SERVER_AUTH),
        disp_vencido=crear_hoja(devices, uri(), ExtendedKeyUsageOID.CLIENT_AUTH, vence_en=timedelta(days=-1)),
        m4=crear_hoja(signing, signer, ExtendedKeyUsageOID.CODE_SIGNING, ku_firma),
        m4_impostor=crear_hoja(imp_sig, signer, ExtendedKeyUsageOID.CODE_SIGNING, ku_firma),
        otro_firmante=crear_hoja(signing, "urn:boletos:signer:componentes", ExtendedKeyUsageOID.CODE_SIGNING, ku_firma),
    )


# ------------------------------------------------------------------ boletos y QR

def payload_boleto(evento_id: str, **cambios) -> dict:
    now = int(time.time())
    p = {"v": 1, "iss": "boletos-emisor", "aud": "boletos-acceso", "jti": str(uuid.uuid4()),
         "sub": secrets.token_hex(32),
         "evt": {"id": evento_id},
         "seat": {"id": str(uuid.uuid4()), "zona": "PLATEA", "fila": "A", "numero": 7},
         "pay": {"orden_id": str(uuid.uuid4())},
         "iat": now, "nbf": now, "exp": now + 6 * 3600}
    p.update(cambios)
    return p


def _r_s(key: ec.EllipticCurvePrivateKey, datos: bytes) -> bytes:
    r, s = decode_dss_signature(key.sign(datos, ec.ECDSA(hashes.SHA256())))
    return r.to_bytes(32, "big") + s.to_bytes(32, "big")


def firmar_jws(key: ec.EllipticCurvePrivateKey, kid: str, payload: dict, header: dict | None = None) -> str:
    h = b64u(canonical_json(header or {"alg": "ES256", "typ": "boleto+jws", "kid": kid}))
    p = b64u(canonical_json(payload))
    return f"{h}.{p}.{b64u(_r_s(key, f'{h}.{p}'.encode()))}"


def hkdf_sha256(ikm: bytes, salt: bytes, info: bytes, length: int = 32) -> bytes:
    prk = hmac.new(salt, ikm, hashlib.sha256).digest()
    okm, t, i = b"", b"", 1
    while len(okm) < length:
        t = hmac.new(prk, t + info + bytes([i]), hashlib.sha256).digest()
        okm, i = okm + t, i + 1
    return okm[:length]


def master_key() -> bytes:
    return base64.b64decode(os.environ["QR_MASTER_KEY"])


def construir_qr(jws: str, ticket_id: str, identity_hash: str, now: float | None = None, w: int | None = None,
                 exp: int | None = None, session_id: bytes | None = None, llave_maestra: bytes | None = None) -> str:
    now = time.time() if now is None else now
    exp = int(now) + 12 * 3600 if exp is None else exp
    sid = session_id or os.urandom(16)
    sk = hkdf_sha256(llave_maestra or master_key(), sid, f"qr|{identity_hash}|{exp}".encode())
    w = int(now // 15) if w is None else w
    mac = b64u(hmac.new(sk, f"{ticket_id}|{w}".encode(), hashlib.sha256).digest())
    return f"B1~{jws}~{b64u(sid)}~{exp}~{w}~{mac}"


@dataclass
class Boleto:
    payload: dict
    jws: str

    @property
    def ticket_id(self) -> str:
        return self.payload["jti"]

    def qr(self, **kw) -> str:
        return construir_qr(self.jws, self.ticket_id, self.payload["sub"], **kw)


def emitir(pki: PKI, evento_id: str, key=None, kid=None, **cambios) -> Boleto:
    payload = payload_boleto(evento_id, **cambios)
    return Boleto(payload, firmar_jws(key or pki.m4.key, kid or pki.kid_m4, payload))


# ------------------------------------------------------------------ peticiones firmadas

def headers_dispositivo(disp: Par, body: bytes, ts: int | None = None, llave=None) -> dict:
    ts_txt = str(int(time.time()) if ts is None else ts)
    return {
        "X-Device-Cert": base64.b64encode(disp.cert.public_bytes(Encoding.DER)).decode(),
        "X-Device-Timestamp": ts_txt,
        "X-Device-Signature": b64u(_r_s(llave or disp.key, ts_txt.encode() + b"." + body)),
    }


@dataclass
class Peticion:
    body: bytes
    headers: dict = field(default_factory=dict)


def peticion_validar(disp: Par, qr: str, evento_id: str, token: str, **kw) -> Peticion:
    body = json.dumps({"qr": qr, "evento_id": evento_id}).encode()
    h = headers_dispositivo(disp, body, **kw)
    h.update({"Authorization": f"Bearer {token}", "Content-Type": "application/json"})
    return Peticion(body, h)
