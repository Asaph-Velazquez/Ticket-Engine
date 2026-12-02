/**
 * Integración general: el Módulo 6 descarga el padrón de boletos del Módulo 4.
 *
 *   GET {M4_BASE_URL}/api/validator/tickets?limit=500&offset=N
 *   Authorization: Bearer <ticket.validator-token de M4>
 *   -> { items: [{ ticketId, eventId, eventName, venue, seatId, buyerId, eventStartsAt,
 *                  eventEndsAt, issuedAt, status, token (JWS ES256), skSession }],
 *        total, limit, offset, publicKeyJwk }
 *
 * Variables: M4_BASE_URL, M4_VALIDATOR_TOKEN o M4_VALIDATOR_TOKEN_FILE, M4_SYNC_INTERVAL_MS (10000).
 * Sin M4_BASE_URL el módulo funciona igual que antes (solo sus boletos de demostración).
 */
const fs = require('fs');
const { reconcileM4Usage } = require('./m4Usage');
// Punto 4: confianza en la llave de M4 por la PKI de M1 (cadena + CRL). Ver src/m4Pki.js.
const { createM4Pki } = require('./m4Pki');

function readToken() {
  if (process.env.M4_VALIDATOR_TOKEN) return process.env.M4_VALIDATOR_TOKEN.trim();
  const file = process.env.M4_VALIDATOR_TOKEN_FILE;
  if (file && fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  return null;
}

function startM4Sync({ db, onChange }) {
  const base = (process.env.M4_BASE_URL || '').replace(/\/+$/, '');
  const token = readToken();
  if (!base || !token) {
    console.log('[M4] Sincronización con el Ticket Engine deshabilitada (falta M4_BASE_URL o token).');
    return { syncNow: async () => ({ enabled: false }), status: () => ({ enabled: false }) };
  }

  const intervalMs = parseInt(process.env.M4_SYNC_INTERVAL_MS || '10000', 10);
  const state = { enabled: true, baseUrl: base, lastSyncAt: null, lastError: null, total: 0, lastChanged: 0 };
  let running = null;
  const pki = createM4Pki({ m4BaseUrl: base });

  async function syncNow() {
    if (running) return running;
    running = (async () => {
      try {
        // Punto 4: cadena y CRL antes del padrón (sin PKI configurada no hace nada).
        await pki.refreshIfDue().catch((err) => console.warn(`[M4/PKI] ${err.message}`));
        let offset = 0;
        let changed = 0;
        let total = 0;
        for (;;) {
          const res = await fetch(`${base}/api/validator/tickets?limit=500&offset=${offset}`, {
            headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
            signal: AbortSignal.timeout(8000),
          });
          if (!res.ok) throw new Error(`M4 respondió HTTP ${res.status}`);
          const page = await res.json();
          changed += await db.upsertM4Tickets(page.items || [], page.publicKeyJwk);
          // Punto 3: aplica los USED que reporta M4 y reenvía los ingresos que M4 aún no tiene.
          changed += await reconcileM4Usage(page.items || []);
          total = page.total;
          offset += (page.items || []).length;
          if (!page.items?.length || offset >= page.total) break;
        }
        Object.assign(state, { lastSyncAt: new Date().toISOString(), lastError: null, total, lastChanged: changed });
        if (changed) {
          console.log(`[M4] ${changed} boleto(s) nuevos o actualizados desde el Ticket Engine (total ${total}).`);
          onChange?.();
        }
      } catch (err) {
        state.lastError = err.message;
        console.warn(`[M4] No se pudo sincronizar: ${err.message}`);
      } finally {
        running = null;
      }
      return { ...state, pki: pki.status() };
    })();
    return running;
  }

  syncNow();
  setInterval(syncNow, intervalMs).unref();
  return { syncNow, status: () => ({ ...state, pki: pki.status() }) };
}

module.exports = { startM4Sync };
