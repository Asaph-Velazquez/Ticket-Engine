"""RF-19: recepción interna idempotente y cambios de estado."""
import uuid
from concurrent.futures import ThreadPoolExecutor

from sqlalchemy import func, select

from app.db import get_sessionmaker
from app.models import BoletoWallet
from conftest import boleto, jws_falso


def _contar(ticket_id: str) -> int:
    with get_sessionmaker()() as db:
        return db.scalar(select(func.count()).select_from(BoletoWallet).where(BoletoWallet.ticket_id == ticket_id))


def test_recepcion_idempotente(client, interno):
    datos = boleto()
    r1 = client.post("/internal/wallet/boletos", json=datos, headers=interno)
    r2 = client.post("/internal/wallet/boletos", json=datos, headers=interno)
    assert r1.status_code == 200 and r1.json()["creado"] is True
    assert r2.status_code == 200 and r2.json()["creado"] is False
    assert r2.json()["estado"] == "ACTIVO"
    assert _contar(datos["ticket_id"]) == 1


def test_recepcion_concurrente_un_solo_registro(client, interno):
    datos = boleto()
    with ThreadPoolExecutor(max_workers=8) as pool:
        resp = list(pool.map(lambda _: client.post("/internal/wallet/boletos", json=datos, headers=interno), range(8)))
    assert all(r.status_code == 200 for r in resp)
    assert sum(r.json()["creado"] for r in resp) == 1
    assert _contar(datos["ticket_id"]) == 1


def test_recepcion_no_sobrescribe_con_otro_dueno_o_jws(client, interno):
    datos = boleto()
    assert client.post("/internal/wallet/boletos", json=datos, headers=interno).status_code == 200
    otro_dueno = dict(datos, usuario_id=str(uuid.uuid4()))
    assert client.post("/internal/wallet/boletos", json=otro_dueno, headers=interno).status_code == 409
    otro_jws = dict(datos, jws=jws_falso(datos["ticket_id"]))
    assert client.post("/internal/wallet/boletos", json=otro_jws, headers=interno).status_code == 409


def test_recepcion_exige_llave_interna(client, interno):
    datos = boleto()
    assert client.post("/internal/wallet/boletos", json=datos).status_code == 401
    assert client.post("/internal/wallet/boletos", json=datos, headers={"X-Internal-Key": "x"}).status_code == 401


def test_recepcion_rechaza_jws_de_otro_ticket(client, interno):
    datos = boleto()
    datos["jws"] = jws_falso(str(uuid.uuid4()))
    r = client.post("/internal/wallet/boletos", json=datos, headers=interno)
    assert r.status_code == 400


def test_cambio_de_estado_y_transiciones(client, interno):
    datos = boleto()
    client.post("/internal/wallet/boletos", json=datos, headers=interno)
    url = f"/internal/wallet/boletos/{datos['ticket_id']}/estado"
    assert client.post(url, json={"estado": "USADO"}, headers=interno).json()["estado"] == "USADO"
    # Repetir el mismo aviso es idempotente (M6 reintenta en segundo plano).
    assert client.post(url, json={"estado": "USADO"}, headers=interno).status_code == 200
    # Un boleto usado no puede volver a ACTIVO.
    assert client.post(url, json={"estado": "ACTIVO"}, headers=interno).status_code == 409
    assert client.post(url, json={"estado": "OTRO"}, headers=interno).status_code == 422
    assert client.post(url, json={"estado": "USADO"}).status_code == 401
    desconocido = f"/internal/wallet/boletos/{uuid.uuid4()}/estado"
    assert client.post(desconocido, json={"estado": "USADO"}, headers=interno).status_code == 404


def test_reintento_tardio_de_m4_no_revierte_usado(client, interno):
    datos = boleto()
    client.post("/internal/wallet/boletos", json=datos, headers=interno)
    client.post(f"/internal/wallet/boletos/{datos['ticket_id']}/estado", json={"estado": "USADO"}, headers=interno)
    r = client.post("/internal/wallet/boletos", json=datos, headers=interno)  # M4 reintenta con ACTIVO
    assert r.status_code == 200 and r.json()["estado"] == "USADO"
