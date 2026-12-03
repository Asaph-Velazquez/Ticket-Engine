const QRCode = require('qrcode');
const crypto = require('crypto');
const db = require('./db');
const {
  TOTP_WINDOW_SECONDS,
  TOTP_TOLERANCE_STEPS,
  verifyTicketSignature,
  extractSignableTicketFields,
  getTotpStep,
  computeDynamicQrHmac,
  verifyDynamicQrHmac,
  verifyAuditHashChain,
} = require('./cryptoEngine');
const { getM2Status } = require('./m2Sync');
const { reportTicketEntry } = require('./m4Usage');

/**
 * Construye el QR Dinámico conforme al Contrato Oficial Módulo 5 -> Módulo 6:
 *   textoQR = ticketId + "." + ventana + "." + mac
 *   donde mac = Base64URL(HMAC-SHA256(SK_session, UTF-8(ticketId + "|" + ventana)))
 *
 * Permite además simular los modos de ataque (REPLAY, FAKE_SIGNATURE, FAKE_HMAC)
 * para demostración en vivo escaneando con el celular.
 */
async function buildDynamicQrForTicket(ticketId, mode = 'VALID') {
  const ticket = db.getTicketById(ticketId);
  if (!ticket) {
    throw new Error(`Boleto ${ticketId} no encontrado`);
  }

  const nowMs = Date.now();
  const currentStep = getTotpStep(nowMs, TOTP_WINDOW_SECONDS);
  const secondsIntoWindow = Math.floor((nowMs / 1000) % TOTP_WINDOW_SECONDS);
  const secondsRemaining = TOTP_WINDOW_SECONDS - secondsIntoWindow;

  let totpStep = currentStep;
  let mac = computeDynamicQrHmac(ticket.sessionSecret, ticket.ticketId, totpStep);
  let qrRawString = `${ticket.ticketId}.${totpStep}.${mac}`;
  let modeDescription =
    'Contrato Módulo 5 (ticketId.ventana.mac) — ECDSA P-256 (P1363) + HMAC-SHA256 Base64URL (15s)';

  if (mode === 'REPLAY') {
    // Ventana de tiempo expirada (hace 2 minutos = 8 ventanas de 15s atrás)
    totpStep = currentStep - 8;
    mac = computeDynamicQrHmac(ticket.sessionSecret, ticket.ticketId, totpStep);
    qrRawString = `${ticket.ticketId}.${totpStep}.${mac}`;
    modeDescription =
      'Ataque Replay: Captura de pantalla de un QR cuya ventana de 15s expiró hace 120 segundos';
  } else if (mode === 'FAKE_HMAC') {
    // Boleto real, ventana actual, pero sin la clave secreta SK_session de la Wallet
    const fakeSessionSecret = crypto.randomBytes(32).toString('base64url');
    mac = computeDynamicQrHmac(fakeSessionSecret, ticket.ticketId, currentStep);
    qrRawString = `${ticket.ticketId}.${currentStep}.${mac}`;
    modeDescription =
      'Boleto Falso (HMAC Inválido): QR generado sin poseer la llave secreta SK_session de la Wallet';
  } else if (mode === 'FAKE_SIGNATURE') {
    // Simulación de boleto con payload adulterado cuya firma ECDSA P-256 no coincide con PK_event
    const basePayload = JSON.parse(ticket.payloadJson);
    const tamperedEnvelope = {
      v: 1,
      p: { ...basePayload, seat: 'VIP-99-ADULTERADO' },
      sig: ticket.ecdsaSignature,
      ts: currentStep,
      hmac: mac,
    };
    qrRawString = JSON.stringify(tamperedEnvelope);
    modeDescription =
      'Boleto Falso (Firma ECDSA P-256 Inválida): Asiento adulterado sin la llave privada SK_event';
  }

  const qrDataUrl = await QRCode.toDataURL(qrRawString, {
    errorCorrectionLevel: 'M',
    margin: 2,
    width: 340,
    color: {
      dark: '#0F172A',
      light: '#FFFFFF',
    },
  });

  return {
    ticket: {
      ticketId: ticket.ticketId,
      buyerName: ticket.buyerName,
      section: ticket.section,
      row: ticket.row,
      seat: ticket.seat,
      status: ticket.status,
      usedAt: ticket.usedAt,
      usedGate: ticket.usedGate,
      buyerHash: ticket.buyerHash,
    },
    simulationMode: mode,
    modeDescription,
    totp: {
      currentStep,
      qrStep: totpStep,
      windowSeconds: TOTP_WINDOW_SECONDS,
      toleranceSteps: TOTP_TOLERANCE_STEPS,
      secondsRemaining,
      expiresAtMs: (currentStep + 1) * TOTP_WINDOW_SECONDS * 1000,
    },
    cryptoDetails: {
      curve: 'P-256 (secp256r1 / IEEE P1363)',
      qrFormat: mode === 'FAKE_SIGNATURE' ? 'JSON-Tampered' : 'ticketId.ventana.mac (Módulo 5)',
      ecdsaSignaturePreview: `${ticket.ecdsaSignature.slice(0, 20)}...${ticket.ecdsaSignature.slice(-10)}`,
      hmacSha256: mac,
    },
    qrRawString,
    qrDataUrl,
  };
}

