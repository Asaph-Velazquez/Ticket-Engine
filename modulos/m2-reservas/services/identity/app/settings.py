"""Parámetros y secretos de M1 (CONTRATOS §2 y §3).

Los secretos se leen *solo* de variables de entorno (Key Vault en Azure, `.env.dev` en local) y nunca se
escriben en logs ni en respuestas. Se cargan de forma perezosa para que las pruebas puedan fijar el entorno
antes de usarlos.
"""
from datetime import timedelta
from functools import lru_cache

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from boletos_common.config import env, env_secret

ROLES = ("buyer", "staff", "admin", "organizer")  # RF-05

# RF-02: el access token dura 15 min; corto para acotar el daño si se filtra (no se puede revocar, es sin estado).
ACCESS_TOKEN_TTL_SECONDS = 900
# RF-03: vigencia de cada refresh token.
REFRESH_TOKEN_TTL = timedelta(days=7)
# RF-02/RF-18: bloqueo por fuerza bruta.
MAX_INTENTOS_FALLIDOS = 5
DURACION_BLOQUEO = timedelta(minutes=15)
# RF-16: los códigos de enrolamiento viven 10 min y son de un solo uso.
ENROLAMIENTO_TTL = timedelta(minutes=10)

JWT_ISSUER = "boletos-identity"
JWT_AUDIENCE = "boletos"


def database_url() -> str:
    return env("DATABASE_URL", required=True) or ""


def public_base_url() -> str | None:
    url = env("PUBLIC_BASE_URL")
    return url.rstrip("/") if url else None


@lru_cache(maxsize=1)
def pki_kek() -> bytes:
    """KEK de 32 bytes: cifra con AES-256-GCM las llaves privadas de CA y de JWT (RF-11)."""
    return env_secret("PKI_KEK")


@lru_cache(maxsize=1)
def pepper() -> bytes:
    """PEPPER de 32 bytes para `identity_hash` (RF-09)."""
    return env_secret("PEPPER")


def _derivar(ikm: bytes, info: bytes) -> bytes:
    # Separación de llaves: en vez de reutilizar un mismo secreto para dos propósitos (cifrar y autenticar),
    # derivamos subllaves independientes con HKDF-SHA256 y una etiqueta `info` distinta para cada uso.
    # Así, comprometer una subllave no revela el secreto maestro ni las demás subllaves.
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=None, info=info).derive(ikm)


@lru_cache(maxsize=1)
def llave_mac_bitacora() -> bytes:
    """Llave HMAC de la bitácora de seguridad (RF-18), derivada de PKI_KEK."""
    return _derivar(pki_kek(), b"boletos/M1/bitacora-seguridad/mac/v1")


@lru_cache(maxsize=1)
def llave_codigos_enrolamiento() -> bytes:
    """Llave HMAC para guardar los códigos de enrolamiento (RF-16), derivada de PEPPER."""
    return _derivar(pepper(), b"boletos/M1/codigo-enrolamiento/v1")
