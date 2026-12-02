"""Llave de firma JWT, JWKS, access tokens ES256 y refresh tokens rotativos (RF-02, RF-03, RF-04, RF-08)."""
import hashlib
import logging
import secrets
import threading
import time
import uuid
from datetime import datetime

import jwt
from cryptography.exceptions import InvalidTag
from cryptography.hazmat.primitives import serialization
from cryptography.hazmat.primitives.asymmetric import ec
from sqlalchemy import select, update
from sqlalchemy.orm import Session

from boletos_common.canonical import canonical_json
from boletos_common.config import ConfigError
from boletos_common.crypto import seal, unseal
from boletos_common.encoding import b64u

from . import settings
from .models import FamiliaRefresh, LlaveJWT, RefreshToken, Usuario, utcnow

log = logging.getLogger("tokens")

# Caché en memoria del proceso de llaves ya descifradas (por kid). El kid es la huella de la llave pública,
# así que una entrada nunca puede corresponder a otra llave. La llave en claro nunca toca disco ni logs.
_llaves_privadas: dict[str, ec.EllipticCurvePrivateKey] = {}
_lock = threading.Lock()


# ---------------------------------------------------------------------------------------------- JWK / kid (RF-08)
def jwk_publica(llave: ec.EllipticCurvePublicKey) -> dict:
    """JWK (RFC 7517/7518) de una llave pública P-256: coordenadas x, y de 32 bytes en base64url."""
    nums = llave.public_numbers()
    return {"kty": "EC", "crv": "P-256", "x": b64u(nums.x.to_bytes(32, "big")), "y": b64u(nums.y.to_bytes(32, "big"))}


def huella_rfc7638(jwk: dict) -> str:
    """kid = huella JWK (RFC 7638): SHA-256 del JSON con *solo* los miembros obligatorios (crv, kty, x, y),
    en orden lexicográfico y sin espacios; luego base64url. Es determinista: cualquier servicio puede
    recalcularla y comprobar que el kid corresponde de verdad a la llave publicada."""
    requeridos = {"crv": jwk["crv"], "kty": jwk["kty"], "x": jwk["x"], "y": jwk["y"]}
    return b64u(hashlib.sha256(canonical_json(requeridos)).digest())


def _aad(kid: str) -> bytes:
    # AAD de AES-GCM: liga el blob cifrado a *esta* llave. Si alguien intercambia blobs entre filas de la BD,
    # el descifrado falla por autenticación en vez de cargar una llave equivocada.
    return b"boletos/M1/jwt/" + kid.encode("ascii")


def asegurar_llave_jwt(db: Session) -> str:
    """Crea la llave de firma si no existe y comprueba que PKI_KEK descifra la actual. Devuelve el kid."""
    fila = db.scalar(select(LlaveJWT).where(LlaveJWT.activa.is_(True)).order_by(LlaveJWT.creada_en.desc()).limit(1))
    if fila is not None:
        _descifrar(fila)  # falla rápido si PKI_KEK cambió (en vez de emitir tokens que nadie podría validar)
        return fila.kid
    privada = ec.generate_private_key(ec.SECP256R1())  # ES256 = ECDSA P-256 + SHA-256 (RFC 7518 §3.4)
    jwk = jwk_publica(privada.public_key())
    kid = huella_rfc7638(jwk)
    der = privada.private_bytes(serialization.Encoding.DER, serialization.PrivateFormat.PKCS8,
                                serialization.NoEncryption())  # se cifra justo abajo con AES-256-GCM
    db.add(LlaveJWT(kid=kid, llave_privada_cifrada=seal(settings.pki_kek(), der, _aad(kid)),
                    jwk_publica={**jwk, "kid": kid, "alg": "ES256", "use": "sig"}, activa=True))
    db.flush()
    log.info("Nueva llave de firma JWT generada (kid=%s)", kid)
    return kid


