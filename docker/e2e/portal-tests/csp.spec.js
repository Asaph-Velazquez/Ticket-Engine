import { test, expect } from '@playwright/test';

// La CSP del gateway no debe bloquear nada propio del portal: cualquier violación es un error.
// El panel M1 embebido (requiere sesión) se comprueba en m1-integration.spec.js, sin otro login,
// porque M1 limita a 10 inicios de sesión por cuenta y minuto.
async function watchViolations(page) {
  const violations = [];
  await page.exposeFunction('reportCspViolation', (v) => violations.push(v));
  await page.addInitScript(() => {
    document.addEventListener('securitypolicyviolation', (e) =>
      window.reportCspViolation(`${e.violatedDirective} ${e.blockedURI || '(en línea)'} en ${e.sourceFile || location.pathname}`));
  });
  return violations;
}

test('la portada envía CSP y funciona sin violaciones', async ({ page }) => {
  const violations = await watchViolations(page);
  const response = await page.goto('/');
  const csp = response.headers()['content-security-policy'] || '';
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("frame-ancestors 'none'");
  await expect(page.locator('.event-card').first()).toBeVisible();
  await page.waitForTimeout(1500); // animaciones de GSAP y escena WebGL
  expect(violations).toEqual([]);
});

test('la administración envía una CSP sin imágenes externas', async ({ page }) => {
  const violations = await watchViolations(page);
  const response = await page.goto('/admin/eventos');
  const csp = response.headers()['content-security-policy'] || '';
  expect(csp).toContain("img-src 'self' data:;");
  expect(csp).not.toContain('https:');
  expect(csp).toContain("connect-src 'self'");
  await expect(page.locator('#admin-login')).toBeVisible();
  expect(violations).toEqual([]);
});