/**
 * Parsea la entrada escaneada en la puerta.
 * Soporta de forma nativa:
 *  A) Formato Oficial Módulo 5: "ticketId.ventana.mac" (ej. "BOL-001.119674540.MAC_BASE64URL")
 *  B) Formato JSON extendido QrEnvelope: { v, p, sig, ts, hmac }
 */
function parseQrInput(qrData) {
  if (typeof qrData === 'string') {
    const trimmed = qrData.trim();
    if (!trimmed.startsWith('{')) {
      const parts = trimmed.split('.');
      if (parts.length !== 3) {
        return { validFormat: false, reason: 'El QR no tiene los 3 segmentos ticketId.ventana.mac' };
      }
      const [ticketId, winStr, mac] = parts;
      const win = Number(winStr);
      if (!ticketId || !Number.isInteger(win) || !mac) {
        return { validFormat: false, reason: 'Formato inválido en ticketId, ventana entera o MAC' };
      }
      return {
        validFormat: true,
        formatType: 'M5_COMPACT',
        ticketId,
        scannedTotpStep: win,
        scannedHmac: mac,
        inlinePayload: null,
        inlineSignature: null,
      };
    }

    try {
      const parsed = JSON.parse(trimmed);
      return parseQrObject(parsed);
    } catch (e) {
      return { validFormat: false, reason: 'JSON de QR malformado o corrupto' };
    }
  }

  if (qrData && typeof qrData === 'object') {
    return parseQrObject(qrData);
  }

  return { validFormat: false, reason: 'Entrada de QR vacía o irreconocible' };
}

function parseQrObject(parsed) {
  const payload = parsed?.p || parsed?.payload;
  const signature = parsed?.sig || parsed?.signature;
  const scannedTotpStep = Number(parsed?.ts ?? parsed?.totpStep);
  const scannedHmac = parsed?.hmac || parsed?.mac;
  if (!payload?.ticketId || !Number.isInteger(scannedTotpStep) || !scannedHmac) {
    return { validFormat: false, reason: 'Paquete JSON incompleto' };
  }
  return {
    validFormat: true,
    formatType: 'JSON_ENVELOPE',
    ticketId: String(payload.ticketId),
    scannedTotpStep,
    scannedHmac: String(scannedHmac),
    inlinePayload: payload,
    inlineSignature: signature,
  };
}

// Cache de idempotencia de 1.5s para evitar dobles lecturas de ráfaga de cámara en iOS/Android
const recentCameraBurstCache = new Map();

