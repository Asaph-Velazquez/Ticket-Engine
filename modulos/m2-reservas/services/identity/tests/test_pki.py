"""RF-10 a RF-15: jerarquía de CA, firma de CSR por perfil, revocación/CRL y custodia de llaves."""
import threading
from datetime import datetime, timedelta, timezone

import pytest
from cryptography import x509
from cryptography.exceptions import InvalidSignature, InvalidTag
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec, rsa
from cryptography.x509.oid import ExtendedKeyUsageOID as EKU
from cryptography.x509.verification import PolicyBuilder, Store, VerificationError
from sqlalchemy import text

from boletos_common.crypto import unseal
from conftest import INTERNAL, recrear_bd
from pki_util import cadena, ext, generar_csr, ski


def _firmar(client, csr_pem, profile="service", **extra):
    return client.post("/internal/pki/csr", headers=INTERNAL, json={"csr_pem": csr_pem, "profile": profile, **extra})


def _aprox(delta: timedelta, dias: int) -> bool:
    return abs(delta - timedelta(days=dias)) < timedelta(minutes=10)


# ------------------------------------------------------------------------------------- jerarquía (RF-10)
def test_cadena_ca_raiz_e_intermedias_verifican(client):
    raiz, inter = cadena(client)
    assert set(inter) == {"services", "devices", "signing"}

    # Raíz autofirmada, P-256, pathLen=1, keyCertSign+cRLSign, 10 años
    raiz.verify_directly_issued_by(raiz)
    assert raiz.subject == raiz.issuer
    assert raiz.subject.get_attributes_for_oid(x509.NameOID.COMMON_NAME)[0].value == "Boletos Root CA"
    assert isinstance(raiz.public_key().curve, ec.SECP256R1)
    bc = ext(raiz, x509.BasicConstraints)
    assert bc.critical and bc.value.ca is True and bc.value.path_length == 1
    ku = ext(raiz, x509.KeyUsage)
    assert ku.critical and ku.value.key_cert_sign and ku.value.crl_sign
    assert _aprox(raiz.not_valid_after_utc - raiz.not_valid_before_utc, 3650)

    for cert in inter.values():
        cert.verify_directly_issued_by(raiz)  # firma de la raíz sobre la intermedia
        assert cert.issuer == raiz.subject
        bc = ext(cert, x509.BasicConstraints)
        assert bc.critical and bc.value.ca is True and bc.value.path_length == 0  # no puede crear sub-CA
        assert ext(cert, x509.KeyUsage).value.key_cert_sign
        assert ext(cert, x509.AuthorityKeyIdentifier).value.key_identifier == ski(raiz)
        assert _aprox(cert.not_valid_after_utc - cert.not_valid_before_utc, 1825)
        assert isinstance(cert.public_key().curve, ec.SECP256R1)
    # Cada intermedia tiene su propia llave
    assert len({ski(c) for c in inter.values()}) == 3


def test_ca_chain_pem(client):
    r = client.get("/pki/ca-chain.pem")
    assert r.status_code == 200 and r.headers["content-type"].startswith("application/x-pem-file")
    certs = x509.load_pem_x509_certificates(r.content)
    raiz, inter = cadena(client)
    assert certs == [raiz, inter["services"], inter["devices"], inter["signing"]]


