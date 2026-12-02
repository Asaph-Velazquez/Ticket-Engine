/**
 * Prueba del Punto 3 (M6 -> M4) con un Ticket Engine simulado (servidor HTTP local).
 * No usa PostgreSQL ni escribe data/ledger_store.json: la persistencia local se desactiva.
 *
 *   node test_m4_usage.js
 *
 * Cubre: VALID informa el ingreso en segundo plano, reintento en la sincronización cuando M4
 * estuvo caído, anti-passback entre instancias (USED reportado por M4), 409 y boletos de demostración.
 */
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');

const TOKEN = 'token-de-prueba-del-validador-m6-0123456789';
process.env.M4_VALIDATOR_TOKEN = TOKEN;
process.env.M4_ENTRY_RETRY_MS = '30,30';
process.env.M4_SYNC_INTERVAL_MS = '3600000';

// ---------- Ticket Engine simulado ----------
const m4 = { tickets: new Map(), entries: new Map(), down: false, delayMs: 0, posts: 0 };
const server = http.createServer((req, res) => {
  const send = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { code: 'UNAUTHORIZED' });
  if (m4.down) return send(503, { code: 'PERSISTENCE_UNAVAILABLE' });
  const url = new URL(req.url, 'http://m4');
  if (req.method === 'GET' && url.pathname === '/api/validator/tickets') {
    const items = [...m4.tickets.values()].map((t) => {
      const e = m4.entries.get(t.ticketId);
      return { ...t, status: e ? 'USED' : 'ISSUED', usedAt: e?.usedAt ?? null, usedGate: e?.gateId ?? null };
    });
    return send(200, { items, total: items.length, limit: 500, offset: 0, publicKeyJwk: m4.jwk });
  }
  const match = url.pathname.match(/^\/api\/validator\/tickets\/([0-9a-f-]{36})\/entries$/);
  if (req.method === 'POST' && match) {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => setTimeout(() => {
      m4.posts++;
      const body = JSON.parse(raw);
      assert.deepEqual(Object.keys(body).sort(), ['gateId', 'scannerId', 'usedAt']);
      if (!m4.tickets.has(match[1])) return send(404, { code: 'TICKET_NOT_FOUND' });
      const prev = m4.entries.get(match[1]);
      const usedAt = new Date(body.usedAt).toISOString();
      if (!prev) {
        m4.entries.set(match[1], { ...body, usedAt });
        return send(201, { ticketId: match[1], ...body, usedAt, replayed: false });
      }
      if (prev.gateId === body.gateId && prev.scannerId === body.scannerId && prev.usedAt === usedAt) {
        return send(200, { ticketId: match[1], ...prev, replayed: true });
      }
      return send(409, { code: 'ENTRY_CONFLICT' });
    }, m4.delayMs));
    return undefined;
  }
  return send(404, { code: 'NOT_FOUND' });
});

// ---------- Boletos firmados como M4 ----------
const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
m4.jwk = (({ kty, crv, x, y }) => ({ kty, crv, x, y }))(publicKey.export({ format: 'jwk' }));
const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');

function issue(seat) {
  const ticketId = crypto.randomUUID();
  const now = Math.floor(Date.now() / 1000);
  const claims = {
    iss: 'ticket-engine', aud: 'ticket-wallet-access', sub: 'usr-prueba', jti: ticketId, iat: now, nbf: now,
    exp: now + 7200, schemaVersion: 2, status: 'ISSUED', eventId: 'evt-p3', seatId: seat,
    eventName: 'Prueba punto 3', venue: 'Auditorio', eventStartsAt: now + 600,
  };
  const input = `${b64({ alg: 'ES256', typ: 'JWT', kid: 'k1' })}.${b64(claims)}`;
  const sig = crypto.sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' });
  const item = {
    ticketId, eventId: 'evt-p3', eventName: 'Prueba punto 3', venue: 'Auditorio', seatId: seat, buyerId: 'usr-prueba',
    eventStartsAt: new Date((now + 600) * 1000).toISOString(), eventEndsAt: new Date((now + 7200) * 1000).toISOString(),
    issuedAt: new Date(now * 1000).toISOString(), token: `${input}.${sig.toString('base64url')}`,
    skSession: crypto.randomBytes(32).toString('base64url'),
  };
  m4.tickets.set(ticketId, item);
  return item;
}

async function waitFor(check, label, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.fail(`Tiempo agotado: ${label}`);
}

