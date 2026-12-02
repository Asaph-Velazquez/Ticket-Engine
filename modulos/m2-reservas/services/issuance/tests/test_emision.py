"""RF-49 a RF-55: emisión condicionada al pago, JWS ES256, hash del payload, idempotencia y unicidad."""
import base64
import hashlib
import json
import threading
from datetime import datetime, timezone
from zoneinfo import ZoneInfo

import jwt
from boletos_common.canonical import canonical_json
from boletos_common.encoding import b64u, b64u_decode
from cryptography import x509
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import encode_dss_signature

from app import clients, emision
from app.database import SessionLocal
from app.firma import firmador
from app.models import Boleto, Outbox
from conftest import PKI


def _partes(token):
    h, p, s = token.split(".")
    return json.loads(b64u_decode(h)), json.loads(b64u_decode(p)), b64u_decode(s), f"{h}.{p}".encode()


# --------------------------------------------------------------------------- RF-49: solo si está PAGADA


def test_rechaza_si_la_orden_no_esta_pagada(mundo, emitir):
    for estado in ("PENDIENTE", "RECHAZADA"):
        orden = mundo.nueva_orden(estado=estado)
        resp = emitir(orden["orden_id"], orden["asiento_ids"][0])
        assert resp.status_code == 409, resp.text
        assert "no está pagada" in resp.json()["detail"]
    with SessionLocal() as db:
        assert db.query(Boleto).count() == 0


def test_orden_inexistente_o_pagos_caido(mundo, emitir, monkeypatch):
    assert emitir("00000000-0000-4000-8000-000000000000", mundo.nuevo_asiento()).status_code == 404

    def caido(_):
        raise clients.ErrorServicio("pagos", None, "ConnectError")

    monkeypatch.setattr(clients, "obtener_orden", caido)
    assert emitir("00000000-0000-4000-8000-000000000000", mundo.nuevo_asiento()).status_code == 503


def test_requiere_llave_interna(client, mundo):
    orden = mundo.nueva_orden()
    body = {"orden_id": orden["orden_id"], "asiento_id": orden["asiento_ids"][0]}
    assert client.post("/internal/emision/boletos", json=body).status_code == 401
    assert client.post("/internal/emision/boletos", json=body, headers={"X-Internal-Key": "x"}).status_code == 401


def test_asiento_ajeno_a_la_orden(mundo, emitir):
    orden = mundo.nueva_orden()
    assert emitir(orden["orden_id"], mundo.nuevo_asiento()).status_code == 400


def test_lock_de_otro_usuario_o_no_retenido(mundo, emitir):
    orden = mundo.nueva_orden(lock_usuario="otro-usuario")
    assert emitir(orden["orden_id"], orden["asiento_ids"][0]).status_code == 409
    mundo.lock_held = False
    orden = mundo.nueva_orden()
    assert emitir(orden["orden_id"], orden["asiento_ids"][0]).status_code == 409


def test_evento_terminado(mundo, emitir):
    mundo.evento["fecha"] = "2020-01-01"
    orden = mundo.nueva_orden()
    resp = emitir(orden["orden_id"], orden["asiento_ids"][0])
    assert resp.status_code == 409 and "terminó" in resp.json()["detail"]


# --------------------------------------------------------------------------- RF-50/RF-52: JWS y payload


