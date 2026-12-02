/**
 * Integración general (Punto 2): el panel de aforo de M6 toma el evento del Módulo 2 (cartelera y asientos)
 * en lugar de su evento de demostración.
 *
 *   GET {M2_BASE_URL}/api/eventos                      (público)  -> eventos PUBLICADO
 *   GET {M2_BASE_URL}/api/eventos/{id}                 (público)  -> { evento, zonas[], asientos[] }
 *   GET {M2_BASE_URL}/internal/eventos/{id}/capacidad  (X-Internal-Key, opcional) -> { capacidad, vendidos }
 *
 * De ahí salen nombre, fecha y horas, capacidad total, zonas con su capacidad (asientos de cada zona),
 * vendidos y la correspondencia fila/asiento -> zona que usa M6 para ubicar los boletos de M4.
 * M2 no guarda recinto: se usa RECINTO (por defecto "Auditorio ESCOM"), el mismo valor que M2 envía a M4.
 *
 * Variables:
 *   M2_BASE_URL                 (vacía = M6 se comporta como antes, con su evento demo)
 *   M2_EVENTO_ID                (opcional; si falta se toma el próximo evento PUBLICADO)
 *   M2_INTERNAL_API_KEY o M2_INTERNAL_API_KEY_FILE (opcional; sin ella los vendidos se cuentan del detalle)
 *   M2_SYNC_INTERVAL_MS         (30000)
 *   RECINTO                     ("Auditorio ESCOM")
 *   M2_ZONA_HORARIA             ("America/Mexico_City"; para fechar el evento con su desfase)
 *
 * Si M2 no responde se conserva el último evento bueno (también se guarda en el almacén local de M6).
 */
const fs = require('fs');

let currentStatus = { enabled: false };

function getM2Status() {
  return { ...currentStatus };
}

function readInternalKey() {
  if (process.env.M2_INTERNAL_API_KEY) return process.env.M2_INTERNAL_API_KEY.trim();
  const file = process.env.M2_INTERNAL_API_KEY_FILE;
  if (file && fs.existsSync(file)) return fs.readFileSync(file, 'utf8').trim();
  return null;
}

/** Desfase "+HH:MM" de la zona horaria en esa fecha (M2 guarda fecha y hora locales sin zona). */
function tzOffset(dateStr, timeStr, timeZone) {
  try {
    const probe = new Date(`${dateStr}T${timeStr || '12:00'}:00Z`);
    const part = new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'longOffset' })
      .formatToParts(probe)
      .find((p) => p.type === 'timeZoneName');
    if (part) {
      if (part.value === 'GMT') return '+00:00';
      const m = part.value.match(/GMT([+-]\d{2}):?(\d{2})?/);
      if (m) return `${m[1]}:${m[2] || '00'}`;
    }
  } catch (e) {}
  return '-06:00';
}

function rowOrder(a, b) {
  return a.length - b.length || a.localeCompare(b);
}

/** Convierte el detalle de M2 al formato de evento de M6 (mismos campos que el evento demo y algunos más). */
function buildEventFromM2(detail, capacidadInterna, { recinto, timeZone }) {
  const ev = detail?.evento;
  if (!ev?.id || !ev?.nombre || !ev?.fecha) throw new Error('Detalle de evento de M2 incompleto');
  const zonas = Array.isArray(detail.zonas) ? detail.zonas : [];
  const asientos = Array.isArray(detail.asientos) ? detail.asientos : [];

  const sections = {};
  const zoneNameById = {};
  for (const z of zonas) {
    let name = String(z.nombre || z.id).slice(0, 60);
    if (sections[name]) name = `${name} (${String(z.id).slice(0, 4)})`;
    zoneNameById[z.id] = name;
    sections[name] = {
      zoneId: z.id,
      capacity: 0,
      sold: 0,
      blocked: 0,
      available: 0,
      price: Number(z.precio_centavos || 0) / 100,
      priceCents: Number(z.precio_centavos || 0),
      color: typeof z.color === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(z.color) ? z.color : null,
      rows: [],
    };
  }

  const rowToSection = {};
  const seatToSection = {};
  let vendidosDetalle = 0;
  for (const a of asientos) {
    const name = zoneNameById[a.zona_id];
    if (!name) continue;
    const sec = sections[name];
    const fila = String(a.fila || '').toUpperCase();
    sec.capacity++;
    if (a.estado === 'VENDIDO') {
      sec.sold++;
      vendidosDetalle++;
    } else if (a.estado === 'BLOQUEADO') sec.blocked++;
    else if (a.estado === 'DISPONIBLE') sec.available++;
    if (fila && !sec.rows.includes(fila)) sec.rows.push(fila);
    if (fila && !rowToSection[fila]) rowToSection[fila] = name;
    seatToSection[`${fila}-${Number(a.numero)}`] = name;
  }
  for (const sec of Object.values(sections)) sec.rows.sort(rowOrder);

  const [y, mo, d] = String(ev.fecha).split('-');
  const off = tzOffset(ev.fecha, ev.hora_inicio, timeZone);
  return {
    id: String(ev.id),
    source: 'M2',
    name: String(ev.nombre),
    description: ev.descripcion || null,
    venue: recinto,
    eventDate: `${ev.fecha}T${ev.hora_inicio || '00:00'}:00${off}`,
    eventEndDate: ev.hora_fin ? `${ev.fecha}T${ev.hora_fin}:00${off}` : null,
    eventDateShort: `${d}/${mo}/${y}`,
    startTime: ev.hora_inicio || null,
    endTime: ev.hora_fin || null,
    status: ev.estado || null,
    totalCapacity: Number.isFinite(Number(capacidadInterna?.capacidad))
      ? Number(capacidadInterna.capacidad)
      : asientos.length,
    soldCount: Number.isFinite(Number(capacidadInterna?.vendidos))
      ? Number(capacidadInterna.vendidos)
      : vendidosDetalle,
    availableCount: Number.isFinite(Number(ev.disponibles)) ? Number(ev.disponibles) : null,
    soldSource: capacidadInterna ? 'M2 /internal/eventos/{id}/capacidad' : 'M2 /api/eventos/{id} (asientos VENDIDO)',
    sections,
    rowToSection,
    seatToSection,
    syncedAt: new Date().toISOString(),
  };
}

