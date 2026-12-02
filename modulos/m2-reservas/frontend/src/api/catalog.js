/** M2 — Cartelera, asientos y bloqueo (CONTRATOS §4). RF-41 a RF-48. */
import { api } from './client.js';

export const listEventos = ({ todos = false } = {}) => api(`/api/eventos${todos ? '?todos=1' : ''}`); // RF-42
export const getEvento = (id) => api(`/api/eventos/${encodeURIComponent(id)}`); // RF-43
export const getMapa = (id) => api(`/api/eventos/${encodeURIComponent(id)}/mapa`); // RF-46

export const crearEvento = (data) => api('/api/eventos', { method: 'POST', body: data }); // RF-41
export const actualizarEvento = (id, data) => api(`/api/eventos/${encodeURIComponent(id)}`, { method: 'PUT', body: data });
export const publicarEvento = (id) => api(`/api/eventos/${encodeURIComponent(id)}/publicar`, { method: 'POST' });
export const cancelarEvento = (id) => api(`/api/eventos/${encodeURIComponent(id)}/cancelar`, { method: 'POST' });

/** RF-44/45: bloqueo atómico (todos o ninguno) → `{lock_token, exp, total_centavos, asientos}`. */
export const bloquearAsientos = (eventoId, asientoIds) =>
  api('/api/asientos/bloquear', { method: 'POST', body: { evento_id: eventoId, asiento_ids: asientoIds } });
export const liberarAsientos = (lockToken) => api('/api/asientos/liberar', { method: 'POST', body: { lock_token: lockToken } });

/** URL del WebSocket del mapa en el mismo origen (ws:// o wss:// según la página). RF-47 */
export function mapaWsUrl(eventoId) {
  const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
  return `${proto}//${window.location.host}/ws/eventos/${encodeURIComponent(eventoId)}`;
}
