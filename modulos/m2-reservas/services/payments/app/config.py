"""Parámetros y secretos de M3.

Los secretos se leen en el momento de usarse (no al importar) para que las pruebas puedan cambiarlos
y para que nunca queden copiados en variables globales que se puedan volcar en un log.
"""
from boletos_common.config import ConfigError, env, env_secret

MODULO = "M3"
MONEDA = "MXN"
MAX_ASIENTOS = 6                       # mismo tope que M2 al bloquear (RF-44)

# RF-26: handshake ECDH de un solo uso que vive 5 minutos.
HANDSHAKE_TTL_SEGUNDOS = 300
# Tope de handshakes vivos por usuario: cada uno guarda una llave en BD, así evitamos que alguien la llene.
HANDSHAKES_ACTIVOS_MAX = 10
# Separación de dominio en HKDF: la misma llave ECDH no puede reutilizarse para otro protocolo.
HKDF_INFO = b"boletos-pagos-v1"

# RF-31: ventana de tolerancia del timestamp firmado del webhook (anti-replay).
WEBHOOK_TOLERANCIA_SEGUNDOS = 300
WEBHOOK_MAX_BYTES = 256 * 1024

# Reintentos de efectos posteriores al pago (emisión en M4, liberación en M2).
EMISION_INTENTOS_INMEDIATOS = 3
EMISION_ESPERA_BASE = 0.3              # segundos; crece 2^n entre intentos inmediatos
REINTENTO_TOPE_SEGUNDOS = 600          # backoff máximo del reconciliador
REINTENTOS_MAX = 50                    # después se marca ERROR y requiere reintento manual
RECONCILIADOR_INTERVALO = 15

TARJETA_EXITO = "4242424242424242"
TARJETA_RECHAZO = "4000000000000002"


def payments_kek() -> bytes:
    """KEK de 32 bytes que cifra en reposo las llaves de sesión ECDH y los client_secret."""
    return env_secret("PAYMENTS_KEK")


def webhook_secret() -> str:
    secreto = (env("STRIPE_WEBHOOK_SECRET", required=True) or "").strip()
    if len(secreto) < 16:
        # Un secreto corto haría viable adivinar el HMAC por fuerza bruta.
        raise ConfigError("STRIPE_WEBHOOK_SECRET es demasiado corto")
    return secreto


def stripe_secret_key() -> str | None:
    return (env("STRIPE_SECRET_KEY") or "").strip() or None


def stripe_publishable_key() -> str | None:
    return (env("STRIPE_PUBLISHABLE_KEY") or "").strip() or None


def modo() -> str:
    """RF-30: sin llave secreta de Stripe trabajamos en modo simulado."""
    return "stripe" if stripe_secret_key() else "simulado"


def worker_habilitado() -> bool:
    """Las pruebas lo apagan (PAYMENTS_WORKER=0) y llaman al reconciliador a mano."""
    return (env("PAYMENTS_WORKER", "1") or "1") != "0"
