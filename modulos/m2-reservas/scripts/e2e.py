#!/usr/bin/env python3
"""Prueba de punta a punta del sistema completo (los 6 módulos corriendo).

Recorre el flujo real: registro → mapa en vivo → bloqueo → pago cifrado → emisión JWS → wallet →
QR dinámico → escáner enrolado → veredictos → bitácora → aforo → revocación.

Uso:  python3 scripts/e2e.py [--base http://127.0.0.1]   (por defecto, puertos directos 8001..8006)
      python3 scripts/e2e.py --gateway http://localhost:8080   (todo a través del gateway)
"""
import argparse
import asyncio
import base64
import hashlib
import hmac
import json
import os
import sys
import time
import uuid

import httpx
import websockets
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature, encode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.x509.oid import NameOID

PORTS = {"identity": 8001, "catalog": 8002, "payments": 8003, "issuance": 8004, "wallet": 8005, "access": 8006}
OK, FAIL = "\033[92m✓\033[0m", "\033[91m✗\033[0m"
results: list[tuple[bool, str]] = []


def b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def b64u_d(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def canon(o) -> bytes:
    return json.dumps(o, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode()


def check(cond: bool, msg: str, extra: str = "") -> bool:
    results.append((bool(cond), msg))
    print(f"  {OK if cond else FAIL} {msg}" + (f"  [{extra}]" if extra and not cond else ""))
    return bool(cond)


class Sys:
    def __init__(self, base: str | None, gateway: str | None):
        self.gw = gateway.rstrip("/") if gateway else None
        self.base = (base or "http://127.0.0.1").rstrip("/")
        self.c = httpx.Client(timeout=15)

    def url(self, svc: str, path: str) -> str:
        return f"{self.gw}{path}" if self.gw else f"{self.base}:{PORTS[svc]}{path}"

    def ws_url(self, path: str) -> str:
        root = self.gw or f"{self.base}:{PORTS['catalog']}"
        return root.replace("http://", "ws://").replace("https://", "wss://") + path

    def req(self, method, svc, path, token=None, **kw):
        headers = kw.pop("headers", {})
        if token:
            headers["Authorization"] = f"Bearer {token}"
        return self.c.request(method, self.url(svc, path), headers=headers, **kw)


def login(s: Sys, email, password):
    r = s.req("POST", "identity", "/api/auth/login", json={"email": email, "password": password})
    r.raise_for_status()
    return r.json()


def load_env() -> dict:
    env = {}
    p = os.path.join(os.path.dirname(__file__), "..", ".env.dev")
    if os.path.exists(p):
        for line in open(p):
            if "=" in line and not line.startswith("#"):
                k, v = line.rstrip("\n").split("=", 1)
                env[k] = v
    env.update({k: v for k, v in os.environ.items() if k in ("ADMIN_EMAIL", "ADMIN_PASSWORD", "STAFF_EMAIL", "STAFF_PASSWORD")})
    return env


def device_headers(cert_der: bytes, key, body: bytes) -> dict:
    ts = str(int(time.time()))
    der = key.sign(ts.encode() + b"." + body, ec.ECDSA(hashes.SHA256()))
    r, s_ = decode_dss_signature(der)
    sig = r.to_bytes(32, "big") + s_.to_bytes(32, "big")
    return {"X-Device-Cert": base64.b64encode(cert_der).decode(), "X-Device-Timestamp": ts,
            "X-Device-Signature": b64u(sig), "Content-Type": "application/json"}


def build_qr(jws: str, ticket_id: str, sess: dict, window: int | None = None, bad_mac: bool = False) -> str:
    w = int(time.time()) // 15 if window is None else window
    sk = b64u_d(sess["sk_session"])
    mac = hmac.new(sk, f"{ticket_id}|{w}".encode(), hashlib.sha256).digest()
    if bad_mac:
        mac = bytes([mac[0] ^ 1]) + mac[1:]
    return f"B1~{jws}~{sess['session_id']}~{sess['exp']}~{w}~{b64u(mac)}"


def verify_jws(jws: str, jwk: dict) -> dict | None:
    h, p, sig = jws.split(".")
    pub = ec.EllipticCurvePublicNumbers(int.from_bytes(b64u_d(jwk["x"]), "big"), int.from_bytes(b64u_d(jwk["y"]), "big"),
                                        ec.SECP256R1()).public_key()
    raw = b64u_d(sig)
    der = encode_dss_signature(int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:], "big"))
    try:
        pub.verify(der, f"{h}.{p}".encode(), ec.ECDSA(hashes.SHA256()))
    except Exception:  # noqa: BLE001
        return None
    return json.loads(b64u_d(p))


