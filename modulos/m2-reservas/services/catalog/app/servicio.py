"""Lógica de negocio de M2. Las rutas solo validan entrada/permisos y delegan aquí.

Regla de oro de consistencia BD ↔ Redis (ver docs/MODULO-2.md §6):

* Para TOMAR un asiento: primero Redis (Lua todo-o-nada, decide quién gana), después la BD con un UPDATE
  condicional (`estado <> 'VENDIDO'`). Si la BD no acepta todas las filas, se deshace el bloqueo en Redis.
* Para SOLTAR un asiento: primero Redis (compare-and-delete), después la BD con UPDATE condicionado al jti o a
  la `version` leída. Una fila solo cambia si nadie la tocó en medio (concurrencia optimista).
* Para VENDER: primero la BD (VENDIDO es definitivo y un trigger impide revertirlo), después se borra el lock
  en Redis. Si el proceso muriera entre ambos pasos, el lock vencería solo y la BD ya dice VENDIDO.
* Se publica por WebSocket SIEMPRE después del COMMIT: nunca se anuncia un cambio que podría revertirse.
"""
from __future__ import annotations

import logging
import time
import uuid
from datetime import date, datetime, timezone
from typing import Any, Iterable
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import HTTPException, status
from sqlalchemy import func, insert, select, update
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from . import m4
from .config import get_settings
from .crypto import (LockTokenExpirado, LockTokenInvalido, emitir_lock_token, leer_lock_token,
                     verificar_lock_token)
from .locks import AlmacenBloqueos, separar_valor, valor_lock
from .models import BLOQUEADO, BORRADOR, CANCELADO, DISPONIBLE, PUBLICADO, VENDIDO, Asiento, Evento, Zona
from .realtime import publicar_cambios
from .schemas import EventoIn, EventoUpdate, ZonaIn

log = logging.getLogger("catalog.servicio")

Cambio = tuple[str, str, int]  # (asiento_id, estado, version) para publicar por WebSocket


# ---------------------------------------------------------------------------------------------------------------
# Utilidades
# ---------------------------------------------------------------------------------------------------------------
def _zona_horaria():
    try:
        return ZoneInfo(get_settings().zona_horaria)
    except (ZoneInfoNotFoundError, ValueError):
        return timezone.utc


def ahora_local() -> datetime:
    return datetime.now(_zona_horaria())


def hoy_local() -> date:
    return ahora_local().date()


def fin_evento(ev: Evento) -> datetime:
    """La fecha y las horas del evento son hora local del recinto (ZONA_HORARIA, por defecto CDMX)."""
    return datetime.combine(ev.fecha, ev.hora_fin, tzinfo=_zona_horaria())


def _http(codigo: int, mensaje: str) -> HTTPException:
    return HTTPException(codigo, detail=mensaje)


def uuid_o_404(valor: str, que: str = "Evento") -> str:
    """Los IDs de ruta se validan ANTES de tocar la BD (un texto arbitrario en una columna uuid daría 500)."""
    try:
        return str(uuid.UUID(valor))
    except (ValueError, AttributeError, TypeError):
        raise _http(status.HTTP_404_NOT_FOUND, f"{que} no encontrado") from None


def _hhmm(t) -> str:
    return t.strftime("%H:%M")


def _orden_asientos():
    # A, B, ..., Z, AA, AB: primero por longitud de la fila, luego alfabético, luego número.
    return (func.length(Asiento.fila), Asiento.fila, Asiento.numero)


def _etiquetas(ids: Iterable[str], por_id: dict[str, Any]) -> str:
    return ", ".join(f"{por_id[i].fila}-{por_id[i].numero}" if i in por_id else i for i in ids)


# ---------------------------------------------------------------------------------------------------------------
# Lectura: cartelera, detalle y snapshot del mapa (RF-42, RF-43, RF-46)
# ---------------------------------------------------------------------------------------------------------------
def obtener_evento_visible(db: Session, evento_id: str, *, es_admin: bool) -> Evento:
    """Un BORRADOR solo existe para el admin: a los demás se les responde 404 (ni siquiera se revela que existe)."""
    ev = db.get(Evento, uuid_o_404(evento_id))
    if ev is None or (ev.estado == BORRADOR and not es_admin):
        raise _http(status.HTTP_404_NOT_FOUND, "Evento no encontrado")
    return ev


