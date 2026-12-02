/**
 * Punto 3 de la integración: el ingreso registrado en la puerta regresa al Módulo 4.
 *
 *   POST {M4_BASE_URL}/api/validator/tickets/{ticketId}/entries
 *   Authorization: Bearer <ticket.validator-token de M4>
 *   { "gateId": "PUERTA-NORTE-01", "scannerId": "SCANNER-EXPO-01", "usedAt": "2026-12-02T18:00:00.123Z" }
 *   -> 201 registrado | 200 el mismo ingreso ya existía | 404 boleto desconocido | 409 otro ingreso
 *
 * - Tras un VALID se informa en segundo plano: la respuesta en la puerta no espera a M4.
 * - Si M4 no responde se reintenta unas veces; si sigue caído, cada sincronización del padrón
 *   vuelve a enviar los ingresos locales que M4 todavía no marca USED (no hace falta una cola persistente).
 * - Al sincronizar, un boleto que M4 reporta USED y aquí sigue ISSUED se marca USED localmente
 *   (anti-passback entre varias instancias de M6).
 *
 * Solo aplica a boletos que vienen de M4 (source === 'M4'); los de demostración no se reportan.
 * Usa las mismas variables que m4Sync.js: M4_BASE_URL y M4_VALIDATOR_TOKEN[_FILE]
 * (opcional M4_ENTRY_RETRY_MS para las esperas entre reintentos).
 */
const fs = require('fs');

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
// Esperas entre reintentos inmediatos; opcional M4_ENTRY_RETRY_MS="2000,10000,30000".
const DEFAULT_RETRY_MS = (process.env.M4_ENTRY_RETRY_MS || '2000,10000,30000')
  .split(',').map((v) => parseInt(v, 10)).filter((v) => Number.isInteger(v) && v >= 0).slice(0, 10);
const REQUEST_TIMEOUT_MS = 5000;

