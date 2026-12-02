"""Hash y verificación de contraseñas (RF-07) y política de contraseñas (RF-01).

Algoritmo principal: **Argon2id** (ganador de la Password Hashing Competition, recomendado por OWASP y RFC 9106).
Es *memory-hard*: cada intento exige 64 MiB de RAM, lo que encarece muchísimo los ataques con GPU/ASIC
frente a hashes rápidos como SHA-256. Parámetros del contrato: m=64 MiB, t=3, p=4.

Alternativa documentada: **PBKDF2-HMAC-SHA256** con 600 000 iteraciones (cifra de OWASP 2023), útil cuando
se exige un algoritmo aprobado por FIPS. Solo se usa para *verificar* hashes heredados con prefijo
`pbkdf2_sha256$` (formato compatible con Django); al iniciar sesión con éxito se migran a Argon2id.
"""
import base64
import hashlib
import hmac
import secrets

from argon2 import PasswordHasher, Type
from argon2.exceptions import InvalidHashError, VerificationError, VerifyMismatchError

ARGON2_MEMORIA_KIB = 64 * 1024
ARGON2_ITERACIONES = 3
ARGON2_PARALELISMO = 4

PBKDF2_PREFIJO = "pbkdf2_sha256$"
PBKDF2_ITERACIONES = 600_000
_PBKDF2_MAX_ITERACIONES = 10_000_000  # tope para que un hash manipulado no provoque una denegación de servicio

LONGITUD_MINIMA = 12
LONGITUD_MAXIMA = 128  # evita que contraseñas gigantes se usen para agotar CPU/RAM

_hasher = PasswordHasher(
    time_cost=ARGON2_ITERACIONES,
    memory_cost=ARGON2_MEMORIA_KIB,
    parallelism=ARGON2_PARALELISMO,
    hash_len=32,
    # Sal aleatoria de 128 bits por contraseña: dos usuarios con la misma contraseña tienen hashes distintos.
    salt_len=16,
    type=Type.ID,
)
_hash_señuelo: str | None = None


def validar_politica(password: str) -> str | None:
    """Devuelve un mensaje de error en español o None si la contraseña cumple la política (RF-01)."""
    if not isinstance(password, str) or len(password) < LONGITUD_MINIMA:
        return f"La contraseña debe tener al menos {LONGITUD_MINIMA} caracteres"
    if len(password) > LONGITUD_MAXIMA:
        return f"La contraseña no debe exceder {LONGITUD_MAXIMA} caracteres"
    if not any(c.isalpha() for c in password):
        return "La contraseña debe incluir al menos una letra"
    if not any(c.isdigit() for c in password):
        return "La contraseña debe incluir al menos un dígito"
    return None


def hash_password(password: str) -> str:
    """Argon2id en formato PHC (`$argon2id$v=19$m=65536,t=3,p=4$sal$hash`): los parámetros viajan con el hash."""
    return _hasher.hash(password)


def hash_password_pbkdf2(password: str, iteraciones: int = PBKDF2_ITERACIONES) -> str:
    """Alternativa PBKDF2-HMAC-SHA256 (`pbkdf2_sha256$<iter>$<sal>$<hash_b64>`). No se usa para cuentas nuevas."""
    sal = secrets.token_urlsafe(16)
    dk = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), sal.encode("ascii"), iteraciones)
    return f"{PBKDF2_PREFIJO}{iteraciones}${sal}${base64.b64encode(dk).decode('ascii')}"


def _verificar_pbkdf2(password: str, almacenado: str) -> bool:
    try:
        _, iter_txt, sal, esperado_b64 = almacenado.split("$", 3)
        iteraciones = int(iter_txt)
        esperado = base64.b64decode(esperado_b64, validate=True)
    except (ValueError, TypeError):
        return False
    if not (1 <= iteraciones <= _PBKDF2_MAX_ITERACIONES) or not esperado:
        return False
    calculado = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), sal.encode("utf-8"), iteraciones,
                                    dklen=len(esperado))
    # Comparación en tiempo constante: no revela cuántos bytes coinciden.
    return hmac.compare_digest(calculado, esperado)


def verificar_password(password: str, almacenado: str) -> tuple[bool, bool]:
    """Devuelve `(coincide, requiere_rehash)`.

    `requiere_rehash` es verdadero si el hash es PBKDF2 o Argon2 con parámetros viejos: el llamador lo
    reemplaza por un Argon2id actual mientras tiene la contraseña en claro (migración transparente).
    """
    if almacenado.startswith(PBKDF2_PREFIJO):
        return _verificar_pbkdf2(password, almacenado), True
    try:
        _hasher.verify(almacenado, password)
    except (VerifyMismatchError, VerificationError, InvalidHashError):
        return False, False
    return True, _hasher.check_needs_rehash(almacenado)


def verificacion_señuelo(password: str) -> None:
    """Gasta el mismo tiempo que una verificación real cuando el correo no existe.

    Sin esto, responder más rápido a correos inexistentes permitiría enumerar cuentas midiendo tiempos.
    """
    global _hash_señuelo
    if _hash_señuelo is None:
        _hash_señuelo = _hasher.hash(secrets.token_urlsafe(16))
    verificar_password(password, _hash_señuelo)
