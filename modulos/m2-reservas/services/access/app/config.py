"""Secretos y parámetros de M6 (solo por variables de entorno; nunca se registran en logs)."""
from functools import lru_cache

from boletos_common.config import env, env_secret


@lru_cache(maxsize=1)
def qr_master_key() -> bytes:
    """Compartida con M5: permite recalcular SK_session sin guardar sesiones (contrato §7)."""
    return env_secret("QR_MASTER_KEY")


@lru_cache(maxsize=1)
def ledger_key() -> bytes:
    """Llave HMAC de la bitácora (RF-39). Solo M6 la conoce."""
    return env_secret("LEDGER_KEY")


def root_pin() -> str | None:
    """Opcional: huella SHA-256 (hex) esperada de la CA raíz de M1.

    Si se configura, M6 rechaza una cadena de M1 cuya raíz no coincida (anclaje de confianza fijo
    en lugar de confiar en lo que responda la red interna).
    """
    pin = env("PKI_ROOT_SHA256")
    return pin.replace(":", "").strip().lower() if pin else None


def notify_sweep_seconds() -> float:
    """Cada cuánto se reintentan avisos USADO pendientes (0 = desactivado)."""
    return float(env("ACCESS_NOTIFY_RETRY_SECONDS", "30") or 0)
