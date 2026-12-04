import { test, expect } from './operator-fixture.js';
import { randomUUID } from 'node:crypto';
import { camera, purchase } from './helpers.mjs';
import { readFileSync } from 'node:fs';

async function mockOperator(page, { loggedIn = true } = {}) {
  await page.route('**/socket.io/socket.io.js', (route) => route.fulfill({ contentType: 'application/javascript', body: 'window.m6SocketHandlers={};window.io=()=>({on(type,handler){window.m6SocketHandlers[type]=handler;}});' }));
  await page.route('**/api/auth/config', (route) => route.fulfill({ json: {
    identityProvider: 'M1', operatorSessionRequired: true, pinRequired: false, deviceRequired: false,
  } }));
  await page.route('**/api/auth/me', (route) => route.fulfill({ json: { ok: true } }));
  await page.route('**/api/auth/logout', (route) => route.fulfill({ json: { ok: true } }));
  if (loggedIn) await page.addInitScript(() => sessionStorage.setItem('m6.operatorSession', JSON.stringify({
    jwtToken: 'operador-de-prueba', jti: 'sesion-prueba', operator: { name: 'Operador de prueba', gateId: 'PUERTA-PRUEBA', email: 'prueba@example.com' },
  })));
}

async function qrExample(request) {
  const tickets = await (await request.get('/api/tickets')).json();
  const ticket = tickets.tickets[0]; expect(ticket).toBeTruthy();
  const qr = await (await request.get(`/api/simulator/qr/${ticket.ticketId}`)).json();
  return qr;
}

async function pointAt(page, png) {
  await page.evaluate((png) => window.setCameraImage(png), png);
}

test('exige sesión antes de solicitar la cámara', async ({ page }) => {
  await mockOperator(page, { loggedIn: false }); await camera(page); await page.goto('/');
  await expect(page.locator('#opBar')).toBeVisible();
  await expect(page.locator('#protectedPanel')).toBeHidden();
  await expect(page.locator('#protectedPanel')).toHaveAttribute('inert', '');
  await expect(page.locator('#cameraStart')).toBeDisabled();
  expect(await page.evaluate(() => cameraStats.requests.length)).toBe(0);
});

test('una lectura de otra puerta no cambia la autorización mostrada por este lector', async ({ page }) => {
  await mockOperator(page); await page.goto('/');
  await expect(page.locator('#bannerTitle')).toHaveText('Esperando lectura');
  await page.evaluate(() => window.m6SocketHandlers['audit:new_scan']?.({ status: 'VALID', title: 'ACCESO VÁLIDO', message: 'Otra puerta', ticket: { seat: '1' } }));
  await expect(page.locator('#bannerTitle')).toHaveText('Esperando lectura');
  await expect(page.locator('#bannerMsg')).toContainText('Activa la cámara');
});

for (const mode of ['insecure', 'unsupported']) test(`explica un navegador ${mode}`, async ({ page }) => {
  await mockOperator(page);
  await page.addInitScript((mode) => {
    if (mode === 'insecure') Object.defineProperty(window, 'isSecureContext', { value: false });
    else Object.defineProperty(navigator, 'mediaDevices', { value: undefined });
  }, mode);
  await page.goto('/');
  await expect(page.locator('#cameraStatus')).toContainText(mode === 'insecure' ? 'HTTPS o desde localhost' : 'navegador no permite');
  await expect(page.locator('#cameraStart')).toBeDisabled();
});

for (const [error, text] of [
  ['NotAllowedError', 'No se permitió usar la cámara'],
  ['NotFoundError', 'No se encontró una cámara'],
  ['NotReadableError', 'Cierra otras aplicaciones'],
]) test(`explica el error de cámara ${error}`, async ({ page }) => {
  await mockOperator(page); await camera(page, { error }); await page.goto('/');
  await page.getByRole('button', { name: 'Activar cámara', exact: true }).click();
  await expect(page.locator('#cameraStatus')).toContainText(text);
  await expect(page.locator('#cameraStart')).toBeEnabled();
  await expect(page.locator('#cameraViewport')).toBeHidden();
});

