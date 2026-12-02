"""RF-01 a RF-04, RF-07, RF-08, RF-18: registro, login, JWT/JWKS, bloqueo, refresh rotativo y logout."""
import hashlib
import json
from datetime import timedelta

import jwt
import pytest
from sqlalchemy import select, text, update

from boletos_common.encoding import b64u, b64u_decode
from conftest import PASSWORD, bearer, login


# ------------------------------------------------------------------------------------------- registro (RF-01)
@pytest.mark.parametrize("payload,fragmento", [
    ({"email": "no-es-correo", "password": PASSWORD, "nombre": "Ana"}, "Correo"),
    ({"email": "ana@escom.ipn.mx", "password": "Corta-1", "nombre": "Ana"}, "12 caracteres"),
    ({"email": "ana@escom.ipn.mx", "password": "SoloLetrasSinDigitos", "nombre": "Ana"}, "dígito"),
    ({"email": "ana@escom.ipn.mx", "password": "123456789012345", "nombre": "Ana"}, "letra"),
    ({"email": "ana@escom.ipn.mx", "password": PASSWORD, "nombre": "A"}, "entre 2 y 100"),
    ({"email": "ana@escom.ipn.mx", "password": PASSWORD, "nombre": "x" * 101}, "entre 2 y 100"),
])
def test_registro_valida_datos(client, payload, fragmento):
    r = client.post("/api/auth/register", json=payload)
    assert r.status_code == 400
    assert fragmento in r.json()["detail"]


def test_registro_exitoso_es_buyer_y_no_permite_elegir_rol(client):
    r = client.post("/api/auth/register", json={"email": "Nuevo.Comprador@Escom.IPN.mx", "password": PASSWORD,
                                                 "nombre": "  Nuevo   Comprador ", "role": "admin"})
    assert r.status_code == 201
    body = r.json()
    assert body["role"] == "buyer"  # el campo `role` enviado se ignora
    assert body["email"] == "nuevo.comprador@escom.ipn.mx"
    assert body["nombre"] == "Nuevo Comprador"
    assert set(body) == {"id", "email", "nombre", "role"}


def test_registro_duplicado_409_sin_importar_mayusculas(client, nuevo_usuario):
    email, _, _ = nuevo_usuario()
    r = client.post("/api/auth/register", json={"email": email.upper(), "password": PASSWORD, "nombre": "Otra"})
    assert r.status_code == 409


def test_password_se_guarda_con_argon2id(client, engine, nuevo_usuario):
    email, _, _ = nuevo_usuario()
    with engine.connect() as c:
        h = c.execute(text("SELECT password_hash FROM usuario WHERE email=:e"), {"e": email}).scalar()
    assert h.startswith("$argon2id$v=19$m=65536,t=3,p=4$")  # RF-07: parámetros del contrato
    assert PASSWORD not in h


# ------------------------------------------------------------------------------------- login + JWT (RF-02, RF-08)
def test_login_emite_jwt_es256_verificable_con_jwks(client, sesion):
    email, _, body = sesion()
    assert body["token_type"] == "Bearer" and body["expires_in"] == 900
    assert body["user"]["email"] == email and body["user"]["role"] == "buyer"
    assert len(b64u_decode(body["refresh_token"])) == 32

    token = body["access_token"]
    header = jwt.get_unverified_header(token)
    assert header["alg"] == "ES256" and header["typ"] == "JWT"

    jwks = client.get("/.well-known/jwks.json").json()
    jwk = next(k for k in jwks["keys"] if k["kid"] == header["kid"])
    assert {jwk["kty"], jwk["crv"], jwk["alg"], jwk["use"]} == {"EC", "P-256", "ES256", "sig"}
    # kid = huella RFC 7638 recalculada de forma independiente
    canon = json.dumps({"crv": jwk["crv"], "kty": jwk["kty"], "x": jwk["x"], "y": jwk["y"]},
                       separators=(",", ":"), sort_keys=True).encode()
    assert jwk["kid"] == b64u(hashlib.sha256(canon).digest())

    claims = jwt.decode(token, jwt.PyJWK(jwk).key, algorithms=["ES256"], audience="boletos", issuer="boletos-identity")
    assert claims["sub"] == body["user"]["id"]
    assert claims["email"] == email and claims["role"] == "buyer" and claims["nombre"]
    assert claims["exp"] - claims["iat"] == 900 and claims["jti"]


def test_me_con_token_valido_y_rechazo_de_token_alterado(client, sesion):
    _, _, body = sesion()
    r = client.get("/api/auth/me", headers=bearer(body["access_token"]))
    assert r.status_code == 200
    assert r.json()["activo"] is True and set(r.json()) == {"id", "email", "nombre", "role", "activo"}

    # Cambiar el payload (p. ej. role=admin) invalida la firma.
    h, p, s = body["access_token"].split(".")
    claims = json.loads(b64u_decode(p))
    claims["role"] = "admin"
    falso = ".".join([h, b64u(json.dumps(claims).encode()), s])
    assert client.get("/api/auth/me", headers=bearer(falso)).status_code == 401
    assert client.get("/api/auth/me").status_code == 401


