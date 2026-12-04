export function normalizeServer(value) {
  let url;
  try { url = new URL(String(value).trim()); } catch { throw new Error('Escribe la dirección completa, por ejemplo http://192.168.1.10:4000.'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash || url.pathname !== '/') throw new Error('Usa solo la dirección http:// o https:// del servidor, sin rutas ni contraseñas.');
  return url.origin;
}
class ApiError extends Error {
  constructor(message, status, code) { super(message); this.status = status; this.code = code; }
}
/** @param {string} server @param {string} path @param {{token?: string, body?: unknown, signal?: AbortSignal, timeout?: number}} [options] */
export async function apiRequest(server, path, { token, body, signal, timeout = 12000 } = {}) {
  const controller = new AbortController(), abort = () => controller.abort();
  if (signal?.aborted) controller.abort();
  signal?.addEventListener('abort', abort, { once: true });
  const timer = setTimeout(abort, timeout);
  try {
    const response = await fetch(`${server}${path}`, {
      method: body === undefined ? 'GET' : 'POST', signal: controller.signal,
      headers: { Accept: 'application/json', ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data || data.ok === false) {
      throw new ApiError(data?.message || data?.error || 'No se pudo completar la operación. Intenta de nuevo.', response.status, data?.code);
    }
    return data;
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); }
}
export const RESULTS = {
  VALID: { title: 'Adelante', label: 'ACCESO AUTORIZADO', color: '#dbff73', background: '#26351a', symbol: '✓', hint: 'La entrada quedó registrada.' },
  WRONG_EVENT: { title: 'Este boleto es para otro evento', label: 'NO PERMITAS EL PASO', color: '#ffd18b', background: '#352a19', symbol: '↗', hint: 'Comprueba la función indicada en la Wallet.' },
  EVENT_UNAVAILABLE: { title: 'Puerta sin evento disponible', label: 'ACCESO DETENIDO', color: '#ffd18b', background: '#352a19', symbol: '!', hint: 'Solicita ayuda a administración antes de permitir el acceso.' },
  ALREADY_USED: { title: 'Este boleto ya entró', label: 'REINGRESO RECHAZADO', color: '#b9caff', background: '#202b3c', symbol: '↶', hint: 'No permitas el paso: el boleto ya fue utilizado.' },
  REPLAY: { title: 'Código vencido', label: 'PIDE UN QR ACTUAL', color: '#ffd18b', background: '#352a19', symbol: '◷', hint: 'Pide al cliente que abra su boleto en la Wallet; una captura de pantalla no sirve.' },
  FAKE: { title: 'Boleto no válido', label: 'ACCESO RECHAZADO', color: '#ffb4a7', background: '#3a2522', symbol: '×', hint: 'No permitas el paso. Pide que abra el boleto original en su Wallet.' },
  UNCONFIRMED: { title: 'Lectura sin confirmar', label: 'COMPRUEBA LA CONEXIÓN', color: '#ffd18b', background: '#352a19', symbol: '!', hint: 'No se recibió una confirmación. Revisa la conexión antes de volver a escanear; el servidor podría haber registrado la entrada.' },
};
export function resultDetails(result, scheme = 'dark') {
  const presentation = RESULTS[result?.status] || RESULTS.UNCONFIRMED;
  const message = result?.status === 'WRONG_EVENT' && result.expectedEvent?.name
    ? `Esta puerta valida «${result.expectedEvent.name}». El boleto no se utilizó en esta lectura.` : presentation.hint;
  const light = result?.status === 'VALID' ? { color: '#2e5118', background: '#e4f1d5' }
    : result?.status === 'ALREADY_USED' ? { color: '#304f83', background: '#eaf0fc' }
      : result?.status === 'FAKE' ? { color: '#912e22', background: '#fff0eb' }
        : { color: '#785016', background: '#fff1d8' };
  return { ...presentation, ...(scheme === 'light' ? light : {}), message };
}
export function createScanGuard() {
  let locked = false, completedAt = 0;
  return {
    begin(now = Date.now()) { if (locked || (completedAt > 0 && now - completedAt < 1600)) return false; locked = true; return true; },
    complete(now = Date.now()) { completedAt = now; },
    nextDelay(now = Date.now()) { return Math.max(0, 1600 - (now - completedAt)); },
    reset() { locked = false; }, locked: () => locked,
  };
}