test('lee píxeles QR, envía el texto y la sesión; pausa hasta el siguiente boleto', async ({ page, request }) => {
  const qr = await qrExample(request); const calls = [];
  await mockOperator(page); await camera(page);
  await page.route('**/api/access/validate', (route) => {
    calls.push({ headers: route.request().headers(), body: route.request().postDataJSON() });
    return route.fulfill({ json: { status: calls.length === 1 ? 'VALID' : 'ALREADY_USED', latencyMs: 2, ticket: { section: 'VIP', row: 'A', seat: '1' } } });
  });
  await page.goto('/'); await page.locator('#cameraStart').click(); await pointAt(page, qr.qrDataUrl);
  await expect(page.locator('#bannerTitle')).toHaveText('Adelante');
  await expect(page.locator('#cameraNext')).toBeEnabled();
  await expect.poll(() => calls.length).toBe(1);
  expect(calls[0].body.qrData).toBe(qr.qrRawString);
  expect(calls[0].body.gateId).toBe('PUERTA-PRUEBA');
  expect(calls[0].headers.authorization).toBe('Bearer operador-de-prueba');
  expect(Object.keys(calls[0].body).sort()).toEqual(['gateId', 'qrData', 'scannerId']);
  await page.waitForTimeout(500); expect(calls).toHaveLength(1);
  await page.locator('#cameraNext').click();
  await expect(page.locator('#bannerTitle')).toHaveText('Este boleto ya entró'); expect(calls).toHaveLength(2);
  await expect(page.locator('#cameraStatus')).toContainText('Este boleto ya entró');
});

test('el lector distingue otro evento de un boleto falso', async ({ page, request }) => {
  const qr = await qrExample(request);
  await mockOperator(page); await camera(page);
  await page.route('**/api/access/validate', (route) => route.fulfill({ json: {
    status: 'WRONG_EVENT', title: 'ESTE BOLETO ES PARA OTRO EVENTO',
    message: 'Este boleto es para otro evento. Esta puerta valida entradas para «Función de hoy».',
    cryptoChecks: { ecdsaVerified: true, hmacVerified: true, totpWindowValid: true, eventMatched: false },
  } }));
  await page.goto('/'); await page.locator('#cameraStart').click(); await pointAt(page, qr.qrDataUrl);
  await expect(page.locator('#bannerTitle')).toHaveText('Este boleto es para otro evento');
  await expect(page.locator('#bannerMsg')).toContainText('Función de hoy');
  await expect(page.locator('#cameraNext')).toBeEnabled();
});

test('apaga la cámara al ocultar la página y al desconectar el dispositivo', async ({ page }) => {
  await mockOperator(page); await camera(page); await page.goto('/'); await page.locator('#cameraStart').click();
  await expect(page.locator('#cameraViewport')).toBeVisible();
  await page.evaluate(() => window.disconnectCamera());
  await expect(page.locator('#cameraStatus')).toContainText('se desconectó');
  await page.locator('#cameraStart').click();
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await expect.poll(() => page.evaluate(() => cameraStats.stopped)).toBe(2);
  await expect(page.locator('#cameraViewport')).toBeHidden();
});

test('cambia de cámara y libera el dispositivo al salir del lector', async ({ page }) => {
  await mockOperator(page); await camera(page); await page.goto('/'); await page.locator('#cameraStart').click();
  await expect(page.locator('#cameraSelect')).toHaveValue('camera-back');
  await page.locator('#cameraSelect').selectOption('camera-front');
  await expect.poll(() => page.evaluate(() => cameraStats.requests.length)).toBe(2);
  expect(await page.evaluate(() => cameraStats.requests[1].video.deviceId.exact)).toBe('camera-front');
  await page.getByRole('tab', { name: 'Aforo', exact: true }).click();
  await expect.poll(() => page.evaluate(() => cameraStats.stopped)).toBe(2);
  expect(await page.locator('#cameraVideo').evaluate((video) => video.srcObject)).toBeNull();
});

