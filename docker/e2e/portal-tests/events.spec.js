import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

let adminToken, buyer, fixtures = [];
const eventData = (name) => ({ nombre: name, descripcion: 'Una noche para disfrutar en el auditorio.', fecha: '2027-07-16', hora_inicio: '19:00', hora_fin: '22:00', zonas: [{ nombre: 'General', precio_centavos: 27550, color: '#2B54D9', filas: ['A'], asientos_por_fila: 6 }] });
const adminHeaders = () => ({ Authorization: `Bearer ${adminToken}` });
test.beforeAll(async ({ request }) => {
  const admin = await (await request.post('/auth/login', { data: { email: 'admin@example.com', password: readFileSync('/run/secrets/m1-admin-password', 'utf8').trim() } })).json();
  expect(Boolean(admin.access_token)).toBe(true); adminToken = admin.access_token;
  buyer = { email: `portal-${randomUUID().slice(0, 8)}@example.com`, password: `Portal-${randomUUID()}-Seguro`, nombre: 'Cliente de prueba' };
  expect((await request.post('/auth/register', { data: buyer })).ok()).toBe(true);
  buyer.token = (await (await request.post('/auth/login', { data: { email: buyer.email, password: buyer.password } })).json()).access_token;
});
test.afterAll(async ({ request }) => {
  for (const id of fixtures) await request.post(`/api/eventos/${id}/cancelar`, { headers: adminHeaders() });
});
async function createEvent(request, name) {
  const res = await request.post('/api/eventos', { headers: adminHeaders(), data: eventData(name) }); expect(res.status()).toBe(201);
  const detail = await res.json(); fixtures.push(detail.evento.id);
  expect((await request.post(`/api/eventos/${detail.evento.id}/publicar`, { headers: adminHeaders() })).ok()).toBe(true);
  return detail;
}

test('portada con cartelera real y acceso directo a Wallet', async ({ page }) => {
  await page.goto('/'); await expect(page.locator('#event-grid .event-card').first()).toBeVisible();
  await expect(page.getByRole('link', { name: 'Abrir mi Wallet' }).first()).toHaveAttribute('href', '/wallet/');
  await expect(page.getByRole('link', { name: 'Administrar eventos' })).toHaveAttribute('href', '/admin/eventos');
  await page.evaluate(() => document.fonts.ready);
  for (const selector of ['.section-heading', '.how-section', '.wallet-callout']) { await page.locator(selector).scrollIntoViewIfNeeded(); await page.waitForTimeout(950); }
  await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }));
  await page.screenshot({ path: '/results/portal-desktop.png', fullPage: true });
});

test('GSAP y Three.js locales con movimiento reducido y alternativa sin WebGL', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.addInitScript(() => { const original = HTMLCanvasElement.prototype.getContext; HTMLCanvasElement.prototype.getContext = function (type, ...args) { return String(type).includes('webgl') ? null : original.call(this, type, ...args); }; });
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/'); await expect(page.locator('h1')).toContainText('EL MOMENTO');
  await expect(page.locator('#event-grid .event-card').first()).toBeVisible();
  expect(await page.evaluate(() => Boolean(window.gsap && window.ScrollTrigger))).toBe(true);
  await expect(page.locator('.stage-fallback')).toBeVisible();
  expect(await page.evaluate(() => getComputedStyle(document.querySelector('.title-line')).opacity)).toBe('1');
  expect(errors).toEqual([]);
});

test('estados vacío, error y reintento de la cartelera', async ({ page }) => {
  let broken = true;
  await page.route('**/api/eventos', (route) => broken ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json: [] }));
  await page.goto('/'); await expect(page.locator('#catalog-status')).toContainText('No pudimos cargar');
  broken = false; await page.locator('#catalog-retry').click();
  await expect(page.locator('#catalog-status')).toContainText('Muy pronto'); await expect(page.locator('#catalog-retry')).toBeHidden();
});