function readToken() {
  if (process.env.M4_VALIDATOR_TOKEN) return process.env.M4_VALIDATOR_TOKEN.trim();
  const file = process.env.M4_VALIDATOR_TOKEN_FILE;
  if (file && fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  return null;
}

/** M4 solo acepta [A-Za-z0-9._:-] (1-64): se normaliza de forma determinista para que el reintento sea idéntico. */
function toM4Id(value, fallback) {
  const cleaned = String(value ?? '')
    .replace(/[^A-Za-z0-9._:-]/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 64);
  return ID_RE.test(cleaned) ? cleaned : fallback;
}

function createM4UsageReporter({
  db,
  baseUrl = process.env.M4_BASE_URL,
  token = readToken(),
  fetchImpl = (...args) => fetch(...args),
  retryDelaysMs = DEFAULT_RETRY_MS,
  logger = console,
} = {}) {
  const base = String(baseUrl || '').replace(/\/+$/, '');
  const enabled = Boolean(base && token);
  const inflight = new Map();
  const rejected = new Set();
  const stats = { enabled, reported: 0, replayed: 0, conflicts: 0, failures: 0, appliedFromM4: 0, lastError: null };

  /** Escáner del VALID en la cadena de auditoría (el boleto solo guarda la puerta). */
  function scannerFor(ticketId) {
    const ledger = db.getRawLedgerChronological?.() || [];
    for (let i = ledger.length - 1; i >= 0; i--) {
      const block = ledger[i];
      if (block.ticketId === ticketId && block.validationResult === 'VALID') return block.scannerId;
    }
    return null;
  }

  function entryFor(ticket, scannerId) {
    return {
      gateId: toM4Id(ticket.usedGate, 'M6-PUERTA'),
      scannerId: toM4Id(scannerId ?? scannerFor(ticket.ticketId), 'M6-VALIDADOR'),
      usedAt: new Date(ticket.usedAt).toISOString(),
    };
  }

  /** Un intento. Devuelve 'done' (registrado o error definitivo) o 'retry'. */
  async function send(ticketId, body) {
    let res;
    try {
      res = await fetchImpl(`${base}/api/validator/tickets/${encodeURIComponent(ticketId)}/entries`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      stats.lastError = err.message;
      return 'retry';
    }
    if (res.status === 201 || res.status === 200) {
      stats[res.status === 201 ? 'reported' : 'replayed']++;
      logger.log(`[M4] Ingreso de ${ticketId} registrado en el Ticket Engine (${body.gateId}).`);
      return 'done';
    }
    if (res.status === 409) {
      // Otra instancia de M6 registró antes un ingreso distinto: M4 conserva el primero.
      stats.conflicts++;
      logger.warn(`[M4] El boleto ${ticketId} ya tenía otro ingreso en el Ticket Engine (posible doble ingreso entre puertas).`);
      return 'done';
    }
    if (res.status === 400 || res.status === 404) {
      // Definitivo: no se reenvía en cada sincronización.
      rejected.add(ticketId);
      stats.failures++;
      stats.lastError = `HTTP ${res.status}`;
      logger.warn(`[M4] El Ticket Engine rechazó el ingreso de ${ticketId} (HTTP ${res.status}).`);
      return 'done';
    }
    stats.lastError = `HTTP ${res.status}`;
    return 'retry';
  }

  /**
   * Informa el ingreso de un boleto USED. No lanza ni bloquea: devuelve una promesa que se
   * resuelve al terminar los intentos (útil en pruebas; la puerta no la espera).
   */
  function reportEntry(ticket, { scannerId } = {}) {
    if (!enabled || !ticket || ticket.source !== 'M4' || ticket.status !== 'USED' || !ticket.usedAt) {
      return Promise.resolve('skipped');
    }
    const ticketId = ticket.ticketId;
    if (rejected.has(ticketId)) return Promise.resolve('rejected');
    if (inflight.has(ticketId)) return inflight.get(ticketId);
    const body = entryFor(ticket, scannerId);
    const run = (async () => {
      for (let attempt = 0; ; attempt++) {
        const outcome = await send(ticketId, body);
        if (outcome === 'done') return 'done';
        if (attempt >= retryDelaysMs.length) {
          stats.failures++;
          logger.warn(`[M4] No se pudo informar el ingreso de ${ticketId} (${stats.lastError}); se reintentará al sincronizar.`);
          return 'pending';
        }
        await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]).unref?.());
      }
    })()
      .catch((err) => {
        stats.lastError = err.message;
        return 'pending';
      })
      .finally(() => inflight.delete(ticketId));
    inflight.set(ticketId, run);
    return run;
  }

  /**
   * Se llama con cada página del padrón de M4. Devuelve cuántos boletos locales cambiaron.
   * - M4 dice USED y aquí ISSUED: se marca USED con la puerta y hora de M4.
   * - Aquí USED y M4 aún no lo sabe: se vuelve a informar (reintento tras una caída de M4).
   */
  async function reconcile(items = []) {
    if (!enabled) return 0;
    let changed = 0;
    for (const item of items) {
      const local = item?.ticketId ? db.getTicketById(item.ticketId) : null;
      if (!local || local.source !== 'M4') continue;
      if (item.status === 'USED') {
        if (local.status === 'ISSUED') {
          const usedAt = Number.isNaN(Date.parse(item.usedAt)) ? new Date().toISOString() : new Date(item.usedAt).toISOString();
          const gate = typeof item.usedGate === 'string' && item.usedGate ? item.usedGate : 'M4';
          if (await db.markTicketUsedFromM4(local.ticketId, usedAt, gate)) {
            stats.appliedFromM4++;
            changed++;
            logger.log(`[M4] ${local.ticketId} ya ingresó por ${gate} según el Ticket Engine; marcado USED.`);
          }
        }
      } else if (local.status === 'USED' && local.usedAt) {
        reportEntry(local);
      }
    }
    return changed;
  }

  return { reportEntry, reconcile, status: () => ({ ...stats, pending: inflight.size }) };
}

// Instancia del proceso, creada al primer uso (las variables de entorno ya están cargadas).
let shared = null;
function sharedReporter() {
  if (!shared) shared = createM4UsageReporter({ db: require('./db') });
  return shared;
}

/** Enganche de validatorService (rama VALID). Nunca lanza ni bloquea la respuesta en la puerta. */
function reportTicketEntry(ticket, context) {
  try {
    return sharedReporter().reportEntry(ticket, context);
  } catch (err) {
    console.warn(`[M4] No se pudo programar el aviso de ingreso: ${err.message}`);
    return Promise.resolve('pending');
  }
}

/** Enganche de m4Sync (cada página del padrón). Nunca lanza: un fallo no detiene la sincronización. */
async function reconcileM4Usage(items) {
  try {
    return await sharedReporter().reconcile(items);
  } catch (err) {
    console.warn(`[M4] No se pudo conciliar el estado de ingreso: ${err.message}`);
    return 0;
  }
}

module.exports = { createM4UsageReporter, reportTicketEntry, reconcileM4Usage, toM4Id };
