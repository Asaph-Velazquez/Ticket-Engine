import { test, expect } from '@playwright/test';
import { randomUUID, webcrypto } from 'node:crypto';
import { readFileSync } from 'node:fs';

// Cámara sintética que entrega imágenes reales a video/canvas/jsQR: no se simula el decodificador.
async function camera(page, { error = null, pending = false } = {}) {
  await page.addInitScript(({ error, pending }) => {
    const stats = window.cameraStats = { requests: [], stopped: 0 };
    let image = null;
    window.setCameraImage = async (dataUrl) => {
      image = await new Promise((resolve, reject) => {
        const next = new Image(); next.onload = () => resolve(next); next.onerror = reject; next.src = dataUrl;
      });
    };
    const acquire = (constraints) => {
      const canvas = document.createElement('canvas'); canvas.width = 640; canvas.height = 480;
      const ctx = canvas.getContext('2d');
      const draw = () => {
        ctx.fillStyle = 'white'; ctx.fillRect(0, 0, 640, 480);
        if (image) { ctx.imageSmoothingEnabled = false; ctx.drawImage(image, 150, 70, 340, 340); }
      };
      draw(); const interval = setInterval(draw, 80); const stream = canvas.captureStream(12);
      const track = stream.getVideoTracks()[0]; const stop = track.stop.bind(track);
      track.stop = () => { stats.stopped++; clearInterval(interval); stop(); };
      track.getSettings = () => ({ deviceId: constraints.video.deviceId?.exact || 'camera-back' });
      window.disconnectCamera = () => track.dispatchEvent(new Event('ended'));
      return stream;
    };
    Object.defineProperty(navigator.mediaDevices, 'getUserMedia', { configurable: true, value: async (constraints) => {
      stats.requests.push(constraints);
      if (error) throw new DOMException('Prueba de cámara', error);
      if (pending) return new Promise((resolve) => { window.resolveCamera = () => resolve(acquire(constraints)); });
      return acquire(constraints);
    } });
    Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', { value: async () => [
      { kind: 'videoinput', deviceId: 'camera-back', label: 'Cámara trasera' },
      { kind: 'videoinput', deviceId: 'camera-front', label: 'Cámara frontal' },
    ] });
  }, { error, pending });
}

async function mockOperator(page, { loggedIn = true } = {}) {
  await page.route('**/socket.io/socket.io.js', (route) => route.fulfill({ contentType: 'application/javascript', body: 'window.io=()=>({on(){}});' }));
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
  await expect(page.getByRole('button', { name: 'Activar cámara', exact: true })).toBeDisabled();
  expect(await page.evaluate(() => cameraStats.requests.length)).toBe(0);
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

// Compra un asiento con la pasarela simulada, sin secretos en el informe ni en capturas.
async function purchase(request, eventId) {
  const gateway = 'http://gateway:8080';
  const email = `camera-${randomUUID().slice(0, 8)}@example.com`; const password = `Camara-${randomUUID()}-Segura`;
  const call = async (path, { token, body } = {}) => {
    const res = body === undefined ? await request.get(gateway + path, { headers: token ? { Authorization: `Bearer ${token}` } : {} })
      : await request.post(gateway + path, { headers: token ? { Authorization: `Bearer ${token}` } : {}, data: body });
    expect(res.ok()).toBe(true); return res.json();
  };
  await call('/auth/register', { body: { email, password, nombre: 'Prueba cámara' } });
  const token = (await call('/auth/login', { body: { email, password } })).access_token;
  if (!eventId) {
    const dashboard = await (await request.get('/api/audit/dashboard')).json();
    eventId = dashboard.accessControl?.event?.id || dashboard.event.id;
  }
  const detail = await call(`/api/eventos/${eventId}`);
  const seat = detail.asientos.find((a) => a.estado === 'DISPONIBLE'); expect(seat).toBeTruthy();
  const reservation = (await call('/api/pagos/asientos/reservar', { token, body: { seatId: seat.id, eventId } })).reservation;
  const session = (await call('/api/pagos/sesion', { token, body: { reservationId: reservation.reservationId } })).session;
  const subtle = webcrypto.subtle; const client = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-256' }, true, ['deriveBits']);
  const server = await subtle.importKey('spki', Buffer.from(session.serverPublicKey, 'base64'), { name: 'ECDH', namedCurve: 'P-256' }, false, []);
  const shared = await subtle.deriveBits({ name: 'ECDH', public: server }, client.privateKey, 256);
  const hkdf = await subtle.importKey('raw', shared, 'HKDF', false, ['deriveKey']);
  const aes = await subtle.deriveKey({ name: 'HKDF', hash: 'SHA-256', salt: Buffer.from(session.salt, 'base64'), info: new TextEncoder().encode(session.hkdfInfo) }, hkdf, { name: 'AES-GCM', length: 256 }, false, ['encrypt']);
  const iv = webcrypto.getRandomValues(new Uint8Array(12));
  const ciphertext = await subtle.encrypt({ name: 'AES-GCM', iv }, aes, new TextEncoder().encode(JSON.stringify({
    buyerName: 'Prueba cámara', buyerPhone: '5512345678', buyerEmail: email, reservationId: reservation.reservationId, clientTimestamp: new Date().toISOString(),
  })));
  const payment = await call('/api/pagos/intentos', { token, body: {
    sessionId: session.sessionId, clientPublicKey: Buffer.from(await subtle.exportKey('spki', client.publicKey)).toString('base64'), iv: Buffer.from(iv).toString('base64'), ciphertext: Buffer.from(ciphertext).toString('base64'),
  } }); expect(payment.gateway).toBe('simulado');
  const confirmed = await call('/api/pagos/simulado/confirmar', { token, body: { paymentId: payment.paymentId, outcome: 'succeeded' } });
  expect(confirmed.allIssued, JSON.stringify(confirmed.tickets.map(({ httpStatus, error }) => ({ httpStatus, error })))).toBe(true);
  return { email, password, token, ticketId: confirmed.tickets[0].ticketId };
}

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
