"""RF-29 a RF-33: intento de pago, confirmación simulada, webhook firmado, idempotencia y efectos."""
import json
import os
import time
from datetime import timedelta

import pytest

from app import clients, crypto, service
from app.database import SessionLocal
from app.models import EmisionBoleto, OrdenPago

SECRETO = os.environ["STRIPE_WEBHOOK_SECRET"]
INTERNO = {"X-Internal-Key": os.environ["INTERNAL_API_KEY"]}


def _intento(client, usuario, orden_id):
    resp = client.post("/api/pagos/intentos", json={"orden_id": orden_id}, headers=usuario.headers)
    assert resp.status_code == 200, resp.text
    return resp.json()


def _evento(pi_id, orden_id, monto, tipo="payment_intent.succeeded", evt_id="evt_prueba_1"):
    return json.dumps({"id": evt_id, "object": "event", "type": tipo, "data": {"object": {
        "id": pi_id, "object": "payment_intent", "amount": monto, "amount_received": monto, "currency": "mxn",
        "metadata": {"orden_id": orden_id}}}}).encode()


def _post_webhook(client, body, firma):
    return client.post("/api/pagos/webhook", content=body,
                       headers={"Stripe-Signature": firma, "Content-Type": "application/json"})


def _estado(orden_id):
    with SessionLocal() as db:
        return db.get(OrdenPago, orden_id).estado


# --------------------------------------------------------------------------- intento


def test_intento_simulado_idempotente(client, usuario, crear_orden):
    orden, _, _ = crear_orden(usuario)
    a = _intento(client, usuario, orden["orden_id"])
    b = _intento(client, usuario, orden["orden_id"])
    assert a["modo"] == "simulado"
    assert a["payment_intent_id"].startswith("pi_sim_")
    assert a["client_secret"].startswith(a["payment_intent_id"] + "_secret_")
    assert a == b  # nunca dos PaymentIntent para la misma orden


def test_intento_de_orden_ajena(client, usuario, otro_usuario, crear_orden):
    orden, _, _ = crear_orden(usuario)
    resp = client.post("/api/pagos/intentos", json={"orden_id": orden["orden_id"]}, headers=otro_usuario.headers)
    assert resp.status_code == 404


# --------------------------------------------------------------------------- confirmación simulada


def test_simulado_exito_pagada_y_m4_por_asiento(client, usuario, crear_orden, emisor):
    orden, _, asientos = crear_orden(usuario, [35000, 25000, 15000])
    _intento(client, usuario, orden["orden_id"])
    resp = client.post("/api/pagos/simulado/confirmar",
                       json={"orden_id": orden["orden_id"], "numero_tarjeta": "4242 4242 4242 4242"},
                       headers=usuario.headers)
    assert resp.status_code == 200, resp.text
    datos = resp.json()
    assert datos["estado"] == "PAGADA"
    assert sorted(emisor.llamadas) == sorted((orden["orden_id"], a) for a in asientos)
    assert len(datos["boletos"]) == 3

    vista = client.get(f"/api/pagos/orden/{orden['orden_id']}", headers=usuario.headers).json()
    assert vista["estado"] == "PAGADA" and len(vista["boletos"]) == 3


def test_simulado_rechazo_libera_asientos(client, usuario, crear_orden, catalogo, emisor):
    orden, lock, asientos = crear_orden(usuario)
    _intento(client, usuario, orden["orden_id"])
    resp = client.post("/api/pagos/simulado/confirmar",
                       json={"orden_id": orden["orden_id"], "numero_tarjeta": "4000000000000002"},
                       headers=usuario.headers)
    assert resp.status_code == 200, resp.text
    assert resp.json()["estado"] == "RECHAZADA"
    # Se manda el lock_token para que M2 suelte SOLO el bloqueo de esta compra.
    assert catalogo.liberados == [{"evento_id": catalogo.EVENTO["id"], "asiento_ids": asientos,
                                   "motivo": "pago_rechazado", "lock_token": lock, "usuario_id": usuario.id}]
    assert emisor.llamadas == []
    with SessionLocal() as db:
        assert db.get(OrdenPago, orden["orden_id"]).asientos_liberados is True


def test_simulado_requiere_intento_y_tarjeta_conocida(client, usuario, crear_orden):
    orden, _, _ = crear_orden(usuario)
    resp = client.post("/api/pagos/simulado/confirmar",
                       json={"orden_id": orden["orden_id"], "numero_tarjeta": "4242424242424242"},
                       headers=usuario.headers)
    assert resp.status_code == 409
    _intento(client, usuario, orden["orden_id"])
    resp = client.post("/api/pagos/simulado/confirmar",
                       json={"orden_id": orden["orden_id"], "numero_tarjeta": "5555555555554444"},
                       headers=usuario.headers)
    assert resp.status_code == 400