def test_intermedia_con_pathlen0_impide_subca(client):
    """Una 'sub-CA' firmada por una intermedia es rechazada por un verificador X.509 estándar."""
    from app import pki
    from app.database import SessionLocal
    from app.models import AutoridadCertificadora

    raiz, inter = cadena(client)
    with SessionLocal() as db:
        llave_services = pki._llave_intermedia(db.get(AutoridadCertificadora, "services"))
    ahora = datetime.now(timezone.utc)
    sub_llave = ec.generate_private_key(ec.SECP256R1())
    sub = (x509.CertificateBuilder().subject_name(x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "sub")]))
           .issuer_name(inter["services"].subject).public_key(sub_llave.public_key())
           .serial_number(x509.random_serial_number()).not_valid_before(ahora - timedelta(minutes=1))
           .not_valid_after(ahora + timedelta(days=30))
           .add_extension(x509.BasicConstraints(ca=True, path_length=None), critical=True)
           .add_extension(pki._key_usage(key_cert_sign=True, crl_sign=True), critical=True)
           .add_extension(x509.SubjectKeyIdentifier.from_public_key(sub_llave.public_key()), critical=False)
           .add_extension(x509.AuthorityKeyIdentifier.from_issuer_subject_key_identifier(
               ext(inter["services"], x509.SubjectKeyIdentifier).value), critical=False)
           .sign(llave_services, hashes.SHA256()))
    hoja = (x509.CertificateBuilder().subject_name(x509.Name([x509.NameAttribute(x509.NameOID.COMMON_NAME, "h")]))
            .issuer_name(sub.subject).public_key(ec.generate_private_key(ec.SECP256R1()).public_key())
            .serial_number(x509.random_serial_number()).not_valid_before(ahora - timedelta(minutes=1))
            .not_valid_after(ahora + timedelta(days=1))
            .add_extension(x509.SubjectAlternativeName([x509.DNSName("h.boletos.internal")]), critical=False)
            .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)
            .add_extension(x509.AuthorityKeyIdentifier.from_issuer_subject_key_identifier(
                ext(sub, x509.SubjectKeyIdentifier).value), critical=False)
            .sign(sub_llave, hashes.SHA256()))
    verificador = PolicyBuilder().store(Store([raiz])).time(ahora).build_server_verifier(
        x509.DNSName("h.boletos.internal"))
    with pytest.raises(VerificationError):
        verificador.verify(hoja, [sub, inter["services"]])


# -------------------------------------------------------------------------------- CSR por perfil (RF-12, RF-13)
def test_csr_service_extensiones_y_cadena(client):
    llave, csr = generar_csr("catalog")
    r = _firmar(client, csr, dns_names=["Catalog.Boletos.Internal", "catalog"])
    assert r.status_code == 200, r.text
    body = r.json()
    cert = x509.load_pem_x509_certificate(body["certificate_pem"].encode())
    raiz, inter = cadena(client)

    assert cert.public_key().public_numbers() == llave.public_key().public_numbers()  # solo la llave viene del CSR
    assert body["serial"] == format(cert.serial_number, "x")
    assert cert.issuer == inter["services"].subject
    cert.verify_directly_issued_by(inter["services"])
    with pytest.raises((ValueError, InvalidSignature)):
        cert.verify_directly_issued_by(inter["devices"])

    bc = ext(cert, x509.BasicConstraints)
    assert bc.critical and bc.value.ca is False
    ku = ext(cert, x509.KeyUsage)
    assert ku.critical and ku.value.digital_signature and ku.value.key_agreement
    assert not ku.value.key_encipherment and not ku.value.key_cert_sign and not ku.value.content_commitment
    assert set(ext(cert, x509.ExtendedKeyUsage).value) == {EKU.SERVER_AUTH, EKU.CLIENT_AUTH}
    assert ext(cert, x509.SubjectAlternativeName).value.get_values_for_type(x509.DNSName) == [
        "catalog.boletos.internal", "catalog"]
    assert ext(cert, x509.SubjectKeyIdentifier).value == x509.SubjectKeyIdentifier.from_public_key(llave.public_key())
    assert ext(cert, x509.AuthorityKeyIdentifier).value.key_identifier == ski(inter["services"])
    cdp = ext(cert, x509.CRLDistributionPoints).value[0].full_name[0].value
    assert cdp.endswith("/pki/crl/services")
    assert _aprox(cert.not_valid_after_utc - cert.not_valid_before_utc, 365)

    cadena_pem = x509.load_pem_x509_certificates(body["chain_pem"].encode())
    assert cadena_pem == [inter["services"], raiz]
    # Validación completa con el verificador X.509 de `cryptography` (estilo WebPKI): hoja → services → raíz
    PolicyBuilder().store(Store([raiz])).build_server_verifier(x509.DNSName("catalog.boletos.internal")).verify(
        cert, [inter["services"]])

    estado = client.get(f"/pki/certificates/{body['serial']}").json()
    assert estado["status"] == "valid" and estado["certificate_pem"] == body["certificate_pem"]


