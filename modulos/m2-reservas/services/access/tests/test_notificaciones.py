"""RF-38: aviso USADO a M4 y M5 con reintentos y bandeja de salida."""
import helpers
from app import notificaciones
from app.db import get_sessionmaker
from app.models import Ingreso


def test_reintenta_hasta_lograrlo(validar, pki, falsos, evento_id, monkeypatch):
    monkeypatch.setattr(notificaciones, "ESPERAS", (0, 0, 0))
    falsos.fallas_aviso = 2
    b = helpers.emitir(pki, evento_id)
    assert validar(b.qr(), evento_id).json()["veredicto"] == "Válido"
    assert sorted(d for d, _ in falsos.avisos) == ["M4", "M5"]
    with get_sessionmaker()() as db:
        ingreso = db.get(Ingreso, b.ticket_id)
        assert ingreso.notificado_emision and ingreso.notificado_wallet


def test_aviso_pendiente_lo_completa_el_barrido(validar, pki, falsos, evento_id, monkeypatch):
    monkeypatch.setattr(notificaciones, "ESPERAS", (0, 0, 0))
    falsos.fallas_aviso = 10_000  # M4 y M5 caídos durante el escaneo
    b = helpers.emitir(pki, evento_id)
    assert validar(b.qr(), evento_id).json()["veredicto"] == "Válido"  # la puerta no espera a M4/M5
    with get_sessionmaker()() as db:
        ingreso = db.get(Ingreso, b.ticket_id)
        assert not ingreso.notificado_emision and ingreso.intentos_notificacion == 1

    falsos.fallas_aviso = 0  # se recuperan
    assert notificaciones.reintentar_pendientes(antiguedad=0) >= 1
    with get_sessionmaker()() as db:
        ingreso = db.get(Ingreso, b.ticket_id)
        assert ingreso.notificado_emision and ingreso.notificado_wallet
    assert ("M4", b.ticket_id) in falsos.avisos and ("M5", b.ticket_id) in falsos.avisos
