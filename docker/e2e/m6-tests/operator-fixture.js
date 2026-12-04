import { test as base, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

export const test = base.extend({
  operatorToken: [async ({ playwright }, use) => {
    const request = await playwright.request.newContext({ baseURL: 'http://127.0.0.1:4000' });
    const admin = await (await request.post('http://m1-auth:8000/auth/login', { data: { email: 'admin@example.com', password: readFileSync('/run/secrets/m1-admin-password', 'utf8').trim() } })).json();
    expect(admin.access_token).toBeTruthy();
    const email = `panel-fixture-${randomUUID().slice(0, 8)}@example.com`, password = `Acceso-${randomUUID()}-Seguro`;
    expect((await request.post('http://m1-auth:8000/admin/users', { headers: { Authorization: `Bearer ${admin.access_token}` }, data: { email, password, nombre: 'Verificación panel M6', role: 'staff' } })).ok()).toBe(true);
    const login = await (await request.post('/api/auth/login', { data: { username: email, password, scannerId: 'QA-API-PANEL', gateId: 'QA-PANEL' } })).json();
    expect(login.security?.jwtToken).toBeTruthy();
    await use(login.security.jwtToken);
    await request.post('/api/auth/logout', { headers: { Authorization: `Bearer ${login.security.jwtToken}` } });
    await request.dispose();
  }, { scope: 'worker' }],
  request: async ({ playwright, operatorToken }, use) => {
    const request = await playwright.request.newContext({ baseURL: 'http://127.0.0.1:4000', extraHTTPHeaders: { Authorization: `Bearer ${operatorToken}` } });
    await use(request); await request.dispose();
  },
  page: async ({ page, operatorToken }, use) => {
    // Los escenarios de cámara con sesión sintética siguen usando datos reales autorizados.
    await page.route('**/api/**', async (route) => {
      if (['Bearer operador-de-prueba', 'Bearer sesion-qa'].includes(route.request().headers().authorization) &&
          !route.request().url().includes('/api/access/validate')) {
        await route.fulfill({ response: await route.fetch({ headers: { ...route.request().headers(), authorization: `Bearer ${operatorToken}` } }) });
      } else await route.fallback();
    });
    await use(page);
  },
});
export { expect };
