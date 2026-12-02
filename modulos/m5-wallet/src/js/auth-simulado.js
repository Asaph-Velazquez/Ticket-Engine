/*
OBJETIVO:
Simular el Módulo 1 dentro del navegador mientras no tengamos su servidor.
Sólo se carga si AUTH_SIMULADO = true en config.js.

Imita el contrato de docs/modulo1/m1-auth.openapi.yaml:
- POST /auth/login    -> 200 TokenPair | 401 invalid-credentials | 422 | 429 rate-limited
- POST /auth/refresh  -> 200 TokenPair (rotativo) | 401 invalid-refresh-token / refresh-reuse
- POST /auth/logout   -> 204
- GET  /auth/me       -> 200 UserProfile | 401 invalid-token
- 5 fallos seguidos bloquean la cuenta 30 s (M1 duplica hasta 900 s).

Los tokens son cadenas falsas: NO son JWT y ningún otro módulo los aceptará.
Las peticiones que no son del Módulo 1 se mandan con el fetch real.

NO USAR EN PRODUCCIÓN.
*/

// URL ficticia: no depende de AUTH_BASE_URL (.invalid nunca resuelve en DNS)
export const BASE_SIMULADA = 'https://m1-simulado.invalid';

const USUARIO = {
  id: '3f6b2c1e-8a4d-4e2b-9c7a-1d5e6f7a8b9c',
  email: 'demo@wallet.local',
  nombre: 'Usuario de prueba',
  role: 'buyer',
  status: 'ACTIVE',
  idh: '9c1f4e7a2b8d6f3e0a5c9b1d7e4f2a8c6b3d0e9f1a7c5b2d8e4f6a3c1b9d7e5f',
  created_at: '2026-11-19T19:40:00Z',
};
const PASSWORD = 'demo1234';
const ESTADO_KEY = 'wallet.simulado';
const ERRORES = 'https://auth.boletera.local/errors/';

// El estado vive en sessionStorage para sobrevivir a una recarga de la página
function leerEstado() {
  try {
    return JSON.parse(sessionStorage.getItem(ESTADO_KEY)) ?? {};
  } catch {
    return {};
  }
}
function guardarEstado(e) {
  sessionStorage.setItem(ESTADO_KEY, JSON.stringify(e));
}

function aleatorio() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function json(status, cuerpo, headers = {}) {
  return new Response(JSON.stringify(cuerpo), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function problema(status, slug, detail, instance, headers = {}) {
  return new Response(JSON.stringify({
    type: ERRORES + slug,
    title: { 401: 'Unauthorized', 422: 'Unprocessable Entity', 429: 'Too Many Requests' }[status],
    status,
    detail,
    instance,
    correlation_id: crypto.randomUUID(),
  }), { status, headers: { 'Content-Type': 'application/problem+json', ...headers } });
}

function emitirTokens(estado) {
  estado.access = 'sim-access.' + aleatorio();
  estado.refresh = 'sim-refresh.' + aleatorio();
  estado.usados = (estado.usados ?? []).slice(-20);
  guardarEstado(estado);
  return json(200, {
    access_token: estado.access,
    refresh_token: estado.refresh,
    token_type: 'Bearer',
    expires_in: 900,
  });
}

const esperar = (ms) => new Promise((r) => setTimeout(r, ms));

export async function fetchSimulado(url, opciones = {}) {
  const texto = String(url);
  if (!texto.startsWith(BASE_SIMULADA)) return fetch(url, opciones);

  await esperar(300); // latencia de red simulada
  const path = new URL(texto).pathname;
  const headers = new Headers(opciones.headers);
  let cuerpo = null;
  try { cuerpo = opciones.body ? JSON.parse(opciones.body) : null; } catch { /* cuerpo inválido */ }
  const estado = leerEstado();

  if (path === '/auth/login') {
    const ahora = Date.now();
    if (estado.bloqueadoHasta > ahora) {
      const s = Math.ceil((estado.bloqueadoHasta - ahora) / 1000);
      return problema(429, 'rate-limited', 'Cuenta bloqueada temporalmente por intentos fallidos.', path, { 'Retry-After': String(s) });
    }
    if (!cuerpo?.email || !cuerpo?.password) {
      return problema(422, 'validation-error', 'Datos de entrada inválidos.', path);
    }
    if (cuerpo.email.trim().toLowerCase() !== USUARIO.email || cuerpo.password !== PASSWORD) {
      estado.fallos = (estado.fallos ?? 0) + 1;
      if (estado.fallos >= 5) {
        estado.fallos = 0;
        estado.bloqueadoHasta = ahora + 30_000;
        guardarEstado(estado);
        return problema(429, 'rate-limited', 'Cuenta bloqueada temporalmente por intentos fallidos.', path, { 'Retry-After': '30' });
      }
      guardarEstado(estado);
      return problema(401, 'invalid-credentials', 'Correo o contraseña incorrectos.', path, { 'WWW-Authenticate': 'Bearer' });
    }
    estado.fallos = 0;
    return emitirTokens(estado);
  }

  if (path === '/auth/refresh') {
    const rt = cuerpo?.refresh_token;
    if (rt && (estado.usados ?? []).includes(rt)) {
      guardarEstado({}); // se revoca toda la familia
      return problema(401, 'refresh-reuse', 'Refresh token ya utilizado.', path);
    }
    if (!rt || rt !== estado.refresh) {
      return problema(401, 'invalid-refresh-token', 'Refresh token inválido o expirado.', path);
    }
    estado.usados = [...(estado.usados ?? []), rt];
    return emitirTokens(estado);
  }

  const auth = headers.get('Authorization');
  const tokenValido = estado.access && auth === `Bearer ${estado.access}`;

  if (path === '/auth/logout') {
    if (!tokenValido) return problema(401, 'invalid-token', 'Token inválido o expirado.', path);
    guardarEstado({});
    return new Response(null, { status: 204 });
  }

  if (path === '/auth/me') {
    if (!tokenValido) return problema(401, 'invalid-token', 'Token inválido o expirado.', path);
    return json(200, USUARIO);
  }

  return json(404, { title: 'Not Found', status: 404, detail: `Ruta no simulada: ${path}` });
}