def _evento_dict(ev: Evento) -> dict[str, Any]:
    return {"id": ev.id, "nombre": ev.nombre, "descripcion": ev.descripcion, "fecha": ev.fecha.isoformat(),
            "hora_inicio": _hhmm(ev.hora_inicio), "hora_fin": _hhmm(ev.hora_fin), "estado": ev.estado,
            "imagen_url": ev.imagen_url}


def _subconsultas_conteo():
    conteo = (select(Asiento.evento_id.label("evento_id"),
                     func.count(Asiento.id).label("capacidad"),
                     func.count(Asiento.id).filter(Asiento.estado == DISPONIBLE).label("disponibles"))
              .group_by(Asiento.evento_id).subquery())
    precio = (select(Zona.evento_id.label("evento_id"), func.min(Zona.precio_centavos).label("precio_desde"))
              .group_by(Zona.evento_id).subquery())
    return conteo, precio


def cartelera(db: Session, *, todos: bool) -> list[dict[str, Any]]:
    """RF-42: solo PUBLICADO, salvo admin con ?todos=1. Una sola consulta con agregados (sin N+1)."""
    conteo, precio = _subconsultas_conteo()
    q = (select(Evento, conteo.c.capacidad, conteo.c.disponibles, precio.c.precio_desde)
         .outerjoin(conteo, conteo.c.evento_id == Evento.id)
         .outerjoin(precio, precio.c.evento_id == Evento.id)
         .order_by(Evento.fecha, Evento.hora_inicio, Evento.nombre))
    if not todos:
        q = q.where(Evento.estado == PUBLICADO)
    return [{**_evento_dict(ev), "capacidad": cap or 0, "disponibles": disp or 0, "precio_desde": desde}
            for ev, cap, disp, desde in db.execute(q).all()]


def detalle_evento(db: Session, ev: Evento) -> dict[str, Any]:
    """RF-43: evento + zonas + asientos. Nunca incluye `bloqueado_por` ni `ticket_id` (datos de otros usuarios)."""
    zonas = db.execute(select(Zona).where(Zona.evento_id == ev.id).order_by(Zona.precio_centavos.desc(),
                                                                             Zona.nombre)).scalars().all()
    asientos = db.execute(select(Asiento).where(Asiento.evento_id == ev.id)
                          .order_by(*_orden_asientos())).scalars().all()
    disponibles = sum(1 for a in asientos if a.estado == DISPONIBLE)
    return {
        "evento": {**_evento_dict(ev), "creado_en": ev.creado_en.isoformat() if ev.creado_en else None,
                   "capacidad": len(asientos), "disponibles": disponibles,
                   "precio_desde": min((z.precio_centavos for z in zonas), default=None)},
        "zonas": [{"id": z.id, "nombre": z.nombre, "precio_centavos": z.precio_centavos, "color": z.color}
                  for z in zonas],
        "asientos": [{"id": a.id, "zona_id": a.zona_id, "fila": a.fila, "numero": a.numero, "estado": a.estado,
                      "version": a.version} for a in asientos],
    }


def construir_snapshot(db: Session, evento_id: str) -> dict[str, Any]:
    """Payload firmado del mapa (RF-46/47).

    `version` global = suma de las versiones de los asientos: como cada cambio sube en 1 la versión de un asiento,
    la suma crece estrictamente con cada cambio (sirve para saber si un snapshot es más nuevo que otro).
    Se incluye la `version` por asiento (adicional al contrato) para que el cliente ordene los `seat_update`.
    """
    filas = db.execute(select(Asiento.id, Asiento.estado, Asiento.version)
                       .where(Asiento.evento_id == evento_id).order_by(*_orden_asientos())).all()
    return {"evento_id": evento_id, "version": int(sum(v for _, _, v in filas)), "ts": int(time.time()),
            "asientos": [{"id": i, "estado": e, "version": int(v)} for i, e, v in filas]}