(async () => {
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  process.env.M4_BASE_URL = `http://127.0.0.1:${server.address().port}`;

  const db = require('./src/db');
  const { getTotpStep, computeDynamicQrHmac, TOTP_WINDOW_SECONDS } = require('./src/cryptoEngine');
  // Solo memoria: sin PostgreSQL y sin tocar data/ledger_store.json.
  db.persistLocalStore = () => {};
  db.syncMemoryToSql = async () => {};
  db.seedInitialData();
  const { validateAccessQr } = require('./src/validatorService');
  const { startM4Sync } = require('./src/m4Sync');
  const { createM4UsageReporter, toM4Id } = require('./src/m4Usage');

  const qr = (t) => {
    const step = getTotpStep(Date.now(), TOTP_WINDOW_SECONDS);
    return `${t.ticketId}.${step}.${computeDynamicQrHmac(t.skSession, t.ticketId, step)}`;
  };
  const sync = startM4Sync({ db });
  const results = [];
  const test = async (name, fn) => {
    await fn();
    results.push(name);
    console.log(`  ok - ${name}`);
  };

  const a = issue('A-1');
  const b = issue('A-2');
  const c = issue('A-3');
  await sync.syncNow();
  assert.equal(db.getTicketById(a.ticketId).source, 'M4');

  await test('VALID responde sin esperar a M4 y luego M4 registra el ingreso', async () => {
    m4.delayMs = 400;
    const started = Date.now();
    const res = await validateAccessQr({ qrData: qr(a), gateId: 'PUERTA-NORTE-01', scannerId: 'SCANNER-P3' });
    assert.equal(res.status, 'VALID');
    assert.ok(Date.now() - started < 400, 'la puerta no espera la respuesta de M4');
    assert.equal(m4.entries.has(a.ticketId), false);
    await waitFor(() => m4.entries.has(a.ticketId), 'ingreso de A en M4');
    const entry = m4.entries.get(a.ticketId);
    assert.equal(entry.gateId, 'PUERTA-NORTE-01');
    assert.equal(entry.scannerId, 'SCANNER-P3');
    assert.equal(entry.usedAt, db.getTicketById(a.ticketId).usedAt);
    m4.delayMs = 0;
  });

  await test('M4 caído: se agotan los reintentos y la sincronización lo reenvía', async () => {
    m4.down = true;
    const res = await validateAccessQr({ qrData: qr(b), gateId: 'PUERTA-NORTE-01', scannerId: 'SCANNER-P3' });
    assert.equal(res.status, 'VALID');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(m4.entries.has(b.ticketId), false);
    m4.down = false;
    const before = m4.posts;
    await sync.syncNow();
    await waitFor(() => m4.entries.has(b.ticketId), 'reenvío de B en la sincronización');
    assert.equal(m4.entries.get(b.ticketId).scannerId, 'SCANNER-P3', 'el escáner sale de la cadena de auditoría');
    // Ya registrado: la siguiente sincronización no vuelve a enviarlo.
    await sync.syncNow();
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(m4.posts, before + 1);
  });

  await test('anti-passback entre instancias: USED en M4 marca USED aquí y la puerta rechaza', async () => {
    const usedAt = new Date(Date.now() - 60000).toISOString();
    m4.entries.set(c.ticketId, { gateId: 'PUERTA-SUR-02', scannerId: 'OTRA-INSTANCIA', usedAt });
    assert.equal(db.getTicketById(c.ticketId).status, 'ISSUED');
    await sync.syncNow();
    const local = db.getTicketById(c.ticketId);
    assert.equal(local.status, 'USED');
    assert.equal(local.usedGate, 'PUERTA-SUR-02');
    assert.equal(local.usedAt, usedAt);
    const res = await validateAccessQr({ qrData: qr(c), gateId: 'PUERTA-NORTE-01', scannerId: 'SCANNER-P3' });
    assert.equal(res.status, 'ALREADY_USED');
    assert.match(res.message, /PUERTA-SUR-02/);
  });

  await test('409 de M4 (otro ingreso) y boletos de demostración no se reintentan', async () => {
    const reporter = createM4UsageReporter({ db, retryDelaysMs: [10], logger: { log() {}, warn() {} } });
    const d = issue('A-4');
    m4.entries.set(d.ticketId, { gateId: 'OTRA', scannerId: 'OTRO', usedAt: new Date().toISOString() });
    const local = { source: 'M4', ticketId: d.ticketId, status: 'USED', usedAt: new Date().toISOString(), usedGate: 'P-1' };
    assert.equal(await reporter.reportEntry(local, { scannerId: 'S-1' }), 'done');
    assert.equal(reporter.status().conflicts, 1);
    const demo = db.getAllTickets().find((t) => t.source !== 'M4');
    assert.equal(await reporter.reportEntry({ ...demo, status: 'USED', usedAt: new Date().toISOString() }), 'skipped');
    const unknown = { ...local, ticketId: crypto.randomUUID() };
    assert.equal(await reporter.reportEntry(unknown, { scannerId: 'S-1' }), 'done');
    assert.equal(await reporter.reportEntry(unknown, { scannerId: 'S-1' }), 'rejected', '404 es definitivo');
  });

  await test('identificadores normalizados al formato de M4', async () => {
    assert.equal(toM4Id('PUERTA NORTE #1', 'X'), 'PUERTA-NORTE--1');
    assert.equal(toM4Id('--abc', 'X'), 'abc');
    assert.equal(toM4Id('', 'X'), 'X');
    assert.equal(toM4Id('a'.repeat(80), 'X').length, 64);
  });

  console.log(`\n${results.length} pruebas del Punto 3 (M6 -> M4) aprobadas.`);
  server.close();
  process.exit(0);
})().catch((err) => {
  console.error('FALLO:', err);
  process.exit(1);
});
