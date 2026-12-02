"""Genera la PKI de PRUEBA para las pruebas del verificador de cadena (M5 y M6).

Imita las extensiones de modulos/m1-auth/app/crypto/ca.py (raíz pathLen=1, intermedias pathLen=0,
hoja event-signing con KeyUsage digitalSignature y EKU 1.3.6.1.4.1.55555.1.1), con fechas fijas
para que las pruebas no dependan del reloj: válidas de 2026-01-01 a 2036-01-01.

Uso (sin Python en el host, con la imagen de M1 ya construida):
  docker run --rm -v "$PWD/tests/pki:/out" -w /out --entrypoint python boletera-m1-auth:dev generar-fixtures.py
Las llaves privadas de aquí son SOLO de prueba.
"""

from __future__ import annotations

import datetime as dt
import json
from pathlib import Path

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID

OUT = Path(__file__).with_name("fixtures")
EVENT_EKU = x509.ObjectIdentifier("1.3.6.1.4.1.55555.1.1")
T0 = dt.datetime(2026, 1, 1, tzinfo=dt.UTC)
T1 = dt.datetime(2036, 1, 1, tzinfo=dt.UTC)


def name(cn: str, ou: str) -> x509.Name:
    return x509.Name([
        x509.NameAttribute(NameOID.COUNTRY_NAME, "MX"),
        x509.NameAttribute(NameOID.ORGANIZATION_NAME, "Boletera Auditorio"),
        x509.NameAttribute(NameOID.ORGANIZATIONAL_UNIT_NAME, ou),
        x509.NameAttribute(NameOID.COMMON_NAME, cn),
    ])


def ku(sign=False, cert=False, crl=False) -> x509.KeyUsage:
    return x509.KeyUsage(sign, False, False, False, False, cert, crl, False, False)


def ca_cert(subject, key, issuer_name, issuer_key, path_len, serial):
    return (
        x509.CertificateBuilder().subject_name(subject).issuer_name(issuer_name)
        .public_key(key.public_key()).serial_number(serial)
        .not_valid_before(T0).not_valid_after(T1)
        .add_extension(x509.BasicConstraints(ca=True, path_length=path_len), critical=True)
        .add_extension(ku(cert=True, crl=True), critical=True)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(key.public_key()), critical=False)
        .sign(issuer_key, hashes.SHA256())
    )


def leaf_cert(pub, issuer, issuer_key, serial, eku=(EVENT_EKU,), nb=T0, na=T1, cn="m4-tickets"):
    return (
        x509.CertificateBuilder().subject_name(name(cn, "Perfil event-signing"))
        .issuer_name(issuer.subject).public_key(pub).serial_number(serial)
        .not_valid_before(nb).not_valid_after(na)
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
        .add_extension(ku(sign=True), critical=True)
        .add_extension(x509.ExtendedKeyUsage(list(eku)), critical=False)
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(pub), critical=False)
        .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(issuer.public_key()), critical=False)
        .add_extension(x509.SubjectAlternativeName([x509.UniformResourceIdentifier(f"urn:boletera:event-signing:{cn}")]), critical=False)
        .sign(issuer_key, hashes.SHA256())
    )


def crl(issuer, issuer_key, number, revoked=(), this=T0, nxt=T1):
    b = (
        x509.CertificateRevocationListBuilder().issuer_name(issuer.subject)
        .last_update(this).next_update(nxt)
        .add_extension(x509.CRLNumber(number), critical=False)
        .add_extension(x509.AuthorityKeyIdentifier.from_issuer_public_key(issuer.public_key()), critical=False)
    )
    for serial in revoked:
        b = b.add_revoked_certificate(
            x509.RevokedCertificateBuilder().serial_number(serial)
            .revocation_date(dt.datetime(2026, 6, 1, tzinfo=dt.UTC))
            .add_extension(x509.CRLReason(x509.ReasonFlags.key_compromise), critical=False).build()
        )
    return b.sign(issuer_key, hashes.SHA256())


def pem(obj) -> str:
    return obj.public_bytes(serialization.Encoding.PEM).decode()


