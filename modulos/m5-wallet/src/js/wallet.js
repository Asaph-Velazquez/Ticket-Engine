/*
OBJETIVO:
Gestionar la informacion y visualizacion de los boletos del usuario.

RESPONSABILIDADES:
- Consultar los boletos disponibles para la wallet (storage.js: IndexedDB cifrado con AES-GCM).
- Preparar la lista de boletos y sus datos principales para las pantallas.
- Presentar los detalles de un boleto seleccionado con su firma ECDSA verificada (cripto.js).
- Gestionar los estados de boleto valido, invalido o no disponible.
- Preparar la recepcion de boletos firmados desde el Modulo 4 (mientras tanto, emisor-prueba.js).

CONSIDERACIONES DE SEGURIDAD:
- La firma cubre los datos del boleto; no cubre la firma misma, la SK_session ni el status local
  (formato provisional, pendiente de acordar con el Modulo 4).
- La clave publica del emisor se guarda en la tabla keys; la wallet nunca tiene la clave privada.
- Solo un boleto con firma valida entrega su SK_session para generar el QR.

DEPENDENCIAS:
storage.js, cripto.js y emisor-prueba.js (solo mientras no este integrado el Modulo 4).
*/

import { db, openStorage, saveTickets, listTickets, getTicket, clearWallet, StorageError } from "./storage.js";
import { importPublicKeyJwk, isCompactJws, verifyJws, verifyTicket } from "./cripto.js";
import { issueDemoTickets } from "./emisor-prueba.js";
import { problemaDeCadenaM4, borrarCadenaM4 } from "./pki-m4.js";

export { TICKET_STATUS } from "./storage.js";

export const ISSUER_KEY_ID = "issuer-public-key";

export const TICKET_STATE = Object.freeze({
  VALID: "VALIDO",              // firma ECDSA correcta: se muestra el QR
  INVALID: "INVALIDO",          // sin firma, datos alterados, otro emisor o sin clave para verificar
  UNAVAILABLE: "NO_DISPONIBLE", // no existe o no se pudo descifrar
});

// ---------- Inicio ----------
// Abre IndexedDB y, si la wallet esta vacia, guarda los boletos del emisor de prueba.
export async function initWallet({ seedDemo = true, database = db } = {}) {
  await openStorage(database);
  if (seedDemo && (await listTickets({ database })).length === 0) {
    await saveDemoTickets(database);
  }
}

async function saveDemoTickets(database) {
  const { tickets, publicKeyJwk } = await issueDemoTickets();
  try {
    await database.keys.add({ id: ISSUER_KEY_ID, jwk: publicKeyJwk, createdAt: Date.now() });
  } catch (err) {
    if (err?.name === "ConstraintError") return; // otra pestana ya guardo los boletos de prueba
    throw err;
  }
  try {
    await saveTickets(tickets, { syncedAt: Date.now(), database });
  } catch (err) {
    await database.keys.delete(ISSUER_KEY_ID).catch(() => {}); // permite reintentar en la siguiente carga
    throw err;
  }
}

// ---------- Cerrar sesion ----------
// Borra los boletos y la clave AES local (clearWallet de storage.js) y regresa cuantos boletos borro.
// Con el emisor de prueba tambien borra su clave publica: issueDemoTickets() crea un par de claves nuevo
// cada vez, asi que la clave anterior no verificaria los boletos de la siguiente sesion e initWallet
// no podria volver a guardarlos. Con el Modulo 4 integrado, usar demoIssuer: false (conserva la clave).
export async function closeWallet({ demoIssuer = true, database = db } = {}) {
  const count = await clearWallet({ database });
  if (demoIssuer) await database.keys.delete(ISSUER_KEY_ID);
  await borrarCadenaM4({ database }).catch(() => {});
  return count;
}

// ---------- Firma del emisor ----------
// Datos que firma el emisor: el boleto sin la firma, sin la SK_session y sin el status local.
export function signedData(ticket) {
  const { signatureECDSA, skSession, status, ...data } = ticket;
  return data;
}

async function issuerKey(database) {
  const entry = await database.keys.get(ISSUER_KEY_ID);
  return entry?.jwk ? importPublicKeyJwk(entry.jwk) : null;
}

