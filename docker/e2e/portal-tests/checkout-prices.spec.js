import { test, expect } from '@playwright/test';
import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';

let event, adminToken, buyer, other;
const money = (page, value) => expect(page.locator('#selection-total')).toHaveText(value);
const seat = (page, label) => page.locator(`.seat[data-label="${label}"]`);
test.beforeAll(async ({ request }) => {
  const adminResponse = await request.post('/auth/login', { data: { email: 'admin@example.com', password: readFileSync('/run/secrets/m1-admin-password', 'utf8').trim() } });
  expect(adminResponse.status(), adminResponse.ok() ? '' : await adminResponse.text()).toBe(200);
  const admin = await adminResponse.json();
  adminToken = admin.access_token; expect(adminToken).toBeTruthy();
  const created = await request.post('/api/eventos', { headers: { Authorization: `Bearer ${adminToken}` }, data: {
    nombre: `Precios de selección ${randomUUID().slice(0, 8)}`, fecha: '2027-09-25', hora_inicio: '19:00', hora_fin: '22:00',
    zonas: [
      { nombre: 'Platea', precio_centavos: 35000, color: '#dbff73', filas: ['A'], asientos_por_fila: 3 },
      { nombre: 'Balcón', precio_centavos: 15050, color: '#96ba80', filas: ['B'], asientos_por_fila: 3 },
      { nombre: 'Promoción', precio_centavos: 1, color: '#aec7ef', filas: ['C'], asientos_por_fila: 1 },
    ],
  } });
  expect(created.status(), await created.text()).toBe(201); event = (await created.json()).evento;
  expect((await request.post(`/api/eventos/${event.id}/publicar`, { headers: { Authorization: `Bearer ${adminToken}` } })).ok()).toBe(true);
  for (const name of ['buyer', 'other']) {
    const account = { nombre: 'Cliente precios QA', email: `total-${name}-${randomUUID().slice(0, 8)}@example.com`, password: `Total-${randomUUID()}-Seguro` };
    expect((await request.post('/auth/register', { data: account })).ok()).toBe(true);
    account.token = (await (await request.post('/auth/login', { data: account })).json()).access_token;
    if (name === 'buyer') buyer = account; else other = account;
  }
});
test.afterAll(async ({ request }) => { if (event) await request.post(`/api/eventos/${event.id}/cancelar`, { headers: { Authorization: `Bearer ${adminToken}` } }); });

test('suma precios de distintas zonas al elegir, resta al quitar y muestra el costo junto al botón en móvil', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.goto(`/checkout?event=${event.id}`);
  await money(page, '$0.00');
  await seat(page, 'A-1').click(); await money(page, '$350.00');
  await expect(seat(page, 'A-1')).toHaveAttribute('aria-label', /350\.00.*MXN/);
  await seat(page, 'B-1').click(); await money(page, '$500.50');
  await expect(page.locator('#total-amount')).toHaveText('$500.50');
  await expect(page.locator('#seat-breakdown li')).toHaveCount(2);
  await expect(page.locator('#seat-breakdown')).toContainText('Platea'); await expect(page.locator('#seat-breakdown')).toContainText('Balcón');
  await seat(page, 'A-1').click(); await money(page, '$150.50');
  await seat(page, 'B-1').click(); await money(page, '$0.00'); await expect(page.locator('#seat-breakdown')).toBeHidden();
  await seat(page, 'C-1').click(); await money(page, '$0.01'); await expect(page.locator('#btn-reserve')).toBeEnabled();
  await seat(page, 'C-1').click(); await expect(page.locator('#btn-reserve')).toBeDisabled();
  await page.setViewportSize({ width: 390, height: 844 });
  await seat(page, 'A-1').click(); await seat(page, 'B-1').click();
  await money(page, '$500.50'); await expect(page.locator('.selection-price')).toBeInViewport();
  await expect(page.locator('#btn-reserve')).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
  await page.screenshot({ path: '/results/checkout-selection-total-mobile.png', fullPage: true });
});

test('la preselección y la reserva conservan el total confirmado por el servidor, y cancelar vuelve a cero', async ({ page, request }) => {
  const detail = await (await request.get(`/api/eventos/${event.id}`)).json();
  const ids = detail.asientos.filter((seat) => seat.numero === 1 && ['A', 'B'].includes(seat.fila)).map((seat) => seat.id);
  await page.goto(`/checkout?event=${event.id}&seats=${ids.join(',')}`);
  await money(page, '$500.50'); await expect(page.locator('#selection-count')).toHaveText('2 asientos seleccionados');
  // Alterar la vista previa no cambia el importe que M2 confirma al apartar.
  await page.locator('.seat[data-label="A-1"]').evaluate((seat) => { seat.dataset.amountMinor = '1'; });
  await page.locator('#btn-reserve').click();
  await page.locator('#login-email').fill(buyer.email); await page.locator('#login-password').fill(buyer.password);
  const confirmed = page.waitForResponse((response) => response.url().endsWith('/api/pagos/sesion'));
  await page.locator('#login-form button[type=submit]').click();
  expect((await (await confirmed).json()).reservationSummary.amountMinor).toBe(50050);
  await expect(page.locator('[data-step=pago]')).toBeVisible();
  await expect(page.locator('#total-amount')).toHaveText('$500.50');
  await page.locator('#btn-cancel-order').click(); await money(page, '$0.00');
  await expect(page.locator('#total-amount')).toHaveText('$0.00'); await expect(page.locator('#seat-breakdown')).toBeHidden();
});

test('una actualización firmada del mapa resta el asiento que otro cliente apartó', async ({ page, request }) => {
  await page.goto(`/checkout?event=${event.id}`); await expect(page.locator('#live-indicator')).toHaveText('En vivo');
  await seat(page, 'A-2').click(); await seat(page, 'B-2').click(); await money(page, '$500.50');
  const id = await seat(page, 'B-2').getAttribute('data-seat-id');
  const reserved = await request.post('/api/pagos/asientos/reservar', { headers: { Authorization: `Bearer ${other.token}` }, data: { seatIds: [id], eventId: event.id } });
  expect(reserved.ok()).toBe(true); const lock = (await reserved.json()).reservation;
  try {
    await money(page, '$350.00'); await expect(page.locator('#total-amount')).toHaveText('$350.00');
    await expect(page.locator('#seat-breakdown li')).toHaveCount(1); await expect(seat(page, 'B-2')).toHaveAttribute('aria-pressed', 'false');
    await expect(page.locator('#selection-count')).toHaveText('1 asiento seleccionado');
  } finally { await request.post('/api/pagos/asientos/expirar', { headers: { Authorization: `Bearer ${other.token}` }, data: { reservationId: lock.reservationId } }); }
});
