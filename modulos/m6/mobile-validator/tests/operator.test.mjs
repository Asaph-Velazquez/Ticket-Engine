import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { apiRequest, createScanGuard, normalizeServer, resultDetails } from '../src/operator.mjs';
const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });
test('la conexión acepta una dirección de servidor y rechaza rutas, credenciales y esquemas inseguros', () => {
  assert.equal(normalizeServer(' http://192.168.1.20:4000/ '), 'http://192.168.1.20:4000');
  for (const value of ['javascript:alert(1)', 'http://u:clave@localhost:4000', 'http://localhost:4000/api', 'http://localhost:4000?token=secreto', 'localhost:4000']) assert.throws(() => normalizeServer(value));
});
test('una ráfaga de cámara genera una sola lectura y exige pasar al siguiente boleto', () => {
  const guard = createScanGuard(); assert.equal(guard.begin(), true); assert.equal(guard.begin(), false);
  guard.complete(1000); assert.equal(guard.nextDelay(1100), 1500); assert.equal(guard.nextDelay(2700), 0);
  assert.equal(guard.begin(), false); guard.reset(); assert.equal(guard.begin(), true);
});
test('apagar y encender la cámara no elude la espera después de una autorización', () => {
  const guard = createScanGuard(); assert.equal(guard.begin(1000), true);
  guard.complete(1000); guard.reset();
  assert.equal(guard.begin(1200), false); assert.equal(guard.begin(2700), true);
});
test('el cliente envía el QR original con la sesión, sin imágenes ni un evento elegido por el teléfono', async () => {
  let outgoing;
  globalThis.fetch = async (url, options) => { outgoing = { url, ...options }; return new Response(JSON.stringify({ status: 'VALID' })); };
  const raw = 'boleto.123.MAC';
  const response = await apiRequest('http://localhost:4000', '/api/access/validate', { token: 'sesion-operador', body: { qrData: raw, gateId: 'NORTE', scannerId: 'EXPO-QA' } });
  assert.equal(response.status, 'VALID'); assert.equal(outgoing.headers.Authorization, 'Bearer sesion-operador');
  assert.deepEqual(JSON.parse(outgoing.body), { qrData: raw, gateId: 'NORTE', scannerId: 'EXPO-QA' });
});
test('una sesión vencida se distingue de una confirmación de acceso', async () => {
  globalThis.fetch = async () => new Response(JSON.stringify({ message: 'Sesión vencida' }), { status: 401 });
  await assert.rejects(apiRequest('http://localhost:4000', '/api/access/validate'), (error) => error.status === 401);
});
test('un servidor que no responde termina la lectura sin reintentos automáticos', async () => {
  let calls = 0;
  globalThis.fetch = (_url, { signal }) => { calls++; return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('timeout')))); };
  await assert.rejects(apiRequest('http://localhost:4000', '/api/access/validate', { timeout: 5 }));
  assert.equal(calls, 1);
});
test('cancelar una lectura detiene la petición pendiente', async () => {
  const controller = new AbortController();
  globalThis.fetch = (_url, { signal }) => new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(new Error('cancelada'))));
  const pending = apiRequest('http://localhost:4000', '/api/access/validate', { signal: controller.signal });
  controller.abort(); await assert.rejects(pending);
});
test('un JSON roto o una respuesta vacía no se toma como boleto válido', async () => {
  globalThis.fetch = async () => new Response('respuesta incorrecta');
  await assert.rejects(apiRequest('http://localhost:4000', '/api/access/validate'));
});
test('otro evento tiene mensaje propio y solo VALID autoriza la entrada', () => {
  const result = resultDetails({ status: 'WRONG_EVENT', expectedEvent: { name: 'Función de hoy' } });
  assert.equal(result.title, 'Este boleto es para otro evento'); assert.match(result.message, /Función de hoy/);
  assert.equal(resultDetails({ status: 'VALID' }).title, 'Adelante');
  for (const status of ['FAKE', 'REPLAY', 'ALREADY_USED', 'EVENT_UNAVAILABLE', 'ERROR_DESCONOCIDO']) assert.notEqual(resultDetails({ status }).title, 'Adelante');
  assert.equal(resultDetails({ status: 'ERROR_DESCONOCIDO' }).title, 'Lectura sin confirmar');
});
