"""Lógica de negocio de M3: handshake, orden cifrada, intento de pago, webhook y efectos posteriores.

Regla general: el estado de la orden se decide y se guarda en una transacción de BD; las llamadas a otros
servicios (M4 emitir, M2 liberar) ocurren DESPUÉS del commit y quedan registradas para reintentarse.
Así una caída de M4 nunca deja un pago confirmado sin rastro.
"""
import hashlib
import json
import logging
import re
import secrets
import threading
import time
import uuid
from datetime import datetime, timedelta, timezone

from boletos_common.encoding import b64u
from cryptography.exceptions import InvalidTag
from fastapi import HTTPException
from pydantic import ValidationError
from sqlalchemy import delete, func, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.orm import Session

from . import clients, config, crypto
from .database import SessionLocal
from .models import PAGADA, PENDIENTE, RECHAZADA, EmisionBoleto, EventoWebhook, Handshake, OrdenPago, TransaccionPago
from .schemas import OrdenClaro

log = logging.getLogger("pagos")

EVT_EXITO = "payment_intent.succeeded"
EVT_FALLO = "payment_intent.payment_failed"


def ahora() -> datetime:
    return datetime.now(timezone.utc)


def _dormir(segundos: float) -> None:
    """Aislado para que las pruebas no esperen de verdad."""
    time.sleep(segundos)


def _backoff(intentos: int) -> timedelta:
    return timedelta(seconds=min(config.REINTENTO_TOPE_SEGUNDOS, 5 * 2 ** min(intentos, 10)))


# =========================================================================== RF-26: handshake


def crear_handshake(db: Session, usuario_id: str, client_public_key: str) -> dict:
    try:
        raw = crypto.b64u_estricto(client_public_key, "client_public_key")
        publica_cliente = crypto.cargar_publica_cliente(raw)
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc

    t = ahora()
    activos = db.scalar(
        select(func.count()).select_from(Handshake).where(
            Handshake.usuario_id == usuario_id, Handshake.usado_en.is_(None), Handshake.expira_en > t)
    )
    if activos >= config.HANDSHAKES_ACTIVOS_MAX:
        raise HTTPException(429, "Demasiados handshakes activos; espera unos minutos")

    handshake_id = str(uuid.uuid4())
    publica_servidor, salt, k = crypto.acuerdo_ecdh(publica_cliente)
    expira = t + timedelta(seconds=config.HANDSHAKE_TTL_SEGUNDOS)
    db.add(Handshake(id=handshake_id, usuario_id=usuario_id, creado_en=t, expira_en=expira,
                     clave_cifrada=crypto.sellar_clave_sesion(k, handshake_id, usuario_id)))
    db.commit()
    return {"handshake_id": handshake_id, "server_public_key": b64u(publica_servidor), "salt": b64u(salt),
            "expires_at": expira.isoformat()}


# =========================================================================== RF-27/RF-28: orden


