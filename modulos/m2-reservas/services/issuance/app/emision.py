"""Emisión (RF-49 a RF-55), verificación (RF-56) y cambios de estado de boletos."""
import hmac
import logging
import re
import uuid
from datetime import date, datetime, time as dtime, timedelta, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from fastapi import HTTPException
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.exc import IntegrityError

from boletos_common.canonical import canonical_json

from . import clients, config, jws, outbox
from .database import SessionLocal
from .firma import EmisorNoListo, firmador
from .models import Boleto, Outbox, VerificacionOrden

log = logging.getLogger("emision")
_HEX64 = re.compile(r"^[0-9a-f]{64}$")

try:
    _TZ = ZoneInfo(config.ZONA_HORARIA)
except ZoneInfoNotFoundError:  # imagen sin tzdata: CDMX es UTC-6 fijo desde 2022
    _TZ = timezone(timedelta(hours=-6), "CST")


def ahora() -> datetime:
    return datetime.now(timezone.utc)


def respuesta(b: Boleto) -> dict:
    return {"ticket_id": b.ticket_id, "jws": b.jws, "payload_hash": b.payload_hash, "estado": b.estado}


def fin_evento(fecha: str, hora_inicio: str, hora_fin: str) -> datetime:
    """Fin del evento en UTC. Si termina "antes" de empezar (p. ej. 22:00–01:00) cruza la medianoche."""
    d = date.fromisoformat(str(fecha)[:10])
    inicio, fin = dtime.fromisoformat(str(hora_inicio)), dtime.fromisoformat(str(hora_fin))
    termino = datetime.combine(d, fin, tzinfo=_TZ)
    if fin <= inicio:
        termino += timedelta(days=1)
    return termino.astimezone(timezone.utc)


# --------------------------------------------------------------------------- comprobaciones (RF-49)


def _orden_pagada(orden_id: str) -> dict:
    """Pregunta a M3 el estado real del pago: no confiamos en quien nos pide emitir."""
    try:
        orden = clients.obtener_orden(orden_id)
    except clients.ErrorServicio as exc:
        if exc.status == 404:
            raise HTTPException(404, "La orden no existe en el servicio de pagos") from exc
        log.warning("No se pudo consultar la orden %s en M3: %s", orden_id, exc)
        raise HTTPException(503, "No se pudo consultar la orden con el servicio de pagos") from exc
    if orden.get("orden_id") != orden_id:
        raise HTTPException(502, "Respuesta inconsistente del servicio de pagos")
    if orden.get("estado") != "PAGADA":
        raise HTTPException(409, "La orden no está pagada; no se emite el boleto")
    if not isinstance(orden.get("asiento_ids"), list) or not isinstance(orden.get("payment_intent_id"), str):
        raise HTTPException(502, "Respuesta incompleta del servicio de pagos")
    return orden


def _verificar_lock(orden: dict, asiento_id: str, orden_ya_verificada: bool) -> dict:
    """Verifica con M2 que el lock (firmado con LOCK_HMAC_KEY) respalda este asiento para este usuario."""
    try:
        info = clients.verificar_lock(str(orden.get("lock_token") or ""))
    except clients.ErrorServicio as exc:
        log.warning("No se pudo verificar el lock con M2: %s", exc)
        raise HTTPException(503, "No se pudo verificar el bloqueo con el catálogo") from exc
    if info.get("valid") is not True:
        raise HTTPException(409, f"El bloqueo de la orden no es válido: {info.get('motivo') or 'firma o vigencia'}")
    payload = info.get("payload") if isinstance(info.get("payload"), dict) else {}
    lock_asientos = [str(a) for a in payload.get("asiento_ids") or []]
    if (str(payload.get("usuario_id")) != str(orden["usuario_id"])
            or str(payload.get("evento_id")) != str(orden["evento_id"])
            or set(lock_asientos) != {str(a) for a in orden["asiento_ids"]}
            or asiento_id not in lock_asientos):
        raise HTTPException(409, "El bloqueo no corresponde a la orden (usuario, evento o asientos)")
    # El lock debe seguir retenido, salvo que ya lo hayamos comprobado para otro asiento de ESTA orden:
    # al venderse ese asiento M2 puede haber soltado parte del lock en Redis.
    if info.get("lock_held") is not True and not orden_ya_verificada:
        raise HTTPException(409, "El bloqueo de asientos ya no está retenido")
    asiento = next((a for a in info.get("asientos") or [] if isinstance(a, dict) and str(a.get("id")) == asiento_id),
                   None)
    if asiento is None or asiento.get("estado") != "BLOQUEADO":
        raise HTTPException(409, "El asiento no está bloqueado para esta compra")
    evento = info.get("evento") if isinstance(info.get("evento"), dict) else {}
    if str(evento.get("id")) != str(orden["evento_id"]):
        raise HTTPException(502, "Respuesta inconsistente del catálogo (evento)")
    return {"evento": evento, "asiento": asiento}


