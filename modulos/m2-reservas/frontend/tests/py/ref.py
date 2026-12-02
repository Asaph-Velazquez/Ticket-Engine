"""Referencias en Python (lib `cryptography`) para probar los helpers de src/crypto.

Reproduce exactamente lo que harán los servicios según docs/CONTRATOS.md. Se invoca desde
tests/crypto.test.js: `python3 -I tests/py/ref.py <comando>` con JSON por stdin y JSON por stdout.
"""
import base64
import hashlib
import hmac
import json
import os
import sys

from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.asymmetric.utils import decode_dss_signature, encode_dss_signature
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF


def b64u(b: bytes) -> str:
    return base64.urlsafe_b64encode(b).rstrip(b"=").decode()


def b64u_decode(s: str) -> bytes:
    return base64.urlsafe_b64decode(s + "=" * (-len(s) % 4))


def canonical(obj) -> bytes:
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def hkdf(ikm: bytes, salt: bytes, info: bytes, n: int = 32) -> bytes:
    return HKDF(algorithm=hashes.SHA256(), length=n, salt=salt, info=info).derive(ikm)


def cmd_canonical(inp):
    # `texts`: JSON que Python parsea (floats reales) → bytes canónicos
    return {"canonical": [canonical(json.loads(t)).decode("utf-8") for t in inp["texts"]],
            "reprs": [repr(float(x)) for x in inp.get("floats", [])]}


def cmd_ecdh_server(inp):
    client_pub = ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), b64u_decode(inp["client_public_key"]))
    priv = ec.generate_private_key(ec.SECP256R1())
    shared = priv.exchange(ec.ECDH(), client_pub)
    salt = os.urandom(32)
    key = hkdf(shared, salt, b"boletos-pagos-v1")
    pub = priv.public_key().public_bytes(serialization.Encoding.X962, serialization.PublicFormat.UncompressedPoint)
    return {"handshake_id": "hs-" + os.urandom(6).hex(), "server_public_key": b64u(pub), "salt": b64u(salt), "key_hex": key.hex()}


def cmd_aesgcm_decrypt(inp):
    pt = AESGCM(bytes.fromhex(inp["key_hex"])).decrypt(b64u_decode(inp["iv"]), b64u_decode(inp["ciphertext"]), inp["aad"].encode())
    return {"plaintext": pt.decode("utf-8")}


def cmd_qr(inp):
    master = base64.b64decode(inp["qr_master_key"])
    session_id = b64u_decode(inp["session_id"])
    sk = hkdf(master, session_id, ("qr|" + inp["identity_hash"] + "|" + str(inp["exp"])).encode())
    mac = b64u(hmac.new(sk, (inp["ticket_id"] + "|" + str(inp["w"])).encode(), hashlib.sha256).digest())
    content = "~".join(["B1", inp["jws"], inp["session_id"], str(inp["exp"]), str(inp["w"]), mac])
    return {"sk_session": b64u(sk), "mac": mac, "content": content}


def _jwk(pub):
    n = pub.public_numbers()
    return {"kty": "EC", "crv": "P-256", "x": b64u(n.x.to_bytes(32, "big")), "y": b64u(n.y.to_bytes(32, "big"))}


def _kid(jwk):
    thumb = json.dumps({"crv": jwk["crv"], "kty": jwk["kty"], "x": jwk["x"], "y": jwk["y"]}, separators=(",", ":"), sort_keys=True)
    return b64u(hashlib.sha256(thumb.encode()).digest())


def cmd_jws(inp):
    priv = ec.generate_private_key(ec.SECP256R1())
    jwk = _jwk(priv.public_key())
    kid = _kid(jwk)
    header = {"alg": "ES256", "typ": "boleto+jws", "kid": kid}
    signing_input = b64u(canonical(header)) + "." + b64u(canonical(inp["payload"]))
    r, s = decode_dss_signature(priv.sign(signing_input.encode(), ec.ECDSA(hashes.SHA256())))
    jws = signing_input + "." + b64u(r.to_bytes(32, "big") + s.to_bytes(32, "big"))
    return {"jws": jws, "jwk": {**jwk, "kid": kid, "alg": "ES256", "use": "sig"}, "kid": kid,
            "payload_hash": hashlib.sha256(canonical(inp["payload"])).hexdigest()}


def cmd_map(inp):
    master = base64.b64decode(inp["map_hmac_key"])
    conn_id, evento_id = inp["conn_id"], inp["evento_id"]
    map_key = hkdf(master, conn_id.encode(), ("mapa|" + evento_id).encode())
    hello = {"type": "hello", "conn_id": conn_id, "map_key": base64.b64encode(map_key).decode()}
    signed = [{"type": kind, "payload": payload, "sig": b64u(hmac.new(map_key, canonical(payload), hashlib.sha256).digest())}
              for kind, payload in inp["messages"]]
    # Dos transportes posibles: json.dumps por defecto (ensure_ascii, espacios) y el de Starlette
    # `send_json` (compacto, ensure_ascii=False). La verificación debe funcionar con ambos.
    default = [json.dumps(m) for m in [hello, *signed]]
    compact = [json.dumps(m, separators=(",", ":"), ensure_ascii=False) for m in [hello, *signed]]
    return {"messages": default, "messages_compact": compact}


def cmd_device_verify(inp):
    pub = serialization.load_der_public_key(base64.b64decode(inp["spki_b64"]))
    raw = b64u_decode(inp["signature"])
    der = encode_dss_signature(int.from_bytes(raw[:32], "big"), int.from_bytes(raw[32:], "big"))
    try:
        pub.verify(der, (inp["timestamp"] + "." + inp["body"]).encode(), ec.ECDSA(hashes.SHA256()))
        return {"ok": True}
    except Exception:  # noqa: BLE001
        return {"ok": False}


def cmd_csr(inp):
    csr = x509.load_pem_x509_csr(inp["csr_pem"].encode())
    key = csr.public_key()
    return {"signature_valid": csr.is_signature_valid, "curve": key.curve.name,
            "cn": csr.subject.get_attributes_for_oid(x509.NameOID.COMMON_NAME)[0].value,
            "hash": csr.signature_hash_algorithm.name}


if __name__ == "__main__":
    command = sys.argv[1]
    data = json.loads(sys.stdin.read() or "{}")
    print(json.dumps(globals()["cmd_" + command](data), ensure_ascii=False))