# ---------------------------------------------------------------------------------------------------------------
# Administración de eventos (RF-41)
# ---------------------------------------------------------------------------------------------------------------
def crear_zonas_y_asientos(db: Session, evento_id: str, zonas: list[ZonaIn]) -> None:
    """Genera las zonas y TODOS sus asientos (filas × asientos_por_fila) con un INSERT masivo."""
    filas_asiento: list[dict[str, Any]] = []
    for z in zonas:
        zona = Zona(id=str(uuid.uuid4()), evento_id=evento_id, nombre=z.nombre, precio_centavos=z.precio_centavos,
                    color=z.color)
        db.add(zona)
        for fila in z.filas:
            for numero in range(1, z.asientos_por_fila + 1):
                filas_asiento.append({"id": str(uuid.uuid4()), "evento_id": evento_id, "zona_id": zona.id,
                                      "fila": fila, "numero": numero, "estado": DISPONIBLE, "version": 0})
    db.flush()
    db.execute(insert(Asiento), filas_asiento)


def crear_evento(db: Session, datos: EventoIn) -> Evento:
    if datos.fecha_d() < hoy_local():
        raise _http(status.HTTP_400_BAD_REQUEST, "La fecha del evento ya pasó")
    ev = Evento(id=str(uuid.uuid4()), nombre=datos.nombre, descripcion=datos.descripcion, fecha=datos.fecha_d(),
                hora_inicio=datos.inicio_t(), hora_fin=datos.fin_t(), estado=BORRADOR, imagen_url=datos.imagen_url)
    db.add(ev)
    db.flush()
    crear_zonas_y_asientos(db, ev.id, datos.zonas)
    db.commit()
    log.info("Evento creado %s con %d zona(s)", ev.id, len(datos.zonas))
    return ev


def _evento_para_modificar(db: Session, evento_id: str) -> Evento:
    # FOR UPDATE: espera a que terminen los bloqueos en curso (que toman FOR SHARE sobre el evento) y evita que
    # dos admins cambien el estado a la vez.
    ev = db.execute(select(Evento).where(Evento.id == uuid_o_404(evento_id)).with_for_update()).scalar_one_or_none()
    if ev is None:
        raise _http(status.HTTP_404_NOT_FOUND, "Evento no encontrado")
    return ev


def actualizar_evento(db: Session, evento_id: str, datos: EventoUpdate) -> Evento:
    ev = _evento_para_modificar(db, evento_id)
    if ev.estado == CANCELADO:
        raise _http(status.HTTP_409_CONFLICT, "No se puede editar un evento cancelado")
    campos = datos.model_dump(exclude_unset=True)
    for obligatorio in ("nombre", "fecha", "hora_inicio", "hora_fin"):
        if obligatorio in campos and campos[obligatorio] is None:
            raise _http(status.HTTP_400_BAD_REQUEST, f"{obligatorio} no puede ser nulo")
    if {"fecha", "hora_inicio", "hora_fin"} & set(campos):
        vendidos = db.scalar(select(func.count(Asiento.id)).where(Asiento.evento_id == ev.id,
                                                                  Asiento.estado == VENDIDO))
        if vendidos:
            # Los boletos ya emitidos (M4) llevan fecha y hora firmadas; cambiarlas aquí los dejaría incoherentes.
            raise _http(status.HTTP_409_CONFLICT, "No se puede cambiar la fecha u horario: ya hay boletos vendidos")
    if "nombre" in campos:
        ev.nombre = campos["nombre"]
    if "descripcion" in campos:
        ev.descripcion = campos["descripcion"] or ""
    if "imagen_url" in campos:
        ev.imagen_url = campos["imagen_url"]
    if "fecha" in campos:
        nueva = date.fromisoformat(campos["fecha"])
        if nueva < hoy_local():
            raise _http(status.HTTP_400_BAD_REQUEST, "La fecha del evento ya pasó")
        ev.fecha = nueva
    if "hora_inicio" in campos:
        ev.hora_inicio = datetime.strptime(campos["hora_inicio"], "%H:%M").time()
    if "hora_fin" in campos:
        ev.hora_fin = datetime.strptime(campos["hora_fin"], "%H:%M").time()
    if ev.hora_fin <= ev.hora_inicio:
        raise _http(status.HTTP_400_BAD_REQUEST, "hora_fin debe ser posterior a hora_inicio")
    db.commit()
    return ev


