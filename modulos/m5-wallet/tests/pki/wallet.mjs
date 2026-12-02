// La wallet solo confía en la llave del Módulo 4 si la certifica la PKI del Módulo 1 (pki-m4.js + wallet.js).
// PKI de PRUEBA de tests/pki/fixtures (válida 2026-01-01..2036-01-01).
import "fake-indexeddb/auto";
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
if (!globalThis.crypto) globalThis.crypto = webcrypto;

const fx = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "ascii");
const meta = JSON.parse(fx("meta.json"));
// Configuración que en el sistema integrado sirve el gateway en /wallet/env.js.
globalThis.WALLET_ENV = { m4BaseUrl: "http://m4.prueba", authSimulado: true, seedDemo: false, pkiRootSha256: meta.rootSha256 };

const S = await import("../../src/js/storage.js");
const W = await import("../../src/js/wallet.js");
const P = await import("../../src/js/pki-m4.js");
const { toB64u } = await import("../../src/js/cripto.js");

let ok = 0, total = 0;
const check = (name, cond, extra = "") => { total++; if (cond) ok++; console.log(`${cond ? "OK   " : "FALLO"} | Wallet PKI | ${name}${cond ? "" : ` ${JSON.stringify(extra)}`}`); };

// Boleto con JWS ES256 firmado por la llave certificada de PRUEBA.
const der = Uint8Array.from(atob(fx("leaf-key.pem").replace(/-----[^-]+-----|\s/g, "")), (c) => c.charCodeAt(0));
const signKey = await crypto.subtle.importKey("pkcs8", der, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
const enc = new TextEncoder();
const b64json = (o) => toB64u(enc.encode(JSON.stringify(o)));
const ticket = { ticketId: "3f6c1d2e-0000-4000-8000-0000000000aa", event: "Noche de Jazz ESCOM", date: "2026-12-20", seat: "A-12", titular: "usr-1", status: "ACTIVO", skSession: toB64u(new Uint8Array(32)) };
const input = `${b64json({ alg: "ES256", kid: "k", typ: "JWT" })}.${b64json({ iss: "ticket-engine", jti: ticket.ticketId, seatId: ticket.seat, eventName: ticket.event, sub: ticket.titular })}`;
ticket.signatureECDSA = `${input}.${toB64u(await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, signKey, enc.encode(input)))}`;

const database = S.createDB("wallet-pki");
await W.initWallet({ seedDemo: false, database });
await S.saveIssuerKey(meta.leafJwk, { database });
await S.saveTickets([ticket], { database });

let served = {};
const requested = [];
const fakeFetch = async (url) => {
  requested.push(url);
  const body = served[new URL(url).pathname];
  if (body === undefined) throw new TypeError("sin conexión");
  return { ok: body !== null, status: body === null ? 404 : 200, text: async () => body ?? "" };
};
const sync = () => P.descargarCadenaM4({ database, fetchImpl: fakeFetch });
const chain = fx("leaf.pem") + fx("events.pem") + fx("root.pem");

check("configuración leída de WALLET_ENV.pkiRootSha256", P.PKI_CONFIGURADA && P.PKI_ROOT_SHA256 === meta.rootSha256);

let r = await W.loadTicket(ticket.ticketId, { database });
check("sin cadena descargada: INVALIDO", r.state === W.TICKET_STATE.INVALID && /no publicó su certificado/.test(r.reason), r);

served = { "/pki/chain.pem": chain, "/pki/crl": fx("crl-empty.pem") };
const got = await sync();
check("descarga /pki/chain.pem y /pki/crl de M4", got.chain && got.crl
  && requested.includes("http://m4.prueba/pki/chain.pem") && requested.includes("http://m4.prueba/pki/crl"));
r = await W.loadTicket(ticket.ticketId, { database });
check("cadena válida y sin revocar: VALIDO con QR", r.state === W.TICKET_STATE.VALID && r.ticket?.skSession, r);

served = { "/pki/chain.pem": chain, "/pki/crl": fx("crl-revoked.pem") };
await sync();
r = await W.loadTicket(ticket.ticketId, { database });
check("revocado por M1: INVALIDO e indica la revocación", r.state === W.TICKET_STATE.INVALID && /revocó/.test(r.reason) && r.reason.includes(meta.leafSerial), r);

served = {}; // sin conexión: se conserva la última CRL (la revocada)
await sync();
r = await W.loadTicket(ticket.ticketId, { database });
check("sin conexión conserva la última CRL descargada", r.state === W.TICKET_STATE.INVALID && /revocó/.test(r.reason), r);

served = { "/pki/chain.pem": fx("leaf-other-key.pem") + fx("events.pem") + fx("root.pem"), "/pki/crl": fx("crl-empty.pem") };
await sync();
r = await W.loadTicket(ticket.ticketId, { database });
check("certificado de otra llave: INVALIDO", r.state === W.TICKET_STATE.INVALID && /no es la del certificado/.test(r.reason), r);

served = { "/pki/chain.pem": fx("leaf-rogue.pem") + fx("rogue-events.pem") + fx("rogue-root.pem"), "/pki/crl": fx("crl-forged.pem") };
await sync();
r = await W.loadTicket(ticket.ticketId, { database });
check("cadena de otra raíz: INVALIDO", r.state === W.TICKET_STATE.INVALID && /raíz distinta/.test(r.reason), r);

served = { "/pki/chain.pem": chain, "/pki/crl": fx("crl-empty.pem") };
await sync();
check("sin PKI configurada no se exige cadena", (await P.problemaDeCadenaM4(meta.leafJwk, { database, rootSha256: "" })) === null);
check("descarga deshabilitada sin PKI", (await P.descargarCadenaM4({ database, fetchImpl: fakeFetch, enabled: false })) === null);

await W.closeWallet({ database });
check("cerrar sesión borra la cadena guardada", (await database.keys.get(P.PKI_ENTRY_ID)) === undefined);

console.log(`\n${ok}/${total} pruebas correctas`);
if (ok !== total) process.exit(1);