async function validateAccessQr({ qrData, gateId = 'PUERTA-NORTE-01', scannerId = 'SCANNER-EXPO-01' }) {
  const startHr = process.hrtime.bigint();
  const pkiInfo = db.getPkiInfo();
  const event = db.getEvent();
  const context = db.getAccessEventContext();

  const rawKey = typeof qrData === 'string' ? qrData : JSON.stringify(qrData);
  // Una lectura válida de un evento anterior nunca autoriza el acceso tras cambiar la programación.
  const eventCacheKey = context.required ? `M2:${context.event?.id}:${context.event?.status}` : 'DEMO';
  const burstCacheKey = `${eventCacheKey}::${gateId}::${scannerId}::${rawKey}`;
  if (!String(scannerId).includes('TEST-RUNNER')) {
    const cachedBurst = recentCameraBurstCache.get(burstCacheKey);
    if (cachedBurst && Date.now() - cachedBurst.timestamp < 1500) {
      return cachedBurst.response;
    }
  }

  const parsedQr = parseQrInput(qrData);
  if (!parsedQr.validFormat) {
    const latencyMs = Number(process.hrtime.bigint() - startHr) / 1e6;
    const auditBlock = await db.appendAuditBlock({
      gateId,
      scannerId,
      ticketId: 'MALFORMED-QR',
      eventId: event.id,
      section: 'N/A',
      seatLabel: 'N/A',
      validationResult: 'FAKE',
      reason: `QR mal formado: ${parsedQr.reason}`,
      ecdsaValid: false,
      hmacValid: false,
      totpStep: null,
      latencyMs,
    });

    return {
      status: 'FAKE',
      title: 'BOLETO FALSO / QR INVÁLIDO',
      message: `Formato de QR rechazado: ${parsedQr.reason}.`,
      latencyMs: Number(latencyMs.toFixed(2)),
      cryptoChecks: {
        ecdsaVerified: false,
        hmacVerified: false,
        totpWindowValid: false,
        curve: 'P-256 (secp256r1)',
      },
      ticket: null,
      auditBlock,
    };
  }

  const { ticketId, scannedTotpStep, scannedHmac, inlinePayload, inlineSignature } = parsedQr;
  const storedTicket = db.getTicketById(ticketId);

  if (!storedTicket) {
    const latencyMs = Number(process.hrtime.bigint() - startHr) / 1e6;
    const reason = `El boleto "${ticketId}" no existe en el padrón oficial de emisión (Módulo 4 / PKI).`;
    const auditBlock = await db.appendAuditBlock({
      gateId,
      scannerId,
      ticketId,
      eventId: event.id,
      section: 'N/A',
      seatLabel: 'N/A',
      validationResult: 'FAKE',
      reason,
      ecdsaValid: false,
      hmacValid: false,
      totpStep: scannedTotpStep,
      latencyMs,
    });

    return {
      status: 'FAKE',
      title: 'BOLETO NO REGISTRADO (FALSO)',
      message: reason,
      latencyMs: Number(latencyMs.toFixed(2)),
      cryptoChecks: {
        ecdsaVerified: false,
        hmacVerified: false,
        totpWindowValid: false,
        curve: 'P-256 (secp256r1)',
      },
      ticket: { ticketId, section: 'N/A', seatLabel: 'N/A' },
      auditBlock,
    };
  }

  // Verificar si el boleto fue cancelado o revocado
  if (storedTicket.status === 'REVOKED' || storedTicket.status === 'CANCELADO') {
    const latencyMs = Number(process.hrtime.bigint() - startHr) / 1e6;
    const reason = `Acceso denegado: El boleto ${storedTicket.ticketId} se encuentra CANCELADO/REVOCADO.`;
    const auditBlock = await db.appendAuditBlock({
      gateId,
      scannerId,
      ticketId: storedTicket.ticketId,
      eventId: storedTicket.eventId,
      section: storedTicket.section,
      seatLabel: `${storedTicket.row}-${storedTicket.seat}`,
      validationResult: 'FAKE',
      reason,
      ecdsaValid: false,
      hmacValid: false,
      totpStep: scannedTotpStep,
      latencyMs,
    });

    return {
      status: 'FAKE',
      title: 'BOLETO CANCELADO / REVOCADO',
      message: reason,
      latencyMs: Number(latencyMs.toFixed(2)),
      cryptoChecks: {
        ecdsaVerified: false,
        hmacVerified: false,
        totpWindowValid: false,
        curve: 'P-256 (secp256r1)',
      },
      ticket: {
        ticketId: storedTicket.ticketId,
        buyerName: storedTicket.buyerName,
        section: storedTicket.section,
        row: storedTicket.row,
        seat: storedTicket.seat,
      },
      auditBlock,
    };
  }

  // PASO 1: Verificación instantánea de firma ECDSA P-256 (IEEE P1363) con la llave pública PK_event
  const payloadToVerify = inlinePayload || JSON.parse(storedTicket.payloadJson);
  const signatureToVerify = inlineSignature || storedTicket.ecdsaSignature;
  const publicKeyToUse = storedTicket.issuerPublicKeyPem || pkiInfo.publicKeyPem;

  const isEcdsaValid = verifyTicketSignature(payloadToVerify, signatureToVerify, publicKeyToUse);

  if (!isEcdsaValid) {
    const latencyMs = Number(process.hrtime.bigint() - startHr) / 1e6;
    const reason =
      'Fallo en verificación de firma ECDSA P-256 (IEEE P1363) con PK_event: los datos del boleto fueron adulterados o la firma es apócrifa.';

    const auditBlock = await db.appendAuditBlock({
      gateId,
      scannerId,
      ticketId: storedTicket.ticketId,
      eventId: storedTicket.eventId,
      section: storedTicket.section,
      seatLabel: `${storedTicket.row}-${storedTicket.seat}`,
      validationResult: 'FAKE',
      reason,
      ecdsaValid: false,
      hmacValid: false,
      totpStep: scannedTotpStep,
      latencyMs,
    });

    return {
      status: 'FAKE',
      title: 'BOLETO FALSO (FIRMA ECDSA INVÁLIDA)',
      message: reason,
      latencyMs: Number(latencyMs.toFixed(2)),
      cryptoChecks: {
        ecdsaVerified: false,
        hmacVerified: false,
        totpWindowValid: false,
        curve: 'P-256 (secp256r1)',
      },
      ticket: {
        ticketId: storedTicket.ticketId,
        buyerName: storedTicket.buyerName,
        section: storedTicket.section,
        row: storedTicket.row,
        seat: storedTicket.seat,
      },
      auditBlock,
    };
  }

  // PASO 2: Recálculo de HMAC-SHA256(SK_session, "ticketId|ventana") en Base64URL y timingSafeEqual
  const currentStep = getTotpStep(Date.now(), TOTP_WINDOW_SECONDS);
  const isHmacAuthenticForStep = verifyDynamicQrHmac(
    storedTicket.sessionSecret,
    storedTicket.ticketId,
    scannedTotpStep,
    scannedHmac
  );

  if (!isHmacAuthenticForStep) {
    const latencyMs = Number(process.hrtime.bigint() - startHr) / 1e6;
    const reason =
      'Firma ECDSA válida, pero el MAC dinámico Base64URL(HMAC-SHA256(SK_session, ticketId|ventana)) es inválido. El emisor no posee SK_session.';

    const auditBlock = await db.appendAuditBlock({
      gateId,
      scannerId,
      ticketId: storedTicket.ticketId,
      eventId: storedTicket.eventId,
      section: storedTicket.section,
      seatLabel: `${storedTicket.row}-${storedTicket.seat}`,
      validationResult: 'FAKE',
      reason,
      ecdsaValid: true,
      hmacValid: false,
      totpStep: scannedTotpStep,
      latencyMs,
    });

    return {
      status: 'FAKE',
      title: 'BOLETO FALSO (HMAC DINÁMICO INVÁLIDO)',
      message: reason,
      latencyMs: Number(latencyMs.toFixed(2)),
      cryptoChecks: {
        ecdsaVerified: true,
        hmacVerified: false,
        totpWindowValid: false,
        curve: 'P-256 (secp256r1)',
      },
      ticket: {
        ticketId: storedTicket.ticketId,
        buyerName: storedTicket.buyerName,
        section: storedTicket.section,
        row: storedTicket.row,
        seat: storedTicket.seat,
      },
      auditBlock,
    };
  }

  // PASO 3: Verificar ventana de tiempo de 15s con tolerancia +/-1 ventana (acordada con Módulo 5)
  const stepDrift = currentStep - scannedTotpStep;
  const isWindowActive = Math.abs(stepDrift) <= TOTP_TOLERANCE_STEPS;

  if (!isWindowActive) {
    const latencyMs = Number(process.hrtime.bigint() - startHr) / 1e6;
    const expiredSeconds = Math.max(15, Math.abs(stepDrift) * TOTP_WINDOW_SECONDS);
    const reason = `Ataque Replay detectado: La ventana TOTP (#${scannedTotpStep}) expiró hace ~${expiredSeconds}s (tolerancia ±${TOTP_TOLERANCE_STEPS} ventana de ${TOTP_WINDOW_SECONDS}s). Captura de pantalla rechazada.`;

    const auditBlock = await db.appendAuditBlock({
      gateId,
      scannerId,
      ticketId: storedTicket.ticketId,
      eventId: storedTicket.eventId,
      section: storedTicket.section,
      seatLabel: `${storedTicket.row}-${storedTicket.seat}`,
      validationResult: 'REPLAY',
      reason,
      ecdsaValid: true,
      hmacValid: true,
      totpStep: scannedTotpStep,
      latencyMs,
    });

    return {
      status: 'REPLAY',
      title: 'ATAQUE REPLAY DETECTADO (QR EXPIRADO)',
      message: reason,
      latencyMs: Number(latencyMs.toFixed(2)),
      cryptoChecks: {
        ecdsaVerified: true,
        hmacVerified: true,
        totpWindowValid: false,
        curve: 'P-256 (secp256r1)',
        stepDrift,
      },
      ticket: {
        ticketId: storedTicket.ticketId,
        buyerName: storedTicket.buyerName,
        section: storedTicket.section,
        row: storedTicket.row,
        seat: storedTicket.seat,
      },
      auditBlock,
    };
  }

  // PASO 4: El evento autorizado por el servidor debe coincidir con el evento firmado del boleto.
  // Se consulta de nuevo aquí por si M2 cambió mientras se procesaba la lectura.
  const gateContext = db.getAccessEventContext();
  if (gateContext.required) {
    const expected = gateContext.event;
    const available = Boolean(expected?.id && expected.status === 'PUBLICADO');
    // El JWS de M4 firma todos sus claims. El formato legacy solo firma los campos canónicos;
    // un eventId añadido a un QR de Wallet legacy NO demuestra pertenencia a un evento.
    const isJws = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(String(signatureToVerify));
    const signedEventId = (isJws ? payloadToVerify : extractSignableTicketFields(payloadToVerify)).eventId;
    const matches = available && typeof signedEventId === 'string' &&
      signedEventId === expected.id && storedTicket.eventId === expected.id;
    if (!matches) {
      const status = available ? 'WRONG_EVENT' : 'EVENT_UNAVAILABLE';
      const message = available
        ? `Este boleto es para otro evento. Esta puerta valida entradas para «${expected.name}».`
        : 'No hay un evento publicado configurado para esta puerta. Solicita ayuda a administración antes de permitir el acceso.';
      const latencyMs = Number(process.hrtime.bigint() - startHr) / 1e6;
      const auditBlock = await db.appendAuditBlock({
        gateId, scannerId, ticketId: storedTicket.ticketId, eventId: storedTicket.eventId,
        section: storedTicket.section, seatLabel: `${storedTicket.row}-${storedTicket.seat}`,
        validationResult: status,
        reason: available ? `${message} Evento autorizado: ${expected.id}.` : message,
        ecdsaValid: true, hmacValid: true, totpStep: scannedTotpStep, latencyMs,
      });
      return {
        status, title: available ? 'ESTE BOLETO ES PARA OTRO EVENTO' : 'EVENTO DE LA PUERTA NO DISPONIBLE',
        message, latencyMs: Number(latencyMs.toFixed(2)),
        cryptoChecks: { ecdsaVerified: true, hmacVerified: true, totpWindowValid: true, eventMatched: false, curve: 'P-256 (secp256r1)' },
        expectedEvent: expected ? { id: expected.id, name: expected.name } : null,
        ticket: { ticketId: storedTicket.ticketId, eventId: signedEventId || null, eventName: storedTicket.eventName || null,
          buyerName: storedTicket.buyerName, section: storedTicket.section, row: storedTicket.row, seat: storedTicket.seat },
        auditBlock,
      };
    }
  }

  // PASO 5: Transición Atómica ISSUED -> USED (Anti-Passback y protección contra escaneos simultáneos)
  const previousUsedGate = storedTicket.usedGate;
  const previousUsedAt = storedTicket.usedAt;
  const atomicUpdate = await db.markTicketUsedAtomic(
    storedTicket.ticketId,
    gateId,
    scannedTotpStep
  );

  if (!atomicUpdate.acquired) {
    const latencyMs = Number(process.hrtime.bigint() - startHr) / 1e6;
    const gateInfo = previousUsedGate || atomicUpdate.ticket?.usedGate || gateId;
    const timeInfo = previousUsedAt || atomicUpdate.ticket?.usedAt;
    const formattedTime = timeInfo ? new Date(timeInfo).toLocaleTimeString('es-MX') : 'previamente';
    const reason = `Doble ingreso rechazado (Anti-Passback): Este boleto ya registró entrada en ${gateInfo} a las ${formattedTime}.`;

    const auditBlock = await db.appendAuditBlock({
      gateId,
      scannerId,
      ticketId: storedTicket.ticketId,
      eventId: storedTicket.eventId,
      section: storedTicket.section,
      seatLabel: `${storedTicket.row}-${storedTicket.seat}`,
      validationResult: 'ALREADY_USED',
      reason,
      ecdsaValid: true,
      hmacValid: true,
      totpStep: scannedTotpStep,
      latencyMs,
    });

    return {
      status: 'ALREADY_USED',
      title: 'YA INGRESÓ (BOLETO UTILIZADO)',
      message: reason,
      latencyMs: Number(latencyMs.toFixed(2)),
      cryptoChecks: {
        ecdsaVerified: true,
        hmacVerified: true,
        totpWindowValid: true,
        curve: 'P-256 (secp256r1)',
      },
      ticket: {
        ticketId: storedTicket.ticketId,
        buyerName: storedTicket.buyerName,
        section: storedTicket.section,
        row: storedTicket.row,
        seat: storedTicket.seat,
        usedAt: timeInfo,
        usedGate: gateInfo,
      },
      auditBlock,
    };
  }

  const updatedTicket = atomicUpdate.ticket;
  const latencyMs = Number(process.hrtime.bigint() - startHr) / 1e6;
  const reason = `Acceso autorizado en ${gateId}. Firma ECDSA P-256 (P1363) y QR dinámico M5 (ventana #${scannedTotpStep}) verificados.`;

  const auditBlock = await db.appendAuditBlock({
    gateId,
    scannerId,
    ticketId: updatedTicket.ticketId,
    eventId: updatedTicket.eventId,
    section: updatedTicket.section,
    seatLabel: `${updatedTicket.row}-${updatedTicket.seat}`,
    validationResult: 'VALID',
    reason,
    ecdsaValid: true,
    hmacValid: true,
    totpStep: scannedTotpStep,
    latencyMs,
  });

  const validResponse = {
    status: 'VALID',
    title: 'ACCESO VÁLIDO — ADELANTE',
    message: reason,
    latencyMs: Number(latencyMs.toFixed(2)),
    cryptoChecks: {
      ecdsaVerified: true,
      hmacVerified: true,
      totpWindowValid: true,
      ...(gateContext.required ? { eventMatched: true } : {}),
      curve: 'P-256 (secp256r1)',
    },
    ticket: {
      ticketId: updatedTicket.ticketId,
      buyerName: updatedTicket.buyerName,
      section: updatedTicket.section,
      row: updatedTicket.row,
      seat: updatedTicket.seat,
      usedAt: updatedTicket.usedAt,
      usedGate: updatedTicket.usedGate,
      buyerHash: updatedTicket.buyerHash,
    },
    auditBlock,
  };

  if (!String(scannerId).includes('TEST-RUNNER')) {
    recentCameraBurstCache.set(burstCacheKey, {
      timestamp: Date.now(),
      response: validResponse,
    });
  }

  // Punto 3: informa el ingreso al Módulo 4 en segundo plano (no retrasa la respuesta en la puerta).
  reportTicketEntry(updatedTicket, { gateId, scannerId });

  return validResponse;
}

