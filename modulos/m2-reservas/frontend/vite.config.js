import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * En desarrollo Vite actúa como el gateway (CONTRATOS §0): cada prefijo va al puerto local de su
 * servicio. En producción el build (dist/) lo sirve nginx en el MISMO origen, por eso la app solo
 * usa URLs relativas. Los destinos se pueden cambiar con las mismas variables que usan los
 * servicios (IDENTITY_URL, CATALOG_URL, …), p. ej. para apuntar a otra máquina.
 */
const svc = (name, port) => process.env[`${name}_URL`] || `http://127.0.0.1:${port}`;
const M1 = svc('IDENTITY', 8001);
const M2 = svc('CATALOG', 8002);
const M3 = svc('PAYMENTS', 8003);
const M4 = svc('ISSUANCE', 8004);
const M5 = svc('WALLET', 8005);
const M6 = svc('ACCESS', 8006);

const routes = {
  // M1 — Identidad y PKI
  '/api/auth': M1,
  '/api/users': M1,
  '/api/devices': M1,
  '/api/security-log': M1,
  '/.well-known': M1,
  '/pki': M1,
  // M2 — Cartelera y asientos (+ WebSocket del mapa)
  '/api/eventos': M2,
  '/api/asientos': M2,
  // M3 — Pagos
  '/api/pagos': M3,
  // M4 — Emisión
  '/api/emision': M4,
  '/api/boletos': M4,
  // M5 — Wallet
  '/api/wallet': M5,
  // M6 — Acceso, auditoría y aforo
  '/api/acceso': M6,
  '/api/auditoria': M6,
  '/api/aforo': M6,
};

const proxy = Object.fromEntries(Object.entries(routes).map(([prefix, target]) => [prefix, { target, changeOrigin: false }]));
proxy['/ws/eventos'] = { target: M2.replace(/^http/, 'ws'), ws: true, changeOrigin: false };

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, strictPort: true, proxy },
  preview: { port: 4173, proxy },
  build: {
    target: 'es2022',
    sourcemap: false,
    chunkSizeWarningLimit: 700,
  },
});
