import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

const password = () => readFileSync('/run/secrets/m1-admin-password', 'utf8').trim();
async function login(page, path = '/admin/eventos') {
  await page.goto(path);
  await page.locator('#admin-email').fill('admin@example.com');
  await page.locator('#admin-password').fill(password());
  await page.locator('#admin-login-submit').click();
  await expect(page.locator('#admin-logout')).toBeVisible();
}
const section = (page, name) => page.locator(`.admin-sidebar [data-section="${name}"]`);

test('M1 comparte sesión: usuarios, roles, dispositivos, certificados y actividad', async ({ page, request }) => {
  const errors = []; const logins = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('request', (req) => { if (req.url().endsWith('/auth/login')) logins.push(true); });
  // La CSP de /admin/eventos no debe bloquear nada del panel M1 embebido (sin otro inicio de sesión).
  const cspViolations = [];
  await page.exposeFunction('reportCspViolation', (v) => cspViolations.push(v));
  await page.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) =>
    window.reportCspViolation(`${e.violatedDirective} ${e.blockedURI || '(en línea)'}`)));
  await login(page); await expect(page.locator('#admin-list')).toBeVisible();
  await section(page, 'users').click(); await expect(page.locator('#users-body tr').first()).toBeVisible();
  await expect(page.locator('#admin-title')).toHaveText('Usuarios');
  await expect(page.locator('#admin-list')).toBeHidden();
  const email = `m1-panel-${randomUUID()}@example.com`;
  await page.locator('#tab-users summary').click();
  await page.locator('#user-create [name="nombre"]').fill('Prueba integración M1');
  await page.locator('#user-create [name="email"]').fill(email);
  await page.locator('#user-create [name="password"]').fill(`Seguro-${randomUUID()}`);
  await page.locator('#user-create button[type="submit"]').click();
  await expect(page.locator('#toast')).toContainText('Cuenta creada');
  await page.locator('#user-q').fill(email); await page.locator('#user-search').click();
  const row = page.locator('#users-body tr').filter({ hasText: email });
  await expect(row).toBeVisible(); await expect(row.locator('select')).toHaveValue('staff');
  await row.locator('select').selectOption('buyer'); await expect(page.locator('#toast')).toContainText('comprador');
  await row.getByRole('button', { name: 'Desactivar', exact: true }).click();
  await expect(page.locator('#confirm')).toBeVisible(); await page.locator('#confirm-ok').click();
  await expect(row).toContainText('Desactivada');
  await section(page, 'devices').click(); await expect(page.locator('#tab-devices')).toBeVisible();
  await page.locator('[data-tab="enroll"]').click(); await expect(page.locator('#tab-enroll')).toBeVisible();
  await expect(section(page, 'devices')).toHaveAttribute('aria-current', 'page');
  // Exercise enrollment without exposing or persisting a live pairing code.
  await page.route('**/m1/devices/enrollment-codes', (route) => route.fulfill({ json: { device_name: 'Escáner de prueba', enrollment_code: 'CODIGO-QA', expires_at: '2027-01-01T10:00:00Z' } }));
  await page.locator('#enroll-form input').fill('Escáner de prueba');
  await page.locator('#enroll-form button').click(); await expect(page.locator('#enroll-result')).toContainText('CODIGO-QA');
  await section(page, 'certs').click(); await expect(page.locator('#certs-body tr').first()).toBeVisible();
  await expect(page.locator('a[href="/m1/pki/ca-chain"]')).toHaveCount(1);
  await section(page, 'audit').click(); await expect(page.locator('#audit-body tr').first()).toBeVisible();
  await page.screenshot({ path: '/results/admin-m1-activity.png', fullPage: true });
  await section(page, 'events').click(); await expect(page.locator('#admin-list')).toBeVisible();
  expect(logins).toHaveLength(1);
  expect(await page.evaluate(() => localStorage.length + sessionStorage.length)).toBe(0);
  await page.locator('#admin-logout').click(); await expect(page.locator('#admin-login')).toBeVisible();
  await expect(page.locator('#m1-panel')).toBeHidden(); await expect(page.locator('#users-body')).toBeEmpty();
  await expect(page.locator('#enroll-result')).toBeEmpty();
  expect((await request.get('/m1/admin/users')).status()).toBe(401);
  expect((await request.get('/m1/dev/anything')).status()).toBe(404);
  expect(errors).toEqual([]);
  expect(cspViolations).toEqual([]);
});