def publicar_evento(db: Session, evento_id: str) -> Evento:
    ev = _evento_para_modificar(db, evento_id)
    if ev.estado != BORRADOR:
        raise _http(status.HTTP_409_CONFLICT, "Solo un evento en BORRADOR puede publicarse")
    if fin_evento(ev) <= ahora_local():
        raise _http(status.HTTP_409_CONFLICT, "El evento ya terminó; no puede publicarse")
    ev.estado = PUBLICADO
    db.commit()
    log.info("Evento publicado %s", ev.id)
    return ev


def cancelar_evento(db: Session, almacen: AlmacenBloqueos, evento_id: str) -> Evento:
    """Cancela y suelta todos los bloqueos vivos. Los VENDIDO se quedan VENDIDO (el reembolso y la cancelación de
    boletos corresponden a M3/M4)."""
    ev = _evento_para_modificar(db, evento_id)
    if ev.estado == CANCELADO:
        raise _http(status.HTTP_409_CONFLICT, "El evento ya está cancelado")
    ev.estado = CANCELADO
    db.commit()
    bloqueados = list(db.scalars(select(Asiento.id).where(Asiento.evento_id == ev.id, Asiento.estado == BLOQUEADO)))
    almacen.forzar_liberacion(ev.id, bloqueados)
    reconciliar(db, almacen, evento_id=ev.id, asiento_ids=bloqueados)
    log.info("Evento cancelado %s; %d bloqueo(s) liberado(s)", ev.id, len(bloqueados))
    return ev


# ---------------------------------------------------------------------------------------------------------------
# Bloqueo (RF-44) y lock_token (RF-45)
# ---------------------------------------------------------------------------------------------------------------
def bloquear(db: Session, almacen: AlmacenBloqueos, *, evento_id: str, asiento_ids: list[str],
             usuario_id: str) -> dict[str, Any]:
    s = get_settings()
    if not almacen.registrar_intento(usuario_id, s.bloqueos_por_minuto):
        raise _http(status.HTTP_429_TOO_MANY_REQUESTS, "Demasiados intentos de bloqueo; espera un minuto")

    # FOR SHARE sobre el evento: muchos bloqueos pueden correr en paralelo (el candado compartido no se estorba a
    # sí mismo), pero una cancelación (FOR UPDATE) espera a que terminen y los que lleguen después ya ven CANCELADO.
    ev = db.execute(select(Evento).where(Evento.id == evento_id).with_for_update(read=True)).scalar_one_or_none()
    if ev is None or ev.estado == BORRADOR:
        raise _http(status.HTTP_404_NOT_FOUND, "Evento no encontrado")
    if ev.estado != PUBLICADO:
        raise _http(status.HTTP_409_CONFLICT, "El evento no está a la venta")
    if fin_evento(ev) <= ahora_local():
        raise _http(status.HTTP_409_CONFLICT, "El evento ya terminó")

    ids = sorted(asiento_ids)
    filas = db.execute(select(Asiento, Zona).join(Zona, Zona.id == Asiento.zona_id)
                       .where(Asiento.evento_id == evento_id, Asiento.id.in_(ids))).all()
    por_id = {a.id: a for a, _ in filas}
    zona_de = {a.id: z for a, z in filas}
    if len(por_id) != len(ids):
        raise _http(status.HTTP_404_NOT_FOUND, "Uno o más asientos no pertenecen al evento")
    vendidos = [a for a in ids if por_id[a].estado == VENDIDO]
    if vendidos:
        raise _http(status.HTTP_409_CONFLICT, f"Asientos no disponibles: {_etiquetas(vendidos, por_id)}")

    # 1) Redis decide quién gana (script Lua atómico, todo o nada).
    jti = str(uuid.uuid4())
    res = almacen.bloquear(evento_id, ids, usuario_id, jti, s.lock_ttl, s.max_por_usuario)
    if not res.ok:
        db.rollback()
        if res.limite_excedido:
            raise _http(status.HTTP_409_CONFLICT,
                        f"Solo puedes tener {s.max_por_usuario} asientos bloqueados a la vez en este evento "
                        f"(ya tienes {res.retenidos})")
        raise _http(status.HTTP_409_CONFLICT, f"Asientos no disponibles: {_etiquetas(res.ocupados, por_id)}")

    # 2) La BD refleja el bloqueo. El WHERE `estado <> 'VENDIDO'` cubre la carrera "se vendió justo entre mi
    #    lectura y mi escritura": si no se actualizan TODAS las filas, se deshace el bloqueo de Redis.
    valor = valor_lock(usuario_id, jti)
    try:
        actualizados = db.execute(
            update(Asiento)
            .where(Asiento.evento_id == evento_id, Asiento.id.in_(ids), Asiento.estado != VENDIDO)
            .values(estado=BLOQUEADO, bloqueado_por=usuario_id, lock_jti=jti, version=Asiento.version + 1)
            .returning(Asiento.id, Asiento.version)
            .execution_options(synchronize_session=False)
        ).all()
        if len(actualizados) != len(ids):
            db.rollback()
            almacen.liberar_si_coincide(evento_id, {a: valor for a in ids})
            raise _http(status.HTTP_409_CONFLICT, "Asientos no disponibles")
        db.commit()
    except HTTPException:
        raise
    except Exception:
        db.rollback()
        almacen.liberar_si_coincide(evento_id, {a: valor for a in ids})
        raise

    # 3) Solo ahora (todo confirmado) se firma el comprobante y se avisa a los mapas.
    #    `exp` sale del reloj de Redis, el mismo que hará vencer las llaves: token y lock caducan juntos.
    exp = res.ahora + s.lock_ttl
    token, _ = emitir_lock_token(s.lock_keys[0], evento_id=evento_id, asiento_ids=ids, usuario_id=usuario_id,
                                 exp=exp, jti=jti)
    publicar_cambios(almacen.r, evento_id, [(a, BLOQUEADO, v) for a, v in actualizados])
    asientos = [{"id": a, "zona": zona_de[a].nombre, "fila": por_id[a].fila, "numero": por_id[a].numero,
                 "precio_centavos": zona_de[a].precio_centavos} for a in ids]
    log.info("Bloqueo %s: usuario=%s evento=%s asientos=%d", jti, usuario_id, evento_id, len(ids))
    # Integración general: M4 recibe de M2 el detalle de evento y asiento de esta reserva (reservationId = jti).
    m4.notificar_reserva(ev, [por_id[a] for a in ids], jti)
    return {"lock_token": token, "exp": exp, "total_centavos": sum(x["precio_centavos"] for x in asientos),
            "asientos": asientos}


