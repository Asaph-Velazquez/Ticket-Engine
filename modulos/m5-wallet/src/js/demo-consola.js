/*
OBJETIVO:
DEMOSTRACION desde la consola del navegador (F12): falsificar un boleto guardado y comprobar
que la verificacion ECDSA lo rechaza y la wallet no genera su QR.

USO (en la consola de la pagina de la wallet):
  await falsificar("BOL-001")                 // cambia el asiento y conserva la firma original
  await falsificar("BOL-001", { seat: "X" })  // cambia los campos que se indiquen
  await restaurar("BOL-001")                  // regresa los datos firmados originales
Despues de cada comando, abrir (o volver a abrir) el boleto en la wallet.

CONSIDERACIONES DE SEGURIDAD:
- Solo modifica datos firmados: nunca toca la firma, ni vuelve a firmar (la wallet no tiene la clave privada).
- El boleto se vuelve a guardar cifrado con AES-GCM, igual que cualquier otro.
- restaurar() usa los datos originales del emisor de prueba; no guarda copias sin cifrar.
- Retirar este modulo junto con emisor-prueba.js cuando se integre el Modulo 4.

DEPENDENCIAS:
storage.js, emisor-prueba.js
*/

import { db, getTicket, saveTicket } from "./storage.js";
import { DEMO_TICKETS, DEMO_TAMPERED_TICKETS } from "./emisor-prueba.js";

const DEFAULT_ALTERATION = { seat: "VIP - Fila 1, Asiento 1" };
const PROTECTED = ["ticketId", "signatureECDSA", "skSession", "status"];

// Datos firmados originales de los boletos de prueba, por ticketId.
const ORIGINALS = new Map([
  ...DEMO_TICKETS.map((t) => [t.ticketId, t]),
  ...DEMO_TAMPERED_TICKETS.map((t) => [t.original.ticketId, t.original]),
]);

async function requireTicket(ticketId, database) {
  const ticket = await getTicket(ticketId, { database });
  if (!ticket) throw new Error(`El boleto ${ticketId} no existe en la wallet`);
  return ticket;
}

// Cambia datos firmados del boleto guardado conservando su firma ECDSA original.
export async function falsificar(ticketId, alteration = DEFAULT_ALTERATION, { database = db } = {}) {
  const blocked = Object.keys(alteration).filter((k) => PROTECTED.includes(k));
  if (blocked.length) throw new Error(`Solo se pueden cambiar datos del boleto, no: ${blocked.join(", ")}`);
  const ticket = await requireTicket(ticketId, database);
  await saveTicket({ ...ticket, ...alteration }, { database });
  const msg = `${ticketId} falsificado: ${JSON.stringify(alteration)} con la firma original. Abre el boleto en la wallet.`;
  console.info(msg);
  return msg;
}

// Regresa los datos firmados originales (solo boletos del emisor de prueba).
export async function restaurar(ticketId, { database = db } = {}) {
  const original = ORIGINALS.get(ticketId);
  if (!original) throw new Error(`No hay datos originales de ${ticketId} (solo boletos de prueba)`);
  const { signatureECDSA, skSession, status } = await requireTicket(ticketId, database);
  await saveTicket({ ...original, signatureECDSA, skSession, status }, { database });
  const msg = `${ticketId} restaurado con sus datos firmados originales. Abre el boleto en la wallet.`;
  console.info(msg);
  return msg;
}

// Disponibles en la consola del navegador.
if (typeof window !== "undefined") Object.assign(window, { falsificar, restaurar });
