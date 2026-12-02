"""RF-05, RF-06 (administración de usuarios) y RF-09 (identity hash) + rutas internas."""
import hashlib
import hmac
import os
import uuid

import pytest

from conftest import INTERNAL, PASSWORD, STAFF, bearer, login


def _nuevo(client, admin_h, role="staff"):
    email = f"a-{uuid.uuid4().hex[:10]}@escom.ipn.mx"
    r = client.post("/api/users", headers=admin_h,
                    json={"email": email, "password": PASSWORD, "nombre": "Creado por admin", "role": role})
    assert r.status_code == 201, r.text
    return r.json()


@pytest.mark.parametrize("metodo,ruta", [
    ("get", "/api/users"), ("post", "/api/users"), ("get", f"/api/users/{uuid.uuid4()}"),
    ("patch", f"/api/users/{uuid.uuid4()}"), ("get", "/api/security-log"), ("get", "/api/devices"),
    ("post", "/api/devices/enrollment-codes"), ("post", f"/api/devices/{uuid.uuid4()}/revoke"),
    ("post", "/pki/revoke"),
])
def test_endpoints_admin_rechazan_buyer_staff_y_anonimo(client, sesion, metodo, ruta):
    _, _, body = sesion()
    staff = login(client, *STAFF).json()["access_token"]
    for headers, esperado in ((bearer(body["access_token"]), 403), (bearer(staff), 403), ({}, 401)):
        r = getattr(client, metodo)(ruta, headers=headers, **({"json": {}} if metodo != "get" else {}))
        assert r.status_code == esperado, (ruta, r.status_code, r.text)


def test_crud_usuarios_admin(client, admin_h):
    u = _nuevo(client, admin_h, role="organizer")
    assert u["role"] == "organizer" and u["activo"] is True
    assert client.get(f"/api/users/{u['id']}", headers=admin_h).json()["email"] == u["email"]
    assert any(x["id"] == u["id"] for x in client.get("/api/users", headers=admin_h).json())
    dup = client.post("/api/users", headers=admin_h,
                      json={"email": u["email"], "password": PASSWORD, "nombre": "Dup", "role": "buyer"})
    assert dup.status_code == 409
    malo = client.post("/api/users", headers=admin_h,
                       json={"email": "x@escom.ipn.mx", "password": PASSWORD, "nombre": "Rol", "role": "root"})
    assert malo.status_code == 400
    r = client.patch(f"/api/users/{u['id']}", headers=admin_h, json={"nombre": "Nombre Nuevo", "role": "staff"})
    assert r.status_code == 200 and r.json()["nombre"] == "Nombre Nuevo" and r.json()["role"] == "staff"
    assert client.patch(f"/api/users/{u['id']}", headers=admin_h, json={}).status_code == 400
    assert client.get("/api/users/no-es-uuid", headers=admin_h).status_code == 404
    assert client.get(f"/api/users/{uuid.uuid4()}", headers=admin_h).status_code == 404
    eventos = client.get("/api/security-log", params={"tipo": "role_changed"}, headers=admin_h).json()["eventos"]
    assert any(e["sujeto"] == u["id"] and e["detalle"] == {"de": "organizer", "a": "staff"} for e in eventos)


def test_desactivar_revoca_sesiones_y_bloquea_login(client, admin_h):
    u = _nuevo(client, admin_h, role="buyer")
    s = login(client, u["email"], PASSWORD).json()
    r = client.patch(f"/api/users/{u['id']}", headers=admin_h, json={"activo": False})
    assert r.status_code == 200 and r.json()["activo"] is False
    assert client.post("/api/auth/refresh", json={"refresh_token": s["refresh_token"]}).status_code == 401
    assert login(client, u["email"], PASSWORD).status_code == 403
    assert client.get("/api/auth/me", headers=bearer(s["access_token"])).json()["activo"] is False
    # Reactivar
    assert client.patch(f"/api/users/{u['id']}", headers=admin_h, json={"activo": True}).json()["activo"] is True
    assert login(client, u["email"], PASSWORD).status_code == 200


def test_admin_no_puede_degradarse_ni_desactivarse(client, admin_h):
    yo = client.get("/api/auth/me", headers=admin_h).json()
    assert client.patch(f"/api/users/{yo['id']}", headers=admin_h, json={"role": "buyer"}).status_code == 409
    assert client.patch(f"/api/users/{yo['id']}", headers=admin_h, json={"activo": False}).status_code == 409


def test_admin_degradado_pierde_acceso_aunque_su_jwt_siga_vigente(client, admin_h):
    otro = _nuevo(client, admin_h, role="admin")
    tok = login(client, otro["email"], PASSWORD).json()["access_token"]
    assert client.get("/api/users", headers=bearer(tok)).status_code == 200
    client.patch(f"/api/users/{otro['id']}", headers=admin_h, json={"role": "buyer"})
    # El JWT todavía dice role=admin, pero M1 revisa la BD.
    assert client.get("/api/users", headers=bearer(tok)).status_code == 403


# ------------------------------------------------------------------------------------- internas (RF-09)
def test_identity_hash_hmac_pepper(client, nuevo_usuario):
    import base64

    _, _, u = nuevo_usuario()
    r = client.get(f"/internal/users/{u['id']}/identity-hash", headers=INTERNAL)
    assert r.status_code == 200
    esperado = hmac.new(base64.b64decode(os.environ["PEPPER"]), u["id"].encode(), hashlib.sha256).hexdigest()
    assert r.json() == {"user_id": u["id"], "identity_hash": esperado}
    # UUID en mayúsculas → misma forma canónica → mismo hash
    r2 = client.get(f"/internal/users/{u['id'].upper()}/identity-hash", headers=INTERNAL)
    assert r2.json()["identity_hash"] == esperado
    assert client.get(f"/internal/users/{uuid.uuid4()}/identity-hash", headers=INTERNAL).status_code == 404


def test_rutas_internas_exigen_llave(client, nuevo_usuario):
    _, _, u = nuevo_usuario()
    for headers in ({}, {"X-Internal-Key": "incorrecta"}):
        assert client.get(f"/internal/users/{u['id']}/identity-hash", headers=headers).status_code == 401
        assert client.get(f"/internal/users/{u['id']}", headers=headers).status_code == 401
        assert client.post("/internal/pki/csr", headers=headers, json={"csr_pem": "x", "profile": "service"}
                           ).status_code == 401
    r = client.get(f"/internal/users/{u['id']}", headers=INTERNAL)
    assert r.status_code == 200 and r.json() == {**u, "activo": True}
