"""RF-39: bitácora encadenada, HMAC, trigger de solo inserción y endpoints de auditoría."""
import threading
from concurrent.futures import ThreadPoolExecutor
from itertools import pairwise

import pytest
from sqlalchemy import text
from sqlalchemy.exc import DBAPIError
from sqlalchemy.orm import Session

import helpers
from app import bitacora
from app.db import get_engine, get_sessionmaker
from boletos_common.ledger import chain_hash
from boletos_common.testing import make_token


def _auth(role="staff"):
    return {"Authorization": f"Bearer {make_token(role=role)}"}


def test_cada_intento_queda_registrado(client, validar, pki, evento_id):
    b = helpers.emitir(pki, evento_id)
    validar("basura", evento_id)
    validar(b.qr(), evento_id)
    validar(b.qr(), evento_id)
    r = client.get(f"/api/auditoria/bitacora?evento_id={evento_id}", headers=_auth())
    assert r.status_code == 200
    entradas = r.json()
    assert [e["veredicto"] for e in entradas] == ["Ya ingresó", "Válido", "Falso"]  # más reciente primero
    assert entradas[0]["ticket_id"] == b.ticket_id
    assert entradas[0]["device_id"] == pki.disp_ok.uri.removeprefix("urn:boletos:device:")
    # Las tres entradas son consecutivas en la cadena global: cada una cuelga de la anterior.
    assert entradas[0]["prev_hash"] == entradas[1]["entry_hash"]
    assert entradas[1]["prev_hash"] == entradas[2]["entry_hash"]
    assert "qr" not in entradas[0] and len(entradas[0]["qr_sha256"]) == 64


def test_cadena_verifica_y_enlaza(client, validar, pki, evento_id):
    validar(helpers.emitir(pki, evento_id).qr(), evento_id)
    r = client.get("/api/auditoria/verificar", headers=_auth("admin"))
    assert r.status_code == 200
    cuerpo = r.json()
    assert cuerpo["integra"] is True and cuerpo["entradas"] >= 1 and "primer_error" not in cuerpo

    with get_sessionmaker()() as db:
        filas = db.execute(text("SELECT seq, entrada, prev_hash, entry_hash FROM bitacora_acceso ORDER BY seq")).all()
    for anterior, actual in pairwise(filas):
        assert actual.prev_hash == anterior.entry_hash
        assert chain_hash(actual.prev_hash, actual.entrada) == actual.entry_hash


def test_auditoria_exige_staff_o_admin(client):
    for url in ("/api/auditoria/bitacora", "/api/auditoria/verificar"):
        assert client.get(url).status_code == 401
        assert client.get(url, headers=_auth("buyer")).status_code == 403


@pytest.mark.parametrize("sentencia", [
    "UPDATE bitacora_acceso SET entrada = jsonb_set(entrada, '{veredicto}', '\"Válido\"')",
    "DELETE FROM bitacora_acceso",
    "TRUNCATE bitacora_acceso",
])
def test_trigger_bloquea_modificaciones(validar, pki, evento_id, sentencia):
    validar(helpers.emitir(pki, evento_id).qr(), evento_id)  # garantiza al menos una fila
    with pytest.raises(DBAPIError, match="solo inserción"):
        with get_engine().begin() as conn:
            conn.execute(text(sentencia))


def test_alteracion_con_trigger_desactivado_se_detecta(validar, pki, evento_id):
    """Un superusuario puede desactivar el trigger; la cadena + HMAC lo delatan. Se revierte al final."""
    validar(helpers.emitir(pki, evento_id).qr(), evento_id)
    validar(helpers.emitir(pki, evento_id).qr(), evento_id)
    with get_engine().connect() as conn:
        trans = conn.begin()
        try:
            seq = conn.execute(text("SELECT min(seq) FROM bitacora_acceso")).scalar()
            conn.execute(text("ALTER TABLE bitacora_acceso DISABLE TRIGGER trg_bitacora_acceso_inmutable"))
            conn.execute(text("UPDATE bitacora_acceso SET entrada = jsonb_set(entrada, '{motivo}', '\"editado\"') "
                              "WHERE seq = :s"), {"s": seq})
            with Session(bind=conn) as db:
                resultado = bitacora.verificar(db)
        finally:
            trans.rollback()
    assert resultado["integra"] is False and resultado["primer_error"] == seq
    with get_sessionmaker()() as db:
        assert bitacora.verificar(db)["integra"] is True


def test_recalcular_hash_sin_ledger_key_se_detecta(validar, pki, evento_id):
    """Aunque el atacante recalcule entry_hash, no puede producir el HMAC sin LEDGER_KEY."""
    validar(helpers.emitir(pki, evento_id).qr(), evento_id)
    with get_engine().connect() as conn:
        trans = conn.begin()
        try:
            fila = conn.execute(text("SELECT seq, entrada, prev_hash FROM bitacora_acceso ORDER BY seq DESC LIMIT 1")).one()
            nueva = dict(fila.entrada, veredicto="Válido", motivo="editado")
            conn.execute(text("ALTER TABLE bitacora_acceso DISABLE TRIGGER trg_bitacora_acceso_inmutable"))
            conn.execute(text("UPDATE bitacora_acceso SET entrada = CAST(:e AS jsonb), entry_hash = :h WHERE seq = :s"),
                         {"e": helpers.json.dumps(nueva), "h": chain_hash(fila.prev_hash, nueva), "s": fila.seq})
            with Session(bind=conn) as db:
                resultado = bitacora.verificar(db)
        finally:
            trans.rollback()
    assert resultado["integra"] is False and resultado["primer_error"] == fila.seq


def test_inserciones_concurrentes_no_bifurcan_la_cadena():
    barrera = threading.Barrier(12)

    def agregar(i):
        barrera.wait()
        with get_sessionmaker()() as db:
            bitacora.agregar(db, {"evento_id": "concurrencia", "veredicto": "Falso", "motivo": f"prueba {i}"})
            db.commit()

    with ThreadPoolExecutor(max_workers=12) as pool:
        list(pool.map(agregar, range(12)))
    with get_sessionmaker()() as db:
        assert bitacora.verificar(db)["integra"] is True
        seqs = [r[0] for r in db.execute(text("SELECT seq FROM bitacora_acceso ORDER BY seq"))]
    assert seqs == list(range(1, len(seqs) + 1))