def _a_disponible(db: Session, evento_id: str, *condiciones) -> list[Cambio]:
    """UPDATE condicional BLOQUEADO → DISPONIBLE. Nunca toca un VENDIDO (y el trigger lo impediría igual)."""
    filas = db.execute(
        update(Asiento)
        .where(Asiento.evento_id == evento_id, Asiento.estado == BLOQUEADO, *condiciones)
        .values(estado=DISPONIBLE, bloqueado_por=None, lock_jti=None, version=Asiento.version + 1)
        .returning(Asiento.id, Asiento.version)
        .execution_options(synchronize_session=False)
    ).all()
    db.commit()
    return [(i, DISPONIBLE, v) for i, v in filas]


def liberar_por_dueno(db: Session, almacen: AlmacenBloqueos, token: str, usuario_id: str) -> dict[str, Any]:
    """POST /api/asientos/liberar. Se aceptan tokens expirados (soltar es inofensivo), pero SIEMPRE auténticos."""
    try:
        p = leer_lock_token(token, get_settings().lock_keys)
    except LockTokenInvalido as exc:
        raise _http(status.HTTP_400_BAD_REQUEST, exc.motivo) from None
    if p["usuario_id"] != usuario_id:
        raise _http(status.HTTP_403_FORBIDDEN, "Solo el dueño del bloqueo puede liberarlo")
    evento_id, ids = p["evento_id"], p["asiento_ids"]
    # Compare-and-delete con el valor EXACTO de este bloqueo: si el lock ya venció y otra persona tomó el asiento,
    # su llave tiene otro valor y no se toca.
    almacen.liberar_si_coincide(evento_id, {a: valor_lock(usuario_id, p["jti"]) for a in ids})
    cambios = _a_disponible(db, evento_id, Asiento.id.in_(ids), Asiento.lock_jti == p["jti"])
    publicar_cambios(almacen.r, evento_id, cambios)
    return {"evento_id": evento_id, "liberados": sorted(c[0] for c in cambios)}