/** Próximo evento publicado (el de fecha más cercana desde hoy); si todos pasaron, el más reciente. */
function pickEvent(list) {
  const events = (Array.isArray(list) ? list : []).filter((e) => e?.id && (!e.estado || e.estado === 'PUBLICADO'));
  if (!events.length) return null;
  const today = new Date().toISOString().slice(0, 10);
  const key = (e) => `${e.fecha || ''}T${e.hora_inicio || ''}`;
  const upcoming = events.filter((e) => String(e.fecha || '') >= today).sort((a, b) => key(a).localeCompare(key(b)));
  if (upcoming.length) return upcoming[0];
  return events.sort((a, b) => key(b).localeCompare(key(a)))[0];
}

function startM2Sync({ db, onChange }) {
  const base = (process.env.M2_BASE_URL || '').replace(/\/+$/, '');
  if (!base) {
    db.setM2Integration(false);
    currentStatus = { enabled: false };
    // Si un arranque anterior repartió boletos de M4 en zonas de M2, vuelven a "General" como antes.
    db.reassignM4Sections().catch(() => {});
    console.log('[M2] Evento de la cartelera deshabilitado (falta M2_BASE_URL): se usa el evento demo de M6.');
    return { syncNow: async () => ({ enabled: false }), status: () => ({ enabled: false }) };
  }

  const internalKey = readInternalKey();
  const fixedEventId = (process.env.M2_EVENTO_ID || '').trim() || null;
  db.setM2Integration(true, { fixedEventId });
  const recinto = (process.env.RECINTO || 'Auditorio ESCOM').trim().slice(0, 140) || 'Auditorio ESCOM';
  const timeZone = process.env.M2_ZONA_HORARIA || 'America/Mexico_City';
  const intervalMs = Math.max(5000, parseInt(process.env.M2_SYNC_INTERVAL_MS || '30000', 10) || 30000);

  const state = {
    enabled: true,
    baseUrl: base,
    fixedEventId,
    internalKey: Boolean(internalKey),
    recinto,
    intervalMs,
    eventId: db.getLiveEvent()?.id || null,
    eventName: db.getLiveEvent()?.name || null,
    lastAttemptAt: null,
    lastSyncAt: null,
    lastError: null,
    lastWarning: null,
    usingCachedEvent: Boolean(db.getLiveEvent()),
    reassignedTickets: 0,
  };
  currentStatus = { ...state };
  let running = null;

  async function getJson(pathname, headers = {}) {
    const res = await fetch(`${base}${pathname}`, {
      headers: { Accept: 'application/json', ...headers },
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) throw new Error(`M2 respondió HTTP ${res.status} en ${pathname.split('?')[0]}`);
    return res.json();
  }

  async function syncNow() {
    if (running) return running;
    running = (async () => {
      state.lastAttemptAt = new Date().toISOString();
      try {
        let eventId = fixedEventId;
        if (!eventId) {
          const chosen = pickEvent(await getJson('/api/eventos'));
          if (!chosen) throw new Error('M2 no tiene eventos PUBLICADO');
          eventId = chosen.id;
        }
        const detail = await getJson(`/api/eventos/${encodeURIComponent(eventId)}`);

        let capacidad = null;
        state.lastWarning = null;
        if (internalKey) {
          try {
            capacidad = await getJson(`/internal/eventos/${encodeURIComponent(eventId)}/capacidad`, {
              'X-Internal-Key': internalKey,
            });
          } catch (err) {
            state.lastWarning = `Capacidad interna no disponible (${err.message}); vendidos contados del detalle`;
          }
        }

        const event = buildEventFromM2(detail, capacidad, { recinto, timeZone });
        const result = await db.applyM2Event(event);
        Object.assign(state, {
          eventId: event.id,
          eventName: event.name,
          lastSyncAt: event.syncedAt,
          lastError: null,
          usingCachedEvent: false,
          reassignedTickets: result.reassigned,
        });
        if (result.eventChanged || result.reassigned) {
          console.log(
            `[M2] Evento "${event.name}" (${event.id}): capacidad ${event.totalCapacity}, vendidos ${event.soldCount}, ` +
              `${Object.keys(event.sections).length} zona(s); ${result.reassigned} boleto(s) reubicados.`
          );
          onChange?.();
        }
      } catch (err) {
        state.lastError = err.message;
        state.usingCachedEvent = Boolean(db.getLiveEvent());
        console.warn(
          `[M2] No se pudo sincronizar el evento: ${err.message}` +
            (state.usingCachedEvent ? ' (se conserva el último evento bueno)' : ' (se usa el evento demo)')
        );
      } finally {
        currentStatus = { ...state };
        running = null;
      }
      return { ...state };
    })();
    return running;
  }

  syncNow();
  setInterval(syncNow, intervalMs).unref();
  return { syncNow, status: () => ({ ...state }) };
}

module.exports = { startM2Sync, getM2Status, buildEventFromM2, pickEvent };
