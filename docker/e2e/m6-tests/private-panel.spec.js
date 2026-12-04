import { test, expect } from './operator-fixture.js';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { camera } from './helpers.mjs';

let account;
test.beforeAll(async ({ request }) => {
  const admin = await (await request.post('http://m1-auth:8000/auth/login', { data: { email: 'admin@example.com', password: readFileSync('/run/secrets/m1-admin-password', 'utf8').trim() } })).json();
  account = { email: `private-panel-${randomUUID().slice(0, 8)}@example.com`, password: `Acceso-${randomUUID()}-Seguro`, nombre: 'Personal panel privado', role: 'staff' };
  expect((await request.post('http://m1-auth:8000/admin/users', { headers: { Authorization: `Bearer ${admin.access_token}` }, data: account })).ok()).toBe(true);
});
async function login(page) {
  await page.locator('#opEmail').fill(account.email); await page.locator('#opPassword').fill(account.password);
  await page.locator('#opLoginBtn').click();
  await expect(page.locator('#protectedPanel')).toBeVisible();
  await expect(page.locator('#doorEvent')).toContainText('Evento de esta puerta');
}

test('sin sesión no hay información operativa en HTTP, Socket.IO, pantalla ni peticiones privadas', async ({ page, playwright }) => {
  const anonymous = await playwright.request.newContext({ baseURL: 'http://127.0.0.1:4000' });
  for (const [method, path] of [
    ['get', '/api/tickets'], ['get', '/api/audit/dashboard'], ['get', '/api/audit/verify-chain'],
    ['get', '/api/wallet/export'], ['get', '/api/integration/m4'], ['get', '/api/integration/m2'],
    ['get', '/api/simulator/qr/anything'], ['get', '/api/auth/session-status/anyone'],
    ['post', '/api/tickets/reset-all'], ['post', '/api/integration/m4/sync'], ['post', '/api/wallet/sync'],
  ]) expect((await anonymous[method](path)).status(), path).toBe(401);
  expect(await (await anonymous.get('/api/health')).json()).toEqual({ ok: true, module: 'M6' });
  const requests = [], errors = [];
  page.on('request', (req) => { if (/\/api\/(tickets|audit|wallet|integration|simulator)|socket\.io\/?\?/.test(req.url())) requests.push(req.url()); });
  page.on('pageerror', (error) => errors.push(error.message));
  await camera(page); await page.goto('/'); await expect(page.locator('#opLoginBtn')).toBeEnabled();
  await expect(page.locator('#protectedPanel')).toBeHidden(); await expect(page.locator('#protectedPanel')).toHaveAttribute('inert', '');
  await expect(page.locator('#privateHeader')).toBeHidden(); await expect(page.getByRole('tab')).toHaveCount(0);
  expect(requests).toEqual([]); expect(await page.evaluate(() => cameraStats.requests.length)).toBe(0);
  const result = await page.evaluate(() => new Promise((resolve) => {
    const socket = io({ autoConnect: false, reconnection: false }); let leaked = false;
    socket.on('stats:updated', () => { leaked = true; });
    socket.on('connect_error', (error) => { socket.disconnect(); resolve({ code: error.data?.code, leaked }); }); socket.connect();
  }));
  expect(result).toEqual({ code: 'OPERATOR_SESSION_REQUIRED', leaked: false });
  await page.emulateMedia({ reducedMotion: 'reduce' }); await page.screenshot({ path: '/results/m6-private-login.png', fullPage: true });
  expect(errors).toEqual([]); await anonymous.dispose();
});

