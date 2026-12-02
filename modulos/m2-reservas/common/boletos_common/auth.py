"""Validación de JWT (ES256 vía JWKS de M1) y autenticación servicio a servicio."""
import hmac
import threading
import time
from typing import Any, Callable

import httpx
import jwt
from fastapi import Depends, Header, HTTPException, status
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer

from .config import env

# Integración general: valores del Módulo 1 oficial (m1-auth), que emite iss="https://auth.boletera.local"
# y aud="boletera-api" (mismo JWT_ISSUER / JWT_AUDIENCE que usan M3, M4 y M6). Se pueden cambiar por entorno.
ISSUER = env("JWT_ISSUER", "https://auth.boletera.local") or "https://auth.boletera.local"
AUDIENCE = env("JWT_AUDIENCE", "boletera-api") or "boletera-api"
_bearer = HTTPBearer(auto_error=False)


class JWKSCache:
    """Descarga y cachea las llaves públicas de M1. Recarga si aparece un kid desconocido."""

    def __init__(self, ttl: int = 300):
        self.ttl = ttl
        self._keys: dict[str, Any] = {}
        self._fetched = 0.0
        self._lock = threading.Lock()
        self._local_provider: Callable[[], dict] | None = None

    def set_local_provider(self, provider: Callable[[], dict]) -> None:
        """M1 se valida a sí mismo sin hacer HTTP."""
        self._local_provider = provider
        self._keys = {}
        self._fetched = 0.0

    def _fetch(self) -> None:
        if self._local_provider is not None:
            data = self._local_provider()
        else:
            url = (env("IDENTITY_URL", required=True) or "").rstrip("/") + "/.well-known/jwks.json"
            data = httpx.get(url, timeout=5).json()
        keys = {}
        for jwk in data.get("keys", []):
            if jwk.get("kty") == "EC" and jwk.get("crv") == "P-256":
                keys[jwk["kid"]] = jwt.PyJWK(jwk, algorithm="ES256").key
        self._keys = keys
        self._fetched = time.time()

    def get(self, kid: str):
        with self._lock:
            stale = time.time() - self._fetched > self.ttl
            if stale or (kid not in self._keys and time.time() - self._fetched > 5):
                try:
                    self._fetch()
                except Exception:  # noqa: BLE001
                    if not self._keys:
                        raise
            return self._keys.get(kid)


jwks_cache = JWKSCache()


def decode_access_token(token: str) -> dict[str, Any]:
    try:
        header = jwt.get_unverified_header(token)
    except jwt.PyJWTError as exc:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Token mal formado") from exc
    if header.get("alg") != "ES256" or not header.get("kid"):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Algoritmo o kid inválido")
    try:
        key = jwks_cache.get(header["kid"])
    except Exception as exc:  # noqa: BLE001
        raise HTTPException(status.HTTP_503_SERVICE_UNAVAILABLE, "No se pudo obtener el JWKS de identidad") from exc
    if key is None:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "kid desconocido")
    try:
        return jwt.decode(
            token, key=key, algorithms=["ES256"], audience=AUDIENCE, issuer=ISSUER,
            options={"require": ["exp", "iat", "sub", "iss", "aud"]},
        )
    except jwt.ExpiredSignatureError as exc:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Token expirado") from exc
    except jwt.PyJWTError as exc:
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Token inválido") from exc


def current_user(*roles: str):
    """Dependencia FastAPI: `user = Depends(current_user("admin"))`. Sin roles = cualquier usuario autenticado."""

    def _dep(creds: HTTPAuthorizationCredentials | None = Depends(_bearer)) -> dict[str, Any]:
        if creds is None or creds.scheme.lower() != "bearer":
            raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Falta token Bearer")
        claims = decode_access_token(creds.credentials)
        if roles and claims.get("role") not in roles:
            raise HTTPException(status.HTTP_403_FORBIDDEN, "Rol sin permiso para esta operación")
        return claims

    return _dep


def optional_user(creds: HTTPAuthorizationCredentials | None = Depends(_bearer)) -> dict[str, Any] | None:
    if creds is None:
        return None
    return decode_access_token(creds.credentials)


def require_internal(x_internal_key: str | None = Header(default=None)) -> bool:
    expected = env("INTERNAL_API_KEY", required=True) or ""
    if not x_internal_key or not hmac.compare_digest(x_internal_key.encode(), expected.encode()):
        raise HTTPException(status.HTTP_401_UNAUTHORIZED, "Llamada interna no autorizada")
    return True


def is_internal(x_internal_key: str | None) -> bool:
    expected = env("INTERNAL_API_KEY") or ""
    return bool(x_internal_key and expected and hmac.compare_digest(x_internal_key.encode(), expected.encode()))
