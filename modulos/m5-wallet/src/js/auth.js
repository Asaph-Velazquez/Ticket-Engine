/*
OBJETIVO:
Cliente de autenticación contra el Módulo 1.

CONTRATO (Módulo 1):
- POST /auth/login    { email, password }      -> { access_token, refresh_token, token_type, expires_in }
- POST /auth/refresh  { refresh_token }        -> igual que login (rota el refresh_token)
- POST /auth/logout   Bearer + { refresh_token } -> 204
- GET  /auth/me       Bearer                   -> datos del usuario
- Errores en application/problem+json: 401, 422, 429 (+ Retry-After).

MANEJO DE TOKENS:
- access_token (JWT, 15 min): sólo en memoria. No se guarda en ningún almacenamiento,
  así que desaparece al recargar y se pide uno nuevo con el refresh_token.
- refresh_token (7 días): en sessionStorage, por pestaña. Se borra al cerrar la pestaña.
  Cada renovación lo reemplaza, porque el anterior deja de servir.
- La renovación se programa 60 s antes de que expire el access_token y, si una
  petición recibe 401, se renueva una vez y se reintenta.
- Sólo se hace una renovación a la vez: con tokens rotativos, dos renovaciones
  simultáneas con el mismo refresh_token invalidarían la sesión.
- El frontend no valida la firma del JWT; eso lo hace cada módulo que lo recibe.
*/

import { AUTH_BASE_URL, AUTH_SIMULADO } from './config.js';

// Con AUTH_SIMULADO las peticiones a M1 las responde auth-simulado.js
// (en ese modo AUTH_BASE_URL puede quedar vacía)
const simulador = AUTH_SIMULADO ? await import('./auth-simulado.js') : null;
const hacerFetch = simulador
  ? simulador.fetchSimulado
  : (...args) => fetch(...args);

if (AUTH_SIMULADO) {
  console.warn('[auth] MODO SIMULADO: no se está usando el servidor real del Módulo 1.');
}

export const MODO_SIMULADO = AUTH_SIMULADO;

const REFRESH_KEY = 'wallet.refresh_token';
const MARGEN_RENOVACION_S = 60;
const RETRY_AFTER_POR_DEFECTO_S = 30;

let accessToken = null;
let timerRenovacion = null;
let renovacionEnCurso = null;
const suscriptores = new Set();

export class AuthError extends Error {
  /**
   * @param {number} status  Código HTTP (0 = sin conexión / sin configurar).
   * @param {object|null} problem  Cuerpo problem+json, si lo hubo.
   * @param {number|null} retryAfter  Segundos a esperar (sólo 429).
   */
  constructor(status, problem = null, retryAfter = null, message = null) {
    super(message || problem?.detail || problem?.title || `Error de autenticación (${status})`);
    this.name = 'AuthError';
    this.status = status;
    this.problem = problem;
    this.retryAfter = retryAfter;
    // Slug del catálogo de M1: 'invalid-credentials', 'refresh-reuse', 'rate-limited'…
    this.tipo = typeof problem?.type === 'string' ? problem.type.split('/').pop() : null;
    // Para reportar errores a M1: con este id rastrean la petición en su bitácora
    this.correlationId = problem?.correlation_id ?? null;
  }
}

function nuevoCorrelationId() {
  return crypto.randomUUID();
}

/* ---------- utilidades internas ---------- */

function baseUrl() {
  if (simulador) return simulador.BASE_SIMULADA;
  if (!AUTH_BASE_URL) {
    throw new AuthError(0, null, null, 'Falta configurar AUTH_BASE_URL en src/js/config.js');
  }
  const url = new URL(AUTH_BASE_URL);
  const esLocal = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  if (url.protocol !== 'https:' && !esLocal) {
    throw new AuthError(0, null, null, 'AUTH_BASE_URL debe usar HTTPS');
  }
  return AUTH_BASE_URL.replace(/\/+$/, '');
}

function parseRetryAfter(valor) {
  if (!valor) return null;
  const segundos = Number(valor);
  if (Number.isFinite(segundos)) return Math.max(0, Math.ceil(segundos));
  const fecha = Date.parse(valor); // Retry-After también puede venir como fecha HTTP
  return Number.isNaN(fecha) ? null : Math.max(0, Math.ceil((fecha - Date.now()) / 1000));
}

async function peticion(path, { method = 'POST', body, token } = {}) {
  const headers = {
    Accept: 'application/json, application/problem+json',
    'X-Correlation-ID': nuevoCorrelationId(), // el contrato pide mandarla en cada llamada
  };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;

  let res;
  try {
    res = await hacerFetch(baseUrl() + path, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
      credentials: 'omit', // los tokens viajan en el cuerpo/cabecera, no en cookies
      cache: 'no-store',
    });
  } catch (err) {
    if (err instanceof AuthError) throw err;
    throw new AuthError(0, null, null, 'No hay conexión con el servidor de autenticación');
  }

  if (res.ok) {
    return res.status === 204 ? null : res.json();
  }

  let problem = null;
  try { problem = await res.json(); } catch { /* cuerpo vacío o no JSON */ }

  let retryAfter = null;
  if (res.status === 429) {
    // Si el servidor no expone Retry-After por CORS, la cabecera llega como null
    retryAfter = parseRetryAfter(res.headers.get('Retry-After')) ?? RETRY_AFTER_POR_DEFECTO_S;
  }
  throw new AuthError(res.status, problem, retryAfter);
}

