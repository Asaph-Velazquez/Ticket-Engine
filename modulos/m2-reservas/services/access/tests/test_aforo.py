"""RF-40: aforo público y SSE."""
import asyncio
import json

import helpers
from app import aforo


def test_aforo_cuenta_ingresados(client, validar, pki, falsos, evento_id):
    falsos.capacidades[evento_id] = {"evento_id": evento_id, "nombre": "Noche de Jazz ESCOM",
                                     "capacidad": 200, "vendidos": 120}
    validar(helpers.emitir(pki, evento_id).qr(), evento_id)
    validar(helpers.emitir(pki, evento_id).qr(), evento_id)
    validar("basura", evento_id)  # los intentos fallidos no cuentan
    r = client.get(f"/api/aforo/{evento_id}")  # público: sin token
    assert r.status_code == 200
    assert r.json() == {"evento_id": evento_id, "nombre": "Noche de Jazz ESCOM", "capacidad": 200,
                        "vendidos": 120, "ingresados": 2, "porcentaje": 1.0}


def test_aforo_evento_inexistente(client, evento_id):
    assert client.get(f"/api/aforo/{evento_id}").status_code == 404
    assert client.get(f"/api/aforo/{evento_id}/stream").status_code == 404
    assert client.get("/api/aforo/..%2F..%2Fadmin").status_code in (404, 422)


def test_flujo_sse_emite_eventos(falsos, evento_id):
    falsos.capacidades[evento_id] = {"evento_id": evento_id, "nombre": "X", "capacidad": 0, "vendidos": 0}

    async def nunca_desconectado():
        return False

    async def recolectar():
        return [c async for c in aforo.flujo_sse(evento_id, nunca_desconectado, intervalo=0.01, max_eventos=2)]

    partes = asyncio.run(recolectar())
    assert partes[0].startswith("retry:")
    datos = [json.loads(p.removeprefix("data: ").strip()) for p in partes[1:]]
    assert len(datos) == 2 and datos[0]["ingresados"] == 0 and datos[0]["porcentaje"] == 0.0


def test_flujo_sse_termina_al_desconectar(falsos, evento_id):
    falsos.capacidades[evento_id] = {"evento_id": evento_id, "nombre": "X", "capacidad": 10, "vendidos": 0}

    async def desconectado():
        return True

    async def recolectar():
        return [c async for c in aforo.flujo_sse(evento_id, desconectado, intervalo=0.01)]

    assert asyncio.run(recolectar()) == ["retry: 3000\n\n"]
