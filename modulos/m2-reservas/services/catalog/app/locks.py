"""Bloqueos temporales de asientos en Redis (RF-44).

Reparto de responsabilidades (clave para entender la consistencia del módulo):

* **Redis** es la autoridad de los bloqueos TEMPORALES. La llave `lock:<evento>:<asiento>` existe mientras el
  bloqueo está vigente y desaparece sola al vencer el TTL (`EX`). No hace falta ningún proceso para "soltar" un
  bloqueo vencido: Redis lo hace.
* **PostgreSQL** es la autoridad del estado DEFINITIVO (VENDIDO) y la vista que leen el mapa y la cartelera.
  El barrido (RF-48) reconcilia la BD con Redis cada ~3 s.

Por qué un script Lua: Redis ejecuta cada script de forma atómica (nadie más corre entre sus instrucciones).
Comprobar los N asientos y luego escribir los N dentro del MISMO script hace imposible que dos compradores se
intercalen: o uno ve todo libre y lo toma todo, o ve algo ocupado y no toma nada (todo o nada).
Con N comandos `SET NX` sueltos, el comprador A podría ganar el asiento 1 y B el asiento 2, y ambos quedarían
con bloqueos parciales que nadie pidió.
"""
from __future__ import annotations

from dataclasses import dataclass, field

import redis

# --------------------------------------------------------------------------------------------------------------
# Bloquear (todo o nada).
#   KEYS[1]         = uheld:<evento>:<usuario>  ZSET  miembro=asiento_id, score=expiración en ms
#   KEYS[2..n+1]    = lock:<evento>:<asiento>
#   ARGV[1]         = valor del bloqueo "<usuario_id>|<jti>"
#   ARGV[2]         = TTL en segundos
#   ARGV[3]         = máximo de asientos simultáneos por usuario en el evento
#   ARGV[4..n+3]    = asiento_ids (mismo orden que KEYS[2..])
# Devuelve {'OK', <segundos del reloj de Redis>} | {'OCUPADO', ids...} | {'LIMITE', <retenidos>}
# --------------------------------------------------------------------------------------------------------------
LUA_BLOQUEAR = """
local t = redis.call('TIME')
local ahora_ms = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)

-- Fase 1: solo lectura. Si cualquier asiento está tomado, no se escribe NADA.
local ocupados = {'OCUPADO'}
for i = 2, #KEYS do
  if redis.call('EXISTS', KEYS[i]) == 1 then
    ocupados[#ocupados + 1] = ARGV[i + 2]
  end
end
if #ocupados > 1 then
  return ocupados
end

-- Anti-acaparamiento: cuántos asientos de este evento tiene ya el usuario (se purgan los vencidos por score).
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ahora_ms)
local retenidos = redis.call('ZCARD', KEYS[1])
if retenidos + (#KEYS - 1) > tonumber(ARGV[3]) then
  return {'LIMITE', tostring(retenidos)}
end

-- Fase 2: escritura. SET NX EX como pide el contrato; NX siempre tiene éxito aquí porque la fase 1 ya
-- comprobó que no existen y el script es atómico, pero se deja como cinturón de seguridad.
local ttl = tonumber(ARGV[2])
for i = 2, #KEYS do
  redis.call('SET', KEYS[i], ARGV[1], 'NX', 'EX', ttl)
  redis.call('ZADD', KEYS[1], ahora_ms + ttl * 1000, ARGV[i + 2])
end
redis.call('PEXPIRE', KEYS[1], ttl * 1000 + 1000)
return {'OK', t[1]}
"""

# --------------------------------------------------------------------------------------------------------------
# Liberar con compare-and-delete: solo borra la llave si TODAVÍA contiene el valor esperado.
#   KEYS[1..n]      = lock:<evento>:<asiento>
#   KEYS[n+1..2n]   = uheld:<evento>:<dueño>   (uno por asiento)
#   ARGV[1..n]      = valor esperado por llave
#   ARGV[n+1..2n]   = asiento_ids
# Devuelve la lista de asiento_ids realmente liberados.
# Sin esta comparación, un token viejo (ya vencido) podría borrar el bloqueo NUEVO de otra persona.
# --------------------------------------------------------------------------------------------------------------
LUA_LIBERAR = """
local n = #KEYS / 2
local liberados = {}
for i = 1, n do
  if redis.call('GET', KEYS[i]) == ARGV[i] then
    redis.call('DEL', KEYS[i])
    redis.call('ZREM', KEYS[n + i], ARGV[n + i])
    liberados[#liberados + 1] = ARGV[n + i]
  end
end
return liberados
"""


def clave_lock(evento_id: str, asiento_id: str) -> str:
    return f"lock:{evento_id}:{asiento_id}"