const availableCameras = [
  { kind: 'videoinput', deviceId: 'camera-back', label: 'Cámara trasera' },
  { kind: 'videoinput', deviceId: 'camera-front', label: 'Cámara frontal' },
  { kind: 'videoinput', deviceId: 'camera-usb', label: 'Webcam USB' },
];
test('permite detectar y elegir una webcam externa antes de iniciar la vista de cámara', async ({ page }) => {
  await mockOperator(page); await camera(page, { devices: availableCameras }); await page.goto('/');
  await page.locator('#cameraRefresh').click();
  await expect(page.locator('#cameraInfo')).toContainText('3 cámara(s)');
  await expect(page.locator('#cameraViewport')).toBeHidden();
  await expect.poll(() => page.evaluate(() => cameraStats.stopped)).toBe(1);
  await page.locator('#cameraSelect').selectOption('camera-usb');
  await page.locator('#cameraStart').click();
  expect(await page.evaluate(() => cameraStats.requests.at(-1).video.deviceId.exact)).toBe('camera-usb');
  await page.screenshot({ path: '/results/m6-camera-selection-web.png', fullPage: true });
});
test('actualiza las cámaras conectadas y detiene la que se desconecta', async ({ page }) => {
  await mockOperator(page); await camera(page); await page.goto('/'); await page.locator('#cameraStart').click();
  await page.evaluate((devices) => window.setCameraDevices(devices), availableCameras);
  await expect(page.locator('#cameraSelect option[value="camera-usb"]')).toHaveText('Webcam USB');
  await page.locator('#cameraSelect').selectOption('camera-usb');
  await expect(page.locator('#cameraViewport')).toBeVisible();
  await page.evaluate((devices) => window.setCameraDevices(devices.slice(0, 2)), availableCameras);
  await expect(page.locator('#cameraViewport')).toBeHidden();
  await expect(page.locator('#cameraStatus')).toContainText('desconectó');
});
test('cambiar de cámara conserva la pausa después de validar un boleto', async ({ page, request }) => {
  const qr = await qrExample(request); let calls = 0;
  await mockOperator(page); await camera(page);
  await page.route('**/api/access/validate', (route) => { calls++; return route.fulfill({ json: { status: calls === 1 ? 'VALID' : 'ALREADY_USED' } }); });
  await page.goto('/'); await page.locator('#cameraStart').click(); await pointAt(page, qr.qrDataUrl);
  await expect(page.locator('#bannerTitle')).toHaveText('Adelante');
  await page.locator('#cameraSelect').selectOption('camera-front');
  await expect(page.locator('#cameraStatus')).toContainText('Pulsa «Escanear siguiente»');
  await page.waitForTimeout(500); expect(calls).toBe(1);
  await page.locator('#cameraNext').click();
  await expect(page.locator('#bannerTitle')).toHaveText('Este boleto ya entró');
});

test('cierra la cámara al cerrar la sesión de operador', async ({ page }) => {
  await mockOperator(page); await camera(page); await page.goto('/'); await page.locator('#cameraStart').click();
  await expect(page.locator('#cameraViewport')).toBeVisible();
  await page.getByRole('button', { name: 'Cerrar sesión', exact: true }).click();
  await expect(page.locator('#cameraStart')).toBeDisabled();
  await expect.poll(() => page.evaluate(() => cameraStats.stopped)).toBe(1);
});

test('libera un permiso que llega después de apagar el lector', async ({ page }) => {
  await mockOperator(page); await camera(page, { pending: true }); await page.goto('/');
  await page.locator('#cameraStart').click(); await page.locator('#cameraStop').click();
  await page.evaluate(() => window.resolveCamera());
  await expect.poll(() => page.evaluate(() => cameraStats.stopped)).toBe(1);
  await expect(page.locator('#cameraViewport')).toBeHidden();
});

test('muestra pérdida de conexión y permite reintentar sin lecturas automáticas', async ({ page, request }) => {
  const qr = await qrExample(request); let calls = 0;
  await mockOperator(page); await camera(page);
  await page.route('**/api/access/validate', (route) => { calls++; return route.abort('failed'); });
  await page.goto('/'); await page.locator('#cameraStart').click(); await pointAt(page, qr.qrDataUrl);
  await expect(page.locator('#cameraStatus')).toContainText('No se pudo contactar');
  await expect(page.locator('#cameraNext')).toBeEnabled();
  expect(calls).toBe(1);
});

test('detiene la cámara si la sesión expira durante la validación', async ({ page, request }) => {
  const qr = await qrExample(request); await mockOperator(page); await camera(page);
  await page.route('**/api/access/validate', (route) => route.fulfill({ status: 401, json: { message: 'Sesión vencida' } }));
  await page.goto('/'); await page.locator('#cameraStart').click(); await pointAt(page, qr.qrDataUrl);
  await expect(page.locator('#cameraStart')).toBeDisabled();
  await expect.poll(() => page.evaluate(() => cameraStats.stopped)).toBe(1);
  await expect(page.locator('#opMsg')).toContainText('expiró');
});

test('lector adaptable a pantalla de teléfono', async ({ page }) => {
  await mockOperator(page); await camera(page); await page.setViewportSize({ width: 390, height: 844 }); await page.goto('/');
  await page.locator('#cameraStart').click(); await expect(page.locator('#cameraViewport')).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: '/results/m6-camera-mobile.png', fullPage: true });
});

