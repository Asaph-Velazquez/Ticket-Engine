/*
OBJETIVO:
Centralizar la configuración de los servicios externos.

En el sistema integrado el gateway sirve /wallet/env.js, que define window.WALLET_ENV:
  { authBaseUrl, authSimulado, m4BaseUrl, seedDemo }
y la wallet habla con M1 (/auth/*) y M4 (/m4/*) en el mismo origen (sin CORS).
Sin env.js (desarrollo aislado) se mantienen los valores de prueba del equipo:
  - AUTH_SIMULADO = true -> auth-simulado.js responde como M1 (demo@wallet.local / demo1234)
  - boletos del emisor de prueba (emisor-prueba.js)
*/

const env = globalThis.WALLET_ENV ?? {};

export const AUTH_BASE_URL = env.authBaseUrl ?? '';
export const AUTH_SIMULADO = env.authSimulado ?? true;

// Raíz del Ticket Engine (Módulo 4). Vacía = sin integración (no se descargan boletos).
export const M4_BASE_URL = env.m4BaseUrl ?? '';

// Guardar los boletos del emisor de prueba cuando la wallet está vacía.
export const SEED_DEMO = env.seedDemo ?? !M4_BASE_URL;
