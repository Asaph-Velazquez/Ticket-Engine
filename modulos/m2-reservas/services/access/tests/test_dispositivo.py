"""RF-34: el escáner debe tener certificado de la intermedia `devices`, no revocado, y firmar cada petición."""
import time
import uuid

import helpers
from boletos_common.testing import make_token


def _probar(client, disp, ts=None, llave=None, body=b""):
    h = helpers.headers_dispositivo(disp, body, ts=ts, llave=llave)
    return client.get("/api/acceso/dispositivo", headers=h)


def test_dispositivo_enrolado_valido(client, pki):
    r = _probar(client, pki.disp_ok)
    assert r.status_code == 200
    assert r.json()["valido"] is True
    assert r.json()["device_id"] == pki.disp_ok.uri.removeprefix("urn:boletos:device:")


def test_certificado_de_otra_ca_rechazado(client, pki):
    # La CA impostora tiene EXACTAMENTE el mismo nombre que la intermedia `devices`: solo la firma la delata.
    r = _probar(client, pki.disp_ajeno)
    assert r.status_code == 401 and "CA esperada" in r.json()["detail"]


def test_dispositivo_revocado_rechazado(client, pki):
    r = _probar(client, pki.disp_revocado)
    assert r.status_code == 401 and "revocado" in r.json()["detail"]


def test_revocacion_se_aplica_al_refrescar_la_crl(client, pki, falsos, monkeypatch):
    from app import pki as modulo_pki

    assert _probar(client, pki.disp_ok).status_code == 200
    falsos.crls = pki.crls(revocados_devices=[pki.disp_ok.cert.serial_number])
    # Simula que pasaron los 30 s del caché (y, por tanto, también el mínimo entre reintentos).
    monkeypatch.setattr(modulo_pki, "CRL_TTL", 0)
    monkeypatch.setattr(modulo_pki, "REINTENTO_MIN", 0)
    assert _probar(client, pki.disp_ok).status_code == 401


def test_certificado_sin_clientauth_o_vencido_rechazado(client, pki):
    assert _probar(client, pki.disp_sin_clientauth).status_code == 401
    assert _probar(client, pki.disp_vencido).status_code == 401


def test_firma_invalida_rechazada(client, pki):
    otra = helpers.ec.generate_private_key(helpers.ec.SECP256R1())
    assert _probar(client, pki.disp_ok, llave=otra).status_code == 401


def test_cuerpo_alterado_rechazado(client, pki, staff_token, evento_id):
    p = helpers.peticion_validar(pki.disp_ok, "B1~a.b.c~x~1~2~m", evento_id, staff_token)
    alterado = p.body.replace(evento_id.encode(), str(uuid.uuid4()).encode())
    r = client.post("/api/acceso/validar", content=alterado, headers=p.headers)
    assert r.status_code == 401 and "firma" in r.json()["detail"]


def test_marca_de_tiempo_fuera_de_tolerancia(client, pki):
    ahora = int(time.time())
    assert _probar(client, pki.disp_ok, ts=ahora - 120).status_code == 401
    assert _probar(client, pki.disp_ok, ts=ahora + 120).status_code == 401
    assert _probar(client, pki.disp_ok, ts=ahora - 50).status_code == 200


def test_peticion_repetida_rechazada(client, pki):
    h = helpers.headers_dispositivo(pki.disp_ok, b"")
    assert client.get("/api/acceso/dispositivo", headers=h).status_code == 200
    r = client.get("/api/acceso/dispositivo", headers=h)
    assert r.status_code == 401 and "repetida" in r.json()["detail"]


def test_firma_maleable_cuenta_como_repetida(client, pki):
    """(r, n−s) también es válida para el mismo mensaje; no debe servir para saltarse el anti-replay."""
    from app.dispositivo import N_P256
    from boletos_common.encoding import b64u, b64u_decode

    h = helpers.headers_dispositivo(pki.disp_ok, b"")
    assert client.get("/api/acceso/dispositivo", headers=h).status_code == 200
    crudo = b64u_decode(h["X-Device-Signature"])
    s = int.from_bytes(crudo[32:], "big")
    h["X-Device-Signature"] = b64u(crudo[:32] + (N_P256 - s).to_bytes(32, "big"))
    assert client.get("/api/acceso/dispositivo", headers=h).status_code == 401


def test_faltan_encabezados(client, pki):
    assert client.get("/api/acceso/dispositivo").status_code == 401
    h = helpers.headers_dispositivo(pki.disp_ok, b"")
    del h["X-Device-Signature"]
    assert client.get("/api/acceso/dispositivo", headers=h).status_code == 401


def test_crl_con_firma_invalida_falla_cerrado(client, pki, falsos):
    falsos.crls = dict(pki.crls(), devices=helpers.crear_crl(pki.impostora_devices))  # misma CA (nombre), otra llave
    r = _probar(client, pki.disp_ok)
    assert r.status_code == 503


def test_crl_vencida_falla_cerrado(client, pki, falsos):
    falsos.crls = dict(pki.crls(), devices=helpers.crear_crl(pki.devices, vence_en=helpers.timedelta(minutes=-1)))
    assert _probar(client, pki.disp_ok).status_code == 503


def test_m1_caido_usa_cache_vigente(client, pki, falsos, monkeypatch):
    from app import pki as modulo_pki

    assert _probar(client, pki.disp_ok).status_code == 200
    falsos.m1_caido = True
    monkeypatch.setattr(modulo_pki, "CRL_TTL", 0)
    monkeypatch.setattr(modulo_pki, "REINTENTO_MIN", 0)
    assert _probar(client, pki.disp_ok).status_code == 200  # la última CRL válida aún no vence


def test_raiz_fijada_con_pin(client, pki, monkeypatch):
    from cryptography.hazmat.primitives import hashes

    monkeypatch.setenv("PKI_ROOT_SHA256", "00" * 32)
    assert _probar(client, pki.disp_ok).status_code == 503
    from app.pki import almacen

    almacen.reset()
    monkeypatch.setenv("PKI_ROOT_SHA256", pki.raiz.cert.fingerprint(hashes.SHA256()).hex().upper())
    assert _probar(client, pki.disp_ok).status_code == 200


# ------------------------------------------------------------------ Bearer obligatorio en /validar

def test_validar_rechaza_token_de_comprador(validar, pki, evento_id):
    b = helpers.emitir(pki, evento_id)
    r = validar(b.qr(), evento_id, token=make_token(role="buyer"))
    assert r.status_code == 403


def test_validar_sin_bearer_o_sin_dispositivo(client, pki, staff_token, evento_id):
    p = helpers.peticion_validar(pki.disp_ok, helpers.emitir(pki, evento_id).qr(), evento_id, staff_token)
    sin_bearer = {k: v for k, v in p.headers.items() if k != "Authorization"}
    assert client.post("/api/acceso/validar", content=p.body, headers=sin_bearer).status_code == 401
    solo_bearer = {"Authorization": p.headers["Authorization"], "Content-Type": "application/json"}
    assert client.post("/api/acceso/validar", content=p.body, headers=solo_bearer).status_code == 401


def test_validar_admin_permitido(validar, pki, evento_id):
    b = helpers.emitir(pki, evento_id)
    r = validar(b.qr(), evento_id, token=make_token(role="admin"))
    assert r.status_code == 200 and r.json()["veredicto"] == "Válido"


def test_validar_con_dispositivo_revocado(validar, pki, evento_id):
    r = validar(helpers.emitir(pki, evento_id).qr(), evento_id, disp=pki.disp_revocado)
    assert r.status_code == 401
