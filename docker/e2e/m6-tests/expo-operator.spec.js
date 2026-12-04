import { test, expect } from './operator-fixture.js';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { camera, purchase } from './helpers.mjs';
const expo = 'http://127.0.0.1:4100';
const fakeSession = { ok: true, operator: { name: 'Personal de acceso', gateId: 'NORTE' }, security: { jwtToken: 'sesion-qa', jti: 'qa' } };

async function fillLogin(page, email = 'personal@example.com', password = 'Prueba-solo-qa') {
  await page.getByLabel('Correo', { exact: true }).fill(email);
  await page.getByLabel('Contraseña', { exact: true }).fill(password);
  await page.getByRole('button', { name: 'Iniciar sesión →', exact: true }).click();
}

test('Expo presenta el acceso con identidad visual, sin credenciales precargadas ni cámara activa', async ({ page }) => {
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  const privateRequests = []; page.on('request', (request) => { if (request.url().includes('/api/audit/')) privateRequests.push(request.url()); });
  await page.setViewportSize({ width: 390, height: 844 }); await camera(page); await page.goto(expo);
  await expect(page.getByText('Entra con tu cuenta', { exact: true })).toBeVisible();
  await expect(page.getByLabel('Correo', { exact: true })).toHaveValue('');
  await expect(page.getByLabel('Contraseña', { exact: true })).toHaveValue('');
  expect(await page.evaluate(() => cameraStats.requests.length)).toBe(0);
  expect(privateRequests).toEqual([]);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await page.getByText('AUDITORIO®', { exact: true }).evaluate((el) => getComputedStyle(el).fontFamily)).toContain('Space');
  await page.screenshot({ path: '/results/m6-expo-login.png', fullPage: true });
  expect(errors).toEqual([]);
});

