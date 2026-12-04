import { expect } from '@playwright/test';
import { randomUUID, webcrypto } from 'node:crypto';

// Cámara sintética que entrega imágenes reales a video/canvas/jsQR: no se simula el decodificador.
export async function camera(page, { error = null, pending = false, devices = [
  { kind: 'videoinput', deviceId: 'camera-back', label: 'Cámara trasera' },
  { kind: 'videoinput', deviceId: 'camera-front', label: 'Cámara frontal' },
] } = {}) {
  await page.addInitScript(({ error, pending, devices }) => {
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
    let available = devices;
    window.setCameraDevices = (next) => { available = next; navigator.mediaDevices.dispatchEvent(new Event('devicechange')); };
    Object.defineProperty(navigator.mediaDevices, 'enumerateDevices', { value: async () => available });
  }, { error, pending, devices });
}

// Compra un asiento con la pasarela simulada, sin secretos en el informe ni en capturas.
export async function purchase(request, eventId) {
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