def _descifrar(fila: LlaveJWT) -> ec.EllipticCurvePrivateKey:
    with _lock:
        llave = _llaves_privadas.get(fila.kid)
        if llave is None:
            try:
                der = unseal(settings.pki_kek(), fila.llave_privada_cifrada, _aad(fila.kid))
            except InvalidTag as exc:
                raise ConfigError("PKI_KEK no corresponde a la llave JWT guardada") from exc
            llave = serialization.load_der_private_key(der, password=None)
            assert isinstance(llave, ec.EllipticCurvePrivateKey)
            _llaves_privadas[fila.kid] = llave
        return llave


def jwks(db: Session) -> dict:
    """`{"keys":[...]}` con las llaves no retiradas (permite rotar: la vieja sigue publicada un tiempo)."""
    filas = db.scalars(select(LlaveJWT).where(LlaveJWT.retirada_en.is_(None)).order_by(LlaveJWT.creada_en)).all()
    return {"keys": [dict(f.jwk_publica) for f in filas]}


def jwks_proveedor_local() -> dict:
    """Proveedor para `jwks_cache.set_local_provider`: M1 valida sus propios tokens sin HTTP a sí mismo."""
    from .database import SessionLocal

    with SessionLocal() as db:
        return jwks(db)


# --------------------------------------------------------------------------------------- Access token (RF-02)
def emitir_access_token(db: Session, usuario: Usuario) -> str:
    fila = db.scalar(select(LlaveJWT).where(LlaveJWT.activa.is_(True)).order_by(LlaveJWT.creada_en.desc()).limit(1))
    if fila is None:
        raise ConfigError("No hay llave de firma JWT activa")
    ahora = int(time.time())
    claims = {
        "iss": settings.JWT_ISSUER,
        "aud": settings.JWT_AUDIENCE,
        "sub": usuario.id,
        "email": usuario.email,
        "nombre": usuario.nombre,
        "role": usuario.role,
        "iat": ahora,
        "exp": ahora + settings.ACCESS_TOKEN_TTL_SECONDS,
        "jti": str(uuid.uuid4()),  # identificador único: permite rastrear/denegar un token concreto
    }
    # PyJWT produce la firma ECDSA en formato JWS (r||s de 64 bytes), no DER.
    return jwt.encode(claims, _descifrar(fila), algorithm="ES256", headers={"kid": fila.kid, "typ": "JWT"})


# -------------------------------------------------------------------------------------- Refresh token (RF-03)
def hash_refresh(token: str) -> str:
    """SHA-256 basta (no hace falta Argon2): el token tiene 256 bits aleatorios, así que no hay diccionario
    que probar; y un hash determinista permite buscarlo por índice."""
    return hashlib.sha256(token.encode("ascii", errors="replace")).hexdigest()


def nuevo_refresh(db: Session, familia_id: str, padre_id: str | None = None) -> str:
    """Genera un refresh opaco de 32 bytes (`secrets`, CSPRNG) y guarda solo su hash."""
    token = b64u(secrets.token_bytes(32))
    db.add(RefreshToken(familia_id=familia_id, token_hash=hash_refresh(token), padre_id=padre_id,
                        expira_en=utcnow() + settings.REFRESH_TOKEN_TTL))
    db.flush()
    return token


def nueva_familia(db: Session, usuario_id: str) -> FamiliaRefresh:
    fam = FamiliaRefresh(usuario_id=usuario_id)
    db.add(fam)
    db.flush()
    return fam


def revocar_familia(db: Session, familia: FamiliaRefresh, motivo: str, cuando: datetime | None = None) -> bool:
    if familia.revocada_en is not None:
        return False
    familia.revocada_en = cuando or utcnow()
    familia.motivo_revocacion = motivo
    db.flush()
    return True


def revocar_sesiones_usuario(db: Session, usuario_id: str, motivo: str) -> int:
    """RF-04: revoca todas las familias vivas del usuario. Devuelve cuántas se revocaron."""
    res = db.execute(
        update(FamiliaRefresh)
        .where(FamiliaRefresh.usuario_id == usuario_id, FamiliaRefresh.revocada_en.is_(None))
        .values(revocada_en=utcnow(), motivo_revocacion=motivo)
    )
    return int(res.rowcount or 0)