def _verificar_lock(lock_token: str, usuario_id: str, *, cantidad: int | None = None,
                    asientos_esperados: list[str] | None = None) -> dict:
    """Pregunta a M2 por el lock y aplica las reglas de M3. Devuelve evento, asientos y total oficial."""
    try:
        info = clients.verificar_lock(lock_token)
    except clients.ErrorServicio as exc:
        log.warning("No se pudo verificar el lock con M2: %s", exc)
        raise HTTPException(503, "No se pudo verificar el bloqueo de asientos con el catálogo") from exc

    if info.get("valid") is not True:
        raise HTTPException(400, f"Bloqueo de asientos inválido: {info.get('motivo') or 'firma o vigencia'}")
    payload = info.get("payload") if isinstance(info.get("payload"), dict) else {}
    # El lock está firmado por M2 con el usuario que bloqueó: nadie puede pagar el bloqueo de otro.
    if str(payload.get("usuario_id")) != usuario_id:
        raise HTTPException(403, "El bloqueo de asientos pertenece a otro usuario")
    if info.get("lock_held") is not True:
        raise HTTPException(409, "El bloqueo de asientos ya no está vigente; vuelve a seleccionarlos")
    exp = payload.get("exp")
    if not isinstance(exp, int) or isinstance(exp, bool) or exp <= int(time.time()):
        raise HTTPException(409, "El bloqueo de asientos expiró; vuelve a seleccionarlos")

    asiento_ids = payload.get("asiento_ids")
    if (not isinstance(asiento_ids, list) or not 1 <= len(asiento_ids) <= config.MAX_ASIENTOS
            or len({str(a) for a in asiento_ids}) != len(asiento_ids)):
        raise HTTPException(400, "El bloqueo de asientos no contiene una lista válida de asientos")
    asiento_ids = [str(a) for a in asiento_ids]
    if cantidad is not None and cantidad != len(asiento_ids):
        raise HTTPException(400, "La cantidad no coincide con el número de asientos bloqueados")
    if asientos_esperados is not None and set(asientos_esperados) != set(asiento_ids):
        raise HTTPException(409, "El bloqueo ya no corresponde a los asientos de la orden")

    evento = info.get("evento") if isinstance(info.get("evento"), dict) else {}
    if str(evento.get("id")) != str(payload.get("evento_id")):
        raise HTTPException(502, "Respuesta del catálogo inconsistente (evento)")

    # RF-28: el total se calcula aquí, asiento por asiento, con los precios oficiales de M2.
    # Lo que el cliente haya mandado como precio o total se ignora por completo.
    por_id = {str(a.get("id")): a for a in (info.get("asientos") or []) if isinstance(a, dict)}
    asientos, total = [], 0
    for aid in asiento_ids:
        a = por_id.get(aid)
        precio = a.get("precio_centavos") if a else None
        if not isinstance(precio, int) or isinstance(precio, bool) or precio < 0:
            raise HTTPException(502, "Respuesta del catálogo inconsistente (precios)")
        total += precio
        asientos.append({"id": aid, "zona": a.get("zona"), "fila": a.get("fila"), "numero": a.get("numero"),
                         "precio_centavos": precio})
    total_m2 = info.get("total_centavos")
    if total_m2 is not None and total_m2 != total:
        # Si M2 y la suma por asiento no cuadran preferimos fallar cerrado que cobrar mal.
        raise HTTPException(502, "Respuesta del catálogo inconsistente (total)")

    evento_min = {k: evento.get(k) for k in ("id", "nombre", "fecha", "hora_inicio", "hora_fin")}
    evento_min["id"] = str(evento_min["id"])
    return {"payload": payload, "evento": evento_min, "asiento_ids": asiento_ids, "asientos": asientos,
            "total": total, "exp": exp}


def boletos_de(db: Session, orden_id: str) -> list[str]:
    return list(db.scalars(
        select(EmisionBoleto.ticket_id)
        .where(EmisionBoleto.orden_id == orden_id, EmisionBoleto.estado == "EMITIDO")
        .order_by(EmisionBoleto.id)
    ))


def orden_publica(orden: OrdenPago, boletos: list[str] | None = None) -> dict:
    datos = {"orden_id": orden.id, "estado": orden.estado, "total_centavos": orden.total_centavos,
             "moneda": orden.moneda, "evento": orden.evento, "asientos": orden.asientos}
    if boletos is not None:
        datos["boletos"] = boletos
    return datos


def _consumir_handshake(db: Session, handshake_id: str, usuario_id: str) -> bytes:
    """Marca el handshake como usado y devuelve K. Se hace ANTES de descifrar y se confirma en BD:
    si el descifrado falla el handshake igual queda quemado (un intento por llave, sin oráculo)."""
    hs = db.execute(select(Handshake).where(Handshake.id == handshake_id).with_for_update()).scalar_one_or_none()
    # Mismo 404 si no existe o es de otro usuario: no revelamos ids ajenos.
    if hs is None or hs.usuario_id != usuario_id:
        db.rollback()
        raise HTTPException(404, "Handshake no encontrado")
    if hs.usado_en is not None or hs.clave_cifrada is None:
        db.rollback()
        raise HTTPException(409, "El handshake ya fue utilizado; inicia uno nuevo")
    if hs.expira_en <= ahora():
        db.rollback()
        raise HTTPException(400, "El handshake expiró; inicia uno nuevo")
    k = crypto.abrir_clave_sesion(hs.clave_cifrada, hs.id, usuario_id)
    hs.usado_en = ahora()
    hs.clave_cifrada = None  # la llave de sesión deja de existir en reposo
    db.commit()
    return k