def clave_usuario(evento_id: str, usuario_id: str) -> str:
    return f"uheld:{evento_id}:{usuario_id}"


def valor_lock(usuario_id: str, jti: str) -> str:
    """Valor guardado en la llave. El contrato menciona solo `<user_id>`; añadimos `|<jti>` para identificar la
    instancia exacta del bloqueo (el dueño sigue siendo el `sub` del JWT)."""
    return f"{usuario_id}|{jti}"


def separar_valor(valor: str) -> tuple[str, str]:
    usuario, _, jti = valor.rpartition("|")
    return usuario, jti


@dataclass
class ResultadoBloqueo:
    ok: bool
    ahora: int = 0                      # reloj de Redis (s) al bloquear; base del `exp` del token
    ocupados: list[str] = field(default_factory=list)
    limite_excedido: bool = False
    retenidos: int = 0


class AlmacenBloqueos:
    """Envoltura de Redis con las operaciones atómicas del módulo."""

    def __init__(self, cliente: redis.Redis):
        self.r = cliente
        # register_script usa EVALSHA (el script viaja una vez) con respaldo automático a EVAL.
        self._bloquear = cliente.register_script(LUA_BLOQUEAR)
        self._liberar = cliente.register_script(LUA_LIBERAR)

    def bloquear(self, evento_id: str, asiento_ids: list[str], usuario_id: str, jti: str, ttl: int,
                 max_por_usuario: int) -> ResultadoBloqueo:
        keys = [clave_usuario(evento_id, usuario_id)] + [clave_lock(evento_id, a) for a in asiento_ids]
        res = self._bloquear(keys=keys, args=[valor_lock(usuario_id, jti), ttl, max_por_usuario, *asiento_ids])
        etiqueta = res[0]
        if etiqueta == "OK":
            return ResultadoBloqueo(ok=True, ahora=int(res[1]))
        if etiqueta == "OCUPADO":
            return ResultadoBloqueo(ok=False, ocupados=list(res[1:]))
        return ResultadoBloqueo(ok=False, limite_excedido=True, retenidos=int(res[1]))

    def liberar_si_coincide(self, evento_id: str, esperados: dict[str, str]) -> list[str]:
        """`esperados` = {asiento_id: valor_que_debe_tener}. Devuelve los asientos liberados."""
        if not esperados:
            return []
        ids = list(esperados)
        keys = [clave_lock(evento_id, a) for a in ids]
        keys += [clave_usuario(evento_id, separar_valor(esperados[a])[0]) for a in ids]
        return list(self._liberar(keys=keys, args=[*(esperados[a] for a in ids), *ids]))

    def valores(self, evento_id: str, asiento_ids: list[str]) -> dict[str, str | None]:
        if not asiento_ids:
            return {}
        vals = self.r.mget([clave_lock(evento_id, a) for a in asiento_ids])
        return dict(zip(asiento_ids, vals))

    def forzar_liberacion(self, evento_id: str, asiento_ids: list[str]) -> list[str]:
        """Borra el bloqueo vigente sea de quien sea (venta definitiva, cancelación del evento).

        Se lee el valor y se borra con compare-and-delete; si otro proceso lo cambió en medio, se reintenta.
        """
        liberados: list[str] = []
        pendientes = list(asiento_ids)
        for _ in range(3):
            actuales = {a: v for a, v in self.valores(evento_id, pendientes).items() if v}
            if not actuales:
                break
            hechos = self.liberar_si_coincide(evento_id, actuales)
            liberados += hechos
            pendientes = [a for a in actuales if a not in hechos]
            if not pendientes:
                break
        return liberados

    def registrar_intento(self, usuario_id: str, limite_por_minuto: int) -> bool:
        """Ventana fija de 60 s por usuario. Devuelve False si ya superó el límite."""
        clave = f"rl:bloqueo:{usuario_id}"
        pipe = self.r.pipeline()  # MULTI/EXEC: ambos comandos juntos
        # SET NX EX crea el contador con su TTL solo la primera vez (compatible con Redis 6, que no tiene EXPIRE NX).
        pipe.set(clave, 0, ex=60, nx=True)
        pipe.incr(clave)
        _, total = pipe.execute()
        return int(total) <= limite_por_minuto


_almacen: AlmacenBloqueos | None = None


def get_redis() -> redis.Redis:
    return get_almacen().r


def get_almacen() -> AlmacenBloqueos:
    global _almacen
    if _almacen is None:
        from .config import get_settings

        cliente = redis.Redis.from_url(get_settings().redis_url, decode_responses=True,
                                       socket_timeout=5, socket_connect_timeout=5, health_check_interval=30)
        _almacen = AlmacenBloqueos(cliente)
    return _almacen