def main() -> None:
    OUT.mkdir(exist_ok=True)
    k = lambda: ec.generate_private_key(ec.SECP256R1())  # noqa: E731
    root_k, ev_k, sv_k, leaf_k, other_k, rogue_root_k, rogue_ev_k = (k() for _ in range(7))
    root_n = name("Boletera TTP Root CA", "Tercera Entidad de Confianza")
    root = ca_cert(root_n, root_k, root_n, root_k, 1, 0x1001)
    ev = ca_cert(name("Boletera M1 Intermedia de Eventos", "Modulo 1"), ev_k, root_n, root_k, 0, 0x2001)
    sv = ca_cert(name("Boletera M1 Intermedia de Servicios", "Modulo 1"), sv_k, root_n, root_k, 0, 0x2002)
    # Raíz e intermedia apócrifas con los MISMOS nombres (otro par de llaves).
    rogue_root = ca_cert(root_n, rogue_root_k, root_n, rogue_root_k, 1, 0x1001)
    rogue_ev = ca_cert(name("Boletera M1 Intermedia de Eventos", "Modulo 1"), rogue_ev_k, root_n, rogue_root_k, 0, 0x2001)

    leaf_serial = 0x4A8F12C90E1B
    files = {
        "root.pem": pem(root),
        "events.pem": pem(ev),
        "services.pem": pem(sv),
        "rogue-root.pem": pem(rogue_root),
        "rogue-events.pem": pem(rogue_ev),
        "leaf.pem": pem(leaf_cert(leaf_k.public_key(), ev, ev_k, leaf_serial)),
        "leaf-wrong-eku.pem": pem(leaf_cert(leaf_k.public_key(), ev, ev_k, 0x5001, eku=(ExtendedKeyUsageOID.CLIENT_AUTH,))),
        "leaf-other-key.pem": pem(leaf_cert(other_k.public_key(), ev, ev_k, 0x5002)),
        "leaf-expired.pem": pem(leaf_cert(leaf_k.public_key(), ev, ev_k, 0x5003,
                                          nb=dt.datetime(2020, 1, 1, tzinfo=dt.UTC), na=dt.datetime(2021, 1, 1, tzinfo=dt.UTC))),
        "leaf-rogue.pem": pem(leaf_cert(leaf_k.public_key(), rogue_ev, rogue_ev_k, leaf_serial)),
        "leaf-by-services.pem": pem(leaf_cert(leaf_k.public_key(), sv, sv_k, 0x5004)),
        "crl-empty.pem": pem(crl(ev, ev_k, 1)) + pem(crl(sv, sv_k, 1)),
        "crl-revoked.pem": pem(crl(ev, ev_k, 2, revoked=(0x1234, leaf_serial))) + pem(crl(sv, sv_k, 2)),
        "crl-expired.pem": pem(crl(ev, ev_k, 3, this=dt.datetime(2026, 6, 1, tzinfo=dt.UTC), nxt=dt.datetime(2026, 6, 2, tzinfo=dt.UTC))),
        "crl-services-only.pem": pem(crl(sv, sv_k, 1)),
        "crl-forged.pem": pem(crl(rogue_ev, rogue_ev_k, 99)),
        "leaf-key.pem": leaf_k.private_bytes(serialization.Encoding.PEM, serialization.PrivateFormat.PKCS8,
                                             serialization.NoEncryption()).decode(),
    }
    for fname, content in files.items():
        (OUT / fname).write_text(content, encoding="ascii")
    pub = leaf_k.public_key().public_numbers()
    import base64
    b64u = lambda n: base64.urlsafe_b64encode(n.to_bytes(32, "big")).rstrip(b"=").decode()  # noqa: E731
    meta = {
        "rootSha256": root.fingerprint(hashes.SHA256()).hex(),
        "rogueRootSha256": rogue_root.fingerprint(hashes.SHA256()).hex(),
        "leafSerial": format(leaf_serial, "x"),
        "leafJwk": {"kty": "EC", "crv": "P-256", "x": b64u(pub.x), "y": b64u(pub.y)},
        "nota": "PKI de PRUEBA generada por generar-fixtures.py; válida 2026-01-01..2036-01-01",
    }
    (OUT / "meta.json").write_text(json.dumps(meta, indent=2) + "\n", encoding="ascii")
    print(f"{len(files)} archivos en {OUT}")


if __name__ == "__main__":
    main()