def crear_orden(db: Session, usuario_id: str, handshake_id: str, iv_b64: str, ct_b64: str) -> tuple[dict, bool]:
    """Devuelve (orden, es_nueva)."""
    try:
        iv = crypto.b64u_estricto(iv_b64, "iv")
        ciphertext = crypto.b64u_estricto(ct_b64, "ciphertext")
    except ValueError as exc:
        raise HTTPException(400, str(exc)) from exc
    # GCM con IV de 96 bits es el modo recomendado (NIST SP 800-38D); el tag ocupa los últimos 16 bytes.
    if len(iv) != 12:
        raise HTTPException(400, "El iv debe medir 12 bytes")
    if len(ciphertext) < 17:
        raise HTTPException(400, "ciphertext demasiado corto")

    k = _consumir_handshake(db, handshake_id, usuario_id)
    try:
        claro = crypto.descifrar_orden(k, iv, ciphertext, crypto.aad_orden(handshake_id, usuario_id))
    except InvalidTag as exc:
        raise HTTPException(400, "No se pudo descifrar la orden: datos alterados o AAD incorrecta") from exc
    try:
        datos = OrdenClaro.model_validate_json(claro)
    except ValidationError as exc:
        raise HTTPException(400, "El contenido descifrado de la orden no es válido") from exc

    lock = _verificar_lock(datos.lock_token, usuario_id, cantidad=datos.cantidad)
    lock_hash = hashlib.sha256(datos.lock_token.encode()).hexdigest()

    existente = db.scalar(select(OrdenPago).where(OrdenPago.lock_hash == lock_hash,
                                                  OrdenPago.estado.in_([PENDIENTE, PAGADA])))
    if existente is not None:
        if existente.usuario_id == usuario_id and existente.estado == PENDIENTE:
            return orden_publica(existente), False  # reintento del cliente: misma orden
        raise HTTPException(409, "Ya existe una orden pagada para este bloqueo de asientos")

    t = ahora()
    orden = OrdenPago(
        id=str(uuid.uuid4()), usuario_id=usuario_id, handshake_id=handshake_id, email=str(datos.email),
        tipo_boleto=datos.tipo_boleto, cantidad=datos.cantidad, evento_id=lock["evento"]["id"],
        asiento_ids=lock["asiento_ids"], evento=lock["evento"], asientos=lock["asientos"],
        total_centavos=lock["total"], moneda=config.MONEDA, estado=PENDIENTE, lock_token=datos.lock_token,
        lock_hash=lock_hash, lock_exp=lock["exp"], creado_en=t, actualizado_en=t,
    )
    db.add(orden)
    try:
        db.commit()
    except IntegrityError as exc:
        db.rollback()
        raise HTTPException(409, "Ya existe una orden activa para este bloqueo de asientos") from exc
    log.info("Orden %s creada (%d asientos, total %d centavos)", orden.id, orden.cantidad, orden.total_centavos)
    return orden_publica(orden), True


def orden_del_usuario(db: Session, orden_id: str, usuario_id: str) -> OrdenPago:
    orden = db.get(OrdenPago, orden_id)
    if orden is None or orden.usuario_id != usuario_id:
        raise HTTPException(404, "Orden no encontrada")
    return orden


# =========================================================================== RF-29/RF-30: intento


def _respuesta_intento(tx: TransaccionPago) -> dict:
    datos = {"modo": tx.modo, "client_secret": crypto.abrir_secreto(tx.client_secret_cifrado, f"client-secret|{tx.id}"),
             "payment_intent_id": tx.payment_intent_id}
    if tx.modo == "stripe":
        datos["publishable_key"] = config.stripe_publishable_key()
    return datos


