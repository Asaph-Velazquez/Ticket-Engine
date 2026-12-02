"""Outbox con reintentos, estado interno del boleto y ciclo de vida de la llave/certificado."""
import threading
import time
from datetime import timedelta

import pytest
from boletos_common.crypto import unseal
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import serialization

from app import config, outbox
from app.database import SessionLocal
from app.firma import Firmador, firmador
from app.models import LlaveFirma, Outbox
from conftest import INTERNO


def _filas():
    with SessionLocal() as db:
        return {f.destino: f for f in db.query(Outbox).all()}


# --------------------------------------------------------------------------- outbox


def test_outbox_entrega_a_m2_y_m5(mundo, emitir):
    orden = mundo.nueva_orden(n=1)
    aid = orden["asiento_ids"][0]
    boleto = emitir(orden["orden_id"], aid).json()
    assert set(_filas()) == {"catalogo.vendido", "wallet.boleto"}
    assert outbox.procesar_outbox() == {"tomadas": 2, "entregados": 2, "fallidos": 0}
    assert mundo.vendidos == [(mundo.evento["id"], aid, boleto["ticket_id"])]
    assert mundo.wallet == [{"usuario_id": orden["usuario_id"], "ticket_id": boleto["ticket_id"],
                             "jws": boleto["jws"], "estado": "ACTIVO",
                             "resumen": {"evento": mundo.evento["nombre"], "fecha": mundo.evento["fecha"],
                                         "inicio": "19:00", "zona": "PLATEA", "fila": "A", "numero": 1}}]
    assert {f.estado for f in _filas().values()} == {"ENTREGADO"}


def test_outbox_reintenta_cuando_m2_falla(mundo, emitir):
    orden = mundo.nueva_orden(n=1)
    emitir(orden["orden_id"], orden["asiento_ids"][0])
    mundo.fallos_vendido = 2

    t0 = outbox.datetime.now(outbox.timezone.utc)
    assert outbox.procesar_outbox(t0)["fallidos"] == 1
    vendido = _filas()["catalogo.vendido"]
    assert vendido.estado == "PENDIENTE" and vendido.intentos == 1 and vendido.proximo_intento > t0
    assert "falla simulada" in vendido.ultimo_error
    # Antes de que venza el backoff no se vuelve a tomar.
    assert outbox.procesar_outbox(t0)["tomadas"] == 0
    assert outbox.procesar_outbox(t0 + timedelta(minutes=10))["fallidos"] == 1
    assert outbox.procesar_outbox(t0 + timedelta(minutes=20))["entregados"] == 1
    vendido = _filas()["catalogo.vendido"]
    assert vendido.estado == "ENTREGADO" and vendido.intentos == 3
    assert len(mundo.vendidos) == 1


def test_outbox_error_permanente(mundo, emitir):
    orden = mundo.nueva_orden(n=1)
    emitir(orden["orden_id"], orden["asiento_ids"][0])
    mundo.fallos_vendido, mundo.status_vendido = 1, 409
    outbox.procesar_outbox()
    assert _filas()["catalogo.vendido"].estado == "FALLIDO"


def test_trabajador_en_segundo_plano(mundo, emitir):
    orden = mundo.nueva_orden(n=1)
    emitir(orden["orden_id"], orden["asiento_ids"][0])
    trabajador = outbox.TrabajadorOutbox(intervalo=0.05)
    trabajador.iniciar()
    try:
        limite = time.time() + 5
        while time.time() < limite and len(mundo.wallet) < 1:
            time.sleep(0.05)
    finally:
        trabajador.detener()
    assert len(mundo.wallet) == 1 and len(mundo.vendidos) == 1


# --------------------------------------------------------------------------- estado interno


def test_consulta_y_cambio_de_estado(client, mundo, emitir):
    orden = mundo.nueva_orden(n=1)
    boleto = emitir(orden["orden_id"], orden["asiento_ids"][0]).json()
    tid = boleto["ticket_id"]
    assert client.get(f"/internal/boletos/{tid}").status_code == 401
    assert client.get(f"/internal/boletos/{tid}", headers=INTERNO).json() == {
        "ticket_id": tid, "estado": "ACTIVO", "evento_id": mundo.evento["id"],
        "asiento_id": orden["asiento_ids"][0], "usuario_id": orden["usuario_id"]}
    assert client.get("/internal/boletos/no-existe", headers=INTERNO).status_code == 404

    url = f"/internal/boletos/{tid}/estado"
    assert client.post(url, json={"estado": "USADO"}).status_code == 401
    assert client.post(url, json={"estado": "ACTIVO"}, headers=INTERNO).status_code == 422
    assert client.post(url, json={"estado": "USADO"}, headers=INTERNO).json() == {"ticket_id": tid, "estado": "USADO"}
    assert client.post(url, json={"estado": "USADO"}, headers=INTERNO).status_code == 200  # idempotente
    assert client.post(url, json={"estado": "CANCELADO"}, headers=INTERNO).status_code == 409  # USADO es final
    outbox.procesar_outbox()
    assert mundo.estados_wallet == [(tid, "USADO")]


# --------------------------------------------------------------------------- llave y certificado


def test_llave_privada_cifrada_en_reposo(client):
    with SessionLocal() as db:
        fila = db.get(LlaveFirma, firmador.kid)
    der = firmador._privada.private_bytes(serialization.Encoding.DER, serialization.PrivateFormat.PKCS8,
                                          serialization.NoEncryption())
    assert der not in fila.llave_cifrada
    aad = f"boletos-emisor|llave-firma|{fila.kid}".encode()
    assert unseal(config.issuance_kek(), fila.llave_cifrada, aad) == der
    with pytest.raises(InvalidTag):
        unseal(config.issuance_kek(), fila.llave_cifrada, b"boletos-emisor|llave-firma|otro-kid")
    assert fila.certificado_pem and fila.serial


def test_reinicio_carga_la_misma_llave(client):
    otro = Firmador()
    otro.cargar_o_generar()
    assert otro.kid == firmador.kid and otro.listo()


def test_hilo_de_certificado_reintenta_si_m1_esta_caido(client, pki):
    otro = Firmador()
    otro.cargar_o_generar()
    otro._cert_pem = None  # como si M4 arrancara sin certificado
    pki.fallos = 2
    alto = threading.Event()
    hilo = otro.iniciar_hilo_certificado(alto, base=0.01, tope=0.05)
    hilo.join(timeout=10)
    alto.set()
    assert otro.listo()
    assert pki.llamadas == 3


def test_certificado_de_otra_llave_se_rechaza(client, pki):
    otro = Firmador()
    otro.cargar_o_generar()
    otro._cert_pem = None
    pki.otra_llave = True
    with pytest.raises(ValueError, match="no corresponde"):
        otro.asegurar_certificado()
    assert not otro.listo()
