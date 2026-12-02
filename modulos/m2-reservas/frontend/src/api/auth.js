/** M1 — Identidad (CONTRATOS §3). RF-01 a RF-06. */
import { api } from './client.js';
import { clearSession, getSession, setSession } from './session.js';

export const PASSWORD_RULES = [
  { id: 'len', label: 'Al menos 12 caracteres', test: (p) => p.length >= 12 },
  { id: 'letter', label: 'Al menos una letra', test: (p) => /\p{L}/u.test(p) },
  { id: 'digit', label: 'Al menos un dígito', test: (p) => /\d/.test(p) },
];

export const register = ({ email, password, nombre }) =>
  api('/api/auth/register', { method: 'POST', body: { email, password, nombre }, auth: false }); // RF-01

export async function login(email, password) {
  const data = await api('/api/auth/login', { method: 'POST', body: { email, password }, auth: false }); // RF-02
  setSession(data, 'login');
  return data.user;
}

/** RF-04: revoca la familia de refresh tokens en M1 y borra la sesión local. */
export async function logout() {
  const s = getSession();
  try {
    if (s?.refresh_token) await api('/api/auth/logout', { method: 'POST', body: { refresh_token: s.refresh_token }, auth: false });
  } catch {
    /* aunque M1 no responda, la sesión local se borra */
  } finally {
    clearSession('logout');
  }
}

export const logoutAll = () => api('/api/auth/logout-all', { method: 'POST' });
export const me = () => api('/api/auth/me');