def test_jws_verifica_con_jwk_publica_y_con_el_certificado(client, mundo, emitir):
    orden = mundo.nueva_orden()
    resp = emitir(orden["orden_id"], orden["asiento_ids"][0])
    assert resp.status_code == 201, resp.text
    datos = resp.json()
    assert datos["estado"] == "ACTIVO"
    header, payload, firma, entrada = _partes(datos["jws"])
    assert header == {"alg": "ES256", "typ": "boleto+jws", "kid": firmador.kid}
    assert len(firma) == 64  # r||s crudo, no DER

    cert_info = client.get("/api/emision/certificado").json()
    assert cert_info["kid"] == header["kid"]
    jwk = cert_info["jwk"]
    # 1) con la JWK publicada
    pub_jwk = ec.EllipticCurvePublicNumbers(int.from_bytes(b64u_decode(jwk["x"]), "big"),
                                            int.from_bytes(b64u_decode(jwk["y"]), "big"), ec.SECP256R1()).public_key()
    der = encode_dss_signature(int.from_bytes(firma[:32], "big"), int.from_bytes(firma[32:], "big"))
    pub_jwk.verify(der, entrada, ec.ECDSA(hashes.SHA256()))
    # 2) con la llave del certificado, y el certificado encadena a la intermedia `signing` de M1
    cert = x509.load_pem_x509_certificate(cert_info["certificate_pem"].encode())
    cert.public_key().verify(der, entrada, ec.ECDSA(hashes.SHA256()))
    cert.verify_directly_issued_by(PKI.intermedia)
    # 3) una implementación independiente (PyJWT) también lo acepta
    decod = jwt.decode(datos["jws"], key=cert.public_key(), algorithms=["ES256"], audience="boletos-acceso",
                       issuer="boletos-emisor")
    assert decod["jti"] == datos["ticket_id"]

    # kid = huella RFC 7638 calculada de forma independiente
    miembros = json.dumps({"crv": jwk["crv"], "kty": jwk["kty"], "x": jwk["x"], "y": jwk["y"]},
                          separators=(",", ":"), sort_keys=True).encode()
    assert header["kid"] == base64.urlsafe_b64encode(hashlib.sha256(miembros).digest()).rstrip(b"=").decode()


def test_payload_canonico_y_hash(mundo, emitir):
    orden = mundo.nueva_orden()
    aid = orden["asiento_ids"][1]
    datos = emitir(orden["orden_id"], aid).json()
    _, payload, _, _ = _partes(datos["jws"])
    segmento = datos["jws"].split(".")[1]
    assert b64u_decode(segmento) == canonical_json(payload)
    assert datos["payload_hash"] == hashlib.sha256(canonical_json(payload)).hexdigest()

    asiento = mundo.asientos[aid]
    assert set(payload) == {"v", "iss", "aud", "jti", "sub", "evt", "seat", "pay", "iat", "nbf", "exp"}
    assert payload["v"] == 1 and payload["iss"] == "boletos-emisor" and payload["aud"] == "boletos-acceso"
    assert payload["jti"] == datos["ticket_id"]
    assert payload["sub"] == mundo.identity_hash(orden["usuario_id"])
    assert payload["evt"] == {"id": mundo.evento["id"]}
    assert payload["seat"] == {"id": aid, "zona": asiento["zona"], "fila": asiento["fila"],
                               "numero": asiento["numero"]}
    assert payload["pay"] == {"orden_id": orden["orden_id"]}
    assert payload["iat"] == payload["nbf"]
    fin = datetime.fromisoformat(f"{mundo.evento['fecha']}T22:00").replace(tzinfo=ZoneInfo("America/Mexico_City"))
    assert payload["exp"] == int(fin.timestamp()) + 7200

    with SessionLocal() as db:
        b = db.get(Boleto, datos["ticket_id"])
        assert b.payload_json.encode() == canonical_json(payload)
        assert b.payload_hash == datos["payload_hash"] and b.jws == datos["jws"] and b.kid == firmador.kid


def test_fin_de_evento_que_cruza_medianoche():
    fin = emision.fin_evento("2026-12-08", "22:00", "01:30")
    assert fin == datetime(2026, 12, 9, 7, 30, tzinfo=timezone.utc)  # 01:30 CDMX = 07:30 UTC


# --------------------------------------------------------------------------- RF-54/RF-55


def test_reintento_idempotente_devuelve_el_mismo_jws(mundo, emitir):
    orden = mundo.nueva_orden()
    aid = orden["asiento_ids"][0]
    r1, r2 = emitir(orden["orden_id"], aid), emitir(orden["orden_id"], aid)
    assert (r1.status_code, r2.status_code) == (201, 200)
    assert r1.json() == r2.json()
    with SessionLocal() as db:
        assert db.query(Boleto).count() == 1
        assert db.query(Outbox).count() == 2  # no se duplican los avisos