# ---------------------------------------------------------------------------------------------------------------
# Reconciliación Redis → BD y barrido de expirados (RF-48)
# ---------------------------------------------------------------------------------------------------------------
def reconciliar(db: Session, almacen: AlmacenBloqueos, *, evento_id: str | None = None,
                asiento_ids: list[str] | None = None, limite: int = 5000) -> int:
    """Regresa a DISPONIBLE los BLOQUEADO cuya llave en Redis ya no existe (o ya no es de ese bloqueo).

    Carrera clave: entre leer la fila y actualizarla, otro comprador pudo bloquear el asiento. Por eso el UPDATE
    lleva `WHERE version = :leida`: si la fila cambió, el UPDATE no afecta nada y el bloqueo nuevo se respeta.
    """
    q = select(Asiento.id, Asiento.evento_id, Asiento.version, Asiento.bloqueado_por, Asiento.lock_jti).where(
        Asiento.estado == BLOQUEADO)
    if evento_id is not None:
        q = q.where(Asiento.evento_id == evento_id)
    if asiento_ids is not None:
        if not asiento_ids:
            return 0
        q = q.where(Asiento.id.in_(asiento_ids))
    filas = db.execute(q.limit(limite)).all()
    db.rollback()  # termina la transacción de lectura antes de consultar Redis

    por_evento: dict[str, list] = {}
    for f in filas:
        por_evento.setdefault(f.evento_id, []).append(f)
    total = 0
    for ev_id, lista in por_evento.items():
        actuales = almacen.valores(ev_id, [f.id for f in lista])
        vencidos = [f for f in lista
                    if not f.bloqueado_por or not f.lock_jti
                    or actuales.get(f.id) != valor_lock(f.bloqueado_por, f.lock_jti)]
        cambios: list[Cambio] = []
        for f in vencidos:
            v = db.execute(
                update(Asiento)
                .where(Asiento.id == f.id, Asiento.estado == BLOQUEADO, Asiento.version == f.version)
                .values(estado=DISPONIBLE, bloqueado_por=None, lock_jti=None, version=Asiento.version + 1)
                .returning(Asiento.version)
                .execution_options(synchronize_session=False)
            ).scalar_one_or_none()
            if v is not None:
                cambios.append((f.id, DISPONIBLE, v))
        db.commit()
        publicar_cambios(almacen.r, ev_id, cambios)
        total += len(cambios)
    return total


def barrer_expirados(db: Session, almacen: AlmacenBloqueos) -> int:
    n = reconciliar(db, almacen)
    if n:
        log.info("Barrido: %d asiento(s) regresaron a DISPONIBLE por expiración", n)
    return n


