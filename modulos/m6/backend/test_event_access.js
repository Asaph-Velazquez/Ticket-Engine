// Pruebas aisladas de puerta por evento: solo memoria, sin modificar el padrón ni llamar a M4.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const db = require('./src/db');
const { computeDynamicQrHmac, getTotpStep, verifyAuditHashChain, signTicketPayload } = require('./src/cryptoEngine');
const reports = [];
require('./src/m4Usage').reportTicketEntry = (ticket) => reports.push(ticket.ticketId);
const { validateAccessQr, clearBurstCache, getAuditoriumStatsAndAuditSummary } = require('./src/validatorService');

db.persistLocalStore = () => {};
db.syncMemoryToSql = async () => {};
const { privateKey, publicKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const jwk = publicKey.export({ format: 'jwk' });
const b64 = (obj) => Buffer.from(JSON.stringify(obj)).toString('base64url');
const event = (id = 'evento-hoy', extra = {}) => ({ id, source: 'M2', name: 'Concierto del auditorio', status: 'PUBLICADO', sections: { General: { capacity: 100 } }, totalCapacity: 100, ...extra });
const selectEvent = (id, extra) => db.applyM2Event(event(id, extra));
async function issue(eventId = 'evento-hoy', extra = {}) {
  const ticketId = crypto.randomUUID();
  const claims = { iss: 'ticket-engine', jti: ticketId, eventId, seatId: 'A-1', ...extra.claims };
  const input = `${b64({ alg: 'ES256', typ: 'JWT' })}.${b64(claims)}`;
  const token = `${input}.${crypto.sign('sha256', Buffer.from(input), { key: privateKey, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
  const item = { ticketId, eventId, token, skSession: crypto.randomBytes(32).toString('base64url'), buyerId: 'cliente-qa', seatId: 'A-1', ...extra.item };
  await db.upsertM4Tickets([item], jwk);
  return item;
}
const qr = (ticket) => { const step = getTotpStep(Date.now()); return `${ticket.ticketId}.${step}.${computeDynamicQrHmac(ticket.skSession, ticket.ticketId, step)}`; };
const scan = (ticket, extra = {}) => validateAccessQr({ qrData: qr(ticket), gateId: 'PUERTA-NORTE-01', scannerId: 'TEST-RUNNER-EVENTO', ...extra });

beforeEach(async () => {
  db.seedInitialData(); db.state.auditLedger = []; db.state.m2Event = null;
  db.setM2Integration(true); clearBurstCache(); reports.length = 0;
  await selectEvent('evento-hoy');
});

test('el boleto del evento autorizado entra una vez y conserva el anti-passback', async () => {
  const ticket = await issue();
  assert.equal((await scan(ticket)).status, 'VALID');
  assert.equal((await scan(ticket)).status, 'ALREADY_USED');
  assert.equal(db.getTicketById(ticket.ticketId).status, 'USED');
  assert.deepEqual(reports, [ticket.ticketId]);
  assert.equal(getAuditoriumStatsAndAuditSummary().occupancy.checkedInCount, 1);
});

test('un eventId añadido a un QR legacy de Wallet no se considera firmado', async () => {
  const ticketId = crypto.randomUUID(), secret = crypto.randomBytes(32).toString('base64url');
  const payload = { ticketId, event: 'Otra función', date: '17/12/2026', seat: 'A-1', titular: 'Cliente QA', eventId: 'evento-hoy' };
  const signature = signTicketPayload(payload, privateKey.export({ type: 'pkcs8', format: 'pem' }));
  db.state.tickets.push({ ticketId, eventId: 'evento-hoy', status: 'ISSUED', section: 'General', row: 'A', seat: '1',
    payloadJson: JSON.stringify(payload), ecdsaSignature: signature, sessionSecret: secret,
    issuerPublicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }) });
  const step = getTotpStep(Date.now());
  for (const sig of [signature, `${signature}..`]) {
    const response = await validateAccessQr({ qrData: { p: payload, sig, ts: step, hmac: computeDynamicQrHmac(secret, ticketId, step) }, scannerId: 'TEST-RUNNER-LEGACY' });
    assert.equal(response.status, 'WRONG_EVENT');
    assert.equal(db.getTicketById(ticketId).status, 'ISSUED');
  }
});

test('un boleto de mañana se rechaza sin consumirlo, informar ingreso ni alterar el aforo', async () => {
  const ticket = await issue('evento-manana');
  const response = await scan(ticket, { eventId: 'evento-manana' });
  assert.equal(response.status, 'WRONG_EVENT');
  assert.match(response.message, /Este boleto es para otro evento/);
  assert.equal(response.expectedEvent.id, 'evento-hoy');
  assert.equal(response.cryptoChecks.ecdsaVerified, true);
  assert.equal(response.cryptoChecks.eventMatched, false);
  assert.equal(db.getTicketById(ticket.ticketId).status, 'ISSUED');
  assert.equal(db.getTicketById(ticket.ticketId).usedAt, null);
  assert.deepEqual(reports, []);
  const dashboard = getAuditoriumStatsAndAuditSummary();
  assert.equal(dashboard.occupancy.checkedInCount, 0);
  assert.equal(dashboard.securityCounters.wrongEventBlocked, 1);
  assert.equal(response.auditBlock.validationResult, 'WRONG_EVENT');
  assert.match(response.auditBlock.reason, /evento-hoy/);
  assert.equal(verifyAuditHashChain(db.getRawLedgerChronological()).intact, true);
  await selectEvent('evento-manana');
  assert.equal((await scan(ticket)).status, 'VALID', 'el rechazo no inutiliza el boleto para su propio evento');
});

test('el evento enviado por el cliente no sustituye el evento de la puerta', async () => {
  const ticket = await issue('evento-manana');
  assert.equal((await scan(ticket, { eventId: 'evento-hoy', expectedEventId: 'evento-manana' })).status, 'WRONG_EVENT');
});

test('se compara el ID firmado aunque dos eventos tengan el mismo nombre', async () => {
  const ticket = await issue('otra-funcion', { item: { eventName: 'Concierto del auditorio' } });
  assert.equal((await scan(ticket)).status, 'WRONG_EVENT');
});

test('alterar el eventId del padrón no elude el ID del JWS', async () => {
  const ticket = await issue('evento-manana', { item: { eventId: 'evento-hoy' } });
  assert.equal((await scan(ticket)).status, 'WRONG_EVENT');
  assert.equal(db.getTicketById(ticket.ticketId).status, 'ISSUED');
});

test('alterar el evento del payload en un QR extendido falla la firma', async () => {
  const ticket = await issue('evento-manana');
  const claims = JSON.parse(Buffer.from(ticket.token.split('.')[1], 'base64url'));
  const step = getTotpStep(Date.now());
  const response = await scan(ticket, { qrData: JSON.stringify({ p: { ...claims, ticketId: ticket.ticketId, eventId: 'evento-hoy' }, sig: ticket.token, ts: step, hmac: computeDynamicQrHmac(ticket.skSession, ticket.ticketId, step) }) });
  assert.equal(response.status, 'FAKE');
  assert.equal(db.getTicketById(ticket.ticketId).status, 'ISSUED');
});

test('sin evento M2 sincronizado la puerta no usa el evento demo', async () => {
  const ticket = await issue(); db.state.m2Event = null;
  assert.equal((await scan(ticket)).status, 'EVENT_UNAVAILABLE');
  assert.equal(db.getTicketById(ticket.ticketId).status, 'ISSUED');
  assert.equal(getAuditoriumStatsAndAuditSummary().accessControl.ready, false);
  assert.deepEqual(reports, []);
});

test('un cambio de M2_EVENTO_ID descarta un evento cacheado de otra configuración', async () => {
  const ticket = await issue(); db.setM2Integration(true, { fixedEventId: 'otro-evento' });
  assert.equal((await scan(ticket)).status, 'EVENT_UNAVAILABLE');
});

test('un evento no publicado no autoriza entradas', async () => {
  const ticket = await issue(); await selectEvent('evento-hoy', { status: 'CANCELADO' });
  assert.equal((await scan(ticket)).status, 'EVENT_UNAVAILABLE');
});

test('la caché de ráfagas no reutiliza VALID cuando cambia el evento de la puerta', async () => {
  const ticket = await issue();
  const input = { qrData: qr(ticket), gateId: 'PUERTA-NORTE-01', scannerId: 'CAMARA-REAL' };
  assert.equal((await validateAccessQr(input)).status, 'VALID');
  assert.equal((await validateAccessQr(input)).status, 'VALID', 'se conserva la idempotencia de cámara dentro del mismo evento');
  await selectEvent('evento-manana');
  assert.equal((await validateAccessQr(input)).status, 'WRONG_EVENT');
  assert.deepEqual(reports, [ticket.ticketId]);
});

test('lecturas simultáneas del evento incorrecto no producen ingresos', async () => {
  const ticket = await issue('evento-manana');
  const responses = await Promise.all([scan(ticket), scan(ticket)]);
  assert.deepEqual(responses.map((r) => r.status), ['WRONG_EVENT', 'WRONG_EVENT']);
  assert.equal(db.getTicketById(ticket.ticketId).status, 'ISSUED');
  assert.equal(verifyAuditHashChain(db.getRawLedgerChronological()).intact, true);
  assert.deepEqual(reports, []);
});