def _identity_hash(usuario_id: str) -> str:
    try:
        valor = clients.identity_hash(usuario_id)
    except clients.ErrorServicio as exc:
        log.warning("No se pudo obtener identity_hash de M1: %s", exc)
        raise HTTPException(503, "No se pudo obtener la identidad del titular") from exc
    if not _HEX64.fullmatch(valor):
        raise HTTPException(502, "identity_hash con formato inesperado")
    return valor


def construir_payload(*, ticket_id: str, identity_hash: str, evento: dict, asiento: dict, orden_id: str,
                      payment_intent_id: str, iat: int, exp: int) -> dict:
    """RF-50: payload exactamente como en el contrato.

    `sub` es el identity_hash (HMAC con PEPPER de M1), no el user_id ni el correo: el QR no expone datos
    personales y aun así liga el boleto a su titular.
    """
    return {
        "v": config.VERSION_PAYLOAD, "iss": config.ISSUER, "aud": config.AUDIENCE, "jti": ticket_id,
        "sub": identity_hash,
        # Minimización de datos: el JWS viaja dentro del QR, así que solo lleva lo que la puerta necesita
        # verificar. Nombre/fecha del evento y el PaymentIntent quedan en la BD y en el `resumen` de la wallet.
        # Esto además fija el tamaño del QR (≈ versión 21) sin importar qué tan largo sea el nombre del evento;
        # con el payload completo llegaba a versión 23, que los lectores en navegador (jsQR) no decodifican.
        "evt": {"id": str(evento["id"])},
        "seat": {"id": str(asiento["id"]), "zona": str(asiento["zona"]), "fila": str(asiento["fila"]),
                 "numero": int(asiento["numero"])},
        "pay": {"orden_id": orden_id},
        "iat": iat, "nbf": iat, "exp": exp,
    }


# --------------------------------------------------------------------------- emisión


def _existente(db, evento_id: str, asiento_id: str) -> Boleto | None:
    return db.scalar(select(Boleto).where(Boleto.evento_id == evento_id, Boleto.asiento_id == asiento_id))


def _idempotente_o_conflicto(b: Boleto, orden_id: str) -> tuple[dict, bool]:
    # RF-54: mismo asiento y misma orden → el MISMO boleto y JWS guardados (no se vuelve a firmar).
    if b.orden_id == orden_id:
        return respuesta(b), False
    # RF-55: el asiento ya pertenece a otra orden.
    raise HTTPException(409, "El asiento ya tiene un boleto emitido para otra orden")