/**
 * Panel de aforo. Con la integración de M2 activa (m2Sync.js) el evento, sus zonas, la capacidad y los
 * vendidos salen de la cartelera de M2, y solo cuentan los boletos de ese evento; "dentro" son los
 * ingresos VALID registrados por M6 (boletos en estado USED). Sin M2, igual que antes (evento demo).
 */
function getAuditoriumStatsAndAuditSummary() {
  const fullEvent = db.getEvent();
  const accessContext = db.getAccessEventContext();
  const isM2 = fullEvent.source === 'M2';
  // El mapa asiento -> zona solo lo usa db.js; no se envía al panel en cada actualización.
  const { seatToSection, ...event } = fullEvent;
  const allTickets = db.getAllTickets();
  const tickets = isM2 ? allTickets.filter((t) => t.eventId === event.id) : allTickets;
  const rawLedger = db.getRawLedgerChronological();
  const recentLedger = db.getAuditLedger(60);
  const chainIntegrity = verifyAuditHashChain(rawLedger);

  const issuedCount = tickets.length;
  const insideCount = tickets.filter((t) => t.status === 'USED').length;
  const totalCapacity = Number(event.totalCapacity) || 0;

  const sectionBreakdown = {};
  for (const [secName, secMeta] of Object.entries(event.sections || {})) {
    const capacity = Number(secMeta.capacity) || 0;
    const secIssued = tickets.filter((t) => t.section === secName).length;
    const secInside = tickets.filter((t) => t.section === secName && t.status === 'USED').length;
    sectionBreakdown[secName] = {
      section: secName,
      capacity,
      issued: secIssued,
      inside: secInside,
      occupancyPercent: capacity > 0 ? Number(((secInside / capacity) * 100).toFixed(1)) : 0,
    };
    if (isM2) {
      Object.assign(sectionBreakdown[secName], {
        zoneId: secMeta.zoneId,
        color: secMeta.color,
        price: secMeta.price,
        sold: secMeta.sold,
        available: secMeta.available,
        blocked: secMeta.blocked,
        rows: secMeta.rows,
      });
    }
  }

  let m2 = null;
  if (isM2) {
    const status = getM2Status();
    m2 = {
      eventId: event.id,
      soldCount: Number(event.soldCount) || 0,
      availableCount: event.availableCount,
      soldSource: event.soldSource,
      lastSyncAt: status.lastSyncAt || event.syncedAt || null,
      lastError: status.lastError || null,
      usingCachedEvent: Boolean(status.usingCachedEvent),
      ticketsInOtherSections: tickets.filter((t) => !sectionBreakdown[t.section]).length,
      ticketsOfOtherEvents: allTickets.length - tickets.length,
    };
  }

  const securityCounters = {
    totalScans: rawLedger.length,
    validEntries: rawLedger.filter((b) => b.validationResult === 'VALID').length,
    replayBlocked: rawLedger.filter((b) => b.validationResult === 'REPLAY').length,
    fakeRejected: rawLedger.filter((b) => b.validationResult === 'FAKE').length,
    wrongEventBlocked: rawLedger.filter((b) => b.validationResult === 'WRONG_EVENT').length,
    eventUnavailableBlocked: rawLedger.filter((b) => b.validationResult === 'EVENT_UNAVAILABLE').length,
    alreadyUsedBlocked: rawLedger.filter((b) => b.validationResult === 'ALREADY_USED').length,
    avgLatencyMs:
      rawLedger.length > 0
        ? Number(
            (
              rawLedger.reduce((acc, b) => acc + Number(b.latencyMs || 0), 0) / rawLedger.length
            ).toFixed(2)
          )
        : 0,
  };

  return {
    event,
    accessControl: {
      eventRequired: accessContext.required,
      ready: !accessContext.required || Boolean(accessContext.event?.id && accessContext.event.status === 'PUBLICADO'),
      event: accessContext.event ? { id: accessContext.event.id, name: accessContext.event.name } : null,
    },
    occupancy: {
      source: isM2 ? 'M2' : 'DEMO',
      totalCapacity,
      soldCount: isM2 ? m2.soldCount : undefined,
      ticketsIssued: issuedCount,
      checkedInCount: insideCount,
      remainingIssuedToEnter: Math.max(0, issuedCount - insideCount),
      capacityOccupancyPercent:
        totalCapacity > 0 ? Number(((insideCount / totalCapacity) * 100).toFixed(1)) : 0,
      checkInRatePercent:
        issuedCount > 0 ? Number(((insideCount / issuedCount) * 100).toFixed(1)) : 0,
      sections: Object.values(sectionBreakdown),
      m2,
    },
    securityCounters,
    chainIntegrity,
    recentLedger,
  };
}

function clearBurstCache() {
  recentCameraBurstCache.clear();
}

module.exports = {
  buildDynamicQrForTicket,
  parseQrInput,
  validateAccessQr,
  getAuditoriumStatsAndAuditSummary,
  clearBurstCache,
};