def test_csr_signing_extensiones_y_cadena(client):
    llave, csr = generar_csr("emisor")
    r = _firmar(client, csr, profile="signing", name="emisor-boletos")
    assert r.status_code == 200, r.text
    cert = x509.load_pem_x509_certificate(r.json()["certificate_pem"].encode())
    raiz, inter = cadena(client)
    assert cert.issuer == inter["signing"].subject
    cert.verify_directly_issued_by(inter["signing"])
    inter["signing"].verify_directly_issued_by(raiz)
    ku = ext(cert, x509.KeyUsage)
    assert ku.critical and ku.value.digital_signature and ku.value.content_commitment
    assert not ku.value.key_agreement and not ku.value.key_cert_sign
    assert list(ext(cert, x509.ExtendedKeyUsage).value) == [EKU.CODE_SIGNING]
    assert ext(cert, x509.SubjectAlternativeName).value.get_values_for_type(x509.UniformResourceIdentifier) == [
        "urn:boletos:signer:emisor-boletos"]
    assert ext(cert, x509.BasicConstraints).value.ca is False and ext(cert, x509.BasicConstraints).critical
    assert ext(cert, x509.AuthorityKeyIdentifier).value.key_identifier == ski(inter["signing"])
    assert ext(cert, x509.SubjectKeyIdentifier).value == x509.SubjectKeyIdentifier.from_public_key(llave.public_key())
    assert x509.load_pem_x509_certificates(r.json()["chain_pem"].encode()) == [inter["signing"], raiz]


def test_csr_con_firma_alterada_rechazado(client):
    _, csr_pem = generar_csr("svc")
    der = bytearray(x509.load_pem_x509_csr(csr_pem.encode()).public_bytes(serialization.Encoding.DER))
    der[-1] ^= 0x01  # altera el último byte de la firma ECDSA (s)
    alterado = x509.load_der_x509_csr(bytes(der))
    assert not alterado.is_signature_valid
    r = _firmar(client, alterado.public_bytes(serialization.Encoding.PEM).decode(), dns_names=["svc"])
    assert r.status_code == 400 and "firma" in r.json()["detail"]


def test_csr_de_llave_ajena_rechazado(client):
    """CSR con la llave pública de otro pero firmado por el atacante: falla la prueba de posesión."""
    victima = ec.generate_private_key(ec.SECP256R1())
    _, csr_pem = generar_csr("svc")
    csr = x509.load_pem_x509_csr(csr_pem.encode())
    # Reemplaza la SubjectPublicKeyInfo dentro del DER (misma longitud para P-256)
    spki_atacante = csr.public_key().public_bytes(serialization.Encoding.DER,
                                                  serialization.PublicFormat.SubjectPublicKeyInfo)
    spki_victima = victima.public_key().public_bytes(serialization.Encoding.DER,
                                                     serialization.PublicFormat.SubjectPublicKeyInfo)
    der = csr.public_bytes(serialization.Encoding.DER).replace(spki_atacante, spki_victima)
    pem = x509.load_der_x509_csr(der).public_bytes(serialization.Encoding.PEM).decode()
    assert _firmar(client, pem, dns_names=["svc"]).status_code == 400


@pytest.mark.parametrize("llave", [rsa.generate_private_key(65537, 2048), ec.generate_private_key(ec.SECP384R1())])
def test_csr_con_llave_no_p256_rechazado(client, llave):
    _, csr = generar_csr("svc", llave=llave)
    r = _firmar(client, csr, dns_names=["svc"])
    assert r.status_code == 400 and "P-256" in r.json()["detail"]


