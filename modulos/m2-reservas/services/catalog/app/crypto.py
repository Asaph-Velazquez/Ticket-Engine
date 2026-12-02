"""Criptografía del módulo M2: lock_token (RF-45), mapa firmado (RF-46) y llaves por conexión del WebSocket (RF-47).

Todas las firmas de este módulo son HMAC-SHA256 (simétricas). Eso implica una regla que conviene tener clara
ante el jurado: **quien tiene la llave puede verificar Y también firmar**. Por eso:

* `LOCK_HMAC_KEY` solo la conocen M2 (firma y verifica). M3/M4 no verifican localmente: preguntan a M2 por
  `/internal/lock-tokens/verify`. Así la llave vive en un solo servicio.
* `MAP_HMAC_KEY` nunca sale del servidor. Al navegador solo se le entrega una llave DERIVADA (HKDF) que sirve
  para una única conexión y un único evento.

Convenciones del contrato (§0): JSON canónico (`canonical_json`) y base64url sin padding (`b64u`).
"""
from __future__ import annotations

import base64
import hashlib
import hmac
import json
import re
import time
import uuid
from typing import Any

from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from boletos_common.canonical import canonical_json
from boletos_common.encoding import b64u

from .config import MAX_ASIENTOS_POR_BLOQUEO

# Tope de tamaño ANTES de decodificar nada: un token legítimo de 6 asientos mide ~600 caracteres.
# Evita gastar CPU/memoria en entradas enormes enviadas a propósito.
MAX_LOCK_TOKEN_LEN = 2048
_B64U = re.compile(r"^[A-Za-z0-9_-]+$")


# ---------------------------------------------------------------------------------------------------------------
# Utilidades
# ---------------------------------------------------------------------------------------------------------------
def hmac_sha256(key: bytes, data: bytes) -> bytes:
    return hmac.new(key, data, hashlib.sha256).digest()


def key_id(key: bytes) -> str:
    """Identificador público de una llave (para el campo `kid` y para rotación).

    Es SHA-256 de una etiqueta fija + la llave, truncado a 64 bits. Una función hash no revela la llave
    (resistencia a preimagen) y la llave tiene 256 bits de entropía, así que el `kid` no ayuda a adivinarla.
    """
    return b64u(hashlib.sha256(b"boletos-m2-kid|" + key).digest()[:8])


def b64u_estricto(texto: str) -> bytes | None:
    """Decodifica base64url sin padding rechazando cualquier variante "rara".

    `base64.urlsafe_b64decode` por defecto ignora caracteres fuera del alfabeto; eso permitiría muchas
    representaciones distintas del mismo token (maleabilidad). Aquí solo se acepta la forma canónica:
    alfabeto url-safe, sin '=', y que al re-codificar dé exactamente el mismo texto.
    """
    if not texto or not _B64U.fullmatch(texto) or len(texto) % 4 == 1:
        return None
    try:
        crudo = base64.urlsafe_b64decode(texto + "=" * (-len(texto) % 4))
    except (ValueError, TypeError):
        return None
    return crudo if b64u(crudo) == texto else None


def _es_uuid(valor: Any) -> bool:
    if not isinstance(valor, str):
        return False
    try:
        return str(uuid.UUID(valor)) == valor
    except ValueError:
        return False


# ---------------------------------------------------------------------------------------------------------------
# RF-45 — lock_token
#   lock_token = b64u(canonical(payload)) + "." + b64u(HMAC-SHA256(LOCK_HMAC_KEY, canonical(payload)))
#   payload    = {v:1, jti, evento_id, asiento_ids, usuario_id, exp}
# ---------------------------------------------------------------------------------------------------------------
class LockTokenInvalido(Exception):
    """El token no es auténtico o está mal formado. `motivo` es apto para mostrarse."""

    def __init__(self, motivo: str):
        super().__init__(motivo)
        self.motivo = motivo


class LockTokenExpirado(LockTokenInvalido):
    """Firma correcta pero `exp` ya pasó. Conserva el payload (ya autenticado) para quien lo necesite."""

    def __init__(self, payload: dict[str, Any]):
        super().__init__("El bloqueo expiró")
        self.payload = payload


def emitir_lock_token(key: bytes, *, evento_id: str, asiento_ids: list[str], usuario_id: str, exp: int,
                      jti: str | None = None) -> tuple[str, dict[str, Any]]:
    """Firma el comprobante de bloqueo. Devuelve (token, payload)."""
    payload = {
        "v": 1,
        # jti único por bloqueo: distingue dos bloqueos del mismo usuario sobre los mismos asientos
        # (p. ej. bloquea, libera y vuelve a bloquear). Es lo que se guarda en Redis y en la BD.
        "jti": jti or str(uuid.uuid4()),
        "evento_id": evento_id,
        # Orden determinista: un mismo conjunto de asientos produce siempre los mismos bytes firmados.
        "asiento_ids": sorted(asiento_ids),
        "usuario_id": usuario_id,
        "exp": int(exp),
    }
    datos = canonical_json(payload)
    return b64u(datos) + "." + b64u(hmac_sha256(key, datos)), payload