def emitir(orden_id: str, asiento_id: str) -> tuple[dict, bool]:
    """Devuelve (respuesta, es_nuevo)."""
    if not firmador.listo():
        raise HTTPException(503, "El emisor aún no tiene certificado de la PKI; reintenta en unos segundos")
    orden = _orden_pagada(orden_id)
    if asiento_id not in [str(a) for a in orden["asiento_ids"]]:
        raise HTTPException(400, "El asiento no pertenece a la orden")
    evento_id = str(orden["evento_id"])

    with SessionLocal() as db:
        existente = _existente(db, evento_id, asiento_id)
        if existente is not None:
            return _idempotente_o_conflicto(existente, orden_id)
        ya_verificada = db.get(VerificacionOrden, orden_id) is not None

    lock = _verificar_lock(orden, asiento_id, ya_verificada)
    identity_hash = _identity_hash(str(orden["usuario_id"]))

    t = ahora()
    iat = int(t.timestamp())
    try:
        fin = fin_evento(lock["evento"]["fecha"], lock["evento"]["hora_inicio"], lock["evento"]["hora_fin"])
    except (KeyError, TypeError, ValueError) as exc:
        raise HTTPException(502, "Datos del evento incompletos en el catálogo") from exc
    exp = int(fin.timestamp()) + config.VIGENCIA_EXTRA_SEGUNDOS
    if exp <= iat:
        raise HTTPException(409, "El evento ya terminó; no se emiten boletos")

    ticket_id = str(uuid.uuid4())  # RF-51: identificador aleatorio no adivinable
    try:
        payload = construir_payload(ticket_id=ticket_id, identity_hash=identity_hash, evento=lock["evento"],
                                    asiento=lock["asiento"], orden_id=orden_id,
                                    payment_intent_id=orden["payment_intent_id"], iat=iat, exp=exp)
    except (KeyError, TypeError, ValueError) as exc:
        raise HTTPException(502, "Datos del asiento incompletos en el catálogo") from exc
    try:
        token, kid = firmador.firmar(payload)
    except EmisorNoListo as exc:
        raise HTTPException(503, "El emisor aún no tiene certificado de la PKI") from exc

    boleto = Boleto(
        ticket_id=ticket_id, orden_id=orden_id, evento_id=evento_id, asiento_id=asiento_id,
        usuario_id=str(orden["usuario_id"]), identity_hash=identity_hash,
        payment_intent_id=orden["payment_intent_id"], payload_json=canonical_json(payload).decode("utf-8"),
        payload_hash=jws.payload_hash(payload), jws=token, kid=kid, estado="ACTIVO", emitido_en=t,
        valido_desde=datetime.fromtimestamp(iat, timezone.utc), expira_en=datetime.fromtimestamp(exp, timezone.utc),
        actualizado_en=t,
    )
    ev = lock["evento"]
    resumen = {"evento": str(ev["nombre"]), "fecha": str(ev["fecha"])[:10], "inicio": str(ev["hora_inicio"])[:5],
               "zona": payload["seat"]["zona"], "fila": payload["seat"]["fila"], "numero": payload["seat"]["numero"]}
    with SessionLocal() as db:
        # Todo el bloque va dentro del try: el UNIQUE puede saltar en cualquier flush (el INSERT de
        # verificacion_orden fuerza un autoflush del boleto), no solo en el commit.
        try:
            db.add(boleto)
            db.flush()
            if not ya_verificada:
                db.execute(pg_insert(VerificacionOrden).values(
                    orden_id=orden_id, usuario_id=str(orden["usuario_id"]), evento_id=evento_id,
                    asiento_ids=[str(a) for a in orden["asiento_ids"]], verificado_en=t,
                ).on_conflict_do_nothing(index_elements=["orden_id"]))
            # Outbox en la misma transacción: o queda el boleto con sus avisos, o no queda nada.
            db.add(Outbox(ticket_id=ticket_id, destino="catalogo.vendido", estado="PENDIENTE", intentos=0,
                          payload={"evento_id": evento_id, "asiento_id": asiento_id, "ticket_id": ticket_id,
                                   "lock_token": str(orden.get("lock_token") or "")},
                          proximo_intento=t, creado_en=t))
            db.add(Outbox(ticket_id=ticket_id, destino="wallet.boleto", estado="PENDIENTE", intentos=0,
                          payload={"usuario_id": str(orden["usuario_id"]), "ticket_id": ticket_id, "jws": token,
                                   "estado": "ACTIVO", "resumen": resumen},
                          proximo_intento=t, creado_en=t))
            db.commit()
        except IntegrityError:
            # Carrera: otra petición insertó el mismo (evento, asiento) primero. La restricción UNIQUE decide.
            db.rollback()
            existente = _existente(db, evento_id, asiento_id)
            if existente is None:
                raise HTTPException(409, "No se pudo registrar el boleto; reintenta") from None
            return _idempotente_o_conflicto(existente, orden_id)
    log.info("Boleto %s emitido (orden %s, asiento %s)", ticket_id, orden_id, asiento_id)
    outbox.avisar()
    return respuesta(boleto), True