def crear_intento(db: Session, usuario_id: str, orden_id: str) -> dict:
    orden = orden_del_usuario(db, orden_id, usuario_id)
    if orden.estado != PENDIENTE:
        raise HTTPException(409, "La orden ya no está pendiente de pago")
    tx = db.scalar(select(TransaccionPago).where(TransaccionPago.orden_id == orden.id))
    if tx is not None:
        return _respuesta_intento(tx)  # idempotente: nunca dos intentos (dos cobros) por orden

    # Antes de pedir dinero confirmamos que los asientos siguen bloqueados para este usuario.
    _verificar_lock(orden.lock_token, usuario_id, asientos_esperados=orden.asiento_ids)

    modo = config.modo()
    if modo == "stripe":
        try:
            pi = clients.stripe_crear_intento(monto_centavos=orden.total_centavos, moneda=orden.moneda,
                                              orden_id=orden.id, usuario_id=orden.usuario_id,
                                              idempotency_key=f"orden-{orden.id}")
        except clients.ErrorServicio as exc:
            log.error("Stripe rechazó la creación del PaymentIntent: %s", exc)
            raise HTTPException(502, "No se pudo crear el intento de pago con Stripe") from exc
    else:
        pi_id = "pi_sim_" + secrets.token_hex(12)
        pi = {"id": pi_id, "client_secret": f"{pi_id}_secret_{secrets.token_urlsafe(18)}"}

    t = ahora()
    tx_id = str(uuid.uuid4())
    tx = TransaccionPago(id=tx_id, orden_id=orden.id, payment_intent_id=pi["id"], modo=modo,
                         monto_centavos=orden.total_centavos, moneda=orden.moneda, estado="CREADO",
                         client_secret_cifrado=crypto.sellar_secreto(pi["client_secret"], f"client-secret|{tx_id}"),
                         creado_en=t, actualizado_en=t)
    db.add(tx)
    try:
        db.commit()
    except IntegrityError as exc:
        # Dos peticiones simultáneas: gana la primera y la segunda devuelve el mismo intento.
        db.rollback()
        tx = db.scalar(select(TransaccionPago).where(TransaccionPago.orden_id == orden.id))
        if tx is None:
            raise HTTPException(409, "No se pudo registrar el intento de pago") from exc
    return _respuesta_intento(tx)


# =========================================================================== RF-31/RF-32/RF-33: webhook


def _aplicar_evento(db: Session, tipo: str, obj: dict) -> tuple[str, str | None, str | None]:
    """Aplica un evento ya autenticado. Devuelve (resultado, orden_id, acción posterior)."""
    if tipo not in (EVT_EXITO, EVT_FALLO):
        return "ignorado_tipo", None, None
    pi_id = obj.get("id")
    if not isinstance(pi_id, str):
        return "ignorado_sin_payment_intent", None, None
    tx = db.execute(select(TransaccionPago).where(TransaccionPago.payment_intent_id == pi_id)
                    .with_for_update()).scalar_one_or_none()
    if tx is None:
        return "ignorado_pi_desconocido", None, None
    # Doble llave para ubicar la orden: el payment_intent_id que registramos Y la metadata que pusimos.
    metadata = obj.get("metadata") if isinstance(obj.get("metadata"), dict) else {}
    if metadata.get("orden_id") != tx.orden_id:
        log.warning("Evento de %s con metadata.orden_id que no coincide", pi_id)
        return "ignorado_metadata_no_coincide", tx.orden_id, None

    orden = db.get(OrdenPago, tx.orden_id, with_for_update=True)
    if orden.estado != PENDIENTE:
        if tipo == EVT_EXITO and orden.estado == RECHAZADA:
            log.error("Pago exitoso para la orden %s ya RECHAZADA: requiere reembolso manual", orden.id)
        return f"sin_cambio_{orden.estado.lower()}", orden.id, None

    t = ahora()
    if tipo == EVT_EXITO:
        monto = obj.get("amount_received", obj.get("amount"))
        moneda = str(obj.get("currency") or "").upper()
        # Defensa extra: solo marcamos PAGADA si se cobró exactamente lo que calculó el servidor.
        if monto != orden.total_centavos or moneda != orden.moneda:
            log.error("Monto/moneda del pago no coincide con la orden %s", orden.id)
            return "rechazado_monto_no_coincide", orden.id, None
        orden.estado, orden.pagado_en, orden.actualizado_en = PAGADA, t, t
        tx.estado, tx.actualizado_en = "EXITOSO", t
        for aid in orden.asiento_ids:
            db.add(EmisionBoleto(orden_id=orden.id, asiento_id=aid, estado=PENDIENTE, intentos=0,
                                 proximo_intento=t, actualizado_en=t))
        return "pagada", orden.id, "emitir"

    orden.estado, orden.actualizado_en = RECHAZADA, t
    orden.liberacion_proximo = t
    tx.estado, tx.actualizado_en = "FALLIDO", t
    return "rechazada", orden.id, "liberar"


