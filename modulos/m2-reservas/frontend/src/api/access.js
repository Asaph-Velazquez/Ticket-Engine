/** M6 — Validación en acceso, auditoría y aforo (CONTRATOS §8). RF-34 a RF-40. */
import { deviceAuthHeaders } from '../crypto/device.js';
import { nowSec } from '../lib/clock.js';
import { api } from './client.js';

/**
 * RF-34..38: validación firmada por el dispositivo + Bearer de staff.
 * El body se serializa UNA vez y esos mismos bytes se firman y se envían. Si hay que reintentar tras
 * refrescar el token, la firma se recalcula con un timestamp nuevo.
 */
export function validarAcceso(device, { qr, eventoId }) {
  const rawBody = JSON.stringify({ qr, evento_id: eventoId });
  return api('/api/acceso/validar', { method: 'POST', rawBody, headers: () => deviceAuthHeaders(device, rawBody, nowSec()) });
}

/** Prueba el enrolamiento: petición firmada sin cuerpo (se firma `timestamp + "."`). */
export const probarDispositivo = (device) => api('/api/acceso/dispositivo', { headers: () => deviceAuthHeaders(device, '', nowSec()) });

export const getAforo = (eventoId) => api(`/api/aforo/${encodeURIComponent(eventoId)}`, { auth: false });
export const aforoStreamUrl = (eventoId) => `/api/aforo/${encodeURIComponent(eventoId)}/stream`;

export const getBitacora = (eventoId) => api(`/api/auditoria/bitacora${eventoId ? `?evento_id=${encodeURIComponent(eventoId)}` : ''}`); // RF-39
export const verificarBitacora = () => api('/api/auditoria/verificar');
