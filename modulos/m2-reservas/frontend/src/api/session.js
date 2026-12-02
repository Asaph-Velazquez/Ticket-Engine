/**
 * Sesión del usuario (RF-02, RF-03, RF-04).
 *
 * Dónde se guardan los tokens — decisión y compromiso:
 *   Se usa `sessionStorage` (por pestaña) para el access token (JWT ES256, 15 min) y el refresh token
 *   (opaco, 7 días, rotativo).
 *   + No viajan solos en cada petición como una cookie, así que no hay CSRF que mitigar.
 *   + Mueren al cerrar la pestaña y no se comparten entre pestañas: un refresh rotado en una pestaña
 *     no puede "reusarse" por accidente en otra (lo que dispararía la revocación de la familia, RF-03).
 *   − Son legibles por JavaScript: un XSS podría robarlos. Lo ideal sería el refresh en una cookie
 *     HttpOnly+Secure+SameSite=Strict emitida por M1, pero el contrato lo define en el cuerpo JSON.
 *     Se mitiga con: access token corto, rotación con detección de reúso (si el atacante usa el
 *     refresh robado, el siguiente uso legítimo revoca toda la familia), React escapando todo el HTML
 *     y CSP en el gateway.
 *
 * Solo el perfil público (id, nombre, email) se recuerda en localStorage para abrir la wallet sin
 * conexión (RF-21); nunca los tokens.
 */

const KEY = 'boletos.session';
const PROFILE_KEY = 'boletos.offlineProfile';
const listeners = new Set();

let current = read();

function read() {
  try {
    const raw = sessionStorage.getItem(KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

function emit(reason) {
  for (const fn of listeners) fn(current, reason);
}

export function getSession() {
  return current;
}

/** Guarda la respuesta de login/refresh: `{access_token, refresh_token, expires_in, user}`. */
export function setSession(data, reason = 'login') {
  const user = data.user || current?.user || null;
  current = {
    access_token: data.access_token,
    refresh_token: data.refresh_token,
    expires_at: Date.now() + (Number(data.expires_in) || 900) * 1000,
    user,
  };
  try {
    sessionStorage.setItem(KEY, JSON.stringify(current));
    if (user) localStorage.setItem(PROFILE_KEY, JSON.stringify({ id: user.id, nombre: user.nombre, email: user.email, role: user.role }));
  } catch {
    /* sin almacenamiento: la sesión vive solo en memoria */
  }
  emit(reason);
}

export function updateUser(user) {
  if (!current) return;
  setSession({ ...current, expires_in: Math.max(1, (current.expires_at - Date.now()) / 1000), user }, 'user');
}

export function clearSession(reason = 'logout') {
  current = null;
  try {
    sessionStorage.removeItem(KEY);
    if (reason === 'logout') localStorage.removeItem(PROFILE_KEY);
  } catch {
    /* nada */
  }
  emit(reason);
}

export function getOfflineProfile() {
  try {
    return JSON.parse(localStorage.getItem(PROFILE_KEY) || 'null');
  } catch {
    return null;
  }
}

export function subscribe(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