def test_csr_no_puede_pedir_ca_ni_nombres_extra(client):
    _, csr = generar_csr("malicioso", extensiones=[
        (x509.BasicConstraints(ca=True, path_length=None), True),
        (x509.SubjectAlternativeName([x509.DNSName("banco.com")]), False),
    ])
    r = _firmar(client, csr, dns_names=["svc"])
    assert r.status_code == 200
    cert = x509.load_pem_x509_certificate(r.json()["certificate_pem"].encode())
    assert ext(cert, x509.BasicConstraints).value.ca is False  # se ignoran las extensiones del CSR
    assert ext(cert, x509.SubjectAlternativeName).value.get_values_for_type(x509.DNSName) == ["svc"]


@pytest.mark.parametrize("payload,fragmento", [
    ({"profile": "device"}, "Perfil"),
    ({"profile": "root"}, "Perfil"),
    ({"profile": "service"}, "dns_names"),
    ({"profile": "service", "dns_names": ["*.boletos.mx"]}, "DNS"),
    ({"profile": "service", "dns_names": ["-malo.mx"]}, "DNS"),
    ({"profile": "signing"}, "name"),
    ({"profile": "signing", "name": "con espacios"}, "name"),
])
def test_csr_parametros_invalidos(client, payload, fragmento):
    _, csr = generar_csr()
    r = client.post("/internal/pki/csr", headers=INTERNAL, json={"csr_pem": csr, **payload})
    assert r.status_code == 400 and fragmento in r.json()["detail"]


def test_csr_mal_formado(client):
    assert _firmar(client, "-----BEGIN CERTIFICATE REQUEST-----\nAAAA\n-----END CERTIFICATE REQUEST-----",
                   dns_names=["svc"]).status_code == 400


# ------------------------------------------------------------------------------------- revocación y CRL (RF-14)
def _crl(client, ca) -> x509.CertificateRevocationList:
    r = client.get(f"/pki/crl/{ca}")
    assert r.status_code == 200 and r.text.startswith("-----BEGIN X509 CRL-----")
    return x509.load_pem_x509_crl(r.content)


def test_revocar_por_serial_aparece_en_crl_firmada(client, admin_h):
    _, csr = generar_csr("revocable")
    serial = _firmar(client, csr, dns_names=["revocable"]).json()["serial"]
    _, inter = cadena(client)
    antes = _crl(client, "services")
    r = client.post("/pki/revoke", headers=admin_h, json={"serial": serial.upper(), "reason": "keyCompromise"})
    assert r.status_code == 200 and r.json()["status"] == "revoked" and r.json()["motivo"] == "keyCompromise"

    crl = _crl(client, "services")
    assert crl.is_signature_valid(inter["services"].public_key())
    assert not crl.is_signature_valid(inter["devices"].public_key())
    assert crl.issuer == inter["services"].subject
    entrada = crl.get_revoked_certificate_by_serial_number(int(serial, 16))
    assert entrada is not None
    assert entrada.extensions.get_extension_for_class(x509.CRLReason).value.reason == x509.ReasonFlags.key_compromise
    num = lambda c: c.extensions.get_extension_for_class(x509.CRLNumber).value.crl_number  # noqa: E731
    assert num(crl) > num(antes)
    assert crl.next_update_utc - crl.last_update_utc == timedelta(days=1)
    assert ext(crl, x509.AuthorityKeyIdentifier).value.key_identifier == ski(inter["services"])

    # No aparece en las CRL de otras intermedias
    todas = client.get("/pki/crl").json()
    assert set(todas) == {"services", "devices", "signing"}
    otra = x509.load_pem_x509_crl(todas["signing"].encode())
    assert otra.get_revoked_certificate_by_serial_number(int(serial, 16)) is None

    assert client.get(f"/pki/certificates/{serial}").json()["status"] == "revoked"
    assert client.post("/pki/revoke", headers=admin_h, json={"serial": serial, "reason": "x"}).status_code == 409


def test_revocar_errores(client, admin_h):
    _, inter = cadena(client)
    assert client.post("/pki/revoke", headers=admin_h, json={"serial": "abc123", "reason": "x"}).status_code == 404
    assert client.post("/pki/revoke", headers=admin_h, json={"serial": "no-hex", "reason": "x"}).status_code == 400
    r = client.post("/pki/revoke", headers=admin_h,
                    json={"serial": format(inter["devices"].serial_number, "x"), "reason": "x"})
    assert r.status_code == 400  # las CA no se revocan desde la API
    assert client.get("/pki/crl/root").status_code == 404
    assert client.get("/pki/certificates/abc123").status_code == 404