// Regresa por que la firma no es valida, o null si es valida.
async function signatureProblem(ticket, database) {
  if (typeof ticket.signatureECDSA !== "string") return "El boleto no trae firma ECDSA";
  const key = await issuerKey(database).catch(() => null);
  if (!key) return "No hay una clave pública confiable del emisor para verificar la firma";
  if (isCompactJws(ticket.signatureECDSA)) {
    // Boleto real del Modulo 4: JWS ES256 cuyos claims deben coincidir con lo que se muestra.
    const claims = await verifyJws(ticket.signatureECDSA, key);
    if (!claims) return "La firma ECDSA (JWS ES256) del Módulo 4 no es válida";
    if (claims.iss !== "ticket-engine" || claims.jti !== ticket.ticketId || claims.seatId !== ticket.seat
        || claims.eventName !== ticket.event || claims.sub !== ticket.titular) {
      return "Los datos del boleto no coinciden con los firmados por el Módulo 4";
    }
    // Con PKI configurada (WALLET_ENV.pkiRootSha256) la llave de M4 debe estar certificada por el
    // Modulo 1: cadena hasta la raiz fijada, EKU de firma de eventos, vigencia y CRL (pki-m4.js).
    const entry = await database.keys.get(ISSUER_KEY_ID).catch(() => null);
    return problemaDeCadenaM4(entry?.jwk, { database });
  }
  const valid = await verifyTicket(signedData(ticket), ticket.signatureECDSA, key);
  return valid ? null : "La firma ECDSA no corresponde a los datos del boleto";
}

// ---------- Datos para las pantallas ----------
// Une los formatos de boleto usados hasta ahora: contrato del Modulo 4 y mock de storage
// (event, date, seat, titular), version anterior del contrato (eventDetails) y prueba de cripto (evento, fecha, asiento).
export function describeTicket(ticket) {
  const d = ticket.eventDetails ?? {};
  const c = jwsClaims(ticket.signatureECDSA);
  return {
    ticketId: ticket.ticketId,
    name: d.name ?? ticket.event ?? ticket.evento ?? `Boleto ${ticket.ticketId}`,
    date: d.date ?? ticket.date ?? ticket.fecha ?? "",
    seat: d.seat ?? ticket.seat ?? ticket.asiento ?? "",
    holder: d.holder ?? ticket.titular ?? "",
    status: ticket.status,
    // Solo para mostrar (boletos del Modulo 4): la firma se verifica aparte en loadTicket.
    venue: c?.venue ?? "",
    time: Number.isInteger(c?.eventStartsAt) ? horaLocal(c.eventStartsAt) : "",
  };
}

// Claims del JWS sin verificar (base64url del payload); null si no es un JWS.
function jwsClaims(token) {
  if (!isCompactJws(token)) return null;
  try {
    const p = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(decodeURIComponent(escape(atob(p + "===".slice((p.length + 3) % 4)))));
  } catch {
    return null;
  }
}

function horaLocal(epochSeconds) {
  return new Date(epochSeconds * 1000).toLocaleTimeString("es-MX", {
    hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone: "America/Mexico_City",
  });
}

// Lista "Mis boletos". Un boleto danado llega como { ticketId, status, error } y no bloquea a los demas.
export async function loadTicketList({ database = db } = {}) {
  const tickets = await listTickets({ decrypt: true, database });
  return tickets.map((t) => (t.error ? { ticketId: t.ticketId, status: t.status, error: t.error } : describeTicket(t)));
}

// Detalle: descifra el boleto y verifica su firma. Solo un boleto VALIDO trae el boleto completo (con SK_session).
export async function loadTicket(ticketId, { database = db } = {}) {
  let ticket;
  try {
    ticket = await getTicket(ticketId, { database });
  } catch (err) {
    if (!(err instanceof StorageError)) throw err;
    return { state: TICKET_STATE.UNAVAILABLE, ticketId, error: err.code, reason: err.message };
  }
  if (!ticket) return { state: TICKET_STATE.UNAVAILABLE, ticketId, reason: "El boleto no existe en la wallet" };

  const view = describeTicket(ticket);
  const problem = await signatureProblem(ticket, database);
  if (problem) return { state: TICKET_STATE.INVALID, ticketId, view, reason: problem };
  return { state: TICKET_STATE.VALID, ticketId, view, ticket };
}
