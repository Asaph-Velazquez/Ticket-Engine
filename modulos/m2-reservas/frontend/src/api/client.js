/**
 * Cliente HTTP único de la app. Siempre URLs relativas: en desarrollo las enruta el proxy de Vite y en
 * producción el gateway nginx del mismo origen (CONTRATOS §0).
 *
 * Manejo de sesión (RF-02/RF-03):
 *  - Adjunta `Authorization: Bearer <access_token>`.
 *  - Ante un 401 intenta `POST /api/auth/refresh` UNA sola vez y repite la petición.
 *  - El refresh es "single-flight": si cinco peticiones reciben 401 a la vez, solo una llama a
 *    /refresh y las demás esperan esa misma promesa. Esto es crítico: mandar dos veces el mismo
 *    refresh token se interpretaría como reúso y M1 revocaría toda la familia de sesiones.
 */

import { observeServerDate } from '../lib/clock.js';
import { clearSession, getSession, setSession } from './session.js';

export class ApiError extends Error {
  constructor(status, detail, data) {
    super(detail || `Error ${status}`);
    this.status = status;
    this.detail = detail;
    this.data = data;
  }
  get offline() {
    return this.status === 0;
  }
}

function detailFrom(data, status) {
  if (data && typeof data === 'object') {
    const d = data.detail;
    if (typeof d === 'string') return d;
    if (Array.isArray(d)) return d.map((x) => x.msg || JSON.stringify(x)).join('; ');
    if (d && typeof d === 'object') return d.mensaje || d.message || JSON.stringify(d);
  }
  if (typeof data === 'string' && data && data.length < 200 && !data.startsWith('<')) return data;
  const generic = {
    400: 'Solicitud inválida',
    401: 'Tu sesión expiró. Inicia sesión de nuevo.',
    403: 'No tienes permiso para esta acción',
    404: 'No encontrado',
    409: 'Conflicto con el estado actual',
    423: 'Cuenta bloqueada temporalmente',
    429: 'Demasiados intentos. Espera un momento.',
    500: 'Error interno del servidor',
    502: 'El servicio no está disponible',
    503: 'El servicio no está disponible',
    504: 'El servicio tardó demasiado en responder',
  };
  return generic[status] || `Error ${status}`;
}

let refreshing = null;

/** Rota el refresh token una sola vez aunque lo pidan varias peticiones a la vez. */
export function refreshSession() {
  if (refreshing) return refreshing;
  const s = getSession();
  if (!s?.refresh_token) return Promise.resolve(false);
  refreshing = (async () => {
    try {
      const res = await fetch('/api/auth/refresh', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ refresh_token: s.refresh_token }),
      });
      if (!res.ok) {
        // 401 = token usado/revocado (posible robo detectado por M1): la sesión ya no sirve.
        if (res.status === 401 || res.status === 403) clearSession('expired');
        return false;
      }
      setSession(await res.json(), 'refresh');
      return true;
    } catch {
      return false; // sin red: se conserva la sesión para reintentar después
    } finally {
      refreshing = null;
    }
  })();
  return refreshing;
}

/**
 * @param {string} path  ruta relativa (`/api/...`)
 * @param {object} opts
 * @param {string} [opts.method]
 * @param {any}    [opts.body]      objeto → JSON
 * @param {string} [opts.rawBody]   texto exacto a enviar (peticiones firmadas del escáner)
 * @param {boolean}[opts.auth=true]
 * @param {object|function} [opts.headers]  función ⇒ se re-evalúa en cada intento (re-firmar)
 * @param {AbortSignal} [opts.signal]
 */
export async function api(path, opts = {}) {
  const { method = 'GET', body, rawBody, auth = true, signal } = opts;
  const attempt = async () => {
    const extra = typeof opts.headers === 'function' ? await opts.headers() : opts.headers || {};
    const headers = { Accept: 'application/json', ...extra };
    let payload;
    if (rawBody !== undefined) {
      payload = rawBody;
      headers['Content-Type'] = 'application/json';
    } else if (body !== undefined) {
      payload = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
    }
    const s = getSession();
    if (auth && s?.access_token) headers.Authorization = `Bearer ${s.access_token}`;
    let res;
    try {
      res = await fetch(path, { method, headers, body: payload, signal, cache: 'no-store' });
    } catch (e) {
      if (e?.name === 'AbortError') throw e;
      throw new ApiError(0, 'No hay conexión con el servidor');
    }
    observeServerDate(res.headers.get('date'));
    return res;
  };

  let res = await attempt();
  if (res.status === 401 && auth && getSession()?.refresh_token && !/^\/api\/auth\/(login|register|refresh|logout)$/.test(path)) {
    if (await refreshSession()) res = await attempt();
  }

  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    // El proxy de Vite responde 500 sin cuerpo cuando el servicio está caído: se trata como 502.
    const status = res.status === 500 && !text ? 502 : res.status;
    throw new ApiError(status, detailFrom(data, status), data);
  }
  return data;
}

/** Mensaje legible para mostrar en la interfaz. */
export function errorMessage(err) {
  if (!err) return '';
  if (err instanceof ApiError) return err.message;
  if (err.name === 'OperationError') return 'Falló una operación criptográfica';
  return err.message || String(err);
}

/** Normaliza respuestas que pueden venir como lista o envueltas (`{items:[...]}`, `{entradas:[...]}`). */
export function asList(data, ...keys) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === 'object') {
    for (const k of [...keys, 'items', 'data', 'results', 'resultados']) if (Array.isArray(data[k])) return data[k];
  }
  return [];
}
