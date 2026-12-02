/**
 * Lógica de la wallet (RF-19..RF-24): sincroniza con M5, guarda cifrado en IndexedDB, verifica firmas
 * offline con la llave de M4 cacheada y administra la sesión del QR dinámico.
 */
import { ApiError, asList } from '../api/client.js';
import { getCertificadoEmisor } from '../api/issuance.js';
import { crearSesionQr, listBoletos } from '../api/wallet.js';
import { importEs256PublicJwk, verifyTicketJws } from '../crypto/jws.js';
import { importSessionKey } from '../crypto/qr.js';
import {
  loadIssuerJwk,
  loadQrSession,
  loadWalletTickets,
  saveIssuerJwk,
  saveQrSession,
  saveWalletTickets,
} from '../crypto/storage.js';
import { nowSec } from './clock.js';

/* ---------- Llave pública del emisor (M4) ---------- */

let issuerPromise = null;

/**
 * RF-22: obtiene la JWK de M4 desde la caché local o, si no hay (o `refresh`), desde el API.
 * Sin red y sin caché no se puede verificar: se informa en la interfaz.
 */
export function getIssuerKey({ refresh = false } = {}) {
  if (issuerPromise && !refresh) return issuerPromise;
  issuerPromise = (async () => {
    let cached = null;
    try {
      cached = await loadIssuerJwk();
    } catch {
      /* IndexedDB no disponible */
    }
    if (cached && !refresh) return { key: await importEs256PublicJwk(cached.jwk), kid: cached.kid || cached.jwk.kid, source: 'cache' };
    try {
      const cert = await getCertificadoEmisor();
      const jwk = cert.jwk;
      const kid = cert.kid || jwk?.kid;
      const key = await importEs256PublicJwk(jwk);
      await saveIssuerJwk({ jwk, kid }).catch(() => {});
      return { key, kid, source: 'server' };
    } catch (e) {
      if (cached) return { key: await importEs256PublicJwk(cached.jwk), kid: cached.kid || cached.jwk.kid, source: 'cache' };
      throw e;
    }
  })().catch((e) => {
    issuerPromise = null;
    throw e;
  });
  return issuerPromise;
}

/** Verifica un boleto; si viene con un `kid` nuevo (rotación de llave en M4), recarga la JWK una vez. */
export async function verifyTicket(jws) {
  let issuer = await getIssuerKey();
  let r = await verifyTicketJws(jws, issuer.key, { kid: issuer.kid, now: nowSec() });
  if (r.unknownKid && issuer.source === 'cache') {
    try {
      issuer = await getIssuerKey({ refresh: true });
      r = await verifyTicketJws(jws, issuer.key, { kid: issuer.kid, now: nowSec() });
    } catch {
      /* sin red: se queda el resultado anterior */
    }
  }
  return { ...r, kid: issuer.kid };
}

/* ---------- Boletos ---------- */

/** Copia local descifrada (instantánea, funciona sin red). */
export async function loadCachedTickets(userId) {
  try {
    return await loadWalletTickets(userId);
  } catch {
    return { tickets: [], tampered: 0, syncedAt: null, unavailable: true };
  }
}

/**
 * Descarga los boletos de M5 y reemplaza la copia local cifrada.
 * @returns {{tickets, source:'server'|'cache', syncedAt, error?}}
 */
export async function syncTickets(userId) {
  try {
    const list = asList(await listBoletos(), 'boletos');
    try {
      await saveWalletTickets(userId, list);
    } catch {
      /* si IndexedDB falla, al menos se muestran */
    }
    return { tickets: list, source: 'server', syncedAt: Date.now() };
  } catch (error) {
    const cached = await loadCachedTickets(userId);
    return { ...cached, source: 'cache', error };
  }
}

/** Datos para mostrar: `resumen` del contrato o, si falta, el payload firmado. */
export function ticketView(t, payload) {
  const r = t.resumen || {};
  const p = payload || {};
  return {
    evento: r.evento || p.evt?.nombre || 'Evento',
    fecha: r.fecha || p.evt?.fecha,
    inicio: r.inicio || p.evt?.inicio,
    zona: r.zona || p.seat?.zona || '—',
    fila: r.fila || p.seat?.fila || '—',
    numero: r.numero ?? p.seat?.numero ?? '—',
  };
}

/* ---------- Sesión del QR dinámico (§7) ---------- */

/**
 * Devuelve {session_id, exp, identity_hash, key} lista para firmar ventanas. Se reutiliza la guardada
 * mientras le quede más de 1 min; si no, se pide una nueva a M5 (requiere red).
 */
export async function getQrSession(userId, { forceNew = false } = {}) {
  if (!forceNew) {
    try {
      const s = await loadQrSession(userId);
      if (s?.key && Number(s.exp) > nowSec() + 60) return { ...s, source: 'cache' };
    } catch {
      /* sin IndexedDB */
    }
  }
  const r = await crearSesionQr();
  if (!r?.sk_session || !r?.session_id) throw new ApiError(502, 'La wallet no devolvió una sesión QR válida');
  const key = await importSessionKey(r.sk_session); // CryptoKey HMAC no exportable
  const session = { session_id: r.session_id, exp: Number(r.exp), identity_hash: r.identity_hash, key };
  try {
    await saveQrSession(userId, session);
  } catch {
    /* sigue en memoria */
  }
  return { ...session, source: 'server' };
}