def procesar_webhook(body: bytes, firma: str | None) -> dict:
    """Manejador ÚNICO del webhook: lo usan Stripe (HTTP) y la confirmación simulada."""
    if len(body) > config.WEBHOOK_MAX_BYTES:
        raise HTTPException(413, "Cuerpo del webhook demasiado grande")
    try:
        # RF-31: la firma se verifica sobre los bytes crudos ANTES de interpretar el JSON.
        crypto.verificar_firma_webhook(body, firma, config.webhook_secret())
    except crypto.FirmaWebhookInvalida as exc:
        log.warning("Webhook rechazado: %s", exc)
        raise HTTPException(400, str(exc)) from exc
    try:
        evento = json.loads(body)
    except ValueError as exc:
        raise HTTPException(400, "El cuerpo del webhook no es JSON válido") from exc
    evt_id = evento.get("id") if isinstance(evento, dict) else None
    tipo = evento.get("type") if isinstance(evento, dict) else None
    if not isinstance(evt_id, str) or not 1 <= len(evt_id) <= 255 or not isinstance(tipo, str):
        raise HTTPException(400, "Evento de webhook sin id o type")
    data = evento.get("data") if isinstance(evento.get("data"), dict) else {}
    obj = data.get("object") if isinstance(data.get("object"), dict) else {}

    with SessionLocal() as db:
        registro = EventoWebhook(id=evt_id, tipo=tipo[:100], resultado="procesando",
                                 payment_intent_id=obj.get("id") if isinstance(obj.get("id"), str) else None,
                                 payload_sha256=hashlib.sha256(body).hexdigest(), recibido_en=ahora())
        db.add(registro)
        try:
            # RF-32: la PK única hace la idempotencia atómica, incluso con dos entregas simultáneas
            # (la segunda espera el candado del índice y luego choca).
            db.flush()
        except IntegrityError:
            db.rollback()
            log.info("Webhook %s duplicado: se ignora", evt_id)
            return {"recibido": True, "duplicado": True}
        resultado, orden_id, accion = _aplicar_evento(db, tipo, obj)
        registro.resultado, registro.orden_id = resultado, orden_id
        db.commit()  # el evento y el cambio de estado se confirman juntos (todo o nada)

    log.info("Webhook %s (%s) → %s", evt_id, tipo, resultado)
    if accion == "emitir":
        emitir_boletos_orden(orden_id)
    elif accion == "liberar":
        liberar_asientos_orden(orden_id)
    return {"recibido": True, "duplicado": False, "resultado": resultado, "orden_id": orden_id}


# =========================================================================== confirmación simulada


def construir_evento_simulado(tx: TransaccionPago, orden: OrdenPago, exito: bool) -> tuple[bytes, str]:
    """Evento con la forma de Stripe, firmado con STRIPE_WEBHOOK_SECRET igual que lo haría Stripe."""
    t = int(time.time())
    obj = {
        "id": tx.payment_intent_id, "object": "payment_intent", "amount": orden.total_centavos,
        "amount_received": orden.total_centavos if exito else 0, "currency": orden.moneda.lower(),
        "status": "succeeded" if exito else "requires_payment_method",
        "metadata": {"orden_id": orden.id, "usuario_id": orden.usuario_id},
        "last_payment_error": None if exito else {
            "code": "card_declined", "decline_code": "generic_decline", "message": "La tarjeta fue rechazada"},
    }
    evento = {"id": "evt_sim_" + secrets.token_hex(12), "object": "event", "api_version": "2024-06-20",
              "created": t, "livemode": False, "type": EVT_EXITO if exito else EVT_FALLO, "data": {"object": obj}}
    body = json.dumps(evento, separators=(",", ":")).encode()
    return body, crypto.firmar_webhook(body, config.webhook_secret(), t)