# ---------------------------------------------------------------------------------------------------------------
# Endpoints internos (M3, M4, M6)
# ---------------------------------------------------------------------------------------------------------------
def verificar_token(db: Session, almacen: AlmacenBloqueos, token: str) -> dict[str, Any]:
    """POST /internal/lock-tokens/verify.

    `valid` es seguro por omisión: solo es true si el token es auténtico, no expiró, el evento está a la venta,
    los asientos existen y el bloqueo sigue vigente (`lock_held`). `motivo` explica el primer fallo.
    """
    s = get_settings()
    resp: dict[str, Any] = {"valid": False, "motivo": None, "payload": None, "lock_held": False, "evento": None,
                            "asientos": [], "total_centavos": 0}
    motivo: str | None = None
    try:
        p = verificar_lock_token(token, s.lock_keys)
    except LockTokenExpirado as exc:
        p, motivo = exc.payload, exc.motivo
    except LockTokenInvalido as exc:
        resp["motivo"] = exc.motivo  # token falso o alterado: no se devuelve nada de su contenido
        return resp
    resp["payload"] = p

    ev = db.get(Evento, p["evento_id"])
    filas = db.execute(select(Asiento, Zona).join(Zona, Zona.id == Asiento.zona_id)
                       .where(Asiento.evento_id == p["evento_id"], Asiento.id.in_(p["asiento_ids"]))).all()
    por_id = {a.id: (a, z) for a, z in filas}
    completos = len(por_id) == len(p["asiento_ids"])

    # lock_held por asiento:
    #  * vigente: Redis guarda EXACTAMENTE "<usuario>|<jti>" y la BD dice BLOQUEADO con ese mismo jti, o
    #  * ya consumido por esta misma compra: VENDIDO con lock_jti == jti (en compras de varios asientos M4 marca
    #    uno por uno; los ya vendidos no deben invalidar la verificación de los siguientes).
    esperado = valor_lock(p["usuario_id"], p["jti"])
    redis_vals = almacen.valores(p["evento_id"], p["asiento_ids"])
    held = completos and all(
        (a.estado == VENDIDO and a.lock_jti == p["jti"])
        or (a.estado == BLOQUEADO and a.lock_jti == p["jti"] and redis_vals.get(a.id) == esperado)
        for a, _ in por_id.values())
    resp["lock_held"] = bool(held) and motivo is None

    if ev is None:
        motivo = motivo or "Evento inexistente"
    else:
        resp["evento"] = {"id": ev.id, "nombre": ev.nombre, "fecha": ev.fecha.isoformat(),
                          "hora_inicio": _hhmm(ev.hora_inicio), "hora_fin": _hhmm(ev.hora_fin)}
        if ev.estado != PUBLICADO:
            motivo = motivo or "El evento no está a la venta"
    if not completos:
        motivo = motivo or "Asientos inexistentes en el evento"
    if not resp["lock_held"]:
        motivo = motivo or "El bloqueo ya no está vigente"

    # Precios SIEMPRE desde la BD de M2 (RF-28 de M3 depende de esto): el cliente nunca dicta el total.
    resp["asientos"] = [{"id": a.id, "zona": z.nombre, "fila": a.fila, "numero": a.numero,
                         "precio_centavos": z.precio_centavos, "estado": a.estado}
                        for a, z in (por_id[i] for i in p["asiento_ids"] if i in por_id)]
    resp["total_centavos"] = sum(x["precio_centavos"] for x in resp["asientos"])
    resp["valid"] = motivo is None
    resp["motivo"] = motivo
    return resp


def liberar_interno(db: Session, almacen: AlmacenBloqueos, *, evento_id: str, asiento_ids: list[str], motivo: str,
                    lock_token: str | None, usuario_id: str | None) -> dict[str, Any]:
    """POST /internal/asientos/liberar (pago fallido). Nunca toca asientos VENDIDO."""
    s = get_settings()
    if lock_token:
        try:
            p = leer_lock_token(lock_token, s.lock_keys)
        except LockTokenInvalido as exc:
            raise _http(status.HTTP_400_BAD_REQUEST, exc.motivo) from None
        if p["evento_id"] != evento_id:
            raise _http(status.HTTP_400_BAD_REQUEST, "El lock_token no corresponde al evento")
        objetivo = [a for a in asiento_ids if a in p["asiento_ids"]]
        almacen.liberar_si_coincide(evento_id, {a: valor_lock(p["usuario_id"], p["jti"]) for a in objetivo})
        cambios = _a_disponible(db, evento_id, Asiento.id.in_(objetivo), Asiento.lock_jti == p["jti"])
        publicar_cambios(almacen.r, evento_id, cambios)
        liberados = [c[0] for c in cambios]
    else:
        # Forma mínima del contrato. Si llega `usuario_id`, solo se sueltan bloqueos de ese usuario.
        actuales = almacen.valores(evento_id, asiento_ids)
        esperados = {a: v for a, v in actuales.items()
                     if v and (usuario_id is None or separar_valor(v)[0] == usuario_id)}
        almacen.liberar_si_coincide(evento_id, esperados)
        if usuario_id is not None:
            cambios = _a_disponible(db, evento_id, Asiento.id.in_(asiento_ids), Asiento.bloqueado_por == usuario_id)
            publicar_cambios(almacen.r, evento_id, cambios)
            liberados = [c[0] for c in cambios]
        else:
            def _bloqueados() -> set[str]:
                ids = set(db.scalars(select(Asiento.id).where(Asiento.evento_id == evento_id,
                                                              Asiento.id.in_(asiento_ids),
                                                              Asiento.estado == BLOQUEADO)))
                db.rollback()
                return ids

            antes = _bloqueados()
            reconciliar(db, almacen, evento_id=evento_id, asiento_ids=asiento_ids)
            liberados = list(antes - _bloqueados())
    log.info("Liberación interna evento=%s solicitados=%d liberados=%d motivo=%r", evento_id, len(asiento_ids),
             len(liberados), motivo[:200])
    return {"evento_id": evento_id, "liberados": sorted(liberados),
            "ignorados": sorted(set(asiento_ids) - set(liberados))}


