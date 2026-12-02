"""RF-26 a RF-28: handshake ECDH, orden cifrada con AES-GCM y total calculado en servidor."""
from datetime import timedelta

from boletos_common.encoding import b64u, b64u_decode

from app import service
from conftest import Usuario


def _claro(lock, cantidad, **extra):
    return {"lock_token": lock, "email": "comprador@boletos.mx", "tipo_boleto": "general", "cantidad": cantidad,
            **extra}


def test_handshake_formato(client, usuario, nueva_sesion):
    sesion = nueva_sesion(usuario)
    assert len(b64u_decode(sesion.hs["server_public_key"])) == 65
    assert b64u_decode(sesion.hs["server_public_key"])[0] == 0x04
    assert len(b64u_decode(sesion.hs["salt"])) == 32
    assert sesion.hs["expires_at"]


def test_camino_feliz_orden_cifrada(client, usuario, catalogo, nueva_sesion):
    lock, asientos = catalogo.crear_lock(usuario.id, [35000, 25000])
    sesion = nueva_sesion(usuario)
    resp = client.post("/api/pagos/ordenes", json=sesion.cifrar(_claro(lock, 2)), headers=usuario.headers)
    assert resp.status_code == 201, resp.text
    orden = resp.json()
    assert orden["estado"] == "PENDIENTE"
    assert orden["total_centavos"] == 60000
    assert orden["moneda"] == "MXN"
    assert [a["id"] for a in orden["asientos"]] == asientos
    assert orden["evento"]["id"] == catalogo.EVENTO["id"]

    # La llave de sesión no queda guardada después de usarse.
    from app.database import SessionLocal
    from app.models import Handshake
    with SessionLocal() as db:
        hs = db.get(Handshake, sesion.hs["handshake_id"])
        assert hs.usado_en is not None and hs.clave_cifrada is None


def test_total_ignora_precio_del_cliente(client, usuario, catalogo, nueva_sesion):
    lock, _ = catalogo.crear_lock(usuario.id, [35000, 35000, 15000])
    sesion = nueva_sesion(usuario)
    claro = _claro(lock, 3, total_centavos=1, precio_centavos=1, precios=[1, 1, 1])
    resp = client.post("/api/pagos/ordenes", json=sesion.cifrar(claro), headers=usuario.headers)
    assert resp.status_code == 201, resp.text
    assert resp.json()["total_centavos"] == 85000


def test_aad_incorrecta_rechazada(client, usuario, otro_usuario, catalogo, nueva_sesion):
    lock, _ = catalogo.crear_lock(usuario.id)
    sesion = nueva_sesion(usuario)
    # El cliente cifra con la AAD de otro usuario: el tag GCM no valida.
    body = sesion.cifrar(_claro(lock, 2), aad_usuario=otro_usuario.id)
    resp = client.post("/api/pagos/ordenes", json=body, headers=usuario.headers)
    assert resp.status_code == 400
    assert "descifrar" in resp.json()["detail"]


def test_ciphertext_alterado_rechazado_y_quema_handshake(client, usuario, catalogo, nueva_sesion):
    lock, _ = catalogo.crear_lock(usuario.id)
    sesion = nueva_sesion(usuario)
    body = sesion.cifrar(_claro(lock, 2))
    ct = bytearray(b64u_decode(body["ciphertext"]))
    ct[5] ^= 0x01
    alterado = {**body, "ciphertext": b64u(bytes(ct))}
    resp = client.post("/api/pagos/ordenes", json=alterado, headers=usuario.headers)
    assert resp.status_code == 400
    # Un intento por handshake: ni siquiera el texto correcto se acepta después.
    resp = client.post("/api/pagos/ordenes", json=body, headers=usuario.headers)
    assert resp.status_code == 409


def test_iv_alterado_rechazado(client, usuario, catalogo, nueva_sesion):
    lock, _ = catalogo.crear_lock(usuario.id)
    sesion = nueva_sesion(usuario)
    body = sesion.cifrar(_claro(lock, 2))
    iv = bytearray(b64u_decode(body["iv"]))
    iv[0] ^= 0xFF
    resp = client.post("/api/pagos/ordenes", json={**body, "iv": b64u(bytes(iv))}, headers=usuario.headers)
    assert resp.status_code == 400


def test_reuso_de_handshake_rechazado(client, usuario, catalogo, nueva_sesion):
    lock, _ = catalogo.crear_lock(usuario.id)
    sesion = nueva_sesion(usuario)
    resp = client.post("/api/pagos/ordenes", json=sesion.cifrar(_claro(lock, 2)), headers=usuario.headers)
    assert resp.status_code == 201
    lock2, _ = catalogo.crear_lock(usuario.id)
    resp = client.post("/api/pagos/ordenes", json=sesion.cifrar(_claro(lock2, 2)), headers=usuario.headers)
    assert resp.status_code == 409
    assert "utilizado" in resp.json()["detail"]


