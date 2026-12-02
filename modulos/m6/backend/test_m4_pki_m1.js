/**
 * Demostración del Punto 4 contra el Módulo 1 REAL: certificado de PRUEBA -> M6 lo acepta -> se revoca
 * en M1 -> tras refrescar la CRL, M6 marca FAKE los boletos firmados con esa llave.
 *
 * Requiere un certificado de PRUEBA emitido por M1 para una llave de PRUEBA (no la de M4), p. ej. con
 * integracion/scripts/m4-pki-enroll.py y M4_PKI_CN=m4-tickets-prueba-...; se niega a revocar un
 * certificado cuyo CN no contenga "prueba".
 *
 *   P4_PKI_DIR=/pki P4_KEY_FILE=/keys/private.pem M1_URL=http://m1-auth:8000 \
 *   M1_ADMIN_PASSWORD_FILE=/run/secrets/m1-admin-password P4_REVOCAR=1 node test_m4_pki_m1.js
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { verifyTicketSignature, setM4IssuerTrustPolicy } = require('./src/cryptoEngine');
const { createM4Pki } = require('./src/m4Pki');

const M1 = (process.env.M1_URL || 'http://m1-auth:8000').replace(/\/+$/, '');
const dir = process.env.P4_PKI_DIR;
const keyFile = process.env.P4_KEY_FILE;
if (!dir || !keyFile) {
  console.log('Omitida: falta P4_PKI_DIR o P4_KEY_FILE (certificado y llave de PRUEBA).');
  process.exit(0);
}

const certPem = fs.readFileSync(path.join(dir, 'certificate.pem'), 'ascii');
const chainPem = certPem + fs.readFileSync(path.join(dir, 'ca-chain.pem'), 'ascii');
const cert = new crypto.X509Certificate(certPem);
const serial = cert.serialNumber.toLowerCase().replace(/^0+/, '');
assert.match(cert.subject, /CN=[^\n]*prueba/, 'Solo se usan certificados de PRUEBA (CN con "prueba")');

const key = crypto.createPrivateKey(fs.readFileSync(keyFile));
const pem = crypto.createPublicKey(key).export({ type: 'spki', format: 'pem' });
const claims = { iss: 'ticket-engine', jti: crypto.randomUUID(), seatId: 'A-1', sub: 'usr-prueba-p4' };
const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
const input = `${b({ alg: 'ES256', kid: 'prueba', typ: 'JWT' })}.${b(claims)}`;
const token = `${input}.${crypto.sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;

const CHAIN_URL = 'http://m4.prueba/pki/chain.pem';
const fetchImpl = async (url, opts) => (url === CHAIN_URL
  ? { ok: true, status: 200, text: async () => chainPem }
  : fetch(url, opts));

async function m1(method, route, body, bearer) {
  const res = await fetch(`${M1}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', ...(bearer ? { Authorization: `Bearer ${bearer}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

(async () => {
  const pki = createM4Pki({
    m4BaseUrl: 'http://m4.prueba',
    env: { M6_PKI_ROOT_SHA256_FILE: path.join(dir, 'root-sha256'), M6_PKI_CHAIN_URL: CHAIN_URL, M6_PKI_CRL_URL: `${M1}/pki/crl`,
      M6_PKI_CA_CHAIN_URL: `${M1}/pki/ca-chain` },
    fetchImpl,
    log: { log: (m) => console.log(`   ${m}`), warn: (m) => console.log(`   ${m}`) },
  });

  let st = await pki.refresh();
  console.log(`1) Certificado de PRUEBA ${serial}: ${st.ok ? 'cadena válida hasta la raíz de M1' : st.motivo}`);
  assert.equal(st.ok, true, st.motivo);
  assert.equal(verifyTicketSignature(claims, token, pem), true);
  console.log('   Boleto firmado con esa llave: firma aceptada por M6 (VALID posible).');

  if (process.env.P4_REVOCAR !== '1') {
    console.log('Sin P4_REVOCAR=1 no se revoca nada.');
    return;
  }
  const password = fs.readFileSync(process.env.M1_ADMIN_PASSWORD_FILE || '/run/secrets/m1-admin-password', 'utf8').trim();
  const login = await m1('POST', '/auth/login', { email: process.env.M1_ADMIN_EMAIL || 'admin@example.com', password });
  assert.equal(login.status, 200, 'login del admin de M1');
  const revoke = await m1('POST', '/pki/revoke', { serial_number: serial, reason: 'keyCompromise' }, login.body.access_token);
  await m1('POST', '/auth/logout', { refresh_token: login.body.refresh_token }, login.body.access_token);
  assert.ok([200, 409].includes(revoke.status), `revocación en M1: HTTP ${revoke.status}`);
  console.log(`2) M1 revocó el certificado de PRUEBA (HTTP ${revoke.status}).`);

  st = await pki.refresh();
  console.log(`3) M6 tras refrescar la CRL de M1 (número ${st.crl?.numero}): ${st.codigo} - ${st.motivo}`);
  assert.equal(st.codigo, 'REVOCADO');
  assert.equal(verifyTicketSignature(claims, token, pem), false);
  console.log('   El mismo boleto ahora es FAKE en M6.');
  setM4IssuerTrustPolicy(null);
})().catch((err) => {
  console.error('FALLO |', err.message);
  process.exit(1);
});