def test_rechaza_alg_none_y_hs256(client, sesion):
    _, _, body = sesion()
    claims = jwt.decode(body["access_token"], options={"verify_signature": False})
    kid = jwt.get_unverified_header(body["access_token"])["kid"]
    none_tok = jwt.encode(claims, None, algorithm="none", headers={"kid": kid})
    hs_tok = jwt.encode(claims, "secreto-hmac-de-32-bytes-o-mas-123", algorithm="HS256", headers={"kid": kid})
    for t in (none_tok, hs_tok):
        assert client.get("/api/auth/me", headers=bearer(t)).status_code == 401


def test_login_credenciales_invalidas(client, nuevo_usuario):
    email, _, _ = nuevo_usuario()
    r1 = login(client, email, "Incorrecta-12345")
    r2 = login(client, "nadie@escom.ipn.mx", "Incorrecta-12345")
    assert r1.status_code == r2.status_code == 401
    assert r1.json()["detail"] == r2.json()["detail"]  # mismo mensaje: no se enumeran cuentas


# --------------------------------------------------------------------------------------------- bloqueo (RF-18)
def test_bloqueo_tras_5_fallos_423_y_expira(client, engine, nuevo_usuario):
    email, password, _ = nuevo_usuario()
    codigos = [login(client, email, "Incorrecta-12345").status_code for _ in range(5)]
    assert codigos == [401, 401, 401, 401, 423]
    # Bloqueada: ni la contraseña correcta entra durante 15 min.
    r = login(client, email, password)
    assert r.status_code == 423 and int(r.headers["Retry-After"]) > 800
    with engine.connect() as c:
        hasta, fallos = c.execute(text("SELECT bloqueado_hasta, intentos_fallidos FROM usuario WHERE email=:e"),
                                  {"e": email}).one()
        creado = c.execute(text("SELECT now()")).scalar()
    assert timedelta(minutes=14) < hasta - creado <= timedelta(minutes=15)
    # Simulamos que pasaron los 15 min: vuelve a entrar y el contador se reinicia.
    with engine.begin() as c:
        c.execute(text("UPDATE usuario SET bloqueado_hasta = now() - interval '1 second' WHERE email=:e"),
                  {"e": email})
    assert login(client, email, password).status_code == 200


def test_login_exitoso_reinicia_contador(client, nuevo_usuario):
    email, password, _ = nuevo_usuario()
    for _ in range(4):
        assert login(client, email, "Incorrecta-12345").status_code == 401
    assert login(client, email, password).status_code == 200
    for _ in range(4):
        assert login(client, email, "Incorrecta-12345").status_code == 401  # sigue sin bloquearse


# ------------------------------------------------------------------------------------- refresh rotativo (RF-03)
def test_refresh_rota_y_el_token_viejo_queda_usado(client, engine, sesion):
    _, _, body = sesion()
    r = client.post("/api/auth/refresh", json={"refresh_token": body["refresh_token"]})
    assert r.status_code == 200
    nuevo = r.json()
    assert nuevo["refresh_token"] != body["refresh_token"]
    assert set(nuevo) == {"access_token", "token_type", "expires_in", "refresh_token", "user"}
    assert client.get("/api/auth/me", headers=bearer(nuevo["access_token"])).status_code == 200
    # En BD solo hay hashes SHA-256, ambos en la misma familia; el viejo marcado como usado.
    h_viejo = hashlib.sha256(body["refresh_token"].encode()).hexdigest()
    h_nuevo = hashlib.sha256(nuevo["refresh_token"].encode()).hexdigest()
    with engine.connect() as c:
        filas = {f.token_hash: f for f in c.execute(
            text("SELECT token_hash, familia_id, usado_en FROM refresh_token WHERE token_hash IN (:a,:b)"),
            {"a": h_viejo, "b": h_nuevo})}
        crudos = c.execute(text("SELECT count(*) FROM refresh_token WHERE token_hash=:t"),
                           {"t": body["refresh_token"]}).scalar()
    assert filas[h_viejo].familia_id == filas[h_nuevo].familia_id
    assert filas[h_viejo].usado_en is not None and filas[h_nuevo].usado_en is None
    assert crudos == 0