def test_mismo_asiento_con_otra_orden_es_409(mundo, emitir):
    primera = mundo.nueva_orden(n=1)
    aid = primera["asiento_ids"][0]
    assert emitir(primera["orden_id"], aid).status_code == 201
    segunda = mundo.nueva_orden(asiento_ids=[aid])
    resp = emitir(segunda["orden_id"], aid)
    assert resp.status_code == 409 and "otra orden" in resp.json()["detail"]


def test_carrera_por_el_mismo_asiento_la_resuelve_unique(mundo):
    """Dos órdenes piden el mismo asiento a la vez: ambas pasan la consulta previa y choca el UNIQUE."""
    aid = mundo.nuevo_asiento()
    o1, o2 = mundo.nueva_orden(asiento_ids=[aid]), mundo.nueva_orden(asiento_ids=[aid])
    barrera = threading.Barrier(2, timeout=10)
    mundo.antes_de_identidad = barrera.wait
    resultados = []

    def correr(orden):
        try:
            resultados.append(emision.emitir(orden["orden_id"], aid)[1])
        except Exception as exc:  # noqa: BLE001
            resultados.append(getattr(exc, "status_code", repr(exc)))

    hilos = [threading.Thread(target=correr, args=(o,)) for o in (o1, o2)]
    for h in hilos:
        h.start()
    for h in hilos:
        h.join()
    assert sorted(resultados, key=str) == sorted([True, 409], key=str)
    with SessionLocal() as db:
        assert db.query(Boleto).filter_by(asiento_id=aid).count() == 1


def test_segundo_asiento_de_la_orden_aunque_m2_solto_el_lock(mundo, emitir):
    orden = mundo.nueva_orden(n=2)
    assert emitir(orden["orden_id"], orden["asiento_ids"][0]).status_code == 201
    mundo.lock_held = False  # p. ej. M2 borró su llave de Redis al marcar VENDIDO el primer asiento
    assert emitir(orden["orden_id"], orden["asiento_ids"][1]).status_code == 201


# --------------------------------------------------------------------------- disponibilidad


def test_503_mientras_no_hay_certificado(client, mundo, emitir, monkeypatch):
    monkeypatch.setattr(firmador, "_cert_pem", None)
    orden = mundo.nueva_orden()
    assert emitir(orden["orden_id"], orden["asiento_ids"][0]).status_code == 503
    assert client.get("/api/emision/certificado").status_code == 503


def test_firma_con_jws_alterado_no_verifica(mundo, emitir):
    """Sanidad criptográfica: cambiar un byte del payload invalida la firma."""
    orden = mundo.nueva_orden()
    token = emitir(orden["orden_id"], orden["asiento_ids"][0]).json()["jws"]
    h, p, s = token.split(".")
    payload = json.loads(b64u_decode(p))
    payload["seat"]["numero"] = 99
    alterado = f"{h}.{b64u(canonical_json(payload))}"
    firma = b64u_decode(s)
    der = encode_dss_signature(int.from_bytes(firma[:32], "big"), int.from_bytes(firma[32:], "big"))
    try:
        firmador.publica(firmador.kid).verify(der, alterado.encode(), ec.ECDSA(hashes.SHA256()))
        raise AssertionError("la firma no debió verificar")
    except Exception as exc:  # noqa: BLE001
        assert type(exc).__name__ == "InvalidSignature"


def test_certificado_publico(client):
    datos = client.get("/api/emision/certificado").json()
    assert set(datos) == {"kid", "jwk", "certificate_pem", "chain_pem"}
    assert datos["jwk"]["kty"] == "EC" and datos["jwk"]["crv"] == "P-256" and "d" not in datos["jwk"]
    assert "BEGIN CERTIFICATE" in datos["chain_pem"]
    assert client.get("/health").json() == {"status": "ok", "modulo": "M4"}