def marcar_vendido(db: Session, almacen: AlmacenBloqueos, *, evento_id: str, asiento_id: str, ticket_id: str,
                   lock_token: str | None) -> dict[str, Any]:
    """POST /internal/asientos/vendido (M4). Idempotente con el mismo ticket_id; VENDIDO es definitivo."""
    p = None
    if lock_token:
        try:
            p = leer_lock_token(lock_token, get_settings().lock_keys)
        except LockTokenInvalido as exc:
            raise _http(status.HTTP_400_BAD_REQUEST, exc.motivo) from None
        if p["evento_id"] != evento_id or asiento_id not in p["asiento_ids"]:
            raise _http(status.HTTP_400_BAD_REQUEST, "El lock_token no incluye este asiento")

    # FOR UPDATE: dos llamadas simultáneas para el mismo asiento se serializan aquí.
    a = db.execute(select(Asiento).where(Asiento.id == asiento_id, Asiento.evento_id == evento_id)
                   .with_for_update()).scalar_one_or_none()
    if a is None:
        raise _http(status.HTTP_404_NOT_FOUND, "Asiento no encontrado en el evento")
    if a.estado == VENDIDO:
        db.rollback()
        if a.ticket_id == ticket_id:
            return {"evento_id": evento_id, "asiento_id": asiento_id, "estado": VENDIDO, "ticket_id": ticket_id,
                    "version": a.version}
        raise _http(status.HTTP_409_CONFLICT, "El asiento ya fue vendido con otro boleto")

    jti = p["jti"] if p else a.lock_jti
    dueno = p["usuario_id"] if p else a.bloqueado_por
    if a.estado != BLOQUEADO or a.lock_jti != jti:
        # La venta manda (el pago ya se capturó y M4 garantiza un boleto por asiento), pero se deja rastro.
        log.warning("Venta de asiento %s sin bloqueo vigente de esa compra (estado=%s)", asiento_id, a.estado)
    a.estado, a.ticket_id, a.lock_jti, a.bloqueado_por = VENDIDO, ticket_id, jti, dueno
    a.version = a.version + 1
    try:
        db.commit()
    except IntegrityError:
        db.rollback()
        raise _http(status.HTTP_409_CONFLICT, "El ticket_id ya está asignado a otro asiento") from None

    # Después del COMMIT: el lock temporal ya no hace falta (la BD dice VENDIDO para siempre).
    almacen.forzar_liberacion(evento_id, [asiento_id])
    publicar_cambios(almacen.r, evento_id, [(asiento_id, VENDIDO, a.version)])
    log.info("Asiento %s VENDIDO (ticket %s)", asiento_id, ticket_id)
    return {"evento_id": evento_id, "asiento_id": asiento_id, "estado": VENDIDO, "ticket_id": ticket_id,
            "version": a.version}


def capacidad(db: Session, evento_id: str) -> dict[str, Any]:
    """GET /internal/eventos/{id}/capacidad (M6, dashboard de aforo)."""
    ev = db.get(Evento, uuid_o_404(evento_id))
    if ev is None:
        raise _http(status.HTTP_404_NOT_FOUND, "Evento no encontrado")
    cap, vendidos = db.execute(
        select(func.count(Asiento.id), func.count(Asiento.id).filter(Asiento.estado == VENDIDO))
        .where(Asiento.evento_id == ev.id)).one()
    return {"evento_id": ev.id, "nombre": ev.nombre, "capacidad": int(cap), "vendidos": int(vendidos)}
