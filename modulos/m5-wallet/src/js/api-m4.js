/*
OBJETIVO:
Recibir los boletos firmados del Módulo 4 (Ticket Engine) y guardarlos cifrados.

CONTRATO (Módulo 4):
  GET {M4_BASE_URL}/api/wallet/me/tickets
  Authorization: Bearer <access_token del Módulo 1>   (M4 verifica el JWT con el JWKS de M1)
  -> { tickets: [{ ticketId, event, date, seat, titular, status, signatureECDSA, skSession }],
       publicKeyJwk: { kty, crv, x, y } }
- signatureECDSA es el JWS ES256 completo; wallet.js lo verifica antes de mostrar el QR.
- skSession (base64url, 32 bytes) es la clave del QR dinámico; solo llega al titular.
- Con window.WALLET_ENV.pkiRootSha256 se descargan además la cadena (GET /pki/chain.pem) y la CRL
  (GET /pki/crl) para que wallet.js confíe en publicKeyJwk solo si la certifica el Módulo 1 (pki-m4.js).
*/

import { fetchAutenticado } from './auth.js';
import { M4_BASE_URL } from './config.js';
import { saveIssuerKey, saveTickets, listTickets, deleteTicket } from './storage.js';
import { descargarCadenaM4 } from './pki-m4.js';

export const M4_INTEGRADO = Boolean(M4_BASE_URL);

/** Descarga los boletos del titular y reemplaza los guardados. Devuelve cuántos llegaron. */
export async function sincronizarBoletos() {
  if (!M4_INTEGRADO) return null;
  const res = await fetchAutenticado(`${M4_BASE_URL.replace(/\/+$/, '')}/api/wallet/me/tickets`, {
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });
  if (!res.ok) {
    const err = new Error(`El Módulo 4 respondió ${res.status}`);
    err.code = `M4_${res.status}`;
    throw err;
  }
  const { tickets, publicKeyJwk } = await res.json();
  if (!Array.isArray(tickets)) throw new Error('Respuesta del Módulo 4 inválida');

  await saveIssuerKey(publicKeyJwk);
  // Cadena y CRL del Módulo 1 (solo con PKI configurada; un fallo de red conserva la copia anterior).
  await descargarCadenaM4().catch(() => null);
  // Quita boletos que ya no pertenecen a esta cuenta (p. ej. de una sesión anterior).
  const vigentes = new Set(tickets.map((t) => t.ticketId));
  for (const guardado of await listTickets()) {
    if (!vigentes.has(guardado.ticketId)) await deleteTicket(guardado.ticketId);
  }
  if (tickets.length) await saveTickets(tickets, { syncedAt: Date.now() });
  return tickets.length;
}