def test_simulado_no_se_confirma_dos_veces(client, usuario, crear_orden, emisor):
    orden, _, _ = crear_orden(usuario)
    _intento(client, usuario, orden["orden_id"])
    body = {"orden_id": orden["orden_id"], "numero_tarjeta": "4242424242424242"}
    assert client.post("/api/pagos/simulado/confirmar", json=body, headers=usuario.headers).status_code == 200
    assert client.post("/api/pagos/simulado/confirmar", json=body, headers=usuario.headers).status_code == 409


# --------------------------------------------------------------------------- webhook (RF-31, RF-32)


def test_webhook_firma_invalida(client, usuario, crear_orden, emisor):
    orden, _, _ = crear_orden(usuario)
    pi = _intento(client, usuario, orden["orden_id"])["payment_intent_id"]
    body = _evento(pi, orden["orden_id"], orden["total_centavos"])
    firma = crypto.firmar_webhook(body, "whsec_otro_secreto_que_no_es_el_bueno")
    resp = _post_webhook(client, body, firma)
    assert resp.status_code == 400
    # Firma correcta pero sobre otro cuerpo (alterado después de firmar).
    firma_ok = crypto.firmar_webhook(body, SECRETO)
    alterado = body.replace(b'"amount":', b'"amount": ')
    assert _post_webhook(client, alterado, firma_ok).status_code == 400
    assert client.post("/api/pagos/webhook", content=body).status_code == 400  # sin encabezado
    assert _estado(orden["orden_id"]) == "PENDIENTE"
    assert emisor.llamadas == []


def test_webhook_timestamp_viejo_o_futuro(client, usuario, crear_orden):
    orden, _, _ = crear_orden(usuario)
    pi = _intento(client, usuario, orden["orden_id"])["payment_intent_id"]
    body = _evento(pi, orden["orden_id"], orden["total_centavos"])
    viejo = crypto.firmar_webhook(body, SECRETO, int(time.time()) - 301)
    resp = _post_webhook(client, body, viejo)
    assert resp.status_code == 400 and "tolerancia" in resp.json()["detail"]
    futuro = crypto.firmar_webhook(body, SECRETO, int(time.time()) + 301)
    assert _post_webhook(client, body, futuro).status_code == 400
    assert _estado(orden["orden_id"]) == "PENDIENTE"


def test_webhook_duplicado_se_procesa_una_vez(client, usuario, crear_orden, emisor):
    orden, _, asientos = crear_orden(usuario)
    pi = _intento(client, usuario, orden["orden_id"])["payment_intent_id"]
    body = _evento(pi, orden["orden_id"], orden["total_centavos"], evt_id="evt_dup")
    r1 = _post_webhook(client, body, crypto.firmar_webhook(body, SECRETO))
    r2 = _post_webhook(client, body, crypto.firmar_webhook(body, SECRETO))
    assert r1.status_code == r2.status_code == 200
    assert r1.json()["duplicado"] is False and r1.json()["resultado"] == "pagada"
    assert r2.json()["duplicado"] is True
    assert len(emisor.llamadas) == len(asientos)


def test_webhook_acepta_varias_firmas_v1(client, usuario, crear_orden, emisor):
    orden, _, _ = crear_orden(usuario)
    pi = _intento(client, usuario, orden["orden_id"])["payment_intent_id"]
    body = _evento(pi, orden["orden_id"], orden["total_centavos"])
    buena = crypto.firmar_webhook(body, SECRETO)
    t, v1 = buena.split(",")
    encabezado = f"{t},v1={'0' * 64},{v1},v0=ignorada"
    resp = _post_webhook(client, body, encabezado)
    assert resp.status_code == 200, resp.text
    assert _estado(orden["orden_id"]) == "PAGADA"


def test_webhook_monto_no_coincide_no_paga(client, usuario, crear_orden, emisor):
    orden, _, _ = crear_orden(usuario)
    pi = _intento(client, usuario, orden["orden_id"])["payment_intent_id"]
    body = _evento(pi, orden["orden_id"], 100)
    resp = _post_webhook(client, body, crypto.firmar_webhook(body, SECRETO))
    assert resp.status_code == 200
    assert resp.json()["resultado"] == "rechazado_monto_no_coincide"
    assert _estado(orden["orden_id"]) == "PENDIENTE"
    assert emisor.llamadas == []


def test_webhook_metadata_no_coincide(client, usuario, crear_orden, emisor):
    orden, _, _ = crear_orden(usuario)
    otra, _, _ = crear_orden(usuario)
    pi = _intento(client, usuario, orden["orden_id"])["payment_intent_id"]
    body = _evento(pi, otra["orden_id"], orden["total_centavos"])
    resp = _post_webhook(client, body, crypto.firmar_webhook(body, SECRETO))
    assert resp.json()["resultado"] == "ignorado_metadata_no_coincide"
    assert _estado(orden["orden_id"]) == "PENDIENTE" and _estado(otra["orden_id"]) == "PENDIENTE"


