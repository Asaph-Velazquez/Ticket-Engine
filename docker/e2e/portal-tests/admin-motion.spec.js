import { test, expect } from '@playwright/test';

async function session(page) {
  await page.route('**/auth/login', (route) => route.fulfill({ json: { access_token: 'qa-admin', refresh_token: 'qa-refresh' } }));
  await page.route('**/auth/me', (route) => route.fulfill({ json: { id: 'qa-admin', email: 'admin@example.com', role: 'admin' } }));
  await page.route('**/m1/admin/users*', (route) => route.fulfill({ json: { items: [] } }));
  await page.route('**/m1/devices', (route) => route.fulfill({ json: [] }));
  await page.route('**/m1/pki/certificates*', (route) => route.fulfill({ json: [] }));
  await page.route('**/m1/admin/audit*', (route) => route.fulfill({ json: { items: [] } }));
  await page.goto('/admin/eventos');
  await page.locator('#admin-email').fill('admin@example.com');
  await page.locator('#admin-password').fill('Solo-prueba-local');
  await page.locator('#admin-login-submit').click();
  await expect(page.locator('#admin-list')).toBeVisible();
}

const events = Array.from({ length: 12 }, (_, index) => ({
  id: `qa-event-${index}`, nombre: `Concierto ${index + 1}`, estado: 'BORRADOR',
  fecha: '2027-08-10', hora_inicio: '19:00', hora_fin: '22:00', capacidad: 100, disponibles: 100,
}));

test('iconos, actualización y transiciones funcionan con la CSP y se detienen al reducir movimiento', async ({ page }) => {
  const violations = [], errors = [];
  await page.exposeFunction('reportMotionCsp', (value) => violations.push(value));
  await page.addInitScript(() => document.addEventListener('securitypolicyviolation', (event) => window.reportMotionCsp(event.violatedDirective)));
  page.on('pageerror', (error) => errors.push(error.message));
  let hold = false, release;
  const gate = new Promise((resolve) => { release = resolve; });
  await page.route('**/api/eventos?todos=1', async (route) => {
    if (hold) await gate;
    await route.fulfill({ json: events });
  });
  await session(page);
  await page.getByRole('link', { name: 'Escáneres', exact: true }).hover();
  expect(await page.locator('.icon-scan .icon-detail').evaluate((icon) => getComputedStyle(icon).animationName)).toBe('admin-scan');
  // Trigger a real filter update and observe the rendered rows during their entrance.
  await page.locator('#admin-search').fill('Concierto 1');
  await expect(page.locator('.admin-event')).toHaveCount(4);
  await expect.poll(() => page.locator('#admin-events').evaluate((list) => list.getAnimations({ subtree: true }).length), { intervals: [10, 20] }).toBeGreaterThan(0);
  hold = true;
  await page.locator('#refresh-events').click();
  await expect(page.locator('#refresh-events')).toBeDisabled();
  expect(await page.locator('.icon-refresh').evaluate((icon) => getComputedStyle(icon).animationName)).toBe('admin-refresh');
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
  release();
  await expect(page.locator('#refresh-events')).toBeEnabled();
  expect(await page.locator('.icon-refresh').evaluate((icon) => getComputedStyle(icon).animationName)).toBe('none');
  await page.locator('#new-event').click();
  await expect(page.locator('#event-name')).toBeFocused();
  await expect(page.locator('#event-editor')).toBeVisible();
  expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
  await page.screenshot({ path: '/results/admin-motion-editor.png', fullPage: true });
  expect(errors).toEqual([]); expect(violations).toEqual([]);
});

test('todas las secciones permanecen utilizables en móvil con movimiento reducido y navegación rápida', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 390, height: 844 });
  await page.route('**/api/eventos?todos=1', (route) => route.fulfill({ json: events.slice(0, 3) }));
  await session(page);
  for (const [section, tab] of [['users', 'users'], ['devices', 'devices'], ['certs', 'certs'], ['audit', 'audit']]) {
    const link = page.locator(`.admin-sidebar [data-section="${section}"]`);
    await link.click();
    await expect(link).toHaveAttribute('aria-current', 'page');
    await expect(page.locator(`#tab-${tab}`)).toBeVisible();
    expect(await page.evaluate(() => document.getAnimations().length)).toBe(0);
  }
  await page.evaluate(() => {
    for (const section of ['users', 'devices', 'events']) document.querySelector(`.admin-sidebar [data-section="${section}"]`).click();
  });
  await expect(page.locator('#admin-list')).toBeVisible();
  await expect(page.locator('#m1-panel')).toBeHidden();
  await expect(page.locator('#admin-title')).toHaveText('Eventos');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: '/results/admin-motion-mobile.png', fullPage: true });
});
