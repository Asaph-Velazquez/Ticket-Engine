import { test, expect } from '@playwright/test';

async function contrast(locator) {
  return locator.evaluate((element) => {
    const rgb = (value) => (value.match(/[\d.]+/g) || []).map(Number);
    const luminance = (value) => value.slice(0, 3).map((channel) => {
      const x = channel / 255; return x <= .04045 ? x / 12.92 : ((x + .055) / 1.055) ** 2.4;
    }).reduce((total, channel, index) => total + channel * [.2126, .7152, .0722][index], 0);
    let parent = element, background = [255, 255, 255];
    while (parent) {
      const candidate = rgb(getComputedStyle(parent).backgroundColor);
      if (candidate.length === 3 || candidate[3] === 1) { background = candidate; break; }
      parent = parent.parentElement;
    }
    const foreground = rgb(getComputedStyle(element).color), a = luminance(foreground), b = luminance(background);
    return (Math.max(a, b) + .05) / (Math.min(a, b) + .05);
  });
}

test('cartelera, Wallet, M1 y M4 siguen el tema del navegador al vuelo con texto legible', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' });
  const errors = []; page.on('pageerror', (error) => errors.push(error.message));
  const csp = [];
  await page.exposeFunction('reportThemeCsp', (value) => csp.push(value));
  await page.addInitScript(() => document.addEventListener('securitypolicyviolation', (event) => window.reportThemeCsp(event.violatedDirective)));
  for (const [path, text, light, dark, name] of [
    ['/', '.hero-copy', 'rgb(247, 248, 242)', 'rgb(16, 17, 16)', 'landing'],
    ['/wallet/', '.subtitle', 'rgb(247, 248, 242)', 'rgb(16, 17, 16)', 'wallet'],
    ['/m1/ui/', '#login-view label', 'rgb(238, 242, 247)', 'rgb(16, 19, 16)', 'm1'],
    ['http://web:8080/', '.eyebrow', 'rgb(244, 247, 245)', 'rgb(16, 19, 16)', 'm4'],
  ]) {
    await page.emulateMedia({ colorScheme: 'light' }); await page.goto(path);
    await expect(page.locator(text).first()).toBeVisible();
    await expect(page.locator('body')).toHaveCSS('background-color', light);
    expect(await contrast(page.locator(text).first()), `${name} claro`).toBeGreaterThanOrEqual(4.5);
    if (name === 'm4') expect(await contrast(page.locator('.button.primary').first())).toBeGreaterThanOrEqual(4.5);
    await page.screenshot({ path: `/results/theme-${name}-light.png`, fullPage: true });
    await page.emulateMedia({ colorScheme: 'dark' });
    await expect(page.locator('body')).toHaveCSS('background-color', dark);
    expect(await contrast(page.locator(text).first()), `${name} oscuro`).toBeGreaterThanOrEqual(4.5);
    if (name === 'm4') expect(await contrast(page.locator('.button.primary').first())).toBeGreaterThanOrEqual(4.5);
    if (name === 'm4') await page.screenshot({ path: '/results/theme-m4-dark.png', fullPage: true });
  }
  expect(errors).toEqual([]); expect(csp).toEqual([]);
});

test('boletera cambia de tema conservando selección, suma y precio accesible en móvil', async ({ page, request }) => {
  const events = await (await request.get('/api/eventos')).json(); const event = events.find((event) => event.disponibles > 1);
  expect(event).toBeTruthy();
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' });
  await page.setViewportSize({ width: 390, height: 844 }); await page.goto(`/checkout?event=${event.id}`);
  await expect(page.locator('#live-indicator')).toHaveText('En vivo');
  const selected = page.locator('.seat[data-status=FREE]').first(); await selected.click();
  const total = await page.locator('#selection-total').textContent();
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(247, 248, 242)');
  expect(await contrast(page.locator('#selection-total'))).toBeGreaterThanOrEqual(4.5);
  await page.screenshot({ path: '/results/theme-checkout-light-mobile.png', fullPage: true });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(16, 17, 16)');
  await expect(selected).toHaveAttribute('aria-pressed', 'true'); await expect(page.locator('#selection-total')).toHaveText(total);
  await expect(page.locator('#btn-reserve')).toBeEnabled();
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(selected).toHaveAttribute('aria-pressed', 'true');
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('administración y tablas de M1 conservan la sesión y los formularios al cambiar el tema', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce', colorScheme: 'light' });
  await page.route('**/auth/login', (route) => route.fulfill({ json: { access_token: 'tema-qa', refresh_token: 'tema-refresh' } }));
  await page.route('**/auth/me', (route) => route.fulfill({ json: { email: 'admin@example.com', role: 'admin' } }));
  await page.route('**/api/eventos?todos=1', (route) => route.fulfill({ json: [] }));
  await page.route('**/m1/admin/users*', (route) => route.fulfill({ json: { items: [] } }));
  await page.goto('/admin/eventos'); await page.locator('#admin-email').fill('admin@example.com');
  await page.locator('#admin-password').fill('Tema-qa-sin-credenciales'); await page.locator('#admin-login-submit').click();
  await page.locator('#new-event').click(); await page.locator('#event-name').fill('Borrador conservado');
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('#event-name')).toHaveValue('Borrador conservado');
  await expect(page.locator('body')).toHaveCSS('background-color', 'rgb(16, 19, 16)');
  await page.emulateMedia({ colorScheme: 'light' });
  await expect(page.locator('#event-name')).toHaveValue('Borrador conservado');
  page.once('dialog', (dialog) => dialog.accept()); await page.locator('[data-section=users]').click();
  await expect(page.locator('#users-body tr')).toBeVisible();
  await expect(page.locator('#m1-panel .card').first()).toHaveCSS('background-color', 'rgb(255, 255, 255)');
  expect(await contrast(page.locator('#m1-panel th').first())).toBeGreaterThanOrEqual(4.5);
  await page.screenshot({ path: '/results/theme-admin-users-light.png', fullPage: true });
  await page.emulateMedia({ colorScheme: 'dark' });
  await expect(page.locator('#m1-panel .card').first()).toHaveCSS('background-color', 'rgb(25, 29, 23)');
  await expect(page.locator('#admin-login')).toBeHidden();
});
