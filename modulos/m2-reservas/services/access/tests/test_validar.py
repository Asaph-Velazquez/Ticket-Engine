"""RF-35 a RF-38: veredictos de `POST /api/acceso/validar`."""
import secrets
import threading
import time
from concurrent.futures import ThreadPoolExecutor

from sqlalchemy import select

import helpers
from app.db import get_sessionmaker
from app.models import Ingreso
from boletos_common.encoding import b64u, b64u_decode


def _veredicto(r):
    assert r.status_code == 200, r.text
    return r.json()["veredicto"]


# ------------------------------------------------------------------ camino feliz y RF-37

def test_valido_y_aviso_usado(validar, pki, falsos, evento_id):
    # El JWS solo trae evt.id; el nombre del evento lo pone M6 consultando el catálogo (M2)
    falsos.capacidades[evento_id] = {"evento_id": evento_id, "nombre": "Noche de Jazz ESCOM", "capacidad": 200,
                                     "vendidos": 1}
    b = helpers.emitir(pki, evento_id)
    r = validar(b.qr(), evento_id)
    assert _veredicto(r) == "Válido"
    assert r.json()["boleto"] == {"ticket_id": b.ticket_id, "evento": "Noche de Jazz ESCOM",
                                  "zona": "PLATEA", "fila": "A", "numero": 7}
    # RF-38: USADO avisado a M4 y M5 (BackgroundTasks corre antes de que TestClient regrese)
    assert sorted(falsos.avisos) == [("M4", b.ticket_id), ("M5", b.ticket_id)]
    with get_sessionmaker()() as db:
        ingreso = db.get(Ingreso, b.ticket_id)
        assert ingreso.evento_id == evento_id
        assert ingreso.device_id == pki.disp_ok.uri.removeprefix("urn:boletos:device:")
        assert ingreso.notificado_emision and ingreso.notificado_wallet


def test_segundo_escaneo_ya_ingreso(validar, pki, falsos, evento_id):
    b = helpers.emitir(pki, evento_id)
    assert _veredicto(validar(b.qr(), evento_id)) == "Válido"
    r = validar(b.qr(), evento_id)  # QR nuevo y legítimo, pero el boleto ya entró
    assert _veredicto(r) == "Ya ingresó"
    assert "ya había ingresado" in r.json()["motivo"]
    assert len(falsos.avisos) == 2  # el segundo escaneo no vuelve a avisar