test('buscador, texto seguro y diseño móvil', async ({ page }) => {
  await page.route('**/api/eventos', (route) => route.fulfill({ json: [{ ...eventData('Concierto <img src=x onerror=alert(1)>'), id: randomUUID(), estado: 'PUBLICADO', disponibles: 6, precio_desde: 27550, imagen_url: 'javascript:alert(1)' }] }));
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto('/');
  await expect(page.locator('.event-card h3')).toContainText('<img'); expect(await page.locator('.event-card img').count()).toBe(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: '/results/portal-mobile.png', fullPage: true });
  await page.locator('#event-search').fill('no existe'); await expect(page.locator('#catalog-status')).toContainText('No encontramos');
});

test('la administración rechaza al comprador y la API exige administrador', async ({ page, request }) => {
  await page.goto('/admin/eventos'); await page.locator('#admin-email').fill(buyer.email); await page.locator('#admin-password').fill(buyer.password);
  await page.locator('#admin-login-submit').click(); await expect(page.locator('#admin-status')).toContainText('requiere una cuenta con rol');
  await expect(page.locator('#admin-list')).toBeHidden();
  expect((await request.post('/api/eventos', { data: eventData('Acceso no permitido') })).status()).toBe(401);
  expect((await request.post('/api/eventos', { headers: { Authorization: `Bearer ${buyer.token}` }, data: eventData('Acceso no permitido') })).status()).toBe(403);
});

test('panel administrativo: resumen, filtros, orden, capacidad y protección de cambios', async ({ page }) => {
  const data = [
    { ...eventData('Jazz del viernes'), id: randomUUID(), estado: 'PUBLICADO', fecha: '2027-08-10', capacidad: 100, disponibles: 18 },
    { ...eventData('Acústico por publicar'), id: randomUUID(), estado: 'BORRADOR', fecha: '2027-08-11', capacidad: 50, disponibles: 50 },
    { ...eventData('Encuentro cancelado'), id: randomUUID(), estado: 'CANCELADO', fecha: '2027-08-01', capacidad: 80, disponibles: 80 },
  ];
  let broken = false;
  await page.route('**/api/eventos?todos=1', (route) => broken ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json: data }));
  await page.goto('/admin/eventos'); await page.locator('#admin-email').fill('admin@example.com'); await page.locator('#admin-password').fill(readFileSync('/run/secrets/m1-admin-password', 'utf8').trim());
  await page.locator('#admin-login-submit').click(); await expect(page.locator('#admin-overview')).toBeVisible();
  await expect(page.locator('#count-total')).toHaveText('3'); await expect(page.locator('#count-drafts')).toHaveText('1');
  await page.locator('.overview-item[data-state="BORRADOR"]').click(); await expect(page.locator('.admin-event')).toHaveCount(1); await expect(page.locator('.admin-event')).toContainText('Acústico');
  await expect(page.locator('#admin-results')).toHaveText('1 de 3 eventos');
  await page.locator('#clear-filters').click(); await page.locator('#admin-search').fill('jazz'); await expect(page.locator('.admin-event')).toHaveCount(1);
  await page.locator('#admin-search').fill('inexistente'); await expect(page.locator('#admin-empty')).toBeVisible();
  await page.locator('#clear-filters').click(); await page.locator('#admin-sort').selectOption('disponibles'); await expect(page.locator('.admin-event').first()).toContainText('Jazz');
  broken = true; await page.locator('#refresh-events').click(); await expect(page.locator('#admin-status')).toContainText('Se conserva'); await expect(page.locator('.admin-event')).toHaveCount(3); broken = false;
  await page.locator('#refresh-events').click(); await expect(page.locator('#admin-status')).toContainText('Programación actualizada');
  await page.locator('#new-event').click(); await expect(page.locator('#capacity-preview')).toContainText('20 lugares');
  await page.locator('#add-zone').click(); await expect(page.locator('#capacity-preview')).toContainText('40 lugares');
  await page.locator('#event-name').fill('Borrador sin guardar');
  page.once('dialog', (dialog) => dialog.dismiss()); await page.locator('#close-editor').click(); await expect(page.locator('#event-editor')).toBeVisible();
  await page.evaluate(() => document.fonts.ready); await page.screenshot({ path: '/results/admin-utility-editor.png', fullPage: true });
  page.once('dialog', (dialog) => dialog.accept()); await page.locator('#close-editor').click(); await expect(page.locator('#event-editor')).toBeHidden();
  await page.screenshot({ path: '/results/admin-utility-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 }); expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: '/results/admin-utility-mobile.png', fullPage: true });
  await page.locator('#admin-logout').click(); await expect(page.locator('#admin-overview')).toBeHidden();
});

