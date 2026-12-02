"""Configuración del módulo M2, leída de variables de entorno (CONTRATOS §2).

Los secretos (`LOCK_HMAC_KEY`, `MAP_HMAC_KEY`) solo llegan por entorno: en local desde `.env.dev`, en Azure desde
Key Vault. Nunca se escriben en logs ni respuestas.
"""
from __future__ import annotations

import logging
from dataclasses import dataclass
from functools import lru_cache

from boletos_common.config import ConfigError, env, env_secret

log = logging.getLogger("catalog.config")

# RF-44: un bloqueo agrupa entre 1 y 6 asientos (límite del contrato).
MAX_ASIENTOS_POR_BLOQUEO = 6


def _entero(nombre: str, default: int, minimo: int, maximo: int) -> int:
    crudo = env(nombre, str(default))
    try:
        valor = int(crudo)  # type: ignore[arg-type]
    except (TypeError, ValueError) as exc:
        raise ConfigError(f"{nombre} debe ser un entero") from exc
    if not minimo <= valor <= maximo:
        raise ConfigError(f"{nombre} debe estar entre {minimo} y {maximo}")
    return valor


def _flotante(nombre: str, default: float) -> float:
    try:
        return float(env(nombre, str(default)))  # type: ignore[arg-type]
    except ValueError as exc:
        raise ConfigError(f"{nombre} debe ser numérico") from exc


@dataclass
class Settings:
    database_url: str
    redis_url: str
    # RF-44: vida del bloqueo; es a la vez el EX de Redis y el `exp` del lock_token.
    lock_ttl: int
    # RF-45: llave actual primero; la anterior (opcional) solo se acepta al VERIFICAR durante una rotación.
    lock_keys: tuple[bytes, ...]
    # RF-46/47: llave maestra del mapa; nunca sale del servidor (a los clientes solo van llaves derivadas).
    map_key: bytes
    # Anti-acaparamiento: máximo de asientos bloqueados simultáneamente por un mismo usuario en un evento.
    max_por_usuario: int
    # Límite de intentos de bloqueo por usuario y minuto (frena bots que "barren" el mapa).
    bloqueos_por_minuto: int
    # RF-48: periodo del barrido de bloqueos expirados (0 = desactivado; útil solo en pruebas).
    sweep_interval: float
    demo_seed: bool
    zona_horaria: str
    ws_max_conexiones: int
    # Integración general con el Ticket Engine (M4). Vacía = no se avisa a M4 (comportamiento original).
    ticket_engine_url: str = ""
    # Secreto HMAC de reservas de M4: texto UTF-8 (no base64), igual que lo define el contrato de M4.
    reservation_hmac_secret: bytes = b""
    # M4 exige recinto en el boleto y el modelo de M2 no lo guarda: uno por despliegue.
    recinto: str = "Auditorio ESCOM"


def _secreto_texto(nombre: str) -> bytes:
    """Lee NOMBRE o el archivo NOMBRE_FILE (secretos de Docker). Exige al menos 32 bytes."""
    valor = env(nombre) or ""
    ruta = env(f"{nombre}_FILE")
    if not valor and ruta:
        try:
            with open(ruta, encoding="utf-8") as f:
                valor = f.read().strip()
        except OSError as exc:
            raise ConfigError(f"No se pudo leer {nombre}_FILE") from exc
    if valor and len(valor.encode("utf-8")) < 32:
        raise ConfigError(f"{nombre} debe tener al menos 32 bytes")
    return valor.encode("utf-8")


@lru_cache
def get_settings() -> Settings:
    """Se lee una sola vez por proceso; las pruebas pueden ajustar atributos con monkeypatch."""
    llaves = [env_secret("LOCK_HMAC_KEY")]
    if env("LOCK_HMAC_KEY_PREVIOUS"):
        llaves.append(env_secret("LOCK_HMAC_KEY_PREVIOUS"))
    return Settings(
        database_url=env("DATABASE_URL", required=True) or "",
        redis_url=env("REDIS_URL", "redis://127.0.0.1:6379/0") or "",
        lock_ttl=_entero("LOCK_TTL_SECONDS", 600, 1, 3600),
        lock_keys=tuple(llaves),
        map_key=env_secret("MAP_HMAC_KEY"),
        max_por_usuario=_entero("MAX_ASIENTOS_POR_USUARIO", MAX_ASIENTOS_POR_BLOQUEO, 1, 50),
        bloqueos_por_minuto=_entero("BLOQUEOS_POR_MINUTO", 30, 1, 10_000),
        sweep_interval=_flotante("SWEEP_INTERVAL_SECONDS", 3.0),
        demo_seed=(env("DEMO_SEED", "0") or "0").strip() == "1",
        zona_horaria=env("ZONA_HORARIA", "America/Mexico_City") or "America/Mexico_City",
        ws_max_conexiones=_entero("WS_MAX_CONEXIONES_POR_EVENTO", 2000, 1, 100_000),
        ticket_engine_url=(env("TICKET_ENGINE_URL", "") or "").strip(),
        reservation_hmac_secret=_secreto_texto("M4_RESERVATION_HMAC_SECRET"),
        recinto=(env("RECINTO", "Auditorio ESCOM") or "Auditorio ESCOM").strip()[:140],
    )