def test_firma_webhook_unitaria():
    body = b'{"id":"evt"}'
    t = int(time.time())
    assert crypto.verificar_firma_webhook(body, crypto.firmar_webhook(body, SECRETO, t), SECRETO) == t
    for malo in ("", "v1=abc", f"t={t}", f"t=abc,v1={'0' * 64}", f"t={t},v0={'0' * 64}"):
        with pytest.raises(crypto.FirmaWebhookInvalida):
            crypto.verificar_firma_webhook(body, malo, SECRETO)


# --------------------------------------------------------------------------- fallas de M4 / M2 (RF-33)


def test_falla_de_m4_no_pierde_la_orden(client, usuario, crear_orden, emisor):
    orden, _, asientos = crear_orden(usuario)
    _intento(client, usuario, orden["orden_id"])
    emisor.fallos_restantes = 10_000  # M4 caído
    resp = client.post("/api/pagos/simulado/confirmar",
                       json={"orden_id": orden["orden_id"], "numero_tarjeta": "4242424242424242"},
                       headers=usuario.headers)
    assert resp.status_code == 200
    assert resp.json()["estado"] == "PAGADA" and resp.json()["boletos"] == []
    with SessionLocal() as db:
        filas = db.query(EmisionBoleto).filter_by(orden_id=orden["orden_id"]).all()
        assert {f.estado for f in filas} == {"PENDIENTE"}
        assert all(f.intentos == service.config.EMISION_INTENTOS_INMEDIATOS for f in filas)

    # M4 se recupera: el reconciliador termina el trabajo.
    emisor.fallos_restantes = 0
    resultado = service.reconciliar_una_vez(service.ahora() + timedelta(hours=1))
    assert resultado["emitidos"] == len(asientos)
    vista = client.get(f"/api/pagos/orden/{orden['orden_id']}", headers=usuario.headers).json()
    assert len(vista["boletos"]) == len(asientos)


def test_conflicto_en_m4_marca_error_y_reintento_manual(client, usuario, crear_orden, emisor):
    orden, _, asientos = crear_orden(usuario, [1000])
    _intento(client, usuario, orden["orden_id"])
    emisor.fallos_restantes, emisor.status_fallo = 1, 409
    client.post("/api/pagos/simulado/confirmar",
                json={"orden_id": orden["orden_id"], "numero_tarjeta": "4242424242424242"}, headers=usuario.headers)
    assert len(emisor.llamadas) == 1  # un 409 no se reintenta en automático
    with SessionLocal() as db:
        assert db.query(EmisionBoleto).filter_by(orden_id=orden["orden_id"]).one().estado == "ERROR"
    assert client.post(f"/internal/ordenes/{orden['orden_id']}/reintentar-emision").status_code == 401
    resp = client.post(f"/internal/ordenes/{orden['orden_id']}/reintentar-emision", headers=INTERNO)
    assert resp.status_code == 200
    assert resp.json()["emisiones"][0]["estado"] == "EMITIDO"


def test_falla_de_m2_al_liberar_se_reintenta(client, usuario, crear_orden, catalogo, monkeypatch):
    orden, _, _ = crear_orden(usuario)
    _intento(client, usuario, orden["orden_id"])

    def caido(*a, **k):
        raise clients.ErrorServicio("catalogo", None, "ConnectError")

    monkeypatch.setattr(clients, "liberar_asientos", caido)
    client.post("/api/pagos/simulado/confirmar",
                json={"orden_id": orden["orden_id"], "numero_tarjeta": "4000000000000002"}, headers=usuario.headers)
    with SessionLocal() as db:
        assert db.get(OrdenPago, orden["orden_id"]).asientos_liberados is False
    monkeypatch.setattr(clients, "liberar_asientos", catalogo.liberar_asientos)
    assert service.reconciliar_una_vez(service.ahora() + timedelta(hours=1))["liberados"] == 1
    assert len(catalogo.liberados) == 1


# --------------------------------------------------------------------------- consultas


def test_consulta_de_orden_dueno_interno_y_ajeno(client, usuario, otro_usuario, crear_orden):
    orden, lock, asientos = crear_orden(usuario)
    oid = orden["orden_id"]
    assert client.get(f"/api/pagos/orden/{oid}", headers=usuario.headers).status_code == 200
    assert client.get(f"/api/pagos/orden/{oid}", headers=otro_usuario.headers).status_code == 404
    assert client.get(f"/api/pagos/orden/{oid}").status_code == 401
    assert client.get(f"/api/pagos/orden/{oid}", headers=INTERNO).status_code == 200

    assert client.get(f"/internal/ordenes/{oid}").status_code == 401
    assert client.get(f"/internal/ordenes/{oid}", headers={"X-Internal-Key": "mala"}).status_code == 401
    interna = client.get(f"/internal/ordenes/{oid}", headers=INTERNO).json()
    assert interna == {"orden_id": oid, "usuario_id": usuario.id, "estado": "PENDIENTE", "payment_intent_id": None,
                       "asiento_ids": asientos, "evento_id": orden["evento"]["id"],
                       "email": "comprador@boletos.mx", "lock_token": lock}


