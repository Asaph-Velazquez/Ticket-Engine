/*
OBJETIVO:
Emisor de PRUEBA: simula al Modulo 4 (Ticket Engine) mientras no este integrado.

RESPONSABILIDADES:
- Firmar con ECDSA P-256 (cripto.js) los boletos de demostracion de la wallet.
- Generar una SK_session aleatoria de 32 bytes por boleto para el QR dinamico (base64url).

CONSIDERACIONES DE SEGURIDAD:
- La clave privada solo existe en memoria mientras se firma: no se guarda ni se exporta.
- La wallet solo recibe la clave publica (JWK) para verificar las firmas.
- Retirar este modulo cuando la wallet reciba los boletos firmados del Modulo 4.

DEPENDENCIAS:
cripto.js
*/

import { exportPublicKeyJwk, generateECDSAKeyPair, signTicket, toB64u } from "./cripto.js";

// Formato del contrato del Modulo 4 (docs/api.md de la rama apiRest). BOL-001 es el boleto oficial
// de prueba que muestran las pantallas del front; BOL-002 usa los datos de la primera version del front.
export const DEMO_TICKETS = [
  { ticketId: "BOL-001", event: "Concierto de prueba", date: "10/11/2026", seat: "A12", titular: "Usuario de prueba" },
  {
    ticketId: "BOL-002", event: "Auditorio Nacional", date: "15/11/2026",
    seat: "Zona A - Fila 3, Asiento 12", titular: "Usuario de prueba",
  },
];

// DEMOSTRACION de boleto alterado: el emisor firma `original` y, ya firmado, se le aplica
// `alteration` conservando la firma original (simula a alguien que edita el asiento despues de recibirlo).
// La wallet debe detectarlo con la verificacion ECDSA, marcarlo como INVALIDO y no generar su QR.
export const DEMO_TAMPERED_TICKETS = [
  {
    original: {
      ticketId: "BOL-003", event: "Boleto alterado (demostración)", date: "20/11/2026",
      seat: "B07", titular: "Usuario de prueba",
    },
    alteration: { seat: "VIP - Fila 1, Asiento 1" },
  },
];

// Regresa los boletos firmados y la clave publica del emisor.
// Los boletos de `tampered` se firman con sus datos originales y despues se alteran.
export async function issueDemoTickets(data = DEMO_TICKETS, tampered = DEMO_TAMPERED_TICKETS) {
  const { privateKey, publicKey } = await generateECDSAKeyPair();
  const sign = async (ticket) => ({
    ...ticket,
    status: "ACTIVO",
    skSession: toB64u(crypto.getRandomValues(new Uint8Array(32))),
    signatureECDSA: await signTicket(ticket, privateKey),
  });
  const valid = await Promise.all(data.map(sign));
  const altered = await Promise.all(tampered.map(async ({ original, alteration }) => ({
    ...(await sign(original)),
    ...alteration, // cambia datos firmados; signatureECDSA sigue siendo la del original
  })));
  return { tickets: [...valid, ...altered], publicKeyJwk: await exportPublicKeyJwk(publicKey) };
}
