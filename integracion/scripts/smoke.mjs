// Prueba extremo a extremo del sistema integrado (los seis módulos). Corre dentro de la red Docker
// "integration" (ver sistema.ps1 -Smoke); solo usa Node 22 sin dependencias.
//
//  M1 comprador y operador staff -> M2 cartelera + mapa en vivo (WebSocket firmado) -> M3 bloqueo de
//  1 y 2 asientos, túnel ECDH y pasarela simulada -> M2 avisa la reserva a M4 / M3 el pago -> M4 emite
//  (un boleto por asiento) -> M2 VENDIDO -> Wallet (JWS, cadena PKI de M1, skSession) -> M6 con sesión
//  de M1: REPLAY / FAKE / VALID / ALREADY_USED -> ingreso de vuelta en M4 (Wallet USADO) -> aforo de M6
//  con el evento y las zonas de M2.
//
// Variables: GATEWAY_URL, M6_URL, M1_URL, M1_ADMIN_PASSWORD_FILE (contraseña del admin inicial de M1).
import { webcrypto as wc, createHmac, randomUUID, X509Certificate } from 'node:crypto';
import { readFileSync } from 'node:fs';

const GATEWAY = process.env.GATEWAY_URL || 'http://gateway:8080';
const M6 = process.env.M6_URL || 'http://m6-validator:4000';
const M1 = process.env.M1_URL || 'http://m1-auth:8000';
const ADMIN_PW_FILE = process.env.M1_ADMIN_PASSWORD_FILE || '/secrets/m1-admin-password';
const subtle = wc.subtle;
const enc = new TextEncoder();
let step = 0;