test('crear y editar borrador, publicar, comprar el evento elegido y cancelar desde administración', async ({ page, request, context }) => {
  await page.goto('/admin/eventos'); await page.locator('#admin-email').fill('admin@example.com'); await page.locator('#admin-password').fill(readFileSync('/run/secrets/m1-admin-password', 'utf8').trim());
  await page.locator('#admin-login-submit').click(); await expect(page.locator('#admin-list')).toBeVisible();
  await page.locator('#new-event').click(); const originalName = `Encuentro QA ${randomUUID().slice(0, 6)}`; const finalName = originalName + ' en vivo';
  await page.locator('#event-name').fill(originalName); await page.locator('#event-description').fill('Música y experiencias en el auditorio.');
  await page.locator('#event-date').fill('2027-07-17'); await page.locator('[data-field="filas"]').fill('A'); await page.locator('[data-field="asientos"]').fill('4');
  const creation = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/eventos' && r.request().method() === 'POST');
  await page.locator('#save-event').click(); const detail = await (await creation).json(); const id = detail.evento.id; expect(Boolean(id)).toBe(true); fixtures.push(id);
  const row = page.locator(`.admin-event[data-event-id="${id}"]`); await expect(row).toContainText('BORRADOR');
  expect((await (await request.get('/api/eventos')).json()).some((e) => e.id === id)).toBe(false);
  await row.getByRole('button', { name: 'Editar', exact: true }).click(); await page.locator('#event-name').fill(finalName); await page.locator('#save-event').click(); await expect(row).toContainText(finalName);
  await row.getByRole('button', { name: 'Publicar', exact: true }).click(); await expect(row).toContainText('PUBLICADO');
  await page.screenshot({ path: '/results/portal-admin.png', fullPage: true });
  const shop = await context.newPage(); await shop.goto('/'); const card = shop.locator(`.event-card[data-event-id="${id}"]`); await expect(card).toBeVisible();
  await card.getByRole('link', { name: 'Elegir asientos' }).click(); await expect(shop.locator('#event-name')).toHaveText(finalName); await expect(shop.locator('#seat-grid .seat')).toHaveCount(4);
  expect(await shop.evaluate(() => window.M3_CONFIG.liveEventId)).toBe(id);
  await shop.locator('#seat-grid .seat--free').first().click(); await shop.locator('#btn-reserve').click();
  await shop.locator('#login-email').fill(buyer.email); await shop.locator('#login-password').fill(buyer.password);
  const lock = shop.waitForRequest((r) => r.url().endsWith('/api/pagos/asientos/reservar'));
  await shop.locator('#btn-login').click(); expect((await lock).postDataJSON().eventId).toBe(id);
  await expect(shop.locator('#metadata-form')).toBeVisible(); await shop.locator('#buyer-name').fill('Cliente de prueba'); await shop.locator('#buyer-phone').fill('5512345678'); await shop.locator('#buyer-email').fill(buyer.email); await shop.locator('#btn-init-payment').click();
  await shop.locator('#btn-sim-approve').click(); await expect(shop.locator('[data-step="listo"]')).toBeVisible();
  const wallet = await (await request.get('/m4/api/wallet/me/tickets', { headers: { Authorization: `Bearer ${buyer.token}` } })).json();
  expect(wallet.tickets.some((ticket) => ticket.event === finalName)).toBe(true);
  await expect(shop.locator('#wallet-link')).toHaveAttribute('href', '/wallet/'); await shop.close();
  page.once('dialog', (dialog) => dialog.accept()); await row.getByRole('button', { name: 'Cancelar evento', exact: true }).click(); await expect(row).toContainText('CANCELADO');
  expect((await (await request.get('/api/eventos')).json()).some((e) => e.id === id)).toBe(false);
  expect((await request.get(`/checkout?event=${id}`)).status()).toBe(404);
  await page.locator('#admin-logout').click(); await expect(page.locator('#admin-login')).toBeVisible();
});