test('M6 comparte tipografía y tema con el auditorio en lector, aforo y registro', async ({ page }) => {
  await mockOperator(page); await camera(page); await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto('/'); await page.evaluate(() => document.fonts.ready);
  expect(await page.locator('body').evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(16, 19, 16)');
  expect(await page.locator('h1').evaluate((el) => getComputedStyle(el).fontFamily)).toContain('Space');
  await expect(page.locator('#cameraPlaceholder')).toBeVisible();
  await page.screenshot({ path: '/results/m6-operator-desktop.png', fullPage: true });
  await page.getByRole('tab', { name: 'Aforo', exact: true }).click();
  expect(await page.locator('.event-stat').first().evaluate((el) => getComputedStyle(el).backgroundColor)).toBe('rgb(25, 30, 22)');
  await page.screenshot({ path: '/results/m6-operator-capacity.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('tab', { name: 'Registro', exact: true }).click();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.getByRole('tab', { name: 'Lector', exact: true }).click(); await page.locator('#cameraStart').click();
  await expect(page.locator('#cameraPlaceholder')).toBeHidden();
  expect(await page.locator('.camera-target').evaluate((el) => getComputedStyle(el).animationName)).toBe('none');
  await page.screenshot({ path: '/results/m6-operator-mobile.png', fullPage: true });
});

test('Wallet real → imagen del QR → cámara → M6 → Wallet USADO y reingreso rechazado', async ({ page, request, context }) => {
  const buyer = await purchase(request);
  const adminPassword = readFileSync('/run/secrets/m1-admin-password', 'utf8').trim();
  const admin = await (await request.post('http://m1-auth:8000/auth/login', { data: { email: 'admin@example.com', password: adminPassword } })).json();
  expect(Boolean(admin.access_token)).toBe(true);
  const email = `camera-staff-${randomUUID().slice(0, 8)}@example.com`; const password = `Personal-${randomUUID()}-Seguro`;
  const created = await request.post('http://m1-auth:8000/admin/users', { headers: { Authorization: `Bearer ${admin.access_token}` }, data: { email, password, nombre: 'Operador cámara QA', role: 'staff' } });
  expect(created.ok()).toBe(true);
  const sync = await request.post('/api/integration/m4/sync'); expect(sync.ok()).toBe(true);
  const wallet = await context.newPage();
  // Mantiene el origen seguro localhost que usa el cliente, en la red del contenedor de M6.
  await wallet.route('http://localhost:8088/**', async (route) => {
    const response = await route.fetch({ url: route.request().url().replace('http://localhost:8088', 'http://gateway:8080') });
    await route.fulfill({ response });
  });
  await wallet.goto('http://localhost:8088/wallet/');
  await wallet.locator('#login-email').fill(buyer.email); await wallet.locator('#login-password').fill(buyer.password);
  await wallet.locator('#login-submit').click(); await wallet.locator('#ticket-list button').first().click();
  await expect(wallet.locator('#qr-card')).toBeVisible();
  await wallet.emulateMedia({ colorScheme: 'light' });
  await expect(wallet.locator('#qr-card')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await expect(wallet.locator('#qrcode')).toHaveCSS('filter', 'none');
  const captureWallet = () => wallet.locator('#qrcode').screenshot().then((png) => `data:image/png;base64,${png.toString('base64')}`);
  await camera(page); await page.goto('/'); await page.locator('#opEmail').fill(email); await page.locator('#opPassword').fill(password);
  await page.locator('#opGate').fill('PUERTA-CAMARA-QA'); await page.locator('#opLoginBtn').click();
  await expect(page.locator('#opSessionBox')).toBeVisible(); await page.locator('#cameraStart').click();
  await pointAt(page, await captureWallet());
  await expect(page.locator('#bannerTitle')).toHaveText('Adelante');
  await expect(page.locator('#cameraNext')).toBeEnabled();
  await expect.poll(async () => {
    const res = await request.get('http://gateway:8080/m4/api/wallet/me/tickets', { headers: { Authorization: `Bearer ${buyer.token}` } });
    return (await res.json()).tickets.find((t) => t.ticketId === buyer.ticketId)?.status;
  }).toBe('USADO');
  await wallet.emulateMedia({ colorScheme: 'dark' });
  await expect(wallet.locator('#qr-card')).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  await pointAt(page, await captureWallet()); await page.locator('#cameraNext').click();
  await expect(page.locator('#bannerTitle')).toHaveText('Este boleto ya entró');
  await page.screenshot({ path: '/results/m6-camera-wallet.png', fullPage: true });
  await page.getByRole('button', { name: 'Cerrar sesión', exact: true }).click(); await wallet.close();
});

test('Wallet de otro evento: cámara rechaza y conserva el boleto, el aforo y la auditoría', async ({ page, request, context }) => {
  const password = readFileSync('/run/secrets/m1-admin-password', 'utf8').trim();
  const admin = await (await request.post('http://m1-auth:8000/auth/login', { data: { email: 'admin@example.com', password } })).json();
  const headers = { Authorization: `Bearer ${admin.access_token}` };
  const initial = await (await request.get('/api/audit/dashboard')).json();
  expect(initial.accessControl.ready).toBe(true); expect(initial.accessControl.eventRequired).toBe(true);
  const tomorrow = new Date(initial.event.eventDate); tomorrow.setUTCDate(tomorrow.getUTCDate() + 1);
  const created = await request.post('http://gateway:8080/api/eventos', { headers, data: {
    nombre: `Otra función QA ${randomUUID().slice(0, 8)}`, fecha: tomorrow.toISOString().slice(0, 10), hora_inicio: '19:00', hora_fin: '22:00',
    zonas: [{ nombre: 'General', filas: ['A'], asientos_por_fila: 2, precio_centavos: 25000, color: '#dbff73' }],
  } });
  expect(created.status()).toBe(201); const { evento } = await created.json();
  let wallet;
  try {
    expect((await request.post(`http://gateway:8080/api/eventos/${evento.id}/publicar`, { headers })).ok()).toBe(true);
    const buyer = await purchase(request, evento.id);
    const email = `event-staff-${randomUUID().slice(0, 8)}@example.com`, staffPassword = `Personal-${randomUUID()}-Seguro`;
    expect((await request.post('http://m1-auth:8000/admin/users', { headers, data: { email, password: staffPassword, nombre: 'Operador evento QA', role: 'staff' } })).ok()).toBe(true);
    expect((await request.post('/api/integration/m4/sync')).ok()).toBe(true);
    const walletTickets = async () => (await (await request.get('http://gateway:8080/m4/api/wallet/me/tickets', { headers: { Authorization: `Bearer ${buyer.token}` } })).json()).tickets;
    const before = (await walletTickets()).find((ticket) => ticket.ticketId === buyer.ticketId);
    wallet = await context.newPage();
    await wallet.route('http://localhost:8088/**', async (route) => route.fulfill({ response: await route.fetch({ url: route.request().url().replace('http://localhost:8088', 'http://gateway:8080') }) }));
    await wallet.goto('http://localhost:8088/wallet/');
    await wallet.locator('#login-email').fill(buyer.email); await wallet.locator('#login-password').fill(buyer.password);
    await wallet.locator('#login-submit').click(); await wallet.locator('#ticket-list button').first().click();
    await expect(wallet.locator('#qr-card')).toBeVisible();
    const png = await wallet.locator('#qrcode').screenshot();
    await camera(page); await page.goto('/');
    await page.locator('#opEmail').fill(email); await page.locator('#opPassword').fill(staffPassword);
    await page.locator('#opGate').fill('PUERTA-EVENTO-QA'); await page.locator('#opLoginBtn').click();
    await expect(page.locator('#opSessionBox')).toBeVisible();
    await expect(page.locator('#doorEvent')).toContainText(initial.accessControl.event.name);
    await page.locator('#cameraStart').click();
    const validation = page.waitForResponse((res) => res.url().endsWith('/api/access/validate'));
    await pointAt(page, `data:image/png;base64,${png.toString('base64')}`);
    const result = await (await validation).json();
    expect(result.status).toBe('WRONG_EVENT'); expect(result.expectedEvent.id).toBe(initial.accessControl.event.id);
    await expect(page.locator('#bannerTitle')).toHaveText('Este boleto es para otro evento');
    const after = (await walletTickets()).find((ticket) => ticket.ticketId === buyer.ticketId);
    expect(after.status).toBe(before.status);
    const local = await (await request.get('/api/tickets')).json();
    expect(local.tickets.find((ticket) => ticket.ticketId === buyer.ticketId).status).toBe('ISSUED');
    const dashboard = await (await request.get('/api/audit/dashboard')).json();
    expect(dashboard.occupancy.checkedInCount).toBe(initial.occupancy.checkedInCount);
    expect(dashboard.recentLedger.find((entry) => entry.ticketId === buyer.ticketId).validationResult).toBe('WRONG_EVENT');
    await page.screenshot({ path: '/results/m6-wrong-event.png', fullPage: true });
    await page.getByRole('button', { name: 'Cerrar sesión', exact: true }).click();
  } finally {
    if (wallet) await wallet.close();
    expect((await request.post(`http://gateway:8080/api/eventos/${evento.id}/cancelar`, { headers })).ok()).toBe(true);
  }
});
