/**
 * Prueba del Punto 4 (PKI del Módulo 1 -> llave del Módulo 4) sin red ni base de datos.
 *
 *   node test_m4_pki.js
 *
 * Usa la PKI de PRUEBA de test-fixtures/pki (copia de modulos/m5-wallet/tests/pki/fixtures,
 * generada por generar-fixtures.py; válida 2026-01-01..2036-01-01). Cubre: sin PKI (comportamiento
 * anterior), rechazo hasta la primera verificación, cadena válida, otra llave, revocación en la CRL,
 * CRL más antigua ignorada (anti-reposición), fallo de red con la última copia y raíz no configurada.
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { verifyTicketSignature, setM4IssuerTrustPolicy } = require('./src/cryptoEngine');
const { createM4Pki } = require('./src/m4Pki');

const FX = path.join(__dirname, 'test-fixtures', 'pki');
const fx = (name) => fs.readFileSync(path.join(FX, name), 'ascii');
const meta = JSON.parse(fx('meta.json'));
const NOW = Date.UTC(2027, 0, 1);

// Boleto JWS ES256 firmado con la llave certificada de PRUEBA y con otra llave.
const leafKey = crypto.createPrivateKey(fx('leaf-key.pem'));
const leafPem = crypto.createPublicKey(leafKey).export({ type: 'spki', format: 'pem' });
const other = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const otherPem = other.publicKey.export({ type: 'spki', format: 'pem' });
const claims = { iss: 'ticket-engine', jti: '3f6c1d2e-0000-4000-8000-0000000000bb', seatId: 'A-12', sub: 'usr-1' };
function jws(key) {
  const b = (o) => Buffer.from(JSON.stringify(o)).toString('base64url');
  const input = `${b({ alg: 'ES256', kid: 'k', typ: 'JWT' })}.${b(claims)}`;
  const sig = crypto.sign('sha256', Buffer.from(input), { key, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}
const goodToken = jws(leafKey);
const otherToken = jws(other.privateKey);
const verifyGood = () => verifyTicketSignature(claims, goodToken, leafPem);

let served = {};
const fakeFetch = async (url) => {
  const body = served[url];
  if (body === undefined) throw new Error(`sin conexión con ${url}`);
  return { ok: true, status: 200, text: async () => body };
};
const CHAIN = 'http://m4.prueba/pki/chain.pem';
const CRL = 'http://m1.prueba/pki/crl';
const chain = fx('leaf.pem') + fx('events.pem') + fx('root.pem');
const quiet = { log() {}, warn() {} };

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`OK    | M6 PKI | ${name}`);
}

(async () => {
  await test('sin PKI configurada: se usa la llave del padrón (comportamiento anterior)', async () => {
    const pki = createM4Pki({ m4BaseUrl: 'http://m4.prueba', env: {} });
    assert.equal(pki.enabled, false);
    assert.equal(verifyGood(), true);
    assert.equal(verifyTicketSignature(claims, otherToken, otherPem), true);
  });

  const env = { M6_PKI_ROOT_SHA256: meta.rootSha256, M6_PKI_CRL_URL: CRL, M6_PKI_CRL_GRACE_HOURS: '0' };
  const pki = createM4Pki({ m4BaseUrl: 'http://m4.prueba', env, fetchImpl: fakeFetch, now: () => NOW, log: quiet });

  await test('con PKI y antes de verificar la cadena: todo boleto de M4 es FAKE', async () => {
    assert.equal(pki.status().codigo, 'PENDIENTE');
    assert.equal(verifyGood(), false);
  });

  await test('cadena válida hasta la raíz fijada: acepta solo la llave certificada', async () => {
    served = { [CHAIN]: chain, [CRL]: fx('crl-empty.pem') };
    const st = await pki.refresh();
    assert.equal(st.ok, true, st.motivo);
    assert.equal(st.certificado.serie, meta.leafSerial);
    assert.equal(st.raiz.sha256, meta.rootSha256);
    assert.equal(verifyGood(), true);
    assert.equal(verifyTicketSignature(claims, otherToken, otherPem), false);
    assert.equal(verifyTicketSignature({ ...claims, seatId: 'VIP-1' }, goodToken, leafPem), false);
  });

  await test('revocación en la CRL de M1: los boletos de esa llave pasan a FAKE', async () => {
    served = { [CHAIN]: chain, [CRL]: fx('crl-revoked.pem') };
    const st = await pki.refresh();
    assert.equal(st.ok, false);
    assert.equal(st.codigo, 'REVOCADO');
    assert.match(st.motivo, new RegExp(meta.leafSerial));
    assert.equal(st.crl.numero, '2');
    assert.equal(verifyGood(), false);
  });

  await test('una CRL más antigua (número menor) no deshace la revocación', async () => {
    served = { [CHAIN]: chain, [CRL]: fx('crl-empty.pem') };
    const st = await pki.refresh();
    assert.equal(st.codigo, 'REVOCADO');
    assert.ok(st.descargas.some((d) => /más antigua/.test(d)));
    assert.equal(verifyGood(), false);
  });

  await test('sin conexión: se vuelve a verificar con la última cadena y CRL', async () => {
    served = {};
    const st = await pki.refresh();
    assert.equal(st.codigo, 'REVOCADO');
    assert.equal(st.descargas.length, 2);
  });

  await test('refreshIfDue no vuelve a descargar antes de M6_PKI_REFRESH_MS', async () => {
    let calls = 0;
    const p = createM4Pki({ m4BaseUrl: 'http://m4.prueba', env: { ...env, M6_PKI_REFRESH_MS: '60000' },
      fetchImpl: async (url) => { calls++; return fakeFetch(url); }, now: () => NOW, log: quiet });
    served = { [CHAIN]: chain, [CRL]: fx('crl-empty.pem') };
    await p.refreshIfDue();
    await p.refreshIfDue();
    assert.equal(calls, 2); // cadena + CRL una sola vez
    assert.equal(verifyGood(), true);
  });

  await test('CRL vencida sin tolerancia, certificado de otra raíz o con otro EKU: FAKE', async () => {
    for (const [chainPem, crlPem, codigo] of [
      [chain, fx('crl-expired.pem') + fx('crl-services-only.pem'), 'CRL_VENCIDA'],
      [fx('leaf-rogue.pem') + fx('rogue-events.pem') + fx('rogue-root.pem'), fx('crl-forged.pem'), 'ANCLA'],
      [fx('leaf-wrong-eku.pem') + fx('events.pem') + fx('root.pem'), fx('crl-empty.pem'), 'USO'],
    ]) {
      const p = createM4Pki({ m4BaseUrl: 'http://m4.prueba', env, fetchImpl: fakeFetch, now: () => NOW, log: quiet });
      served = { [CHAIN]: chainPem, [CRL]: crlPem };
      const st = await p.refresh();
      assert.equal(st.codigo, codigo, st.motivo);
      assert.equal(verifyGood(), false);
    }
  });

  await test('raíz por archivo (M6_PKI_ROOT_SHA256_FILE): sin archivo todo es FAKE, con archivo se acepta', async () => {
    const file = path.join(require('node:os').tmpdir(), `m6-root-${process.pid}`);
    fs.rmSync(file, { force: true });
    const p = createM4Pki({ m4BaseUrl: 'http://m4.prueba', env: { M6_PKI_ROOT_SHA256_FILE: file, M6_PKI_CRL_URL: CRL },
      fetchImpl: fakeFetch, now: () => NOW, log: quiet });
    served = { [CHAIN]: chain, [CRL]: fx('crl-empty.pem') };
    assert.equal((await p.refresh()).codigo, 'SIN_CONFIGURAR');
    assert.equal(verifyGood(), false);
    fs.writeFileSync(file, `${meta.rootSha256}\n`);
    assert.equal((await p.refresh()).ok, true);
    assert.equal(verifyGood(), true);
    fs.rmSync(file, { force: true });
  });

  setM4IssuerTrustPolicy(null);
  console.log(`\n${passed} pruebas correctas`);
})().catch((err) => {
  console.error('FALLO |', err.message);
  process.exit(1);
});