function ok(msg) { console.log(`OK    ${String(++step).padStart(2)} | ${msg}`); }
function fail(msg, extra) {
  console.error(`FALLO ${String(++step).padStart(2)} | ${msg}`, typeof extra === 'string' ? extra.slice(0, 600) : extra ?? '');
  process.exit(1);
}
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
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const b64 = (buf) => Buffer.from(buf).toString('base64');
const b64u = (buf) => Buffer.from(buf).toString('base64url');
const canonical = (v) => Array.isArray(v) ? `[${v.map(canonical).join(',')}]`
  : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`
  : JSON.stringify(v);
const pass = () => `Boletos-${randomUUID()}-Seguros`;

// ---------------------------------------------------------------- 1. Cuentas en M1
const email = `e2e-${randomUUID().slice(0, 8)}@example.com`;
const password = pass();
let r = await call(`${GATEWAY}/auth/register`, { method: 'POST', body: { email, password, nombre: 'Prueba E2E' } });
if (r.status !== 201 && r.status !== 200) fail('M1 registro', r.text);
r = await call(`${GATEWAY}/auth/login`, { method: 'POST', body: { email, password } });
if (r.status !== 200 || !r.json?.access_token) fail('M1 login', r.text);
const token = r.json.access_token;
const sub = JSON.parse(Buffer.from(token.split('.')[1], 'base64url')).sub;
ok(`M1: comprador ${email} con JWT ES256`);

const adminPw = readFileSync(ADMIN_PW_FILE, 'utf8').trim();
r = await call(`${M1}/auth/login`, { method: 'POST', body: { email: 'admin@example.com', password: adminPw } });
if (r.status !== 200) fail('M1 login del admin', r.text);
const adminToken = r.json.access_token;
const staffEmail = `e2e-staff-${randomUUID().slice(0, 8)}@example.com`;
const staffPw = pass();
r = await call(`${M1}/admin/users`, { method: 'POST', token: adminToken, body: { email: staffEmail, password: staffPw, nombre: 'Puerta E2E', role: 'staff' } });
if (r.status !== 201 && r.status !== 200) fail('M1 alta del operador staff', r.text);
ok(`M1: operador de puerta ${staffEmail} (rol staff)`);

// ---------------------------------------------------------------- 2. M2: cartelera y mapa en vivo firmado
r = await call(`${GATEWAY}/api/eventos`);
const evento = r.json?.[0];
if (r.status !== 200 || !evento) fail('M2 cartelera (¿DEMO_SEED=1?)', r.text);
let detalle = (await call(`${GATEWAY}/api/eventos/${evento.id}`)).json;
const zonaDe = Object.fromEntries(detalle.zonas.map((z) => [z.id, z.nombre]));
// Dos asientos contiguos libres de la misma fila (para la compra múltiple) y uno suelto.
const libres = detalle.asientos.filter((a) => a.estado === 'DISPONIBLE');
const porFila = {};
for (const a of libres) (porFila[a.fila] ||= []).push(a);
const pares = [];
for (const fila of Object.values(porFila)) {
  fila.sort((x, y) => x.numero - y.numero);
  for (let i = 0; i + 1 < fila.length; i++) if (fila[i + 1].numero === fila[i].numero + 1) pares.push([fila[i], fila[i + 1]]);
}
const par = pares[Math.floor(Math.random() * pares.length)];
const suelto = libres.filter((a) => !par?.some((p) => p.id === a.id)).sort(() => Math.random() - 0.5)[0];
if (!par || !suelto) fail('M2: no quedan asientos disponibles para la prueba');
ok(`M2: evento "${evento.nombre}" con ${libres.length} asientos disponibles`);

const mapa = { llave: null, verificados: 0, invalidos: 0, estados: {} };
const ws = new WebSocket(`${GATEWAY.replace(/^http/, 'ws')}/ws/eventos/${evento.id}`);
ws.onmessage = async ({ data }) => {
  const m = JSON.parse(data);
  if (m.type === 'hello') {
    mapa.llave = await subtle.importKey('raw', Buffer.from(m.map_key, 'base64'), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    return;
  }
  if (!mapa.llave || !m.sig) return;
  const valida = await subtle.verify('HMAC', mapa.llave, Buffer.from(m.sig, 'base64url'), enc.encode(canonical(m.payload)));
  if (!valida) { mapa.invalidos++; return; }
  mapa.verificados++;
  if (m.type === 'snapshot') for (const a of m.payload.asientos) mapa.estados[a.id] = a.estado;
  if (m.type === 'seat_update') mapa.estados[m.payload.asiento_id] = m.payload.estado;
};
for (let i = 0; i < 50 && !mapa.verificados; i++) await sleep(100);
if (!mapa.verificados) fail('M2: el WebSocket no entregó un snapshot con firma válida');
ok('M2: mapa en vivo por WebSocket con snapshot firmado (HMAC con llave por conexión)');

// ---------------------------------------------------------------- 3. Compra completa por M3
async function comprar(asientos) {
  const body = asientos.length === 1 ? { seatId: asientos[0].id } : { seatIds: asientos.map((a) => a.id) };
  let x = await call(`${GATEWAY}/api/pagos/asientos/reservar`, { method: 'POST', token, body });
  if (x.status !== 200 || x.json?.status !== 'ok') fail('M3 -> M2 bloqueo', x.text);
  const reservation = x.json.reservation;
  x = await call(`${GATEWAY}/api/pagos/sesion`, { method: 'POST', token, body: { reservationId: reservation.reservationId } });
  if (x.status !== 200) fail('M3 sesión ECDH', x.text);
  const session = x.json.session;
  const client = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const server = await subtle.importKey('spki', Buffer.from(session.serverPublicKey, 'base64'), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: server }, client.privateKey, 256);
  const hkdf = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const aes = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: Buffer.from(session.salt, 'base64'), info: enc.encode(session.hkdfInfo) },
    hkdf, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const iv = wc.getRandomValues(new Uint8Array(12));
  const metadata = { buyerName: 'Prueba E2E', buyerPhone: '5512345678', buyerEmail: email, reservationId: reservation.reservationId, clientTimestamp: new Date().toISOString() };
  const ciphertext = await subtle.encrypt({ name: 'AES-GCM', iv }, aes, enc.encode(JSON.stringify(metadata)));
  x = await call(`${GATEWAY}/api/pagos/intentos`, { method: 'POST', token, body: {
    sessionId: session.sessionId, clientPublicKey: b64(await subtle.exportKey('spki', client.publicKey)), iv: b64(iv), ciphertext: b64(ciphertext),
  } });
  if (x.status !== 201 || x.json?.gateway !== 'simulado') fail('M3 intento de pago (¿M3_PAYMENT_GATEWAY=simulado?)', x.text);
  const pago = x.json;
  x = await call(`${GATEWAY}/api/pagos/simulado/confirmar`, { method: 'POST', token, body: { paymentId: pago.paymentId, outcome: 'succeeded' } });
  if (x.status !== 200 || !x.json?.allIssued || x.json.tickets?.length !== asientos.length) fail('M3 -> M4 emisión', x.text);
  return { reservation, pago, tickets: x.json.tickets };
}

const compra1 = await comprar([suelto]);
const ticketId = compra1.tickets[0].ticketId;
ok(`M2+M3+M4: 1 asiento (${compra1.reservation.seatId}) -> boleto ${ticketId}`);
const compra2 = await comprar(par);
ok(`M2+M3+M4: 2 asientos en una orden (${compra2.tickets.map((t) => `${t.seatId}=${t.httpStatus}`).join(', ')}) -> ${compra2.tickets.length} boletos`);
if (new Set(compra2.tickets.map((t) => t.reservationId)).size !== 2 || !compra2.tickets.every((t) => t.reservationId.startsWith(`${compra2.reservation.reservationId}:`))) {
  fail('M4: cada asiento debe tener su reservationId <jti>:n', compra2.tickets);
}
detalle = (await call(`${GATEWAY}/api/eventos/${evento.id}`)).json;
const comprados = [suelto, ...par];
if (!comprados.every((a) => detalle.asientos.find((d) => d.id === a.id)?.estado === 'VENDIDO')) fail('M2 debe marcar VENDIDO los 3 asientos');
ok('M2: los 3 asientos quedan VENDIDO con el ticket_id de cada boleto');
for (let i = 0; i < 30 && !comprados.every((a) => mapa.estados[a.id] === 'VENDIDO'); i++) await sleep(100);
if (!comprados.every((a) => mapa.estados[a.id] === 'VENDIDO') || mapa.invalidos) fail('M2: el mapa en vivo no reflejó las ventas', mapa);
ok(`M2: el mapa en vivo repintó las ventas (${mapa.verificados} mensajes firmados, ${mapa.invalidos} inválidos)`);
ws.close();

// ---------------------------------------------------------------- 4. Wallet: JWS, PKI de M1, skSession
r = await call(`${GATEWAY}/m4/api/wallet/me/tickets`, { token });
if (r.status !== 200) fail('M4 wallet/me', r.text);
const ticket = r.json.tickets.find((t) => t.ticketId === ticketId);
if (!ticket?.skSession || ticket.titular !== sub || ticket.status !== 'ACTIVO') fail('M4 wallet: boleto, titular o skSession', r.text);
if (r.json.tickets.filter((t) => compra2.tickets.some((c) => c.ticketId === t.ticketId)).length !== 2) fail('M4 wallet: faltan los boletos de la compra múltiple');
const issuer = await subtle.importKey('jwk', r.json.publicKeyJwk, { name: 'ECDSA', namedCurve: 'P-256' }, true, ['verify']);
const [h, p, s] = ticket.signatureECDSA.split('.');
const validJws = await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, issuer, Buffer.from(s, 'base64url'), enc.encode(`${h}.${p}`));
const claims = JSON.parse(Buffer.from(p, 'base64url'));
if (!validJws || claims.jti !== ticketId || claims.seatId !== compra1.reservation.seatId) fail('JWS del boleto', claims);
ok(`M5: JWS ES256 verificado (asiento ${claims.seatId}) y skSession recibida; los 3 boletos en la Wallet`);
if ((await call(`${GATEWAY}/m4/api/wallet/me/tickets`, { token: 'token-invalido' })).status !== 401) fail('M4 wallet/me sin JWT válido debe ser 401');
ok('M4: wallet/me rechaza credenciales que no son JWT de M1 (401)');

// PKI: el certificado de la llave de M4 lo emitió la PKI de M1 (encadena con /pki/ca-chain y no está revocado).
r = await call(`${GATEWAY}/m4/.well-known/jwks.json`);
const x5c = r.json?.keys?.[0]?.x5c;
if (!Array.isArray(x5c) || !x5c.length) fail('M4: el JWKS no publica el certificado (x5c) emitido por M1', r.text);
const certM4 = new X509Certificate(Buffer.from(x5c[0], 'base64'));
const cadenaPem = (await call(`${M1}/pki/ca-chain`)).text;
const cadena = cadenaPem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g).map((c) => new X509Certificate(c));
const emisor = cadena.find((c) => certM4.checkIssued(c) && certM4.verify(c.publicKey));
const raiz = cadena.find((c) => c.subject === c.issuer);
if (!emisor || !raiz || !emisor.verify(raiz.publicKey)) fail('PKI: el certificado de M4 no encadena con la raíz de M1');
const pubJwk = await subtle.exportKey('jwk', issuer);
const certJwk = certM4.publicKey.export({ format: 'jwk' });
if (certJwk.x !== pubJwk.x || certJwk.y !== pubJwk.y) fail('PKI: el certificado no corresponde a la llave con la que firma M4');
if (new Date(certM4.validTo) < new Date()) fail('PKI: certificado de M4 vencido');
ok(`PKI: llave de M4 certificada por "${emisor.subject.split('\n').find((l) => l.startsWith('CN='))}" (raíz de M1)`);

// ---------------------------------------------------------------- 5. M6 con sesión de operador de M1
r = await call(`${M6}/api/access/validate`, { method: 'POST', body: { qrData: 'x.1.y', gateId: 'PUERTA-E2E' } });
if (r.status !== 401) fail('M6 debe exigir sesión de operador para validar (401)', r.text);
r = await call(`${M6}/api/auth/login`, { method: 'POST', body: { username: email, password, gateId: 'PUERTA-E2E', scannerId: 'TEST-RUNNER-E2E' } });
if (r.status !== 403 && r.status !== 401) fail('M6 debe rechazar a un comprador (rol buyer)', r.text);
const scannerId = `TEST-RUNNER-${randomUUID().slice(0, 4)}`;
r = await call(`${M6}/api/auth/login`, { method: 'POST', body: { username: staffEmail, password: staffPw, gateId: 'PUERTA-E2E', scannerId, forceRelease: true } });
const operador = r.json?.security?.jwtToken;
if (r.status !== 200 || !operador) fail('M6 login del operador staff de M1', r.text);
ok('M6: validar exige sesión; comprador rechazado; operador staff de M1 con sesión de puerta');

r = await call(`${M6}/api/integration/m4/sync`, { method: 'POST', token: operador });
if (r.json?.lastError) fail('M6 sincronización con M4', r.json);
ok(`M6: padrón sincronizado con M4 (${r.json?.total} boletos)`);
const qr = (win) => `${ticketId}.${win}.${b64u(createHmac('sha256', Buffer.from(ticket.skSession, 'base64url')).update(`${ticketId}|${win}`).digest())}`;
const scan = (qrData) => call(`${M6}/api/access/validate`, { method: 'POST', token: operador, body: { qrData, gateId: 'PUERTA-E2E', scannerId } });
const win = Math.floor(Date.now() / 15000);
r = await scan(qr(win - 8));
if (r.json?.status !== 'REPLAY') fail('M6 debe rechazar un QR viejo (REPLAY)', r.json);
ok('M6: captura de pantalla vieja -> REPLAY');
r = await scan(`${ticketId}.${win}.${b64u(Buffer.alloc(32, 7))}`);
if (r.json?.status !== 'FAKE') fail('M6 debe rechazar un MAC falso (FAKE)', r.json);
ok('M6: QR sin la skSession -> FAKE');
r = await scan(qr(Math.floor(Date.now() / 15000)));
if (r.json?.status !== 'VALID' || !r.json?.cryptoChecks?.ecdsaVerified) fail('M6 debe aceptar el QR vigente (VALID)', r.json);
ok(`M6: QR vigente -> VALID (ECDSA del JWS + HMAC, ${r.json.latencyMs} ms)`);
r = await scan(qr(Math.floor(Date.now() / 15000)));
if (r.json?.status !== 'ALREADY_USED') fail('M6 debe impedir el segundo ingreso (ALREADY_USED)', r.json);
ok('M6: segundo ingreso -> ALREADY_USED');

// ---------------------------------------------------------------- 6. El ingreso regresa a M4 y a la Wallet
let estado = null;
for (let i = 0; i < 40; i++) {
  const w = await call(`${GATEWAY}/m4/api/wallet/me/tickets`, { token });
  estado = w.json?.tickets?.find((t) => t.ticketId === ticketId)?.status;
  if (estado === 'USADO') break;
  await sleep(500);
}
if (estado !== 'USADO') fail('M4: la Wallet debe mostrar USADO tras el ingreso en M6', estado);
const otroBoleto = (await call(`${GATEWAY}/m4/api/wallet/me/tickets`, { token })).json.tickets.find((t) => t.ticketId === compra2.tickets[0].ticketId);
if (otroBoleto?.status !== 'ACTIVO') fail('M4: los boletos sin ingreso deben seguir ACTIVO', otroBoleto?.status);
ok('M6 -> M4: el ingreso quedó registrado; la Wallet muestra USADO (los demás siguen ACTIVO)');

// ---------------------------------------------------------------- 7. Aforo de M6 con el evento y las zonas de M2
await call(`${M6}/api/integration/m2/sync`, { method: 'POST', token: operador });
r = await call(`${M6}/api/audit/dashboard`, { token: operador });
const occ = r.json?.occupancy;
const zona = zonaDe[suelto.zona_id];
const sec = occ?.sections?.find((x) => x.section === zona);
if (r.json?.event?.name !== evento.nombre || occ?.source !== 'M2' || occ.totalCapacity !== detalle.asientos.length) fail('M6: el aforo debe venir del evento de M2', r.json?.event);
if (!sec || sec.inside < 1) fail(`M6: el ingreso debe contarse en la zona ${zona}`, occ?.sections);
ok(`M6: aforo del evento de M2 (capacidad ${occ.totalCapacity}, vendidos ${occ.soldCount}); ingreso contado en ${zona}`);

await call(`${M6}/api/auth/logout`, { method: 'POST', token: operador });
if ((await scan(qr(Math.floor(Date.now() / 15000)))).status !== 401) fail('M6: tras cerrar sesión el token del operador no debe servir');
ok('M6: cerrar sesión revoca el token del operador');

console.log(`\nSistema integrado verificado: ${step}/${step} pasos correctos.`);
process.exit(0);