def test_motivo_texto_libre_es_unspecified_sin_extension(client, admin_h):
    _, csr = generar_csr("libre")
    serial = _firmar(client, csr, dns_names=["libre"]).json()["serial"]
    r = client.post("/pki/revoke", headers=admin_h, json={"serial": serial, "reason": "Servicio dado de baja"})
    assert r.json()["motivo"] == "unspecified"
    entrada = _crl(client, "services").get_revoked_certificate_by_serial_number(int(serial, 16))
    assert len(entrada.extensions) == 0  # RFC 5280: unspecified no se codifica


# --------------------------------------------------------------------------------- custodia de llaves (RF-11)
def test_llaves_privadas_cifradas_en_reposo(client, engine):
    from app import settings

    raiz, inter = cadena(client)
    certs = {"root": raiz, **inter}
    with engine.connect() as c:
        filas = c.execute(text("SELECT nombre, llave_privada_cifrada FROM autoridad_certificadora")).all()
        jwt_filas = c.execute(text("SELECT kid, llave_privada_cifrada FROM llave_jwt")).all()
    assert len(filas) == 4 and len(jwt_filas) >= 1
    for nombre, blob in filas:
        blob = bytes(blob)
        assert b"PRIVATE KEY" not in blob
        with pytest.raises(ValueError):
            serialization.load_der_private_key(blob, password=None)
        der = unseal(settings.pki_kek(), blob, b"boletos/M1/ca/" + nombre.encode())
        llave = serialization.load_der_private_key(der, password=None)
        assert llave.public_key().public_numbers() == certs[nombre].public_key().public_numbers()
        # El AAD liga el blob a su CA: descifrarlo como si fuera de otra CA falla.
        with pytest.raises(InvalidTag):
            otra = "root" if nombre == "services" else "services"
            unseal(settings.pki_kek(), blob, b"boletos/M1/ca/" + otra.encode())
    for kid, blob in jwt_filas:
        with pytest.raises(InvalidTag):
            unseal(b"\x00" * 32, bytes(blob), b"boletos/M1/jwt/" + kid.encode())


def test_llave_raiz_no_se_usa_fuera_de_emitir_intermedias(client):
    from app import pki
    from app.database import SessionLocal
    from app.models import AutoridadCertificadora

    with SessionLocal() as db:
        with pytest.raises(RuntimeError):
            pki._llave_intermedia(db.get(AutoridadCertificadora, "root"))


# ------------------------------------------------------------------------- arranque concurrente e idempotente
def test_arranque_concurrente_crea_una_sola_jerarquia(client):
    from sqlalchemy.orm import Session

    from app import bootstrap, security_log
    from boletos_common.db import make_engine

    eng = make_engine(recrear_bd("identity_test_arranque"))
    barrera = threading.Barrier(3)
    errores: list[BaseException] = []

    def arrancar():
        try:
            barrera.wait()
            bootstrap.inicializar(eng)
        except BaseException as exc:  # noqa: BLE001
            errores.append(exc)

    hilos = [threading.Thread(target=arrancar) for _ in range(3)]
    for h in hilos:
        h.start()
    for h in hilos:
        h.join(60)
    assert not errores, errores

    def conteos():
        with eng.connect() as c:
            return (c.execute(text("SELECT count(*) FROM autoridad_certificadora")).scalar(),
                    c.execute(text("SELECT count(*) FROM llave_jwt")).scalar(),
                    sorted(c.execute(text("SELECT role FROM usuario")).scalars()),
                    c.execute(text("SELECT serial FROM autoridad_certificadora WHERE nombre='root'")).scalar())

    primero = conteos()
    assert primero[:3] == (4, 1, ["admin", "staff"])
    bootstrap.inicializar(eng)  # reiniciar no cambia nada
    assert conteos() == primero
    with Session(eng) as db:
        assert security_log.verificar(db)["integra"] is True
    eng.dispose()