function notificar() {
  const activa = accessToken !== null;
  suscriptores.forEach((fn) => {
    try { fn(activa); } catch (e) { console.error(e); }
  });
}

function guardarSesion(datos) {
  if (!datos || typeof datos.access_token !== 'string' || typeof datos.refresh_token !== 'string') {
    throw new AuthError(0, null, null, 'Respuesta de autenticación inválida');
  }
  if (datos.token_type && datos.token_type.toLowerCase() !== 'bearer') {
    throw new AuthError(0, null, null, `Tipo de token no soportado: ${datos.token_type}`);
  }

  accessToken = datos.access_token;
  sessionStorage.setItem(REFRESH_KEY, datos.refresh_token);

  clearTimeout(timerRenovacion);
  const expiraEn = Number(datos.expires_in) || 900;
  const espera = Math.max(expiraEn - MARGEN_RENOVACION_S, 10) * 1000;
  timerRenovacion = setTimeout(() => {
    renovar().catch(() => { /* renovar() ya cierra la sesión si el token no sirve */ });
  }, espera);

  notificar();
}

function limpiarSesionLocal() {
  const habiaSesion = accessToken !== null || sessionStorage.getItem(REFRESH_KEY) !== null;
  accessToken = null;
  clearTimeout(timerRenovacion);
  timerRenovacion = null;
  sessionStorage.removeItem(REFRESH_KEY);
  if (habiaSesion) notificar();
}

/* ---------- API pública ---------- */

/** Inicia sesión. Lanza AuthError (401, 422, 429 o 0 si no hay red). */
export async function login(email, password) {
  const datos = await peticion('/auth/login', { body: { email, password } });
  guardarSesion(datos);
}

/** Pide un access_token nuevo con el refresh_token guardado. */
export function renovar() {
  if (renovacionEnCurso) return renovacionEnCurso;

  renovacionEnCurso = (async () => {
    const refreshToken = sessionStorage.getItem(REFRESH_KEY);
    if (!refreshToken) {
      limpiarSesionLocal();
      throw new AuthError(401, null, null, 'No hay sesión activa');
    }
    try {
      const datos = await peticion('/auth/refresh', { body: { refresh_token: refreshToken } });
      guardarSesion(datos);
      return accessToken;
    } catch (err) {
      // Sin red se conserva el refresh_token para reintentar después;
      // cualquier rechazo del servidor (401/422/…) significa que ya no sirve.
      // Con 401 'refresh-reuse' M1 además revocó toda la sesión (posible robo).
      if (err.status !== 0 && err.status !== 429) limpiarSesionLocal();
      throw err;
    }
  })().finally(() => { renovacionEnCurso = null; });

  return renovacionEnCurso;
}

/** Al abrir la app: recupera la sesión si hay refresh_token. Devuelve true/false. */
export async function restaurarSesion() {
  if (!sessionStorage.getItem(REFRESH_KEY)) return false;
  await renovar();
  return true;
}

export function haySesion() {
  return accessToken !== null;
}

/**
 * fetch con Authorization: Bearer para llamar a los demás módulos.
 * Si el token expiró (401) lo renueva una vez y reintenta.
 */
export async function fetchAutenticado(url, opciones = {}) {
  const enviar = (token) => {
    const headers = new Headers(opciones.headers);
    headers.set('Authorization', `Bearer ${token}`);
    if (!headers.has('X-Correlation-ID')) headers.set('X-Correlation-ID', nuevoCorrelationId());
    return hacerFetch(url, { ...opciones, headers, credentials: 'omit' });
  };

  const token = accessToken ?? await renovar();
  const res = await enviar(token);
  if (res.status !== 401) return res;

  return enviar(await renovar());
}

/** Datos del usuario para mostrar en la interfaz (GET /auth/me). */
export async function obtenerUsuario() {
  const res = await fetchAutenticado(`${baseUrl()}/auth/me`, {
    headers: { Accept: 'application/json' },
    cache: 'no-store',
  });
  if (!res.ok) throw new AuthError(res.status);
  return res.json();
}

/** Cierra sesión en el servidor (revoca el refresh_token) y borra todo localmente. */
export async function logout() {
  const refreshToken = sessionStorage.getItem(REFRESH_KEY);
  try {
    if (refreshToken) {
      const token = accessToken ?? await renovar();
      try {
        await peticion('/auth/logout', {
          token,
          body: { refresh_token: sessionStorage.getItem(REFRESH_KEY) },
        });
      } catch (err) {
        if (err.status !== 401) throw err;
        // El access_token expiró justo ahora: renovar y volver a intentar
        const nuevo = await renovar();
        await peticion('/auth/logout', {
          token: nuevo,
          body: { refresh_token: sessionStorage.getItem(REFRESH_KEY) },
        });
      }
    }
  } catch (err) {
    console.warn('No se pudo cerrar la sesión en el servidor:', err);
  } finally {
    limpiarSesionLocal();
  }
}

/** Suscribirse a cambios de sesión: fn(true) al iniciar/renovar, fn(false) al terminar. */
export function onCambioSesion(fn) {
  suscriptores.add(fn);
  return () => suscriptores.delete(fn);
}
