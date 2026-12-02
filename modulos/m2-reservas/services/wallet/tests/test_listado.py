"""RF-20: cada usuario solo ve sus propios boletos."""
import uuid

from boletos_common.testing import make_token
from conftest import boleto


def test_listado_solo_boletos_propios(client, interno):
    ana, beto = str(uuid.uuid4()), str(uuid.uuid4())
    de_ana = [boleto(ana), boleto(ana)]
    de_beto = boleto(beto)
    for b in [*de_ana, de_beto]:
        assert client.post("/internal/wallet/boletos", json=b, headers=interno).status_code == 200

    r = client.get("/api/wallet/boletos", headers={"Authorization": f"Bearer {make_token(sub=ana)}"})
    assert r.status_code == 200
    ids = {b["ticket_id"] for b in r.json()}
    assert ids == {b["ticket_id"] for b in de_ana}
    item = r.json()[0]
    assert set(item) == {"ticket_id", "jws", "estado", "resumen", "recibido_en"}
    assert item["recibido_en"].endswith("Z")

    r = client.get("/api/wallet/boletos", headers={"Authorization": f"Bearer {make_token(sub=beto)}"})
    assert [b["ticket_id"] for b in r.json()] == [de_beto["ticket_id"]]


def test_listado_exige_token_valido(client):
    assert client.get("/api/wallet/boletos").status_code == 401
    assert client.get("/api/wallet/boletos", headers={"Authorization": "Bearer basura"}).status_code == 401
    vencido = make_token(ttl=-10)
    assert client.get("/api/wallet/boletos", headers={"Authorization": f"Bearer {vencido}"}).status_code == 401