# --------------------------------------------------------------------------- verificación (RF-56)


def _motivo_claims(payload: dict, t: int) -> str | None:
    if payload.get("v") != config.VERSION_PAYLOAD:
        return "Versión de boleto no soportada"
    if payload.get("iss") != config.ISSUER:
        return "Emisor (iss) inválido"
    if payload.get("aud") != config.AUDIENCE:
        return "Audiencia (aud) inválida"
    nbf, exp = payload.get("nbf"), payload.get("exp")
    if not isinstance(nbf, int) or isinstance(nbf, bool) or not isinstance(exp, int) or isinstance(exp, bool):
        return "Claims nbf/exp ausentes o inválidos"
    if nbf > t + config.NBF_TOLERANCIA_SEGUNDOS:
        return "El boleto aún no es válido (nbf)"
    if t >= exp:
        return "El boleto expiró (exp)"
    if not isinstance(payload.get("jti"), str):
        return "Boleto sin identificador (jti)"
    return None


def verificar(token: str) -> dict:
    """Firma → header → claims → estado en BD. Responde siempre 200 con `valido` y el motivo."""
    try:
        _, payload = jws.verificar_compacto(token, firmador.publica, config.JWS_TYP)
    except jws.JWSInvalido as exc:
        # Si la firma no verifica no devolvemos el payload: su contenido no es confiable.
        return {"valido": False, "motivo": str(exc), "estado": None, "payload": None}

    motivo = _motivo_claims(payload, int(ahora().timestamp()))
    jti = payload.get("jti")
    with SessionLocal() as db:
        b = db.get(Boleto, jti) if isinstance(jti, str) else None
    estado = b.estado if b is not None else None
    if motivo is None:
        if b is None:
            motivo = "Boleto no registrado por el emisor"
        elif not hmac.compare_digest(b.jws.encode(), token.encode()):
            # Cubre la maleabilidad de ECDSA: (r, n−s) también verifica, pero no es el JWS que emitimos.
            motivo = "El JWS no coincide con el boleto emitido"
        elif not hmac.compare_digest(b.payload_hash, jws.payload_hash(payload)):
            motivo = "El hash del payload no coincide con el registrado"
        elif b.estado != "ACTIVO":
            motivo = f"Boleto {b.estado}"
    if motivo is not None:
        return {"valido": False, "motivo": motivo, "estado": estado, "payload": payload}
    return {"valido": True, "motivo": "Boleto válido", "estado": estado, "payload": payload}


# --------------------------------------------------------------------------- estado


def cambiar_estado(ticket_id: str, estado: str) -> dict:
    """ACTIVO → USADO | CANCELADO. Repetir el mismo estado es idempotente; USADO y CANCELADO son finales."""
    with SessionLocal() as db:
        b = db.get(Boleto, ticket_id, with_for_update=True)
        if b is None:
            raise HTTPException(404, "Boleto no encontrado")
        if b.estado == estado:
            return {"ticket_id": b.ticket_id, "estado": b.estado}
        if b.estado != "ACTIVO":
            raise HTTPException(409, f"Transición de estado inválida: {b.estado} → {estado}")
        t = ahora()
        b.estado, b.actualizado_en = estado, t
        db.add(Outbox(ticket_id=ticket_id, destino="wallet.estado", estado="PENDIENTE", intentos=0,
                      payload={"ticket_id": ticket_id, "estado": estado}, proximo_intento=t, creado_en=t))
        db.commit()
        resultado = {"ticket_id": b.ticket_id, "estado": b.estado}
    outbox.avisar()
    return resultado
