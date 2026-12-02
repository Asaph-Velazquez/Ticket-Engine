"""Parámetros y secretos de M4 (los secretos se leen al usarse, nunca se registran)."""
from boletos_common.config import env, env_secret

MODULO = "M4"

# RF-50: claims fijos del boleto.
ISSUER = "boletos-emisor"
AUDIENCE = "boletos-acceso"
JWS_ALG = "ES256"
JWS_TYP = "boleto+jws"
VERSION_PAYLOAD = 1
VIGENCIA_EXTRA_SEGUNDOS = 2 * 3600        # exp = fin del evento + 2 h
NBF_TOLERANCIA_SEGUNDOS = 60              # desfase de reloj aceptado al verificar nbf
# Las fechas/horas de M2 son hora local del recinto (CDMX, sin horario de verano desde 2022).
ZONA_HORARIA = "America/Mexico_City"

# Certificado del emisor pedido a M1 (RF-12).
PERFIL_CSR = "signing"
NOMBRE_FIRMANTE = "emisor-boletos"
CERT_REINTENTO_BASE = 1.0
CERT_REINTENTO_TOPE = 60.0

# Outbox: entregas a M2 (vendido) y M5 (wallet) con reintentos.
OUTBOX_INTERVALO = 3.0
OUTBOX_LOTE = 20
OUTBOX_ARRENDAMIENTO_SEGUNDOS = 60        # una fila tomada no la toma otra réplica durante este tiempo
OUTBOX_TOPE_SEGUNDOS = 300
OUTBOX_INTENTOS_MAX = 30

ESTADOS_BOLETO = ("ACTIVO", "USADO", "CANCELADO")


def issuance_kek() -> bytes:
    """KEK de 32 bytes que cifra en reposo la llave privada de firma."""
    return env_secret("ISSUANCE_KEK")


def background_habilitado() -> bool:
    """Las pruebas lo apagan (ISSUANCE_BACKGROUND=0) y llaman a las tareas a mano."""
    return (env("ISSUANCE_BACKGROUND", "1") or "1") != "0"