def confirmar_simulado(db: Session, usuario_id: str, orden_id: str, numero_tarjeta: str) -> dict:
    if config.modo() != "simulado":
        raise HTTPException(403, "La confirmación simulada solo existe en modo simulado")
    # El número de tarjeta nunca se guarda ni se registra en logs; solo elige el resultado de la simulación.
    numero = re.sub(r"[\s-]", "", numero_tarjeta)
    if not re.fullmatch(r"\d{12,19}", numero):
        raise HTTPException(400, "Número de tarjeta inválido")
    if numero == config.TARJETA_EXITO:
        exito = True
    elif numero == config.TARJETA_RECHAZO:
        exito = False
    else:
        raise HTTPException(400, "Tarjeta de prueba no reconocida: usa 4242424242424242 o 4000000000000002")

    orden = orden_del_usuario(db, orden_id, usuario_id)
    if orden.estado != PENDIENTE:
        raise HTTPException(409, "La orden ya fue procesada")
    tx = db.scalar(select(TransaccionPago).where(TransaccionPago.orden_id == orden.id))
    if tx is None:
        raise HTTPException(409, "Primero crea el intento de pago (POST /api/pagos/intentos)")
    body, firma = construir_evento_simulado(tx, orden, exito)
    db.rollback()  # cerramos la transacción de lectura antes de procesar en otra sesión

    # Se entrega al MISMO manejador del webhook (misma verificación de firma, idempotencia y transición).
    # Se invoca en proceso en lugar de un POST HTTP a nosotros mismos para no depender de la URL pública.
    resultado = procesar_webhook(body, firma)

    db.expire_all()
    orden = db.get(OrdenPago, orden_id)
    return {"orden_id": orden.id, "estado": orden.estado, "payment_intent_id": tx.payment_intent_id,
            "evento_webhook": resultado.get("resultado"), "boletos": boletos_de(db, orden.id)}


# =========================================================================== efectos posteriores (RF-33)


def _emitir_uno(emision_id: int, orden_id: str, asiento_id: str, intentos: int) -> bool:
    ultimo: clients.ErrorServicio | None = None
    hechos = 0
    for i in range(intentos):
        hechos += 1
        try:
            resp = clients.emitir_boleto(orden_id, asiento_id)
        except clients.ErrorServicio as exc:
            ultimo = exc
            if not exc.reintentable:
                break
            if i < intentos - 1:
                _dormir(config.EMISION_ESPERA_BASE * 2 ** i)
            continue
        with SessionLocal() as db:
            em = db.get(EmisionBoleto, emision_id, with_for_update=True)
            em.estado, em.ticket_id, em.ultimo_error = "EMITIDO", resp["ticket_id"], None
            em.intentos += hechos
            em.actualizado_en = ahora()
            db.commit()
        return True

    with SessionLocal() as db:
        em = db.get(EmisionBoleto, emision_id, with_for_update=True)
        if em.estado == "EMITIDO":  # otro proceso lo logró mientras tanto
            return True
        em.intentos += hechos
        em.ultimo_error = str(ultimo)[:500]
        em.actualizado_en = ahora()
        em.proximo_intento = ahora() + _backoff(em.intentos)
        if (ultimo is not None and not ultimo.reintentable) or em.intentos >= config.REINTENTOS_MAX:
            em.estado = "ERROR"  # necesita revisión: se puede reintentar a mano
        db.commit()
        log.warning("Emisión de orden %s asiento %s falló (%d intentos): %s", orden_id, asiento_id, em.intentos, ultimo)
    return False


def emitir_boletos_orden(orden_id: str, intentos: int = config.EMISION_INTENTOS_INMEDIATOS) -> int:
    """Pide a M4 un boleto por cada asiento PENDIENTE de la orden. Devuelve cuántos se emitieron."""
    with SessionLocal() as db:
        orden = db.get(OrdenPago, orden_id)
        if orden is None or orden.estado != PAGADA:
            return 0
        pendientes = [(e.id, e.asiento_id) for e in db.scalars(
            select(EmisionBoleto).where(EmisionBoleto.orden_id == orden_id, EmisionBoleto.estado == PENDIENTE)
            .order_by(EmisionBoleto.id))]
    # No mantenemos candados de BD durante las llamadas HTTP; M4 es idempotente por (orden, asiento).
    return sum(1 for eid, aid in pendientes if _emitir_uno(eid, orden_id, aid, intentos))


