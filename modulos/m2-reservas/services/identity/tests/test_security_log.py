"""RF-18: bitácora de seguridad encadenada por hash + HMAC, de solo inserción."""
import json

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError

from boletos_common.ledger import GENESIS, chain_hash
from conftest import login


def _verificar(client, admin_h):
    r = client.get("/api/security-log/verificar", headers=admin_h)
    assert r.status_code == 200
    return r.json()


def test_bitacora_registra_eventos_y_la_cadena_verifica(client, admin_h, nuevo_usuario):
    email, password, u = nuevo_usuario()
    login(client, email, "Incorrecta-12345")
    login(client, email, password)
    r = client.get("/api/security-log", headers=admin_h, params={"limit": 1000})
    assert r.status_code == 200
    body = r.json()
    assert body["integra"] is True and body["primer_error"] is None and body["entradas"] >= 5
    tipos = {e["tipo"] for e in body["eventos"]}
    assert {"user_created", "login_fail", "login_ok", "cert_issued"} <= tipos
    # Más recientes primero y enlazados: el prev_hash de cada evento es el entry_hash del anterior.
    ev = body["eventos"]
    assert ev[0]["entry_hash"] == body["head_hash"]
    for nuevo, viejo in zip(ev, ev[1:], strict=False):
        assert nuevo["prev_hash"] == viejo["entry_hash"] and nuevo["id"] > viejo["id"]
    assert ev[-1]["prev_hash"] == GENESIS or len(ev) == 1000
    # Ningún secreto en la bitácora
    texto = json.dumps(ev)
    assert password not in texto and "Incorrecta-12345" not in texto
    mios = [e for e in ev if e["sujeto"] == u["id"]]
    assert {e["tipo"] for e in mios} >= {"user_created", "login_fail", "login_ok"}


def test_trigger_impide_modificar_o_borrar(engine):
    for sql in ("UPDATE evento_seguridad SET tipo='x'", "DELETE FROM evento_seguridad", "TRUNCATE evento_seguridad"):
        with pytest.raises(DBAPIError, match="solo inserción"):
            with engine.begin() as c:
                c.execute(text(sql))


def _filas(c):
    return c.execute(text("SELECT id, entrada, prev_hash, entry_hash, mac FROM evento_seguridad ORDER BY id")).all()


def _sin_trigger(c):
    # Simula a un atacante con privilegios de superusuario en la BD que puede saltarse el trigger.
    c.execute(text("SET LOCAL session_replication_role = replica"))


def test_alterar_un_evento_se_detecta(client, admin_h, engine):
    with engine.connect() as c:
        filas = _filas(c)
    idx = len(filas) // 2
    victima = filas[idx]
    alterada = {**victima.entrada, "detalle": {**victima.entrada.get("detalle", {}), "alterado": True}}
    try:
        with engine.begin() as c:
            _sin_trigger(c)
            c.execute(text("UPDATE evento_seguridad SET entrada=CAST(:e AS json) WHERE id=:i"),
                      {"e": json.dumps(alterada), "i": victima.id})
        v = _verificar(client, admin_h)
        assert v["integra"] is False and v["primer_error"] == idx
    finally:
        with engine.begin() as c:
            _sin_trigger(c)
            c.execute(text("UPDATE evento_seguridad SET entrada=CAST(:e AS json) WHERE id=:i"),
                      {"e": json.dumps(victima.entrada), "i": victima.id})
    assert _verificar(client, admin_h)["integra"] is True


def test_recalcular_toda_la_cadena_sin_la_llave_se_detecta_por_hmac(client, admin_h, engine):
    """El atacante modifica un evento y recalcula todos los hashes siguientes; sin la llave HMAC no puede
    generar `mac` válidos, así que la verificación falla justo en el evento alterado."""
    with engine.connect() as c:
        originales = _filas(c)
    idx = len(originales) // 3
    try:
        with engine.begin() as c:
            _sin_trigger(c)
            prev = originales[idx].prev_hash
            for i, f in enumerate(originales[idx:]):
                entrada = f.entrada if i else {**f.entrada, "tipo": "login_ok", "ip": "10.6.6.6"}
                h = chain_hash(prev, entrada)
                c.execute(text("UPDATE evento_seguridad SET entrada=CAST(:e AS json), prev_hash=:p, entry_hash=:h "
                               "WHERE id=:i"), {"e": json.dumps(entrada), "p": prev, "h": h, "i": f.id})
                prev = h
        v = _verificar(client, admin_h)
        assert v["integra"] is False and v["primer_error"] == idx
    finally:
        with engine.begin() as c:
            _sin_trigger(c)
            for f in originales[idx:]:
                c.execute(text("UPDATE evento_seguridad SET entrada=CAST(:e AS json), prev_hash=:p, entry_hash=:h "
                               "WHERE id=:i"), {"e": json.dumps(f.entrada), "p": f.prev_hash, "h": f.entry_hash,
                                                "i": f.id})
    assert _verificar(client, admin_h)["integra"] is True
