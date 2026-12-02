"""RF-56: verificación pública del JWS (firma, header, claims y estado en BD)."""
import json
import uuid
from datetime import timedelta

from boletos_common.canonical import canonical_json
from boletos_common.encoding import b64u, b64u_decode

from app import emision
from app.firma import firmador
from conftest import INTERNO

N_P256 = 0xFFFFFFFF00000000FFFFFFFFFFFFFFFFBCE6FAADA7179E84F3B9CAC2FC632551


def _verificar(client, token):
    resp = client.post("/api/boletos/verificar", json={"jws": token})
    assert resp.status_code == 200, resp.text
    return resp.json()


def _boleto(mundo, emitir):
    orden = mundo.nueva_orden(n=1)
    return emitir(orden["orden_id"], orden["asiento_ids"][0]).json()


def _payload_base(**cambios):
    import time
    t = int(time.time())
    p = {"v": 1, "iss": "boletos-emisor", "aud": "boletos-acceso", "jti": str(uuid.uuid4()), "sub": "0" * 64,
         "evt": {"id": "e", "nombre": "n", "fecha": "2026-12-08", "inicio": "19:00"},
         "seat": {"id": "s", "zona": "PLATEA", "fila": "A", "numero": 1},
         "pay": {"orden_id": "o", "payment_intent_id": "pi"}, "iat": t, "nbf": t, "exp": t + 3600}
    p.update(cambios)
    return p


def test_boleto_valido(client, mundo, emitir):
    boleto = _boleto(mundo, emitir)
    r = _verificar(client, boleto["jws"])
    assert r["valido"] is True and r["estado"] == "ACTIVO" and r["motivo"] == "Boleto válido"
    assert r["payload"]["jti"] == boleto["ticket_id"]


def test_payload_alterado(client, mundo, emitir):
    h, p, s = _boleto(mundo, emitir)["jws"].split(".")
    payload = json.loads(b64u_decode(p))
    payload["seat"]["fila"] = "Z"
    r = _verificar(client, f"{h}.{b64u(canonical_json(payload))}.{s}")
    assert r["valido"] is False and r["motivo"] == "Firma inválida" and r["payload"] is None


def test_firma_alterada_o_truncada(client, mundo, emitir):
    h, p, s = _boleto(mundo, emitir)["jws"].split(".")
    firma = bytearray(b64u_decode(s))
    firma[-1] ^= 1
    assert _verificar(client, f"{h}.{p}.{b64u(bytes(firma))}")["motivo"] == "Firma inválida"
    assert _verificar(client, f"{h}.{p}.{b64u(bytes(firma[:63]))}")["motivo"] == "Firma inválida"


def test_audiencia_incorrecta(client):
    token, _ = firmador.firmar(_payload_base(aud="otro-servicio"))
    r = _verificar(client, token)
    assert r["valido"] is False and "aud" in r["motivo"]


def test_emisor_incorrecto_y_nbf_futuro(client):
    assert "iss" in _verificar(client, firmador.firmar(_payload_base(iss="falso"))[0])["motivo"]
    import time
    futuro = int(time.time()) + 3600
    r = _verificar(client, firmador.firmar(_payload_base(nbf=futuro, exp=futuro + 60))[0])
    assert "nbf" in r["motivo"]


def test_expirado(client, mundo, emitir, monkeypatch):
    boleto = _boleto(mundo, emitir)
    exp = _verificar(client, boleto["jws"])["payload"]["exp"]
    despues = emision.datetime.fromtimestamp(exp, emision.timezone.utc) + timedelta(seconds=1)
    monkeypatch.setattr(emision, "ahora", lambda: despues)
    r = _verificar(client, boleto["jws"])
    assert r["valido"] is False and "expiró" in r["motivo"] and r["estado"] == "ACTIVO"


def test_header_inseguro_rechazado(client, mundo, emitir):
    _, p, s = _boleto(mundo, emitir)["jws"].split(".")
    casos = {
        "Algoritmo no permitido (solo ES256)": {"alg": "none", "typ": "boleto+jws", "kid": firmador.kid},
        "Tipo de token (typ) inválido": {"alg": "ES256", "typ": "JWT", "kid": firmador.kid},
        "kid desconocido": {"alg": "ES256", "typ": "boleto+jws", "kid": "kid-inventado"},
    }
    for motivo, header in casos.items():
        h = b64u(canonical_json(header))
        assert _verificar(client, f"{h}.{p}.{s}")["motivo"] == motivo
    hs = b64u(canonical_json({"alg": "HS256", "typ": "boleto+jws", "kid": firmador.kid}))
    assert _verificar(client, f"{hs}.{p}.{s}")["valido"] is False
    assert _verificar(client, f"{p}.{s}")["motivo"] == "Formato JWS inválido"
    assert _verificar(client, "a.b!.c")["motivo"] == "Formato JWS inválido"


def test_maleabilidad_ecdsa_detectada(client, mundo, emitir):
    """(r, n−s) también es una firma ECDSA válida, pero no es el JWS emitido: se rechaza por BD."""
    h, p, s = _boleto(mundo, emitir)["jws"].split(".")
    firma = b64u_decode(s)
    s_int = int.from_bytes(firma[32:], "big")
    gemela = firma[:32] + (N_P256 - s_int).to_bytes(32, "big")
    r = _verificar(client, f"{h}.{p}.{b64u(gemela)}")
    assert r["valido"] is False and "no coincide" in r["motivo"]


def test_firmado_pero_no_registrado(client):
    r = _verificar(client, firmador.firmar(_payload_base())[0])
    assert r["valido"] is False and r["motivo"] == "Boleto no registrado por el emisor"


def test_estado_usado_o_cancelado(client, mundo, emitir):
    boleto = _boleto(mundo, emitir)
    client.post(f"/internal/boletos/{boleto['ticket_id']}/estado", json={"estado": "USADO"}, headers=INTERNO)
    r = _verificar(client, boleto["jws"])
    assert r["valido"] is False and r["estado"] == "USADO" and r["motivo"] == "Boleto USADO"
