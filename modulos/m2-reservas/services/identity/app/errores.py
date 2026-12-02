"""Errores de dominio con mensaje en español. `main.py` los traduce a HTTP (400 / 404 / 409)."""


class ErrorValidacion(ValueError):
    """Datos inválidos → 400."""


class NoEncontrado(LookupError):
    """Recurso inexistente → 404."""


class Conflicto(Exception):
    """Estado incompatible con la operación → 409."""
