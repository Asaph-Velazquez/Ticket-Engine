// Prueba de revocación de la PKI (Punto 4). Revoca en M1 el certificado de la llave de M4 y comprueba que
// el validador de puertas (M6) rechaza como FAKE los boletos firmados con esa llave.
// Deja el sistema rechazando boletos: después hay que reenrolar M4
//   docker compose -f docker-compose.yml -f docker-compose.sistema.yml run --rm -e M4_PKI_FORCE=1 m4-pki-enroll
// y correr con FASE=despues para comprobar que se recupera.
//
// Variables: M1_ADMIN_PASSWORD_FILE, M4_VALIDATOR_TOKEN_FILE, FASE (revocar | despues).
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';

const M1 = 'http://m1-auth:8000';
const M4 = 'http://ticket-engine-api:8080';
const M6 = 'http://m6-validator:4000';
const FASE = process.env.FASE || 'revocar';
let step = 0;
const ok = (m) => console.log(`OK    ${String(++step).padStart(2)} | ${m}`);
const fail = (m, x) => { console.error(`FALLO ${String(++step).padStart(2)} | ${m}`, x ?? ''); process.exit(1); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function call(url, { method = 'GET', token, body } = {}) {
  const headers = { Accept: 'application/json' };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  const res = await fetch(url, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* no JSON */ }
  return { status: res.status, json, text };
}

const adminPw = readFileSync(process.env.M1_ADMIN_PASSWORD_FILE || '/secrets/m1-admin-password', 'utf8').trim();
const validatorToken = readFileSync(process.env.M4_VALIDATOR_TOKEN_FILE || '/secrets/validator-token', 'utf8').trim();
const admin = (await call(`${M1}/auth/login`, { method: 'POST', body: { email: 'admin@example.com', password: adminPw } })).json?.access_token;
if (!admin) fail('login del admin de M1');

// Operador de puerta y un boleto de M4 aún sin usar.
const staff = `rev-staff-${randomUUID().slice(0, 8)}@example.com`;
const pw = `Boletos-${randomUUID()}-Seguros`;
let r = await call(`${M1}/admin/users`, { method: 'POST', token: admin, body: { email: staff, password: pw, nombre: 'Puerta revocación', role: 'staff' } });
if (r.status >= 300) fail('alta del operador staff', r.text);
const scannerId = `TEST-RUNNER-${randomUUID().slice(0, 4)}`;
r = await call(`${M6}/api/auth/login`, { method: 'POST', body: { username: staff, password: pw, gateId: 'PUERTA-REV', scannerId, forceRelease: true } });
const op = r.json?.security?.jwtToken;
if (!op) fail('sesión de operador en M6', r.text);
const feed = (await call(`${M4}/api/validator/tickets?limit=500`, { token: validatorToken })).json;
const boleto = feed?.items?.find((t) => t.status === 'ISSUED' && new Date(t.eventEndsAt) > new Date());
if (!boleto) fail('no hay boletos de M4 sin usar (corre antes la prueba e2e)');
const qr = () => {
  const win = Math.floor(Date.now() / 15000);
  const mac = createHmac('sha256', Buffer.from(boleto.skSession, 'base64url')).update(`${boleto.ticketId}|${win}`).digest('base64url');
  return `${boleto.ticketId}.${win}.${mac}`;
};
const escanear = () => call(`${M6}/api/access/validate`, { method: 'POST', token: op, body: { qrData: qr(), gateId: 'PUERTA-REV', scannerId } });
const esperarPki = async (debeSer) => {
  for (let i = 0; i < 40; i++) {
    await call(`${M6}/api/integration/m4/sync`, { method: 'POST', token: op });
    const pki = (await call(`${M6}/api/integration/m4`, { token: op })).json?.pki;
    if (pki?.ok === debeSer) return pki;
    await sleep(1000);
  }
  return (await call(`${M6}/api/integration/m4`, { token: op })).json?.pki;
};

if (FASE === 'revocar') {
  const chain = (await call(`${M4}/pki/chain`)).json;
  if (chain?.status !== 'ENROLLED') fail('M4 debe estar enrolado antes de revocar', chain);
  ok(`M4 enrolado: certificado serie ${chain.serialNumber}`);
  r = await call(`${M1}/pki/revoke`, { method: 'POST', token: admin, body: { serial_number: chain.serialNumber, reason: 'keyCompromise' } });
  if (r.status >= 300) fail('revocación en M1', r.text);
  ok('M1: certificado de M4 revocado (keyCompromise); la CRL lo incluye');
  const pki = await esperarPki(false);
  if (pki?.ok !== false) fail('M6 debe dejar de confiar en la llave de M4 tras leer la CRL', pki);
  ok(`M6: deja de confiar en la llave de M4 (${pki.codigo}: ${pki.motivo})`);
  r = await escanear();
  if (r.json?.status !== 'FAKE' || r.json?.cryptoChecks?.ecdsaVerified) fail('un boleto de la llave revocada debe ser FAKE', r.json);
  ok(`M6: boleto ${boleto.ticketId} con firma de la llave revocada -> FAKE`);
} else {
  const pki = await esperarPki(true);
  if (pki?.ok !== true) fail('M6 debe volver a confiar tras reenrolar M4', pki);
  ok(`M6: vuelve a confiar en la llave de M4 (certificado nuevo serie ${pki.certificado?.serie})`);
  r = await escanear();
  if (r.json?.status !== 'VALID') fail('el mismo boleto debe volver a ser VALID', r.json);
  ok(`M6: el mismo boleto ${boleto.ticketId} -> VALID con el certificado nuevo`);
}
await call(`${M6}/api/auth/logout`, { method: 'POST', token: op });
console.log(`\nRevocación (${FASE}): ${step}/${step} pasos correctos.`);
process.exit(0);