test('M1 renueva la sesión compartida y conserva la navegación', async ({ page }) => {
  let rejected = false, refreshes = 0;
  page.on('request', (req) => { if (req.url().endsWith('/auth/refresh')) refreshes++; });
  await login(page); await expect(page.locator('#admin-list')).toBeVisible();
  await page.route('**/m1/admin/users*', (route) => {
    if (!rejected) { rejected = true; return route.fulfill({ status: 401, json: { detail: 'Token expirado' } }); }
    return route.continue();
  });
  await section(page, 'users').click(); await expect(page.locator('#users-body tr').first()).toBeVisible();
  await page.locator('#user-q').fill('admin@example.com'); await page.locator('#user-search').click();
  await expect(page.locator('#users-body')).toContainText('admin@example.com');
  expect(refreshes).toBe(1); await expect(page.locator('#admin-login')).toBeHidden();
  await section(page, 'events').click(); await expect(page.locator('#admin-list')).toBeVisible();
});

test('M1 cierra toda la sesión cuando ya no puede renovarse', async ({ page }) => {
  await login(page); await expect(page.locator('#admin-list')).toBeVisible();
  await page.route('**/m1/admin/users*', (route) => route.fulfill({ status: 401, json: { detail: 'Sesión terminada' } }));
  await page.route('**/auth/refresh', (route) => route.fulfill({ status: 401, json: {} }));
  await section(page, 'users').click(); await expect(page.locator('#admin-login')).toBeVisible();
  await expect(page.locator('#m1-panel')).toBeHidden(); await expect(page.locator('#admin-user')).toBeHidden();
  await section(page, 'events').click(); await expect(page.locator('#admin-list')).toBeHidden();
});

test('M1 se puede abrir desde móvil y protege cambios pendientes en eventos', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 }); await login(page);
  await expect(page.locator('#admin-list')).toBeVisible();
  await page.locator('#new-event').click(); await page.locator('#event-name').fill('Borrador pendiente');
  page.once('dialog', (dialog) => dialog.dismiss()); await section(page, 'users').click();
  await expect(page.locator('#event-editor')).toBeVisible(); await expect(section(page, 'events')).toHaveAttribute('aria-current', 'page');
  page.once('dialog', (dialog) => dialog.accept()); await section(page, 'users').click();
  await expect(page.locator('#users-body tr').first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  expect(await page.locator('#tab-users .table-wrap').evaluate((table) => table.scrollWidth > table.clientWidth)).toBe(true);
  expect((await page.locator('#users-body tr').first().boundingBox()).height).toBeLessThan(150);
  const eventsLink = await section(page, 'events').boundingBox(), usersLink = await section(page, 'users').boundingBox();
  expect(usersLink.x).toBeGreaterThanOrEqual(eventsLink.x + eventsLink.width);
  await page.screenshot({ path: '/results/admin-m1-mobile.png', fullPage: true });
  await page.setViewportSize({ width: 1440, height: 1000 });
  await page.screenshot({ path: '/results/admin-m1-users.png', fullPage: true });
});

test('el panel M1 recupera una carga fallida y admite enlaces directos', async ({ page }) => {
  let broken = true;
  await page.route('**/m1/ui/', (route) => broken ? route.fulfill({ status: 503, body: '' }) : route.continue());
  await login(page, '/admin/eventos#usuarios');
  await expect(page.locator('#admin-status')).toContainText('No se pudo abrir');
  broken = false; await section(page, 'users').click();
  await expect(page.locator('#users-body tr').first()).toBeVisible();
  await expect(page.locator('#admin-title')).toHaveText('Usuarios');
});

test('los permisos de M1 se aplican también desde el gateway', async ({ request }) => {
  const buyer = { email: `m1-buyer-${randomUUID()}@example.com`, nombre: 'Cliente QA', password: `Seguro-${randomUUID()}` };
  expect((await request.post('/auth/register', { data: buyer })).ok()).toBe(true);
  const { access_token } = await (await request.post('/auth/login', { data: buyer })).json();
  for (const path of ['/m1/admin/users', '/m1/admin/audit', '/m1/devices', '/m1/pki/certificates']) {
    expect((await request.get(path, { headers: { Authorization: `Bearer ${access_token}` } })).status()).toBe(403);
  }
});

test('el panel M1 independiente mantiene su inicio de sesión y funciones', async ({ page }) => {
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  await page.goto('/m1/ui/');
  await page.locator('#login-form [name="email"]').fill('admin@example.com');
  await page.locator('#login-form [name="password"]').fill(password());
  await page.locator('#login-form button').click();
  await expect(page.locator('#app-view')).toBeVisible();
  await expect(page.locator('#users-body tr').first()).toBeVisible();
  await page.locator('#user-q').fill('admin@example.com'); await page.locator('#user-search').click();
  await expect(page.locator('#users-body')).toContainText('admin@example.com');
  await page.locator('#logout').click(); await expect(page.locator('#login-view')).toBeVisible();
  expect(errors).toEqual([]);
});
