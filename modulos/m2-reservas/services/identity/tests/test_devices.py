"""RF-16 y RF-17: enrolamiento de escáneres con código de un solo uso y revocación con CRL."""
import hashlib
import hmac
import re
from datetime import datetime, timedelta, timezone

from cryptography import x509
from cryptography.x509.oid import ExtendedKeyUsageOID as EKU
from cryptography.x509.verification import PolicyBuilder, Store
from sqlalchemy import text

from pki_util import cadena, ext, generar_csr, ski

FORMATO = re.compile(r"^[ABCDEFGHJKMNPQRSTUVWXYZ23456789]{8}$")


def _codigo(client, admin_h, nombre="Escáner Puerta 1"):
    r = client.post("/api/devices/enrollment-codes", headers=admin_h, json={"device_name": nombre})
    assert r.status_code == 201, r.text
    return r.json()


def _enrolar(client, code, csr=None):
    if csr is None:
        _, csr = generar_csr("escaner")
    return client.post("/api/devices/enroll", json={"code": code, "csr_pem": csr})


def test_codigo_formato_expiracion_y_hash_en_bd(client, admin_h, engine):
    from app.settings import llave_codigos_enrolamiento

    c = _codigo(client, admin_h)
    assert FORMATO.match(c["code"])
    expira = datetime.fromisoformat(c["expires_at"].replace("Z", "+00:00"))
    assert timedelta(minutes=9) < expira - datetime.now(timezone.utc) <= timedelta(minutes=10)
    with engine.connect() as conn:
        guardado = conn.execute(text("SELECT codigo_hash FROM codigo_enrolamiento WHERE dispositivo_id=:d"),
                                {"d": c["device_id"]}).scalar()
        en_claro = conn.execute(text("SELECT count(*) FROM codigo_enrolamiento WHERE codigo_hash=:c"),
                                {"c": c["code"]}).scalar()
    assert en_claro == 0
    assert guardado == hmac.new(llave_codigos_enrolamiento(), c["code"].encode(), hashlib.sha256).hexdigest()


def test_codigo_es_de_un_solo_uso(client, admin_h):
    c = _codigo(client, admin_h)
    # Se acepta con minúsculas y guion (como se teclearía en el escáner)
    tecleado = (c["code"][:4] + "-" + c["code"][4:]).lower()
    r = _enrolar(client, tecleado)
    assert r.status_code == 200, r.text
    assert r.json()["device_id"] == c["device_id"] and r.json()["device_name"] == "Escáner Puerta 1"
    r2 = _enrolar(client, c["code"])
    assert r2.status_code == 400 and "inválido" in r2.json()["detail"]


def test_codigo_expirado_rechazado(client, admin_h, engine):
    c = _codigo(client, admin_h)
    with engine.begin() as conn:
        conn.execute(text("UPDATE codigo_enrolamiento SET expira_en = now() - interval '1 second' "
                          "WHERE dispositivo_id=:d"), {"d": c["device_id"]})
    r = _enrolar(client, c["code"])
    assert r.status_code == 400
    lista = {d["device_id"]: d for d in client.get("/api/devices", headers=admin_h).json()}
    assert lista[c["device_id"]]["activo"] is False and lista[c["device_id"]]["serial"] is None


def test_codigo_inexistente_y_csr_invalido_no_consume(client, admin_h):
    assert _enrolar(client, "ABCDEFGH").status_code == 400
    assert _enrolar(client, "corto").status_code == 400
    c = _codigo(client, admin_h)
    assert _enrolar(client, c["code"], csr="no es un csr").status_code == 400
    assert _enrolar(client, c["code"]).status_code == 200  # el CSR inválido no quemó el código