test('dos eventos conservan mapas separados y no admiten asientos cruzados', async ({ page, request, context }) => {
  const a = await createEvent(request, 'Prueba de cartelera A'), b = await createEvent(request, 'Prueba de cartelera B');
  const other = await context.newPage();
  await Promise.all([page.goto(`/checkout?event=${a.evento.id}`), other.goto(`/checkout?event=${b.evento.id}`)]);
  await expect(page.locator('#event-name')).toHaveText(a.evento.nombre); await expect(other.locator('#event-name')).toHaveText(b.evento.nombre);
  expect(await page.locator('.seat').first().getAttribute('data-seat-id')).not.toBe(await other.locator('.seat').first().getAttribute('data-seat-id'));
  const crossed = await request.post('/api/pagos/asientos/reservar', { headers: { Authorization: `Bearer ${buyer.token}` }, data: { eventId: a.evento.id, seatId: b.asientos[0].id } }); expect(crossed.status()).toBeGreaterThanOrEqual(400);
  await other.close();
});

test('la compra sin evento regresa a la cartelera y rechaza identificadores inválidos', async ({ request }) => {
  const res = await request.get('/checkout', { maxRedirects: 0 }); expect(res.status()).toBe(302); expect(new URL(res.headers().location).pathname).toBe('/');
  expect((await request.get('/checkout?event=inexistente')).status()).toBe(404);
});

test('butacas agrupadas por fila, selección accesible y mapa móvil contenido', async ({ page, request }) => {
  const events = await (await request.get('/api/eventos')).json();
  await page.goto(`/checkout?event=${events[0].id}`);
  await expect(page.locator('.map-row').first()).toBeVisible();
  const row = page.locator('.map-row').filter({ has: page.locator('button.seat:not(:disabled)') }).first();
  const free = row.locator('button.seat:not(:disabled)').first();
  await free.click(); await expect(free).toHaveAttribute('aria-pressed', 'true'); await expect(free).toHaveAttribute('aria-label', /elegido/);
  await expect(page.locator('#btn-reserve')).toBeEnabled();
  await free.click(); await expect(free).toHaveAttribute('aria-pressed', 'false');
  await free.focus(); await page.keyboard.press('ArrowRight');
  expect(await page.evaluate(() => document.activeElement.classList.contains('seat'))).toBe(true);
  await page.evaluate(() => document.fonts.ready); await page.waitForTimeout(800);
  await page.screenshot({ path: '/results/checkout-modern-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: '/results/checkout-modern-mobile.png', fullPage: true });
});

test('Wallet con identidad visual común y acceso usable en móvil', async ({ page }) => {
  await page.goto('/wallet/'); await page.evaluate(() => document.fonts.ready); await page.waitForTimeout(900);
  await expect(page.locator('.wallet-brand')).toBeVisible(); await expect(page.locator('#login-submit')).toBeVisible();
  await page.screenshot({ path: '/results/wallet-modern-desktop.png', fullPage: true });
  await page.setViewportSize({ width: 390, height: 844 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await expect(page.locator('#login-email')).toBeVisible();
  await page.screenshot({ path: '/results/wallet-modern-mobile.png', fullPage: true });
});

test('la Wallet conserva los recursos del nuevo diseño sin conexión', async ({ browser }) => {
  const context = await browser.newContext({ serviceWorkers: 'allow', colorScheme: 'dark' });
  const page = await context.newPage();
  await page.goto('http://localhost:8080/wallet/');
  await page.evaluate(() => navigator.serviceWorker.ready);
  await page.waitForFunction(() => Boolean(navigator.serviceWorker.controller));
  await context.setOffline(true); await page.reload({ waitUntil: 'domcontentloaded' });
  await expect(page.locator('#login-submit')).toBeVisible();
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(16, 17, 16)');
  expect(await page.evaluate(async () => { const cache = await caches.open('wallet-qr-v24'); return Boolean(await cache.match('./src/js/vendor/gsap.min.js')) && Boolean(await cache.match('./src/css/experience.css')) && Boolean(await cache.match('./src/css/theme.css')); })).toBe(true);
  await page.emulateMedia({ colorScheme: 'light' });
  expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe('rgb(247, 248, 242)');
  await expect(page.locator('#login-submit')).toBeVisible();
  await context.close();
});