# --------------------------------------------------------------------------- modo Stripe real (con dobles)


def test_modo_stripe_con_metadata_y_webhook(client, usuario, crear_orden, emisor, monkeypatch):
    monkeypatch.setenv("STRIPE_SECRET_KEY", "sk_test_prueba")
    monkeypatch.setenv("STRIPE_PUBLISHABLE_KEY", "pk_test_prueba")
    capturado = {}

    def crear(**kwargs):
        capturado.update(kwargs)
        return {"id": "pi_3RealDeStripe", "client_secret": "pi_3RealDeStripe_secret_abc"}

    monkeypatch.setattr(clients, "stripe_crear_intento", crear)
    orden, _, asientos = crear_orden(usuario)
    intento = _intento(client, usuario, orden["orden_id"])
    assert intento == {"modo": "stripe", "client_secret": "pi_3RealDeStripe_secret_abc",
                       "publishable_key": "pk_test_prueba", "payment_intent_id": "pi_3RealDeStripe"}
    assert capturado["orden_id"] == orden["orden_id"]
    assert capturado["monto_centavos"] == orden["total_centavos"]
    assert capturado["idempotency_key"] == f"orden-{orden['orden_id']}"

    # La confirmación simulada no existe en modo real.
    resp = client.post("/api/pagos/simulado/confirmar",
                       json={"orden_id": orden["orden_id"], "numero_tarjeta": "4242424242424242"},
                       headers=usuario.headers)
    assert resp.status_code == 403

    # Webhook firmado como lo firma Stripe → PAGADA y emisión por asiento.
    body = _evento("pi_3RealDeStripe", orden["orden_id"], orden["total_centavos"], evt_id="evt_1RealStripe")
    resp = _post_webhook(client, body, crypto.firmar_webhook(body, SECRETO))
    assert resp.status_code == 200 and resp.json()["resultado"] == "pagada"
    assert len(emisor.llamadas) == len(asientos)


def test_modo_stripe_rechazo_cancela_intento(client, usuario, crear_orden, catalogo, monkeypatch):
    monkeypatch.setenv("STRIPE_SECRET_KEY", "sk_test_prueba")
    monkeypatch.setattr(clients, "stripe_crear_intento",
                        lambda **k: {"id": "pi_3Rechazo", "client_secret": "pi_3Rechazo_secret_x"})
    cancelados = []
    monkeypatch.setattr(clients, "stripe_cancelar_intento", cancelados.append)
    orden, _, _ = crear_orden(usuario)
    _intento(client, usuario, orden["orden_id"])
    body = _evento("pi_3Rechazo", orden["orden_id"], 0, tipo="payment_intent.payment_failed", evt_id="evt_fail")
    resp = _post_webhook(client, body, crypto.firmar_webhook(body, SECRETO))
    assert resp.json()["resultado"] == "rechazada"
    assert cancelados == ["pi_3Rechazo"]
    assert len(catalogo.liberados) == 1


def test_cliente_stripe_envia_metadata_e_idempotencia(monkeypatch):
    """Prueba el código real de `clients.stripe_crear_intento` sustituyendo solo el SDK."""
    import stripe

    llamadas = {}

    class FalsoPI:
        id = "pi_123"
        client_secret = "pi_123_secret_456"

    class FalsoIntents:
        def create(self, params, options):
            llamadas["params"], llamadas["options"] = params, options
            return FalsoPI()

    class FalsoCliente:
        def __init__(self, api_key):
            llamadas["api_key"] = api_key
            self.v1 = type("V1", (), {"payment_intents": FalsoIntents()})()

    monkeypatch.setenv("STRIPE_SECRET_KEY", "sk_test_123")
    monkeypatch.setattr(stripe, "StripeClient", FalsoCliente)
    pi = clients.stripe_crear_intento(monto_centavos=60000, moneda="MXN", orden_id="o-1", usuario_id="u-1",
                                      idempotency_key="orden-o-1")
    assert pi == {"id": "pi_123", "client_secret": "pi_123_secret_456"}
    assert llamadas["api_key"] == "sk_test_123"
    assert llamadas["params"]["amount"] == 60000 and llamadas["params"]["currency"] == "mxn"
    assert llamadas["params"]["metadata"]["orden_id"] == "o-1"
    assert llamadas["options"] == {"idempotency_key": "orden-o-1"}