def test_certificado_device_perfil_y_cadena(client, admin_h):
    c = _codigo(client, admin_h, "Escáner Taquilla")
    llave, csr = generar_csr("escaner")
    body = _enrolar(client, c["code"], csr).json()
    cert = x509.load_pem_x509_certificate(body["certificate_pem"].encode())
    raiz, inter = cadena(client)

    assert cert.public_key().public_numbers() == llave.public_key().public_numbers()
    assert cert.issuer == inter["devices"].subject
    cert.verify_directly_issued_by(inter["devices"])
    bc = ext(cert, x509.BasicConstraints)
    assert bc.critical and bc.value.ca is False
    ku = ext(cert, x509.KeyUsage)
    assert ku.critical and ku.value.digital_signature
    assert not (ku.value.key_agreement or ku.value.content_commitment or ku.value.key_cert_sign)
    assert list(ext(cert, x509.ExtendedKeyUsage).value) == [EKU.CLIENT_AUTH]
    assert ext(cert, x509.SubjectAlternativeName).value.get_values_for_type(x509.UniformResourceIdentifier) == [
        f"urn:boletos:device:{c['device_id']}"]
    assert ext(cert, x509.AuthorityKeyIdentifier).value.key_identifier == ski(inter["devices"])
    assert ext(cert, x509.SubjectKeyIdentifier).value == x509.SubjectKeyIdentifier.from_public_key(llave.public_key())
    assert abs((cert.not_valid_after_utc - cert.not_valid_before_utc) - timedelta(days=730)) < timedelta(minutes=10)
    assert x509.load_pem_x509_certificates(body["chain_pem"].encode()) == [inter["devices"], raiz]
    # Verificador de cliente (mTLS) de `cryptography`: hoja → devices → raíz
    PolicyBuilder().store(Store([raiz])).build_client_verifier().verify(cert, [inter["devices"]])

    lista = {d["device_id"]: d for d in client.get("/api/devices", headers=admin_h).json()}
    d = lista[c["device_id"]]
    assert d["activo"] is True and d["serial"] == body["serial"] and d["enrolled_at"] and d["revoked_at"] is None


def test_revocar_dispositivo_entra_en_crl_de_devices_firmada(client, admin_h):
    c = _codigo(client, admin_h, "Escáner Robado")
    serial = _enrolar(client, c["code"]).json()["serial"]
    r = client.post(f"/api/devices/{c['device_id']}/revoke", headers=admin_h, json={"reason": "keyCompromise"})
    assert r.status_code == 200
    assert r.json()["activo"] is False and r.json()["revoked_at"] is not None

    _, inter = cadena(client)
    crl = x509.load_pem_x509_crl(client.get("/pki/crl/devices").content)
    assert crl.is_signature_valid(inter["devices"].public_key())  # firmada por la intermedia devices
    assert not crl.is_signature_valid(inter["services"].public_key())
    assert crl.issuer == inter["devices"].subject
    entrada = crl.get_revoked_certificate_by_serial_number(int(serial, 16))
    assert entrada is not None
    assert entrada.extensions.get_extension_for_class(x509.CRLReason).value.reason == x509.ReasonFlags.key_compromise
    assert crl.next_update_utc - crl.last_update_utc == timedelta(days=1)
    servicios = x509.load_pem_x509_crl(client.get("/pki/crl").json()["services"].encode())
    assert servicios.get_revoked_certificate_by_serial_number(int(serial, 16)) is None

    assert client.get(f"/pki/certificates/{serial}").json()["status"] == "revoked"
    assert client.post(f"/api/devices/{c['device_id']}/revoke", headers=admin_h).status_code == 409
    eventos = client.get("/api/security-log", headers=admin_h).json()["eventos"]
    tipos = {(e["tipo"], e["sujeto"]) for e in eventos}
    assert ("device_revoked", c["device_id"]) in tipos and ("cert_revoked", serial) in tipos
    assert ("device_enrolled", c["device_id"]) in tipos


def test_revocar_por_pki_desactiva_el_dispositivo(client, admin_h):
    c = _codigo(client, admin_h)
    serial = _enrolar(client, c["code"]).json()["serial"]
    assert client.post("/pki/revoke", headers=admin_h, json={"serial": serial, "reason": "superseded"}
                       ).status_code == 200
    d = {x["device_id"]: x for x in client.get("/api/devices", headers=admin_h).json()}[c["device_id"]]
    assert d["activo"] is False and d["revoked_at"] is not None


def test_revocar_antes_de_enrolar_invalida_el_codigo(client, admin_h):
    c = _codigo(client, admin_h)
    r = client.post(f"/api/devices/{c['device_id']}/revoke", headers=admin_h)
    assert r.status_code == 200 and r.json()["serial"] is None
    assert _enrolar(client, c["code"]).status_code == 400
    assert client.post("/api/devices/no-es-uuid/revoke", headers=admin_h).status_code == 404
