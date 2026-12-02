"""Validaciones de datos de usuario con mensajes en español (→ HTTP 400, CONTRATOS §0)."""
import unicodedata

from email_validator import EmailNotValidError, validate_email

from .errores import ErrorValidacion
from .passwords import validar_politica
from .settings import ROLES


def email(valor: str) -> str:
    """Valida la sintaxis (sin consultar DNS) y normaliza a minúsculas: el UNIQUE de la BD no admite duplicados
    que solo difieran en mayúsculas (`Ana@x.mx` y `ana@x.mx` son la misma cuenta)."""
    try:
        return validate_email((valor or "").strip(), check_deliverability=False).normalized.lower()
    except EmailNotValidError as exc:
        raise ErrorValidacion("Correo electrónico inválido") from exc


def nombre(valor: str, minimo: int = 2, maximo: int = 100, campo: str = "El nombre") -> str:
    limpio = " ".join((valor or "").split())  # colapsa espacios
    # Sin caracteres de control (evita inyección en logs/cabeceras y textos invisibles).
    if any(unicodedata.category(c).startswith("C") for c in limpio):
        raise ErrorValidacion(f"{campo} contiene caracteres no permitidos")
    if not (minimo <= len(limpio) <= maximo):
        raise ErrorValidacion(f"{campo} debe tener entre {minimo} y {maximo} caracteres")
    return limpio


def password(valor: str) -> str:
    if (error := validar_politica(valor)) is not None:
        raise ErrorValidacion(error)
    return valor


def rol(valor: str) -> str:
    if valor not in ROLES:
        raise ErrorValidacion(f"Rol inválido; valores permitidos: {', '.join(ROLES)}")
    return valor
