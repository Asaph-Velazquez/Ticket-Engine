import base64
import os


class ConfigError(RuntimeError):
    pass


def env(name: str, default: str | None = None, required: bool = False) -> str | None:
    value = os.environ.get(name, default)
    if required and not value:
        raise ConfigError(f"Falta la variable de entorno {name}")
    return value


def env_secret(name: str, min_len: int = 32) -> bytes:
    """Secreto en base64 estándar (Key Vault en Azure, .env.dev en local)."""
    raw = env(name, required=True)
    try:
        value = base64.b64decode(raw, validate=True)
    except Exception as exc:  # noqa: BLE001
        raise ConfigError(f"{name} debe ser base64 válido") from exc
    if len(value) < min_len:
        raise ConfigError(f"{name} debe tener al menos {min_len} bytes")
    return value


def service_url(name: str) -> str:
    """IDENTITY_URL, CATALOG_URL, ... sin diagonal final."""
    return (env(f"{name.upper()}_URL", required=True) or "").rstrip("/")
