/**
 * QR dinámico del boleto (CONTRATOS §7 — RF-23, RF-24).
 *
 * El JWS por sí solo es estático: una captura de pantalla serviría para siempre. Por eso el QR lleva
 * además un MAC que cambia cada 15 s:
 *
 *   w   = floor(unix_time / 15)
 *   mac = b64u(HMAC-SHA256(SK_session, (ticket_id + "|" + str(w)).encode()))
 *   QR  = "B1~<jws>~<session_id>~<exp>~<w>~<mac>"
 *
 * `SK_session` la entrega M5 una vez (`POST /api/wallet/sesion-qr`) derivada de QR_MASTER_KEY con
 * HKDF ligado a la sesión, la identidad y la expiración; M6 la re-deriva en la puerta con los mismos
 * datos del QR, así que no necesita consultar a la wallet. En el navegador se importa como llave
 * HMAC NO exportable: el código de la página puede usarla para firmar ventanas, pero no puede leer
 * sus bytes (ni un script inyectado podría exfiltrarla para generar QR en otro dispositivo).
 *
 * M6 acepta `w` ∈ {actual, actual−1}; un QR de hace más de ~30 s es "Replay".
 */

import { b64uDecode, b64uEncode, utf8 } from './encoding.js';

export const QR_WINDOW_SECONDS = 15;
export const QR_PREFIX = 'B1';
export const QR_SEPARATOR = '~';

/** Ventana actual. `nowMs` debe venir del reloj corregido (ver lib/clock.js). */
export function qrWindow(nowMs = Date.now()) {
  return Math.floor(nowMs / 1000 / QR_WINDOW_SECONDS);
}

/** Milisegundos que faltan para que cambie la ventana. */
export function msUntilNextWindow(nowMs = Date.now()) {
  const period = QR_WINDOW_SECONDS * 1000;
  return period - (nowMs % period);
}

/** Importa `sk_session` (b64u, 32 bytes) como llave HMAC-SHA256 no exportable, solo para firmar. */
export async function importSessionKey(skSessionB64u) {
  const raw = b64uDecode(skSessionB64u);
  if (raw.length !== 32) throw new Error('sk_session debe medir 32 bytes');
  const key = await globalThis.crypto.subtle.importKey('raw', raw, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  raw.fill(0);
  return key;
}

/** mac = b64u(HMAC-SHA256(SK_session, ticket_id|w)). */
export async function qrMac(sessionKey, ticketId, w) {
  const sig = await globalThis.crypto.subtle.sign('HMAC', sessionKey, utf8(`${ticketId}|${w}`));
  return b64uEncode(sig);
}

/** Ensambla el contenido exacto del QR. */
export function buildQrContent({ jws, sessionId, exp, w, mac }) {
  return [QR_PREFIX, jws, sessionId, String(exp), String(w), mac].join(QR_SEPARATOR);
}

/**
 * Genera el QR de la ventana actual.
 * @returns {Promise<{content:string, w:number, mac:string, msLeft:number}>}
 */
export async function generateDynamicQr({ sessionKey, ticketId, jws, sessionId, exp }, nowMs = Date.now()) {
  const w = qrWindow(nowMs);
  const mac = await qrMac(sessionKey, ticketId, w);
  return { content: buildQrContent({ jws, sessionId, exp, w, mac }), w, mac, msLeft: msUntilNextWindow(nowMs) };
}

/** Separa un contenido de QR en sus campos (lo usa el escáner para vista previa y "Cómo funciona"). */
export function parseQrContent(content) {
  const parts = String(content || '').trim().split(QR_SEPARATOR);
  if (parts.length !== 6 || parts[0] !== QR_PREFIX) return null;
  const [, jws, sessionId, exp, w, mac] = parts;
  if (!/^\d+$/.test(exp) || !/^\d+$/.test(w) || jws.split('.').length !== 3) return null;
  return { prefix: parts[0], jws, sessionId, exp: Number(exp), w: Number(w), mac };
}