test('Expo impide activar la cámara sin evento y permite configurar el servidor', async ({ page }) => {
  await page.routeWebSocket(/socket\.io/, () => {});
  await page.route('**/api/auth/login', (route) => route.fulfill({ json: fakeSession }));
  await page.route('**/api/audit/dashboard', (route) => route.fulfill({ json: { accessControl: { eventRequired: true, ready: false }, occupancy: {} } }));
  await page.goto(expo); await fillLogin(page);
  await expect(page.getByText('Puerta sin evento disponible', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Activar cámara', exact: true })).toBeDisabled();
  await page.getByRole('button', { name: 'Configurar conexión', exact: true }).click();
  await page.getByLabel('Dirección del servidor', { exact: true }).fill('javascript:alert(1)');
  await page.getByRole('button', { name: 'Guardar conexión', exact: true }).click();
  await expect(page.getByText('Usa solo la dirección http:// o https:// del servidor, sin rutas ni contraseñas.', { exact: true }).last()).toBeVisible();
});

test('Expo lee píxeles QR reales, valida con M1/M6, pausa y rechaza el reingreso', async ({ page, request }) => {
  await page.emulateMedia({ colorScheme: 'light' });
  const buyer = await purchase(request);
  expect((await request.post('/api/integration/m4/sync')).ok()).toBe(true);
  const password = readFileSync('/run/secrets/m1-admin-password', 'utf8').trim();
  const admin = await (await request.post('http://m1-auth:8000/auth/login', { data: { email: 'admin@example.com', password } })).json();
  const email = `expo-staff-${randomUUID().slice(0, 8)}@example.com`, staffPassword = `Acceso-${randomUUID()}-Seguro`;
  expect((await request.post('http://m1-auth:8000/admin/users', { headers: { Authorization: `Bearer ${admin.access_token}` }, data: { email, password: staffPassword, nombre: 'Personal Expo QA', role: 'staff' } })).ok()).toBe(true);
  const qr = await (await request.get(`/api/simulator/qr/${buyer.ticketId}`)).json();
  await page.setViewportSize({ width: 390, height: 844 }); await camera(page); await page.goto(expo);
  await fillLogin(page, email, staffPassword);
  await expect(page.getByText('EVENTO AUTORIZADO', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Activar cámara', exact: true }).click();
  await expect.poll(() => page.evaluate(() => cameraStats.requests.length)).toBeGreaterThan(0);
  await page.evaluate((png) => window.setCameraImage(png), qr.qrDataUrl);
  await expect(page.getByText('Adelante', { exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Escanear siguiente →', exact: true })).toBeEnabled();
  await page.screenshot({ path: '/results/m6-expo-valid.png', fullPage: true });
  await page.getByRole('button', { name: 'Escanear siguiente →', exact: true }).click();
  await expect(page.getByText('Este boleto ya entró', { exact: true })).toBeVisible();
  await page.evaluate(() => { Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' }); document.dispatchEvent(new Event('visibilitychange')); });
  await expect.poll(() => page.evaluate(() => cameraStats.stopped)).toBeGreaterThan(0);
  await page.getByRole('button', { name: 'Salir', exact: true }).click();
  await expect(page.getByText('Entra con tu cuenta', { exact: true })).toBeVisible();
});

test('Expo cambia de tema sin reiniciar el formulario ni cerrar el modal', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto(expo);
  const email = page.getByLabel('Correo', { exact: true }); await email.fill('tema@example.com');
  await expect(email).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(email).toHaveCSS('color', 'rgb(32, 41, 28)');
  await page.screenshot({ path: '/results/theme-expo-light.png', fullPage: true });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(email).toHaveCSS('background-color', 'rgb(17, 23, 14)');
  await expect(email).toHaveValue('tema@example.com');
  await page.getByRole('button', { name: 'Configurar conexión', exact: true }).click();
  const server = page.getByLabel('Dirección del servidor', { exact: true }); await server.fill('http://192.168.1.20:4000');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(server).toBeVisible(); await expect(server).toHaveValue('http://192.168.1.20:4000');
  await expect(server).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await page.getByRole('button', { name: 'Volver al lector', exact: true }).click();
  await expect(email).toHaveValue('tema@example.com');
});

const cameras = [
  { kind: 'videoinput', deviceId: 'camera-back', label: 'Cámara trasera' },
  { kind: 'videoinput', deviceId: 'camera-front', label: 'Cámara frontal' },
  { kind: 'videoinput', deviceId: 'camera-usb', label: 'Webcam USB' },
];
test('Expo web permite elegir cualquier cámara autorizada y libera la anterior', async ({ page }) => {
  await page.routeWebSocket(/socket\.io/, () => {});
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await camera(page, { devices: cameras });
  await page.route('**/api/auth/login', (route) => route.fulfill({ json: fakeSession }));
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto(expo); await fillLogin(page);
  await page.getByRole('button', { name: 'Elegir cámara', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Webcam USB', exact: true })).toBeVisible();
  expect(await page.locator('video').count()).toBe(0);
  await page.screenshot({ path: '/results/m6-camera-selection-expo.png', fullPage: true });
  await page.getByRole('button', { name: 'Webcam USB', exact: true }).click();
  await page.getByRole('button', { name: 'Activar cámara', exact: true }).click();
  await expect.poll(() => page.evaluate(() => document.querySelector('video')?.srcObject?.getVideoTracks()[0]?.getSettings().deviceId)).toBe('camera-usb');
  const stopped = await page.evaluate(() => cameraStats.stopped);
  await page.getByRole('button', { name: 'Elegir cámara', exact: true }).click();
  await page.getByRole('button', { name: 'Cámara frontal', exact: true }).click();
  await expect.poll(() => page.evaluate(() => document.querySelector('video')?.srcObject?.getVideoTracks()[0]?.getSettings().deviceId)).toBe('camera-front');
  expect(await page.evaluate(() => cameraStats.stopped)).toBeGreaterThan(stopped);
  await page.evaluate((devices) => window.setCameraDevices([...devices, { kind: 'videoinput', deviceId: 'usb2', label: 'Segunda cámara USB' }]), cameras);
  await page.getByRole('button', { name: 'Elegir cámara', exact: true }).click();
  await expect(page.getByRole('button', { name: 'Segunda cámara USB', exact: true })).toBeVisible();
});
test('Expo conserva el resultado y la pausa al cambiar de cámara', async ({ page, request }) => {
  await page.routeWebSocket(/socket\.io/, () => {});
  await camera(page, { devices: cameras }); let calls = 0;
  await page.route('**/api/auth/login', (route) => route.fulfill({ json: fakeSession }));
  await page.route('**/api/access/validate', (route) => { calls++; return route.fulfill({ json: { status: calls === 1 ? 'VALID' : 'ALREADY_USED' } }); });
  const list = await (await request.get('/api/tickets')).json();
  const qr = await (await request.get(`/api/simulator/qr/${list.tickets[0].ticketId}`)).json();
  await page.goto(expo); await fillLogin(page); await page.getByRole('button', { name: 'Activar cámara', exact: true }).click();
  await page.evaluate((png) => window.setCameraImage(png), qr.qrDataUrl);
  await expect(page.getByText('Adelante', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Elegir cámara', exact: true }).click();
  await page.getByRole('button', { name: 'Webcam USB', exact: true }).click();
  await expect(page.getByText('Adelante', { exact: true })).toBeVisible();
  await page.waitForTimeout(500); expect(calls).toBe(1);
  await page.getByRole('button', { name: 'Escanear siguiente →', exact: true }).click();
  await expect(page.getByText('Este boleto ya entró', { exact: true })).toBeVisible();
});