def _validar_esquema(p: Any) -> dict[str, Any]:
    if not isinstance(p, dict) or set(p) != {"v", "jti", "evento_id", "asiento_ids", "usuario_id", "exp"}:
        raise LockTokenInvalido("Estructura del token inválida")
    if p["v"] != 1 or isinstance(p["v"], bool):
        raise LockTokenInvalido("Versión de token no soportada")
    ids = p["asiento_ids"]
    if (not _es_uuid(p["jti"]) or not _es_uuid(p["evento_id"]) or not isinstance(ids, list)
            or not 1 <= len(ids) <= MAX_ASIENTOS_POR_BLOQUEO or len(set(ids)) != len(ids)
            or not all(_es_uuid(a) for a in ids) or ids != sorted(ids)
            or not isinstance(p["usuario_id"], str) or not 1 <= len(p["usuario_id"]) <= 64
            # bool es subclase de int en Python: se excluye explícitamente.
            or not isinstance(p["exp"], int) or isinstance(p["exp"], bool)):
        raise LockTokenInvalido("Estructura del token inválida")
    return p


def verificar_lock_token(token: Any, keys: tuple[bytes, ...], *, ahora: float | None = None) -> dict[str, Any]:
    """Verifica un lock_token y devuelve su payload.

    Orden deliberado: primero forma y tamaño, luego la MAC y **solo después** se interpreta el JSON. Así nunca
    se parsean datos que no fueron firmados por nosotros ("verificar y luego interpretar").

    Lanza `LockTokenInvalido` (falso/alterado/mal formado) o `LockTokenExpirado` (auténtico pero vencido).
    """
    if not isinstance(token, str) or len(token) > MAX_LOCK_TOKEN_LEN or token.count(".") != 1:
        raise LockTokenInvalido("Formato de token inválido")
    parte_datos, parte_firma = token.split(".")
    datos, firma = b64u_estricto(parte_datos), b64u_estricto(parte_firma)
    if datos is None or firma is None or len(firma) != 32:
        raise LockTokenInvalido("Formato de token inválido")

    # Comparación en tiempo constante (hmac.compare_digest): una comparación normal (==) termina en el primer
    # byte distinto y el tiempo de respuesta filtraría cuántos bytes de la firma "van bien", permitiendo
    # construir una firma válida byte por byte. Se prueba la llave actual y, si existe, la anterior (rotación).
    if not any(hmac.compare_digest(hmac_sha256(k, datos), firma) for k in keys):
        raise LockTokenInvalido("Firma del token inválida")

    try:
        payload = json.loads(datos.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise LockTokenInvalido("Contenido del token inválido") from exc
    # Defensa extra: los bytes firmados deben ser exactamente la forma canónica (representación única).
    if canonical_json(payload) != datos:
        raise LockTokenInvalido("Contenido del token no canónico")
    payload = _validar_esquema(payload)

    if payload["exp"] <= (time.time() if ahora is None else ahora):
        raise LockTokenExpirado(payload)
    return payload


def leer_lock_token(token: Any, keys: tuple[bytes, ...]) -> dict[str, Any]:
    """Como `verificar_lock_token` pero acepta tokens expirados (siguen siendo auténticos).

    Se usa para LIBERAR: soltar asientos con un token vencido es inofensivo y ayuda a limpiar antes del barrido.
    """
    try:
        return verificar_lock_token(token, keys)
    except LockTokenExpirado as exc:
        return exc.payload


# ---------------------------------------------------------------------------------------------------------------
# RF-46 — mapa por REST:  sig = b64u(HMAC-SHA256(MAP_HMAC_KEY, canonical(payload)))
# ---------------------------------------------------------------------------------------------------------------
def firmar_payload(key: bytes, payload: dict[str, Any]) -> str:
    return b64u(hmac_sha256(key, canonical_json(payload)))


def verificar_payload(key: bytes, payload: dict[str, Any], sig: str) -> bool:
    esperado = firmar_payload(key, payload)
    return isinstance(sig, str) and hmac.compare_digest(esperado.encode(), sig.encode())


# ---------------------------------------------------------------------------------------------------------------
# RF-47 — WebSocket: llave por conexión
#   map_key = HKDF-SHA256(IKM=MAP_HMAC_KEY, salt=conn_id, info="mapa|"+evento_id, L=32)
# ---------------------------------------------------------------------------------------------------------------
def derivar_llave_conexion(master: bytes, conn_id: bytes, evento_id: str) -> bytes:
    """Deriva la llave que se entrega al navegador en el mensaje `hello`.

    * salt = 16 bytes aleatorios de esta conexión: cada conexión obtiene una llave distinta e independiente;
      lo que se firme para una conexión no verifica en otra (no se pueden "trasplantar" mensajes).
    * info = "mapa|"+evento_id: separación de dominio; la llave solo sirve para ese evento.
    * HKDF es unidireccional: conocer `map_key` (que el navegador SÍ conoce) no permite recuperar la maestra
      ni derivar llaves de otras conexiones.
    """
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=conn_id,
                info=("mapa|" + evento_id).encode("utf-8")).derive(master)


def llave_bus(master: bytes) -> bytes:
    """Llave (servidor-servidor) para autenticar los mensajes que viajan por Redis pub/sub entre réplicas.

    Se deriva con un `info` distinto ("bus|eventos") para no reutilizar la misma llave en dos propósitos.
    Quien solo tenga acceso a Redis (sin MAP_HMAC_KEY) no puede inyectar cambios falsos en el mapa.
    """
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=b"boletos-m2-bus",
                info=b"bus|eventos").derive(master)


def b64_estandar(data: bytes) -> str:
    """El contrato pide `map_key` como b64(...) (base64 estándar con padding; en JS se decodifica con atob)."""
    return base64.b64encode(data).decode("ascii")
