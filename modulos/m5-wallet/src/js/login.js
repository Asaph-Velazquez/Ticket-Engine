/*
OBJETIVO:
Conectar la pantalla de inicio de sesión con el Módulo 1 (auth.js).

RESPONSABILIDADES:
- Enviar el formulario de login y mostrar los errores 401 / 422 / 429.
- Bloquear el botón el tiempo que indique Retry-After.
- Restaurar la sesión al abrir la app si hay refresh_token.
- Cerrar sesión (borrando la wallet local) y regresar al login cuando la sesión termine.

DEPENDENCIAS:
auth.js y app.js (cambio de vistas: "Mis boletos" con los boletos de la wallet y el login).
*/

import {
  login,
  logout,
  restaurarSesion,
  obtenerUsuario,
  onCambioSesion,
  MODO_SIMULADO,
} from './auth.js';
import { enterWallet, exitWallet, showLogin } from './app.js';

const form = document.getElementById('login-form');
const inputEmail = document.getElementById('login-email');
const inputPassword = document.getElementById('login-password');
const btnLogin = document.getElementById('login-submit');
const msgError = document.getElementById('login-error');
const lblUsuario = document.getElementById('session-user');
const btnLogout = document.getElementById('btn-logout');

const TEXTO_BOTON = btnLogin.textContent;
let timerBloqueo = null;

// Aviso visible para no confundir el modo simulado con el servidor real
if (MODO_SIMULADO) {
  const aviso = document.createElement('p');
  aviso.className = 'aviso-simulado';
  aviso.textContent = 'Modo simulado (sin Módulo 1). Usa demo@wallet.local / demo1234';
  form.prepend(aviso);
}

/* ---------- mensajes ---------- */

function mostrarError(texto) {
  msgError.textContent = texto;
  msgError.hidden = !texto;
}

function mensajeDeError(err) {
  switch (err.status) {
    case 401: return 'Correo o contraseña incorrectos.';
    case 422: return 'Revisa que el correo y la contraseña tengan un formato válido.';
    case 0:   return err.message;
    default:  return `No se pudo iniciar sesión (error ${err.status}). Intenta más tarde.`;
  }
}

function restaurarBoton() {
  btnLogin.disabled = false;
  btnLogin.textContent = TEXTO_BOTON;
}

/* ---------- bloqueo por 429 ---------- */

// M1 bloquea 30 s tras 5 fallos y duplica la espera hasta 900 s
function formatoEspera(s) {
  if (s < 60) return `${s} s`;
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')} min`;
}

function bloquearPor(segundos) {
  clearInterval(timerBloqueo);
  let restantes = segundos;
  const pintar = () => {
    btnLogin.disabled = true;
    btnLogin.textContent = `Espera ${formatoEspera(restantes)}`;
    mostrarError(`Demasiados intentos. Podrás intentarlo de nuevo en ${formatoEspera(restantes)}.`);
  };
  pintar();
  timerBloqueo = setInterval(() => {
    restantes -= 1;
    if (restantes > 0) return pintar();
    clearInterval(timerBloqueo);
    timerBloqueo = null;
    restaurarBoton();
    mostrarError('');
  }, 1000);
}

/* ---------- vistas ---------- */

async function entrarAWallet() {
  form.reset();
  mostrarError('');
  enterWallet(); // llena la wallet si se vació y muestra los boletos descifrados (app.js)

  lblUsuario.textContent = '';
  try {
    const usuario = await obtenerUsuario();
    // UserProfile de M1: { id, email, nombre, role, status, idh, created_at }
    lblUsuario.textContent = usuario.nombre ? `Hola, ${usuario.nombre}` : '';
  } catch (err) {
    console.warn('No se pudo obtener el usuario:', err);
  }
}

function volverAlLogin(mensaje = '') {
  lblUsuario.textContent = '';
  showLogin(); // también detiene el QR dinámico si estaba en pantalla
  mostrarError(mensaje);
}

/* ---------- eventos ---------- */

form.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (timerBloqueo) return;

  const email = inputEmail.value.trim();
  const password = inputPassword.value;
  if (!email || !password) {
    mostrarError('Escribe tu correo y tu contraseña.');
    return;
  }

  mostrarError('');
  btnLogin.disabled = true;
  btnLogin.textContent = 'Ingresando…';

  try {
    await login(email, password);
    restaurarBoton();
    await entrarAWallet();
  } catch (err) {
    inputPassword.value = '';
    if (err.status === 429) {
      bloquearPor(err.retryAfter);
      return;
    }
    restaurarBoton();
    mostrarError(mensajeDeError(err));
  }
});

btnLogout.addEventListener('click', async () => {
  btnLogout.disabled = true;
  // Borra los boletos y la clave AES local (storage.js) antes de cerrar la sesión en M1.
  // Si la sesión sólo expira (onCambioSesion) la wallet se conserva para poder usarla sin conexión.
  try {
    await exitWallet();
  } catch (err) {
    console.warn('No se pudo borrar la wallet local:', err?.code ?? err?.name);
  }
  await logout();
  btnLogout.disabled = false;
});

// Si la sesión termina (logout o refresh_token rechazado), regresar al login
onCambioSesion((activa) => {
  if (!activa) volverAlLogin();
});

/* ---------- arranque ---------- */

(async () => {
  try {
    if (await restaurarSesion()) await entrarAWallet();
  } catch (err) {
    if (err.status === 0) {
      mostrarError('Sin conexión: no se pudo recuperar tu sesión.');
    } else if (err.tipo === 'refresh-reuse') {
      volverAlLogin('Tu sesión se cerró por seguridad. Vuelve a iniciar sesión.');
    } else {
      volverAlLogin('Tu sesión expiró. Vuelve a iniciar sesión.');
    }
  }
})();