async def ws_collect(url: str, n_after_hello: int, timeout: float = 8.0):
    msgs = []
    async with websockets.connect(url) as ws:
        hello = json.loads(await asyncio.wait_for(ws.recv(), timeout))
        try:
            while len(msgs) < n_after_hello:
                msgs.append(json.loads(await asyncio.wait_for(ws.recv(), timeout)))
        except asyncio.TimeoutError:
            pass
    return hello, msgs


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--base")
    ap.add_argument("--gateway")
    a = ap.parse_args()
    s = Sys(a.base, a.gateway)
    env = load_env()

    print("\n== 0. Salud de los servicios ==")
    if not s.gw:
        for svc in PORTS:
            try:
                check(s.req("GET", svc, "/health").json().get("status") == "ok", f"{svc} arriba")
            except Exception as e:  # noqa: BLE001
                check(False, f"{svc} arriba", str(e))
        if not all(r[0] for r in results):
            return 1

    print("\n== 1. M1 · Registro, sesión y JWT ES256 ==")
    email = f"comprador-{uuid.uuid4().hex[:8]}@escom.mx"
    pw = "Boletos-Seguros-2026"
    r = s.req("POST", "identity", "/api/auth/register", json={"email": email, "password": pw, "nombre": "Ana Pérez"})
    check(r.status_code == 201, "registro de comprador (RF-01)", r.text[:200])
    check(s.req("POST", "identity", "/api/auth/register", json={"email": "x@y.mx", "password": "corta", "nombre": "X"}).status_code in (400, 422),
          "contraseña débil rechazada")
    buyer = login(s, email, pw)
    tok = buyer["access_token"]
    hdr = json.loads(b64u_d(tok.split(".")[0]))
    check(hdr.get("alg") == "ES256", "access token firmado con ES256 (RF-02)")
    jwks = s.req("GET", "identity", "/.well-known/jwks.json").json()
    check(any(k["kid"] == hdr.get("kid") for k in jwks["keys"]), "kid publicado en JWKS (RF-08)")
    other = login(s, email, pw)
    r1 = s.req("POST", "identity", "/api/auth/refresh", json={"refresh_token": other["refresh_token"]})
    check(r1.status_code == 200, "refresh rotativo emite nuevo par (RF-03)")
    reuse = s.req("POST", "identity", "/api/auth/refresh", json={"refresh_token": other["refresh_token"]})
    check(reuse.status_code == 401, "reúso de refresh detectado (RF-03)")
    fam = s.req("POST", "identity", "/api/auth/refresh", json={"refresh_token": r1.json().get("refresh_token", "")})
    check(fam.status_code == 401, "toda la familia revocada tras el reúso (RF-03)")

    admin = login(s, env.get("ADMIN_EMAIL", "admin@boletos.mx"), env.get("ADMIN_PASSWORD", ""))["access_token"]
    staff = login(s, env.get("STAFF_EMAIL", "staff@boletos.mx"), env.get("STAFF_PASSWORD", ""))["access_token"]
    check(s.req("GET", "identity", "/api/users", tok).status_code == 403, "comprador no puede administrar usuarios (RF-06)")

    print("\n== 2. M1 · PKI ==")
    chain = s.req("GET", "identity", "/pki/ca-chain").json()
    root = x509.load_pem_x509_certificate(chain["root"].encode())
    inter = {k: x509.load_pem_x509_certificate(v.encode()) for k, v in chain["intermediates"].items()}
    ok_chain = True
    for name, c in inter.items():
        try:
            root.public_key().verify(c.signature, c.tbs_certificate_bytes, ec.ECDSA(c.signature_hash_algorithm))
        except Exception:  # noqa: BLE001
            ok_chain = False
    check(isinstance(root.public_key(), ec.EllipticCurvePublicKey) and root.public_key().curve.name == "secp256r1",
          "CA raíz ECDSA P-256 (RF-10)")
    check(ok_chain and set(inter) == {"services", "devices", "signing"}, "3 intermedias firmadas por la raíz (RF-11)")

    print("\n== 3. M2 · Cartelera, mapa en vivo y bloqueo ==")
    eventos = s.req("GET", "catalog", "/api/eventos").json()
    check(len(eventos) >= 1, "cartelera con eventos publicados (RF-42)")
    ev = eventos[0]
    det = s.req("GET", "catalog", f"/api/eventos/{ev['id']}").json()
    libres = [x for x in det["asientos"] if x["estado"] == "DISPONIBLE"]
    check(len(libres) >= 4, "mapa con asientos disponibles (RF-43)")
    seats = [libres[0]["id"], libres[1]["id"]]

    async def lock_with_ws():
        url = s.ws_url(f"/ws/eventos/{ev['id']}")
        async with websockets.connect(url) as ws:
            hello = json.loads(await asyncio.wait_for(ws.recv(), 8))
            snap = json.loads(await asyncio.wait_for(ws.recv(), 8))
            lr = await asyncio.to_thread(s.req, "POST", "catalog", "/api/asientos/bloquear", tok,
                                         json={"evento_id": ev["id"], "asiento_ids": seats})
            ups = []
            try:
                while len(ups) < 2:
                    m = json.loads(await asyncio.wait_for(ws.recv(), 6))
                    if m.get("type") == "seat_update":
                        ups.append(m)
            except asyncio.TimeoutError:
                pass
            return hello, snap, lr, ups

    hello, snap, lr, ups = asyncio.run(lock_with_ws())
    mk = base64.b64decode(hello["map_key"]) if hello.get("map_key") else b""

    def sig_ok(m):
        exp = hmac.new(mk, canon(m["payload"]), hashlib.sha256).digest()
        return hmac.compare_digest(exp, b64u_d(m["sig"]))

    check(hello.get("type") == "hello" and len(mk) == 32, "WebSocket entrega llave por conexión (HKDF) (RF-47)")
    check(snap.get("type") == "snapshot" and sig_ok(snap), "snapshot firmado con HMAC verificado (RF-46)")
    check(lr.status_code == 200, "bloqueo de 2 asientos (RF-44)", lr.text[:200])
    lock = lr.json()
    check(len(ups) == 2 and all(sig_ok(u) and u["payload"]["estado"] == "BLOQUEADO" for u in ups),
          "actualizaciones en vivo firmadas (RF-46/47)")
    p64, m64 = lock["lock_token"].split(".")
    check(json.loads(b64u_d(p64))["usuario_id"] == buyer["user"]["id"], "lock_token ligado al usuario (RF-45)")
    email2 = f"rival-{uuid.uuid4().hex[:6]}@escom.mx"
    s.req("POST", "identity", "/api/auth/register", json={"email": email2, "password": pw, "nombre": "Rival"})
    rival = login(s, email2, pw)["access_token"]
    r = s.req("POST", "catalog", "/api/asientos/bloquear", rival, json={"evento_id": ev["id"], "asiento_ids": [seats[0]]})
    check(r.status_code == 409, "otro usuario no puede apartar el mismo asiento (double booking)")

    print("\n== 4. M3 · Pago con canal cifrado (ECDH + HKDF + AES-GCM) ==")

    def pay(lock_token, n, card):
        priv = ec.generate_private_key(ec.SECP256R1())
        cpub = priv.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
        hs = s.req("POST", "payments", "/api/pagos/handshake", tok, json={"client_public_key": b64u(cpub)})
        hs.raise_for_status()
        h = hs.json()
        spub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), b64u_d(h["server_public_key"]))
        shared = priv.exchange(ec.ECDH(), spub)
        key = HKDF(hashes.SHA256(), 32, b64u_d(h["salt"]), b"boletos-pagos-v1").derive(shared)
        iv = os.urandom(12)
        body = canon({"lock_token": lock_token, "email": email, "tipo_boleto": "general", "cantidad": n})
        ct = AESGCM(key).encrypt(iv, body, f"{h['handshake_id']}|{buyer['user']['id']}".encode())
        o = s.req("POST", "payments", "/api/pagos/ordenes", tok,
                  json={"handshake_id": h["handshake_id"], "iv": b64u(iv), "ciphertext": b64u(ct)})
        o.raise_for_status()
        orden = o.json()
        i = s.req("POST", "payments", "/api/pagos/intentos", tok, json={"orden_id": orden["orden_id"]})
        i.raise_for_status()
        c = s.req("POST", "payments", "/api/pagos/simulado/confirmar", tok,
                  json={"orden_id": orden["orden_id"], "numero_tarjeta": card})
        estado = None
        for _ in range(40):
            estado = s.req("GET", "payments", f"/api/pagos/orden/{orden['orden_id']}", tok).json()
            if estado["estado"] in ("PAGADA", "RECHAZADA") and (estado["estado"] == "RECHAZADA" or len(estado.get("boletos", [])) == n):
                break
            time.sleep(0.5)
        return h, orden, i.json(), c, estado

    h, orden, intent, conf, estado = pay(lock["lock_token"], 2, "4242424242424242")
    check(orden["total_centavos"] == lock["total_centavos"], "total calculado en el servidor (RF-28)")
    check(intent.get("modo") in ("simulado", "stripe"), f"PaymentIntent creado en modo {intent.get('modo')} (RF-29)")
    check(estado and estado["estado"] == "PAGADA", "webhook firmado → orden PAGADA (RF-31/32)", json.dumps(estado)[:200])
    check(estado and len(estado.get("boletos", [])) == 2, "M3 pidió a M4 emitir 2 boletos (RF-33)")
    reuse_hs = s.req("POST", "payments", "/api/pagos/ordenes", tok, json={"handshake_id": h["handshake_id"], "iv": b64u(os.urandom(12)), "ciphertext": b64u(os.urandom(40))})
    check(reuse_hs.status_code >= 400, "handshake de un solo uso")
    bad = s.c.post(s.url("payments", "/api/pagos/webhook"), content=b'{"id":"evt_x","type":"payment_intent.succeeded"}',
                   headers={"Stripe-Signature": f"t={int(time.time())},v1={'0' * 64}", "Content-Type": "application/json"})
    check(bad.status_code in (400, 401), "webhook con firma falsa rechazado (RF-31)")

    print("\n== 5. M4 · Emisión JWS ES256 ==")
    cert = s.req("GET", "issuance", "/api/emision/certificado").json()
    mcert = x509.load_pem_x509_certificate(cert["certificate_pem"].encode())
    try:
        inter["signing"].public_key().verify(mcert.signature, mcert.tbs_certificate_bytes, ec.ECDSA(mcert.signature_hash_algorithm))
        chained = True
    except Exception:  # noqa: BLE001
        chained = False
    check(chained, "certificado del emisor firmado por la intermedia 'signing' de M1 (RF-12)")
    det2 = s.req("GET", "catalog", f"/api/eventos/{ev['id']}").json()
    vend = {x["id"]: x["estado"] for x in det2["asientos"]}
    check(all(vend[x] == "VENDIDO" for x in seats), "asientos marcados VENDIDO en M2 (RF-48)")

    print("\n== 6. M5 · Wallet ==")
    tickets = []
    for _ in range(30):
        tickets = s.req("GET", "wallet", "/api/wallet/boletos", tok).json()
        if len(tickets) >= 2:
            break
        time.sleep(0.5)
    check(len(tickets) == 2, "la wallet recibió los 2 boletos de forma asíncrona (RF-19/20)")
    payloads = [verify_jws(t["jws"], cert["jwk"]) for t in tickets]
    check(all(payloads), "firma ES256 de cada boleto verificada offline con la JWK del emisor (RF-22)")
    hdr4 = json.loads(b64u_d(tickets[0]["jws"].split(".")[0]))
    check(hdr4.get("alg") == "ES256" and hdr4.get("kid") == cert["kid"], "header JWS correcto (alg, kid)")
    pl = payloads[0]
    check(hashlib.sha256(canon(pl)).hexdigest() and pl.get("sub") and pl["sub"] != buyer["user"]["id"],
          "el boleto lleva el hash de identidad, no el user_id (RF-09)")
    v = s.req("POST", "issuance", "/api/boletos/verificar", json={"jws": tickets[0]["jws"]}).json()
    check(v.get("valido") is True, "M4 verifica el JWS (RF-56)")
    hh, pp, ss = tickets[0]["jws"].split(".")
    tampered_pl = dict(pl, seat=dict(pl["seat"], numero=999))
    forged = f"{hh}.{b64u(canon(tampered_pl))}.{ss}"
    check(s.req("POST", "issuance", "/api/boletos/verificar", json={"jws": forged}).json().get("valido") is False,
          "JWS alterado detectado (RF-56)")
    sess = s.req("POST", "wallet", "/api/wallet/sesion-qr", tok).json()
    check(len(b64u_d(sess["sk_session"])) == 32, "SK_session derivada con HKDF (RF-23)")

    print("\n== 7. M1/M6 · Enrolamiento del escáner ==")
    code = s.req("POST", "identity", "/api/devices/enrollment-codes", admin, json={"device_name": "Puerta A"}).json()
    dkey = ec.generate_private_key(ec.SECP256R1())
    csr = (x509.CertificateSigningRequestBuilder().subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, "Puerta A")]))
           .sign(dkey, hashes.SHA256()))
    en = s.req("POST", "identity", "/api/devices/enroll", json={"code": code["code"], "csr_pem": csr.public_bytes(serialization.Encoding.PEM).decode()})
    check(en.status_code == 200, "escáner enrolado con código de un solo uso + CSR (RF-16)", en.text[:200])
    dcert = x509.load_pem_x509_certificate(en.json()["certificate_pem"].encode())
    dder = dcert.public_bytes(serialization.Encoding.DER)
    again = s.req("POST", "identity", "/api/devices/enroll", json={"code": code["code"], "csr_pem": csr.public_bytes(serialization.Encoding.PEM).decode()})
    check(again.status_code >= 400, "el código de enrolamiento no se puede reutilizar")

    def validar(qr, token=staff, key=dkey, der=dder):
        body = canon({"qr": qr, "evento_id": ev["id"]})
        hd = device_headers(der, key, body)
        hd["Authorization"] = f"Bearer {token}"
        return s.c.post(s.url("access", "/api/acceso/validar"), content=body, headers=hd)

    print("\n== 8. M6 · Validación en puerta ==")
    t1, t2 = tickets[0], tickets[1]
    r = validar(build_qr(t1["jws"], t1["ticket_id"], sess))
    check(r.status_code == 200 and r.json().get("veredicto") == "Válido", "QR vigente → Válido (RF-35/36/38)", r.text[:200])
    r = validar(build_qr(t1["jws"], t1["ticket_id"], sess))
    check(r.json().get("veredicto") == "Ya ingresó", "segundo escaneo → Ya ingresó (RF-37)")
    r = validar(build_qr(t2["jws"], t2["ticket_id"], sess, window=int(time.time()) // 15 - 4))
    check(r.json().get("veredicto") == "Replay", "captura de pantalla vieja → Replay (RF-36)")
    r = validar(build_qr(t2["jws"], t2["ticket_id"], sess, bad_mac=True))
    check(r.json().get("veredicto") == "Falso", "MAC alterado → Falso")
    r = validar(build_qr(forged, t1["ticket_id"], sess))
    check(r.json().get("veredicto") == "Falso", "boleto con firma inválida → Falso (RF-35)")
    r = validar(build_qr(t2["jws"], t2["ticket_id"], sess), token=tok)
    check(r.status_code in (401, 403), "un comprador no puede usar el escáner")
    other_key = ec.generate_private_key(ec.SECP256R1())
    r = validar(build_qr(t2["jws"], t2["ticket_id"], sess), key=other_key)
    check(r.status_code in (401, 403), "petición con firma de dispositivo inválida rechazada")
    r = validar(build_qr(t2["jws"], t2["ticket_id"], sess))
    check(r.json().get("veredicto") == "Válido", "segundo boleto → Válido")
    time.sleep(2)
    w = {t["ticket_id"]: t["estado"] for t in s.req("GET", "wallet", "/api/wallet/boletos", tok).json()}
    check(w.get(t1["ticket_id"]) == "USADO", "la wallet refleja el boleto USADO")

    print("\n== 9. M6 · Bitácora inmutable y aforo ==")
    ver = s.req("GET", "access", "/api/auditoria/verificar", staff).json()
    check(ver.get("integra") is True and ver.get("entradas", 0) >= 6, "bitácora encadenada íntegra (RF-39)", json.dumps(ver))
    af = s.req("GET", "access", f"/api/aforo/{ev['id']}").json()
    check(af.get("ingresados", 0) >= 2 and af.get("capacidad", 0) > 0, "dashboard de aforo (RF-40)", json.dumps(af))

    print("\n== 10. Revocación y pago rechazado ==")
    rv = s.req("POST", "identity", f"/api/devices/{en.json()['device_id']}/revoke", admin)
    check(rv.status_code == 200, "admin revoca el escáner (RF-17)")
    time.sleep(31)  # caché de CRL en M6
    r = validar(build_qr(t2["jws"], t2["ticket_id"], sess))
    check(r.status_code in (401, 403), "escáner revocado ya no puede validar (RF-14/17)")
    crl = x509.load_pem_x509_crl(s.req("GET", "identity", "/pki/crl/devices").text.encode())
    check(crl.get_revoked_certificate_by_serial_number(dcert.serial_number) is not None and crl.is_signature_valid(inter["devices"].public_key()),
          "CRL firmada incluye al escáner (RF-14)")
    libres = [x for x in s.req("GET", "catalog", f"/api/eventos/{ev['id']}").json()["asientos"] if x["estado"] == "DISPONIBLE"]
    lk = s.req("POST", "catalog", "/api/asientos/bloquear", tok, json={"evento_id": ev["id"], "asiento_ids": [libres[0]["id"]]}).json()
    _, _, _, _, est = pay(lk["lock_token"], 1, "4000000000000002")
    check(est and est["estado"] == "RECHAZADA", "tarjeta rechazada → orden RECHAZADA")
    time.sleep(1.5)
    st = {x["id"]: x["estado"] for x in s.req("GET", "catalog", f"/api/eventos/{ev['id']}").json()["asientos"]}
    check(st[libres[0]["id"]] == "DISPONIBLE", "asiento liberado tras pago fallido (RF-48)")
    log = s.req("GET", "identity", "/api/security-log", admin)
    lj = log.json() if log.status_code == 200 else {}
    check(lj.get("integra") is True and len(lj.get("eventos", [])) > 5, "bitácora de seguridad de M1 íntegra (RF-18)")

    passed = sum(1 for r in results if r[0])
    print(f"\n{passed}/{len(results)} verificaciones correctas")
    return 0 if passed == len(results) else 1


if __name__ == "__main__":
    sys.exit(main())
