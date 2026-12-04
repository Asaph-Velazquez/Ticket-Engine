import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';

test('todos los paneles sirven el símbolo de la landing sin violaciones de CSP', async ({ page, request }) => {
  const expected = await (await request.get('/portal/icons/favicon.svg')).text();
  expect(expected).toContain('<title>Auditorio</title>');
  expect(expected).not.toContain('<text'); // SVG autosuficiente, sin depender de fuentes del dispositivo.
  const event = (await (await request.get('/api/eventos')).json())[0]; expect(event).toBeTruthy();
  const violations = [];
  await page.exposeFunction('reportIconCsp', (directive) => violations.push(directive));
  await page.addInitScript(() => document.addEventListener('securitypolicyviolation', (e) => window.reportIconCsp(e.violatedDirective)));
  for (const url of ['/', '/admin/eventos', '/m1/ui/', 'http://m1-auth:8000/ui/', `/checkout?event=${event.id}`, '/wallet/', 'http://web:8080/', 'http://m6-validator:4000/']) {
    await page.goto(url);
    const svg = await page.locator('link[rel="icon"][type="image/svg+xml"]').evaluate((link) => link.href);
    const result = await request.get(svg); expect(result.ok(), svg).toBe(true);
    expect(result.headers()['content-type']).toContain('image/svg+xml'); expect(await result.text()).toBe(expected);
    for (const selector of ['link[rel="icon"][sizes="32x32"]', 'link[rel="apple-touch-icon"]']) {
      const href = await page.locator(selector).evaluate((link) => link.href);
      const dimensions = await page.evaluate(async (href) => { const icon = new Image(); icon.src = href; await icon.decode(); return [icon.naturalWidth, icon.naturalHeight]; }, href);
      expect(dimensions).toEqual(selector.includes('32x32') ? [32, 32] : [180, 180]);
    }
  }
  expect(violations).toEqual([]);
});

test('la Wallet instala iconos PNG con alternativa maskable y los conserva sin conexión', async ({ browser, baseURL }) => {
  const context = await browser.newContext({ baseURL, serviceWorkers: 'allow' });
  try {
    const page = await context.newPage(); await page.goto('/wallet/');
    await page.evaluate(async () => { await navigator.serviceWorker.ready; if (!navigator.serviceWorker.controller) await new Promise((resolve) => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true })); });
    const icons = await page.evaluate(async () => (await (await fetch('manifest.json')).json()).icons);
    expect(icons.some((icon) => icon.sizes === '192x192' && icon.type === 'image/png')).toBe(true);
    expect(icons.some((icon) => icon.sizes === '512x512' && icon.purpose === 'maskable')).toBe(true);
    await context.setOffline(true);
    for (const icon of icons) expect(await page.evaluate(async (src) => (await fetch(src)).ok, icon.src)).toBe(true);
    expect(await page.evaluate(async () => (await caches.keys()).includes('wallet-qr-v25'))).toBe(true);
  } finally { await context.close(); }
});

test('Expo exporta el mismo favicon y sus capas nativas conservan margen y transparencia', async ({ page, request }) => {
  const config = JSON.parse(readFileSync('/workspace/modulos/m6/mobile-validator/app.json', 'utf8')).expo;
  expect(config.android.adaptiveIcon.backgroundColor).toBe('#dbff73');
  for (const [asset, size, transparent] of [
    [config.icon, 1024, false], [config.web.favicon, 48, false],
    [config.android.adaptiveIcon.foregroundImage, 1024, true],
    [config.android.adaptiveIcon.monochromeImage, 1024, true],
    [config.android.adaptiveIcon.backgroundImage, 1024, false],
  ]) {
    const data = `data:image/png;base64,${readFileSync(`/workspace/modulos/m6/mobile-validator/${asset}`).toString('base64')}`;
    const result = await page.evaluate(async (data) => {
      const image = new Image(); image.src = data; await image.decode();
      const canvas = document.createElement('canvas'); canvas.width = image.width; canvas.height = image.height;
      const ctx = canvas.getContext('2d'); ctx.drawImage(image, 0, 0); const pixels = ctx.getImageData(0, 0, image.width, image.height).data;
      let left = image.width, right = 0, top = image.height, bottom = 0;
      for (let y = 0; y < image.height; y++) for (let x = 0; x < image.width; x++) if (pixels[(y * image.width + x) * 4 + 3]) { left = Math.min(left, x); right = Math.max(right, x); top = Math.min(top, y); bottom = Math.max(bottom, y); }
      return { size: [image.width, image.height], alpha: pixels[3], bounds: [left, top, right, bottom] };
    }, data);
    expect(result.size).toEqual([size, size]); expect(result.alpha).toBe(transparent ? 0 : 255);
    if (transparent) { expect(result.bounds[0]).toBeGreaterThan(200); expect(result.bounds[1]).toBeGreaterThan(200); expect(result.bounds[2]).toBeLessThan(824); expect(result.bounds[3]).toBeLessThan(824); }
  }
  const expo = await request.get('http://localhost:4100/'); expect(expo.ok()).toBe(true);
  const favicon = await request.get('http://localhost:4100/favicon.ico'); expect(favicon.ok()).toBe(true);
  expect((await favicon.body()).length).toBeGreaterThan(100);
});