def liberar_asientos_orden(orden_id: str) -> bool:
    """RF-33: tras un rechazo devuelve los asientos a M2 y, en modo Stripe, cancela el PaymentIntent."""
    with SessionLocal() as db:
        orden = db.get(OrdenPago, orden_id)
        if orden is None or orden.estado != RECHAZADA or orden.asientos_liberados:
            return True
        evento_id, asiento_ids = orden.evento_id, list(orden.asiento_ids)
        lock_token, usuario_id = orden.lock_token, orden.usuario_id
        tx = db.scalar(select(TransaccionPago).where(TransaccionPago.orden_id == orden_id))
        pi_stripe = tx.payment_intent_id if tx is not None and tx.modo == "stripe" else None

    if pi_stripe:
        try:
            clients.stripe_cancelar_intento(pi_stripe)
        except clients.ErrorServicio as exc:
            log.warning("No se pudo cancelar el PaymentIntent de la orden %s: %s", orden_id, exc)

    error: clients.ErrorServicio | None = None
    try:
        clients.liberar_asientos(evento_id, asiento_ids, motivo="pago_rechazado", lock_token=lock_token,
                                 usuario_id=usuario_id)
    except clients.ErrorServicio as exc:
        error = exc

    with SessionLocal() as db:
        orden = db.get(OrdenPago, orden_id, with_for_update=True)
        if error is None or not error.reintentable:
            if error is not None:
                # p. ej. 409 porque el lock ya expiró en M2: los asientos ya no están retenidos por nosotros.
                log.warning("M2 no liberó la orden %s (%s); se da por liberada", orden_id, error)
            orden.asientos_liberados = True
        else:
            orden.liberacion_intentos += 1
            orden.liberacion_proximo = ahora() + _backoff(orden.liberacion_intentos)
            log.warning("Liberación de la orden %s pendiente: %s", orden_id, error)
        db.commit()
        return orden.asientos_liberados


def reintentar_emision(orden_id: str) -> dict:
    """Reintento manual (interno): reactiva las emisiones en ERROR y las vuelve a intentar."""
    with SessionLocal() as db:
        orden = db.get(OrdenPago, orden_id)
        if orden is None:
            raise HTTPException(404, "Orden no encontrada")
        if orden.estado != PAGADA:
            raise HTTPException(409, "Solo se reintenta la emisión de órdenes PAGADAS")
        for em in db.scalars(select(EmisionBoleto).where(EmisionBoleto.orden_id == orden_id,
                                                         EmisionBoleto.estado == "ERROR")):
            em.estado, em.proximo_intento = PENDIENTE, ahora()
        db.commit()
    emitir_boletos_orden(orden_id)
    with SessionLocal() as db:
        filas = db.scalars(select(EmisionBoleto).where(EmisionBoleto.orden_id == orden_id)
                           .order_by(EmisionBoleto.id)).all()
        return {"orden_id": orden_id, "emisiones": [
            {"asiento_id": e.asiento_id, "estado": e.estado, "ticket_id": e.ticket_id, "intentos": e.intentos,
             "ultimo_error": e.ultimo_error} for e in filas]}


def reconciliar_una_vez(t: datetime | None = None) -> dict:
    """Una pasada del reconciliador: emisiones y liberaciones pendientes, y limpieza de handshakes viejos."""
    t = t or ahora()
    with SessionLocal() as db:
        emisiones = [(e.id, e.orden_id, e.asiento_id) for e in db.scalars(
            select(EmisionBoleto).join(OrdenPago, OrdenPago.id == EmisionBoleto.orden_id)
            .where(EmisionBoleto.estado == PENDIENTE, EmisionBoleto.proximo_intento <= t, OrdenPago.estado == PAGADA)
            .order_by(EmisionBoleto.id).limit(50))]
        liberaciones = list(db.scalars(
            select(OrdenPago.id).where(OrdenPago.estado == RECHAZADA, OrdenPago.asientos_liberados.is_(False),
                                       OrdenPago.liberacion_proximo <= t).limit(50)))
        borrados = db.execute(delete(Handshake).where(Handshake.expira_en < t - timedelta(hours=1))).rowcount
        db.commit()
    emitidos = sum(1 for eid, oid, aid in emisiones if _emitir_uno(eid, oid, aid, intentos=1))
    liberados = sum(1 for oid in liberaciones if liberar_asientos_orden(oid))
    return {"emitidos": emitidos, "liberados": liberados, "handshakes_borrados": borrados}


class Reconciliador:
    """Hilo en segundo plano que reintenta lo que quedó pendiente (M4 o M2 caídos)."""

    def __init__(self, intervalo: float = config.RECONCILIADOR_INTERVALO):
        self.intervalo = intervalo
        self._alto = threading.Event()
        self._hilo = threading.Thread(target=self._bucle, name="m3-reconciliador", daemon=True)

    def iniciar(self) -> None:
        self._hilo.start()

    def detener(self) -> None:
        self._alto.set()
        self._hilo.join(timeout=5)

    def _bucle(self) -> None:
        while not self._alto.wait(self.intervalo):
            try:
                reconciliar_una_vez()
            except Exception:  # noqa: BLE001 - el hilo no debe morir por un error puntual
                log.exception("Error en el reconciliador de pagos")
