// ==========================================
// MÓDULO 5: Simulación de API y Recepción (Módulo 4)
// Responsable: Paloma Herrera Cid
// ==========================================

import { saveTickets } from "./storage.js";

let sessionAccessToken = null;

export function setMockAccessToken(token) {
  sessionAccessToken = typeof token === "string" && token.trim() ? token.trim() : null;
}

export const MockModulo4API = {
  /**
   * Simula GET /api/v1/wallet/tickets y guarda los boletos cifrados en IndexedDB.
   */
  async fetchUserTickets(tokenOverride) {
    const token = tokenOverride || sessionAccessToken;
    console.log("[API Mock] Solicitando boletos al Módulo 4...", {
      hasBearerToken: Boolean(token),
    });

    await new Promise((resolve) => setTimeout(resolve, 400));

    const tickets = [
      {
        ticketId: "BOL-001",
        event: "Concierto de prueba",
        date: "10/11/2026",
        seat: "A12",
        titular: "Usuario de prueba",
        status: "ACTIVO",
        skSession: "SK_SESSION_TEST_9988776654321",
        signatureECDSA: "MEYCIQDx...mock_ecdsa_signature...==",
      },
    ];

    // La verificación de firma con verifyTicket (cripto.js) se integrará
    // cuando se cuente con la llave pública válida de la PKI / Módulo 4.
    await saveTickets(tickets, { syncedAt: Date.now() });
    console.log("[API Mock] Boletos guardados de forma cifrada con storage.js.");

    return tickets;
  },

  getContractDetails() {
    return {
      endpoint: "GET /api/v1/wallet/tickets",
      headers: {
        Authorization: "Bearer <JWT_MODULO_1>",
      },
      responseFormat: {
        status: "success",
        data: {
          tickets: "Array de objetos boleto con ticketId, event, date, seat, titular, status, skSession y signatureECDSA",
        },
      },
    };
  },
};