"""Ayudas para pruebas: emite JWT ES256 de prueba sin depender de M1."""
import time
import uuid

import jwt
from cryptography.hazmat.primitives.asymmetric import ec

from .auth import AUDIENCE, ISSUER, jwks_cache

_TEST_KEY = ec.generate_private_key(ec.SECP256R1())
_TEST_KID = "test-kid"


def _jwks() -> dict:
    jwk = jwt.algorithms.ECAlgorithm.to_jwk(_TEST_KEY.public_key(), as_dict=True)
    jwk.update({"kid": _TEST_KID, "alg": "ES256", "use": "sig"})
    return {"keys": [jwk]}


def install_test_jwks() -> None:
    """Hace que `current_user` acepte los tokens de `make_token`."""
    jwks_cache.set_local_provider(_jwks)


def make_token(role: str = "buyer", sub: str | None = None, email: str = "test@boletos.mx", ttl: int = 900) -> str:
    now = int(time.time())
    claims = {"iss": ISSUER, "aud": AUDIENCE, "sub": sub or str(uuid.uuid4()), "email": email, "nombre": "Prueba",
              "role": role, "iat": now, "exp": now + ttl, "jti": uuid.uuid4().hex}
    return jwt.encode(claims, _TEST_KEY, algorithm="ES256", headers={"kid": _TEST_KID})
