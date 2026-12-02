/** M3 — Pagos (CONTRATOS §5). RF-26 a RF-33. */
import { api } from './client.js';

/** RF-26: intercambio ECDH. `client_public_key` = b64u del punto P-256 sin comprimir. */
export const handshake = (clientPublicKey) => api('/api/pagos/handshake', { method: 'POST', body: { client_public_key: clientPublicKey } });

/** RF-27/28: orden cifrada con AES-256-GCM; el total lo calcula el servidor con precios de M2. */
export const crearOrden = ({ handshake_id, iv, ciphertext }) => api('/api/pagos/ordenes', { method: 'POST', body: { handshake_id, iv, ciphertext } });

/** RF-29/30: PaymentIntent (Stripe o simulado). */
export const crearIntento = (ordenId) => api('/api/pagos/intentos', { method: 'POST', body: { orden_id: ordenId } });

/** Solo modo simulado: dispara el mismo webhook firmado que usaría Stripe (RF-31). */
export const confirmarSimulado = (ordenId, numeroTarjeta) =>
  api('/api/pagos/simulado/confirmar', { method: 'POST', body: { orden_id: ordenId, numero_tarjeta: numeroTarjeta } });

export const getOrden = (ordenId) => api(`/api/pagos/orden/${encodeURIComponent(ordenId)}`);
