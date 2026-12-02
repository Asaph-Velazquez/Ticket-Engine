/** M5 — Wallet (CONTRATOS §7). RF-19 a RF-25. */
import { api } from './client.js';

export const listBoletos = () => api('/api/wallet/boletos'); // RF-20
/** `{session_id, exp, identity_hash, sk_session}` — se pide una vez y se guarda como llave no exportable. */
export const crearSesionQr = () => api('/api/wallet/sesion-qr', { method: 'POST' });
