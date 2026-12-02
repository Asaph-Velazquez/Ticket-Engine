/**
 * Estado del apartado en curso (RF-44/45) compartido entre la página del evento y el checkout.
 * Se guarda en sessionStorage: el `lock_token` es un comprobante firmado con HMAC por M2, no un
 * secreto de pago; aun así se limita a la pestaña y se borra al terminar o expirar.
 */
import { b64uDecode, fromUtf8 } from '../crypto/encoding.js';
import { toEpochMs } from './format.js';

const KEY = 'boletos.checkout';

export function saveCheckout(data) {
  try {
    sessionStorage.setItem(KEY, JSON.stringify({ ...data, savedAt: Date.now() }));
  } catch {
    /* sin almacenamiento: el flujo sigue en memoria */
  }
}

export function loadCheckout() {
  try {
    const c = JSON.parse(sessionStorage.getItem(KEY) || 'null');
    if (!c?.lock?.lock_token) return null;
    return c;
  } catch {
    return null;
  }
}

export function clearCheckout() {
  try {
    sessionStorage.removeItem(KEY);
  } catch {
    /* nada */
  }
}

export const lockExpiryMs = (lock) => toEpochMs(lock?.exp) ?? toEpochMs(decodeLockToken(lock?.lock_token)?.exp);

/** Lee el payload del lock_token (sin verificar: la llave HMAC solo la tiene M2). */
export function decodeLockToken(token) {
  try {
    return JSON.parse(fromUtf8(b64uDecode(String(token).split('.')[0])));
  } catch {
    return null;
  }
}