def test_handshake_de_otro_usuario(client, usuario, otro_usuario, catalogo, nueva_sesion):
    lock, _ = catalogo.crear_lock(otro_usuario.id)
    sesion = nueva_sesion(usuario)
    body = sesion.cifrar(_claro(lock, 2), aad_usuario=otro_usuario.id)
    resp = client.post("/api/pagos/ordenes", json=body, headers=otro_usuario.headers)
    assert resp.status_code == 404


def test_handshake_expirado(client, usuario, catalogo, nueva_sesion, monkeypatch):
    lock, _ = catalogo.crear_lock(usuario.id)
    sesion = nueva_sesion(usuario)
    futuro = service.ahora() + timedelta(seconds=301)
    monkeypatch.setattr(service, "ahora", lambda: futuro)
    resp = client.post("/api/pagos/ordenes", json=sesion.cifrar(_claro(lock, 2)), headers=usuario.headers)
    assert resp.status_code == 400
    assert "expiró" in resp.json()["detail"]


def test_lock_de_otro_usuario_rechazado(client, usuario, otro_usuario, catalogo, nueva_sesion):
    lock_ajeno, _ = catalogo.crear_lock(otro_usuario.id)
    sesion = nueva_sesion(usuario)
    resp = client.post("/api/pagos/ordenes", json=sesion.cifrar(_claro(lock_ajeno, 2)), headers=usuario.headers)
    assert resp.status_code == 403
    assert "otro usuario" in resp.json()["detail"]


def test_lock_invalido_o_no_vigente(client, usuario, catalogo, nueva_sesion):
    sesion = nueva_sesion(usuario)
    resp = client.post("/api/pagos/ordenes", json=sesion.cifrar(_claro("lock.falsificado.xx", 2)),
                       headers=usuario.headers)
    assert resp.status_code == 400

    lock, _ = catalogo.crear_lock(usuario.id)
    catalogo.lock_held = False
    sesion = nueva_sesion(usuario)
    resp = client.post("/api/pagos/ordenes", json=sesion.cifrar(_claro(lock, 2)), headers=usuario.headers)
    assert resp.status_code == 409


def test_cantidad_debe_coincidir(client, usuario, catalogo, nueva_sesion):
    lock, _ = catalogo.crear_lock(usuario.id, [100, 200])
    sesion = nueva_sesion(usuario)
    resp = client.post("/api/pagos/ordenes", json=sesion.cifrar(_claro(lock, 1)), headers=usuario.headers)
    assert resp.status_code == 400
    assert "cantidad" in resp.json()["detail"]


def test_misma_orden_si_se_repite_el_lock(client, usuario, catalogo, nueva_sesion):
    lock, _ = catalogo.crear_lock(usuario.id)
    r1 = client.post("/api/pagos/ordenes", json=nueva_sesion(usuario).cifrar(_claro(lock, 2)), headers=usuario.headers)
    r2 = client.post("/api/pagos/ordenes", json=nueva_sesion(usuario).cifrar(_claro(lock, 2)), headers=usuario.headers)
    assert r1.status_code == 201 and r2.status_code == 200
    assert r1.json()["orden_id"] == r2.json()["orden_id"]


def test_llave_publica_invalida(client, usuario):
    # Punto con prefijo 0x04 pero fuera de la curva.
    malo = b64u(b"\x04" + b"\x01" * 64)
    resp = client.post("/api/pagos/handshake", json={"client_public_key": malo}, headers=usuario.headers)
    assert resp.status_code == 400
    # Punto comprimido (33 bytes) no permitido por el contrato.
    resp = client.post("/api/pagos/handshake", json={"client_public_key": b64u(b"\x02" * 33) + "A" * 40},
                       headers=usuario.headers)
    assert resp.status_code == 400


def test_autenticacion_y_rol(client):
    assert client.post("/api/pagos/handshake", json={"client_public_key": "A" * 87}).status_code == 401
    staff = Usuario(role="staff")
    resp = client.post("/api/pagos/handshake", json={"client_public_key": "A" * 87}, headers=staff.headers)
    assert resp.status_code == 403


def test_tope_de_handshakes_activos(client, usuario, nueva_sesion):
    for _ in range(service.config.HANDSHAKES_ACTIVOS_MAX):
        nueva_sesion(usuario)
    from cryptography.hazmat.primitives.asymmetric import ec
    from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat
    pub = ec.generate_private_key(ec.SECP256R1()).public_key().public_bytes(Encoding.X962,
                                                                            PublicFormat.UncompressedPoint)
    resp = client.post("/api/pagos/handshake", json={"client_public_key": b64u(pub)}, headers=usuario.headers)
    assert resp.status_code == 429