def test_ventana_anterior_se_acepta(validar, pki, evento_id):
    b = helpers.emitir(pki, evento_id)
    assert _veredicto(validar(b.qr(w=int(time.time() // 15) - 1), evento_id)) == "Válido"


def test_concurrencia_un_solo_valido(client, pki, staff_token, evento_id):
    """10 escáneres validan el mismo boleto a la vez: exactamente uno obtiene "Válido"."""
    b = helpers.emitir(pki, evento_id)
    peticiones = [helpers.peticion_validar(pki.disp_ok, b.qr(), evento_id, staff_token) for _ in range(10)]
    barrera = threading.Barrier(len(peticiones))

    def enviar(p):
        barrera.wait()
        return client.post("/api/acceso/validar", content=p.body, headers=p.headers)

    with ThreadPoolExecutor(max_workers=len(peticiones)) as pool:
        respuestas = list(pool.map(enviar, peticiones))
    veredictos = [_veredicto(r) for r in respuestas]
    assert veredictos.count("Válido") == 1
    assert veredictos.count("Ya ingresó") == 9
    with get_sessionmaker()() as db:
        assert len(db.scalars(select(Ingreso).where(Ingreso.ticket_id == b.ticket_id)).all()) == 1


# ------------------------------------------------------------------ RF-36: Replay

def test_ventana_vieja_es_replay(validar, pki, evento_id):
    b = helpers.emitir(pki, evento_id)
    r = validar(b.qr(w=int(time.time() // 15) - 2), evento_id)  # captura de hace ≥ 30 s
    assert _veredicto(r) == "Replay"


def test_ventana_futura_es_replay(validar, pki, evento_id):
    b = helpers.emitir(pki, evento_id)
    assert _veredicto(validar(b.qr(w=int(time.time() // 15) + 5), evento_id)) == "Replay"


def test_sesion_expirada_es_replay(validar, pki, evento_id):
    b = helpers.emitir(pki, evento_id)
    r = validar(b.qr(exp=int(time.time()) - 5), evento_id)
    assert _veredicto(r) == "Replay"
    assert "expiró" in r.json()["motivo"]


def test_replay_no_consume_el_boleto(validar, pki, evento_id):
    b = helpers.emitir(pki, evento_id)
    validar(b.qr(w=int(time.time() // 15) - 3), evento_id)
    assert _veredicto(validar(b.qr(), evento_id)) == "Válido"


# ------------------------------------------------------------------ RF-36: MAC → Falso

def test_mac_incorrecto_es_falso(validar, pki, evento_id):
    b = helpers.emitir(pki, evento_id)
    partes = b.qr().split("~")
    partes[5] = b64u(secrets.token_bytes(32))
    r = validar("~".join(partes), evento_id)
    assert _veredicto(r) == "Falso" and "MAC" in r.json()["motivo"]


def test_exp_alargado_rompe_el_mac(validar, pki, evento_id):
    b = helpers.emitir(pki, evento_id)
    partes = b.qr(exp=int(time.time()) - 5).split("~")
    partes[3] = str(int(time.time()) + 3600)  # intenta "revivir" una sesión expirada
    assert _veredicto(validar("~".join(partes), evento_id)) == "Falso"


def test_sesion_de_otro_usuario_es_falso(validar, pki, evento_id):
    """El JWS de la víctima con una sesión válida PERO del atacante (otro identity_hash)."""
    b = helpers.emitir(pki, evento_id)
    qr = helpers.construir_qr(b.jws, b.ticket_id, secrets.token_hex(32))
    assert _veredicto(validar(qr, evento_id)) == "Falso"


def test_llave_maestra_distinta_es_falso(validar, pki, evento_id):
    b = helpers.emitir(pki, evento_id)
    qr = helpers.construir_qr(b.jws, b.ticket_id, b.payload["sub"], llave_maestra=secrets.token_bytes(32))
    assert _veredicto(validar(qr, evento_id)) == "Falso"


# ------------------------------------------------------------------ RF-35: JWS → Falso

def test_jws_alterado_es_falso(validar, pki, evento_id):
    b = helpers.emitir(pki, evento_id)
    h, p, s = b.jws.split(".")
    payload = dict(b.payload, seat={**b.payload["seat"], "zona": "VIP"})
    alterado = f"{h}.{b64u(helpers.canonical_json(payload))}.{s}"
    r = validar(helpers.construir_qr(alterado, b.ticket_id, b.payload["sub"]), evento_id)
    assert _veredicto(r) == "Falso" and "Firma" in r.json()["motivo"]
    assert "boleto" not in r.json()  # nada de un payload no verificado se muestra al staff


def test_firma_con_llave_ajena_y_kid_legitimo_es_falso(validar, pki, evento_id):
    intruso = helpers.ec.generate_private_key(helpers.ec.SECP256R1())
    b = helpers.emitir(pki, evento_id, key=intruso, kid=pki.kid_m4)
    assert _veredicto(validar(b.qr(), evento_id)) == "Falso"


def test_jws_de_llave_no_certificada_por_signing_es_falso(validar, pki, falsos, evento_id):
    """M4 (o un impostor en su lugar) entrega un certificado de una CA con el mismo nombre pero otra llave."""
    falsos.certificado = pki.respuesta_certificado(pki.m4_impostor)
    b = helpers.emitir(pki, evento_id, key=pki.m4_impostor.key, kid=helpers.thumbprint(pki.m4_impostor.key))
    r = validar(b.qr(), evento_id)
    assert _veredicto(r) == "Falso" and "no confiable" in r.json()["motivo"]


def test_firmante_de_signing_no_autorizado_para_boletos(validar, pki, falsos, evento_id):
    falsos.certificado = pki.respuesta_certificado(pki.otro_firmante)
    b = helpers.emitir(pki, evento_id, key=pki.otro_firmante.key, kid=helpers.thumbprint(pki.otro_firmante.key))
    assert _veredicto(validar(b.qr(), evento_id)) == "Falso"


def test_kid_que_no_corresponde_al_certificado(validar, pki, falsos, evento_id):
    falsos.certificado = dict(pki.respuesta_certificado(), kid="kid-inventado")
    b = helpers.emitir(pki, evento_id, kid="kid-inventado")
    assert _veredicto(validar(b.qr(), evento_id)) == "Falso"


def test_emisor_revocado_es_falso(validar, pki, falsos, evento_id):
    falsos.crls = pki.crls(revocados_signing=[pki.m4.cert.serial_number])
    b = helpers.emitir(pki, evento_id)
    r = validar(b.qr(), evento_id)
    assert _veredicto(r) == "Falso" and "revocado" in r.json()["motivo"]


def test_evento_incorrecto_es_falso(validar, pki, evento_id):
    b = helpers.emitir(pki, evento_id)
    r = validar(b.qr(), "00000000-0000-4000-8000-000000000000")
    assert _veredicto(r) == "Falso" and "otro evento" in r.json()["motivo"]


def test_boleto_expirado_es_falso(validar, pki, evento_id):
    b = helpers.emitir(pki, evento_id, exp=int(time.time()) - 1)
    assert _veredicto(validar(b.qr(), evento_id)) == "Falso"


def test_boleto_aun_no_valido_es_falso(validar, pki, evento_id):
    b = helpers.emitir(pki, evento_id, nbf=int(time.time()) + 3600)
    assert _veredicto(validar(b.qr(), evento_id)) == "Falso"


def test_iss_y_aud_incorrectos_son_falso(validar, pki, evento_id):
    for cambio in ({"iss": "otro"}, {"aud": "boletos"}, {"v": 2}):
        b = helpers.emitir(pki, evento_id, **cambio)
        assert _veredicto(validar(b.qr(), evento_id)) == "Falso", cambio


def test_encabezado_alg_none_o_typ_incorrecto_es_falso(validar, pki, evento_id):
    for header in ({"alg": "none", "typ": "boleto+jws", "kid": pki.kid_m4},
                   {"alg": "ES256", "typ": "JWT", "kid": pki.kid_m4},
                   {"alg": "ES256", "typ": "boleto+jws", "kid": pki.kid_m4, "crit": ["x"]}):
        payload = helpers.payload_boleto(evento_id)
        jws = helpers.firmar_jws(pki.m4.key, pki.kid_m4, payload, header)
        qr = helpers.construir_qr(jws, payload["jti"], payload["sub"])
        assert _veredicto(validar(qr, evento_id)) == "Falso", header


def test_formatos_invalidos_son_falso(validar, pki, evento_id):
    b = helpers.emitir(pki, evento_id)
    bueno = b.qr().split("~")
    malos = ["hola", "B2~" + "~".join(bueno[1:]), "~".join(bueno[:5]),
             "~".join(bueno[:3] + ["0" + bueno[3]] + bueno[4:]),       # exp no canónico
             "~".join(bueno[:2] + [b64u(b"corto")] + bueno[3:])]       # session_id de otra longitud
    for qr in malos:
        assert _veredicto(validar(qr, evento_id)) == "Falso", qr


# ------------------------------------------------------------------ estado en M4 (adicional)

def test_boleto_cancelado_es_falso(validar, pki, falsos, evento_id):
    b = helpers.emitir(pki, evento_id)
    falsos.estados[b.ticket_id] = "CANCELADO"
    r = validar(b.qr(), evento_id)
    assert _veredicto(r) == "Falso" and "cancelado" in r.json()["motivo"]


def test_m4_caido_con_certificado_en_cache_sigue_validando(validar, pki, falsos, evento_id):
    validar(helpers.emitir(pki, evento_id).qr(), evento_id)  # llena la caché del certificado
    falsos.m4_caido = True
    assert _veredicto(validar(helpers.emitir(pki, evento_id).qr(), evento_id)) == "Válido"


def test_m4_caido_sin_cache_responde_503(validar, pki, falsos, evento_id):
    falsos.m4_caido = True
    r = validar(helpers.emitir(pki, evento_id).qr(), evento_id)
    assert r.status_code == 503


def test_cuerpo_invalido_422(validar, pki):
    r = validar("x", "evento con espacios")
    assert r.status_code == 422


def test_session_id_se_decodifica(pki, evento_id):
    from app.qr import parse_qr

    qr = helpers.emitir(pki, evento_id).qr()
    assert len(parse_qr(qr).session_id_bytes) == 16 == len(b64u_decode(qr.split("~")[2]))
