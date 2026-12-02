/** M4 — Emisión (CONTRATOS §6). RF-22, RF-56. */
import { api } from './client.js';

/** `{kid, jwk, certificate_pem, chain_pem}` — llave pública con la que se verifican los boletos. */
export const getCertificadoEmisor = () => api('/api/emision/certificado', { auth: false });
export const verificarBoleto = (jws) => api('/api/boletos/verificar', { method: 'POST', body: { jws }, auth: false });