test('una sesión guardada inválida y un fallo de configuración mantienen bloqueado el panel', async ({ page }) => {
  await page.addInitScript(() => sessionStorage.setItem('m6.operatorSession', JSON.stringify({ jwtToken: 'caducado', operator: { name: 'Nombre que no debe mostrarse' } })));
  await page.setViewportSize({ width: 390, height: 844 });
  let broken = true;
  await page.route('**/api/auth/config', (route) => broken ? route.fulfill({ status: 503, json: {} }) : route.continue());
  await page.goto('/'); await expect(page.locator('#opRetry')).toBeVisible(); await expect(page.locator('#opLoginBtn')).toBeDisabled();
  await expect(page.locator('#protectedPanel')).toBeHidden();
  broken = false; await page.locator('#opRetry').click(); await expect(page.locator('#opLoginBtn')).toBeEnabled();
  await expect(page.locator('#protectedPanel')).toBeHidden();
  expect(await page.evaluate(() => sessionStorage.getItem('m6.operatorSession'))).toBeNull();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('login abre las secciones animadas y logout limpia datos, corta la cámara y descarta respuestas tardías', async ({ page }) => {
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  await camera(page); await page.goto('/'); await login(page);
  await expect(page.locator('#protectedPanel')).not.toHaveAttribute('inert', '');
  await expect(page.locator('.tab .m6-icon')).toHaveCount(3);
  await page.getByRole('tab', { name: 'Aforo', exact: true }).hover();
  expect(await page.locator('[data-tab=aforo] .m6-icon').evaluate((icon) => getComputedStyle(icon).animationName)).toBe('m6-icon-nod');
  // Dispatch without Playwright's stability wait to observe the actual panel transition.
  await page.locator('[data-tab=aforo]').dispatchEvent('click');
  await expect.poll(() => page.locator('[data-panel=aforo]').evaluate((panel) => panel.getAnimations({ subtree: true }).length), { intervals: [10, 20] }).toBeGreaterThan(0);
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
  await page.getByRole('tab', { name: 'Registro', exact: true }).click();
  await expect(page.locator('[data-panel=registro]')).toBeVisible();
  await page.getByRole('tab', { name: 'Lector', exact: true }).click(); await page.locator('#cameraStart').click();
  await expect(page.locator('#cameraViewport')).toBeVisible();
  const saved = await page.evaluate(() => JSON.parse(sessionStorage.getItem('m6.operatorSession')));
  // A response that was already in flight must not repopulate the page after logout.
  await page.evaluate(() => {
    window.latePanel = new Promise((resolve) => { window.releasePanel = resolve; });
    const original = window.fetch;
    window.fetch = async (...args) => {
      if (args[0] === '/api/audit/dashboard') { await window.latePanel; return new Response(JSON.stringify({ event: { name: 'Dato tardío privado' } })); }
      return original(...args);
    };
    window.pendingPanel = panelRequest('/api/audit/dashboard').then(renderDashboard).catch(() => {});
  });
  await page.getByRole('button', { name: 'Cerrar sesión', exact: true }).click();
  await expect(page.locator('#protectedPanel')).toBeHidden();
  await page.evaluate(async () => { window.releasePanel(); await window.pendingPanel; });
  await expect(page.locator('#opSessionInfo')).toBeEmpty(); await expect(page.locator('#ledgerTableBody')).toBeEmpty();
  await expect(page.locator('#eventName')).toHaveText('—');
  expect(await page.evaluate(() => cameraStats.stopped)).toBeGreaterThan(0);
  expect(await page.evaluate(() => document.querySelector('#cameraVideo').srcObject)).toBeNull();
  expect(await page.evaluate(() => sessionStorage.getItem('m6.operatorSession'))).toBeNull();
  expect((await page.request.get('/api/audit/dashboard', { headers: { Authorization: `Bearer ${saved.jwtToken}` } })).status()).toBe(401);
  expect(errors).toEqual([]);
});

test('una revocación del servidor vuelve inmediatamente al acceso privado', async ({ page, request }) => {
  await page.goto('/'); await login(page);
  const token = await page.evaluate(() => JSON.parse(sessionStorage.getItem('m6.operatorSession')).jwtToken);
  await request.post('/api/auth/logout', { headers: { Authorization: `Bearer ${token}` } });
  await expect(page.locator('#protectedPanel')).toBeHidden(); await expect(page.locator('#privateHeader')).toBeHidden();
  await expect(page.locator('#opMsg')).toContainText('sesión'); await expect(page.locator('#ledgerTableBody')).toBeEmpty();
});

test('M6 sigue el tema del navegador conservando sesión, cámara y resultado', async ({ page }) => {
  await page.emulateMedia({ colorScheme: 'light', reducedMotion: 'reduce' });
  await camera(page); await page.goto('/'); await login(page);
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(247, 248, 242)');
  await page.locator('#cameraStart').click(); await expect(page.locator('#cameraViewport')).toBeVisible();
  const count = await page.evaluate(() => cameraStats.requests.length);
  await page.evaluate(() => renderLastScanBanner({ status: 'VALID', ticket: { section: 'Platea', row: 'A', seat: '1' } }));
  await expect(page.locator('#lastScanBanner')).toHaveCSS('background-color', 'rgb(228, 241, 213)');
  await page.screenshot({ path: '/results/theme-m6-light.png', fullPage: true });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(16, 19, 16)');
  await expect(page.locator('#lastScanBanner')).toHaveCSS('background-color', 'rgb(41, 59, 24)');
  await expect(page.locator('#bannerTitle')).toHaveText('Adelante');
  await expect(page.locator('#opSessionBox')).toBeVisible(); await expect(page.locator('#cameraViewport')).toBeVisible();
  expect(await page.evaluate(() => cameraStats.requests.length)).toBe(count);
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('#bannerTitle')).toHaveText('Adelante');
  await page.getByRole('button', { name: 'Cerrar sesión', exact: true }).click();
});