def test_reuso_de_refresh_revoca_toda_la_familia(client, admin_h, sesion):
    _, _, body = sesion()
    r1 = client.post("/api/auth/refresh", json={"refresh_token": body["refresh_token"]})
    assert r1.status_code == 200
    hijo = r1.json()["refresh_token"]
    # Un atacante reutiliza el token original (ya usado) → 401 y se revoca la familia completa...
    r2 = client.post("/api/auth/refresh", json={"refresh_token": body["refresh_token"]})
    assert r2.status_code == 401 and "reúso" in r2.json()["detail"]
    # ...incluido el hijo legítimo que nunca se había usado.
    assert client.post("/api/auth/refresh", json={"refresh_token": hijo}).status_code == 401
    eventos = client.get("/api/security-log", params={"tipo": "refresh_reuse"}, headers=admin_h).json()["eventos"]
    assert eventos and eventos[0]["actor"] == body["user"]["id"]


def test_refresh_invalido_o_expirado(client, engine, sesion):
    assert client.post("/api/auth/refresh", json={"refresh_token": b64u(b"x" * 32)}).status_code == 401
    _, _, body = sesion()
    with engine.begin() as c:
        c.execute(text("UPDATE refresh_token SET expira_en = now() - interval '1 second' WHERE token_hash=:h"),
                  {"h": hashlib.sha256(body["refresh_token"].encode()).hexdigest()})
    r = client.post("/api/auth/refresh", json={"refresh_token": body["refresh_token"]})
    assert r.status_code == 401 and "expirado" in r.json()["detail"]


def test_refresh_vigencia_7_dias(client, engine, sesion):
    _, _, body = sesion()
    with engine.connect() as c:
        creado, expira = c.execute(text("SELECT creado_en, expira_en FROM refresh_token WHERE token_hash=:h"),
                                   {"h": hashlib.sha256(body["refresh_token"].encode()).hexdigest()}).one()
    assert abs((expira - creado) - timedelta(days=7)) < timedelta(seconds=1)


# ------------------------------------------------------------------------------------------------ logout (RF-04)
def test_logout_revoca_la_familia(client, sesion):
    _, _, body = sesion()
    r = client.post("/api/auth/logout", json={"refresh_token": body["refresh_token"]})
    assert r.status_code == 200
    assert client.post("/api/auth/refresh", json={"refresh_token": body["refresh_token"]}).status_code == 401
    # Idempotente y sin oráculo: un token desconocido responde igual.
    assert client.post("/api/auth/logout", json={"refresh_token": "desconocido"}).status_code == 200


def test_logout_all_revoca_todas_las_sesiones(client, sesion):
    email, password, s1 = sesion()
    s2 = login(client, email, password).json()
    r = client.post("/api/auth/logout-all", headers=bearer(s2["access_token"]))
    assert r.status_code == 200 and r.json()["sesiones_revocadas"] == 2
    for s in (s1, s2):
        assert client.post("/api/auth/refresh", json={"refresh_token": s["refresh_token"]}).status_code == 401
    assert client.post("/api/auth/logout-all").status_code == 401


# ------------------------------------------------------------------------------------------ PBKDF2 (RF-07)
def test_pbkdf2_heredado_verifica_y_migra_a_argon2id(client, engine, nuevo_usuario):
    from app.passwords import hash_password_pbkdf2, verificar_password

    email, password, _ = nuevo_usuario()
    legado = hash_password_pbkdf2(password)
    assert legado.startswith("pbkdf2_sha256$600000$")
    assert verificar_password(password, legado) == (True, True)
    assert verificar_password("otra-Contrasena-1", legado)[0] is False
    with engine.begin() as c:
        c.execute(text("UPDATE usuario SET password_hash=:h WHERE email=:e"), {"h": legado, "e": email})
    assert login(client, email, password).status_code == 200
    with engine.connect() as c:
        h = c.execute(text("SELECT password_hash FROM usuario WHERE email=:e"), {"e": email}).scalar()
    assert h.startswith("$argon2id$")  # migrado al iniciar sesión


def test_pbkdf2_compatible_con_formato_django():
    """Vector generado con el formato de Django (`pbkdf2_sha256$iter$sal$b64`)."""
    import base64

    from app.passwords import verificar_password

    dk = hashlib.pbkdf2_hmac("sha256", b"Clave-de-prueba-1", b"salDjango", 1000)
    almacenado = f"pbkdf2_sha256$1000$salDjango${base64.b64encode(dk).decode()}"
    assert verificar_password("Clave-de-prueba-1", almacenado) == (True, True)
    assert verificar_password("Clave-de-prueba-2", almacenado) == (False, True)


def test_usuario_inactivo_no_inicia_sesion(client, engine, nuevo_usuario):
    from app.models import Usuario

    email, password, _ = nuevo_usuario()
    with engine.begin() as c:
        c.execute(update(Usuario).where(Usuario.email == email).values(activo=False))
    assert login(client, email, password).status_code == 403
    assert login(client, email, "Incorrecta-12345").status_code == 401  # sin contraseña no se revela "inactivo"
    with engine.connect() as c:
        assert c.execute(select(Usuario.activo).where(Usuario.email == email)).scalar() is False
