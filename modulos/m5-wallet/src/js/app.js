/*
OBJETIVO:
Coordinar el funcionamiento general de la aplicacion.

RESPONSABILIDADES:
- Inicializar la aplicacion (almacenamiento local cifrado y boletos de prueba).
- Gestionar la navegacion entre vistas.
- Coordinar la comunicacion entre los modulos JavaScript.
- Mostrar mensajes de error y estados de carga.
- Preparar la integracion con los servicios externos (Modulos 1, 4 y 6, pendientes).

DEPENDENCIAS:
wallet.js y qr-dinamico.js (que usan cripto.js y storage.js).
*/

import { TICKET_STATE, TICKET_STATUS, closeWallet, initWallet, loadTicket, loadTicketList } from "./wallet.js";
import { initQR, stopQR } from "./qr-dinamico.js";
import { M4_INTEGRADO, sincronizarBoletos } from "./api-m4.js";
import { haySesion, obtenerUsuario } from "./auth.js";
import { SEED_DEMO } from "./config.js";
import "./demo-consola.js"; // DEMOSTRACION: falsificar()/restaurar() en la consola (F12)

const VIEWS = ["view-login", "view-list", "view-detail"];
const $ = (id) => document.getElementById(id);

// IndexedDB se abre (y se guardan los boletos de prueba si hace falta) mientras se muestra el login.
const logInitError = (err) => console.error("No se pudo iniciar la wallet:", err?.code ?? err?.name);
let ready = initWallet({ seedDemo: SEED_DEMO });
ready.catch(logInitError);

// Cada cambio de vista invalida lo que la vista anterior seguia cargando.
let navigation = 0;

function switchView(viewId) {
  navigation++;
  for (const id of VIEWS) $(id).style.display = id === viewId ? "block" : "none";
  return navigation;
}

function setMessage(el, text, isError = false) {
  el.textContent = text;
  el.classList.toggle("error", isError);
  el.hidden = !text;
}

// Los errores de storage.js y cripto.js nunca incluyen datos del boleto ni claves.
function errorText(err) {
  if (err?.code) return `${err.message} (${err.code})`;
  return err?.message || "Error inesperado";
}

// ---------- Titular ----------
// La wallet solo guarda boletos de la cuenta abierta: en lugar del identificador interno (sub de M1)
// se muestra el nombre de esa cuenta.
let nombreCuenta = null;
async function cargarNombreCuenta() {
  if (!M4_INTEGRADO || !haySesion()) return null;
  if (nombreCuenta) return nombreCuenta;
  try {
    const u = await obtenerUsuario();
    nombreCuenta = u?.nombre || u?.email || null;
  } catch {
    nombreCuenta = null;
  }
  return nombreCuenta;
}
const titular = (holder) => nombreCuenta || holder;
const esVigente = (t) => !t.error && t.status !== TICKET_STATUS.USADO && t.status !== TICKET_STATUS.VENCIDO;

// ---------- Mis boletos ----------
// refresh: con sesion activa en el sistema integrado, despues de mostrar lo guardado se vuelve a
// consultar al Modulo 4 (p. ej. para ver como USADO un boleto que acaba de pasar por la puerta).
async function showList({ refresh = true } = {}) {
  stopQR();
  const nav = switchView("view-list");
  const msg = $("list-msg");
  $("ticket-list").replaceChildren();
  $("ticket-list-used").replaceChildren();
  $("used-title").hidden = true;
  setMessage(msg, "Cargando tus boletos…");
  const render = async () => {
    const [tickets] = await Promise.all([loadTicketList(), cargarNombreCuenta()]);
    if (nav !== navigation) return;
    const vigentes = tickets.filter(esVigente);
    const pasados = tickets.filter((t) => !esVigente(t));
    setMessage(msg, tickets.length
      ? (vigentes.length ? "" : "No tienes boletos por usar.")
      : "Aún no tienes boletos. Cuando compres, aparecerán aquí.");
    $("ticket-list").replaceChildren(...vigentes.map(renderTicket));
    $("ticket-list-used").replaceChildren(...pasados.map(renderTicket));
    $("used-title").hidden = pasados.length === 0;
  };
  try {
    await ready;
    await render();
  } catch (err) {
    if (nav === navigation) setMessage(msg, `No pudimos cargar tus boletos. ${errorText(err)}`, true);
    return;
  }
  if (!refresh || !M4_INTEGRADO || !haySesion()) return;
  try {
    await sincronizarBoletos();
  } catch (err) {
    // Sin conexion se conserva lo guardado localmente.
    console.warn("No se pudo actualizar desde el Modulo 4:", err?.code ?? err?.message);
    return;
  }
  if (nav !== navigation) return;
  try {
    await render();
  } catch (err) {
    if (nav === navigation) setMessage(msg, `No pudimos cargar tus boletos. ${errorText(err)}`, true);
  }
}

// Llena la plantilla con un boleto descifrado.
function renderTicket(t) {
  const item = $("ticket-template").content.firstElementChild.cloneNode(true);
  const field = (name) => item.querySelector(`[data-field="${name}"]`);
  const button = item.querySelector("button");
  const note = item.querySelector(".ticket-note");
  const nota = (texto) => { note.textContent = texto; note.hidden = false; };
  if (t.error) {
    item.classList.add("damaged");
    field("name").textContent = "No pudimos abrir este boleto";
    item.querySelector(".ticket-body").remove();
    item.querySelectorAll(".meta").forEach((m) => m.remove());
    nota(`Cierra sesión y vuelve a entrar para descargarlo de nuevo. (Código ${t.error})`);
    button.remove();
    return item;
  }
  field("name").textContent = t.name;
  field("date").textContent = t.date;
  field("time").textContent = t.time ? ` · ${t.time} h` : "";
  field("seat").textContent = t.seat;
  field("holder").textContent = titular(t.holder);
  if (t.venue) field("venue").textContent = t.venue; else field("venue").parentElement.remove();
  if (t.status === TICKET_STATUS.USADO) {
    // El Modulo 6 registro el ingreso y el Modulo 4 lo reporta: ya no hay QR que mostrar.
    item.classList.add("used");
    nota("Ya entraste con este boleto.");
    button.textContent = "Ver detalle";
  } else if (t.status === TICKET_STATUS.VENCIDO) {
    item.classList.add("used");
    nota("Este evento ya pasó.");
    button.textContent = "Ver detalle";
  }
  button.addEventListener("click", () => showDetail(t.ticketId));
  return item;
}

// ---------- Detalle y QR dinamico ----------
// Iconos Lucide (lucide.dev, ISC) para las insignias: loader, badge-check, shield-x, circle-x, ticket-check.
const ICONS = {
  loader: '<path d="M21 12a9 9 0 1 1-6.219-8.56"/>',
  check: '<path d="M3.85 8.62a4 4 0 0 1 4.78-4.77 4 4 0 0 1 6.74 0 4 4 0 0 1 4.78 4.78 4 4 0 0 1 0 6.74 4 4 0 0 1-4.77 4.78 4 4 0 0 1-6.75 0 4 4 0 0 1-4.78-4.77 4 4 0 0 1 0-6.76Z"/><path d="m9 12 2 2 4-4"/>',
  shieldX: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/><path d="m14.5 9.5-5 5"/><path d="m9.5 9.5 5 5"/>',
  x: '<circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
  used: '<path d="M2 9a3 3 0 0 1 0 6v2a2 2 0 0 0 2 2h16a2 2 0 0 0 2-2v-2a3 3 0 0 1 0-6V7a2 2 0 0 0-2-2H4a2 2 0 0 0-2 2Z"/><path d="m9 12 2 2 4-4"/>',
};

const BADGES = {
  pending: ["badge badge-pending", "Verificando firma…", "loader"],
  [TICKET_STATE.VALID]: ["badge", "Boleto verificado", "check"],
  [TICKET_STATE.INVALID]: ["badge badge-error", "Firma ECDSA no válida", "shieldX"],
  [TICKET_STATE.UNAVAILABLE]: ["badge badge-error", "Boleto no disponible", "x"],
  used: ["badge badge-used", "Boleto utilizado", "used"],
};

const DETAIL_FIELDS = {
  "detail-name": "name", "detail-id": "ticketId", "detail-holder": "holder", "detail-date": "date",
  "detail-seat": "seat", "detail-venue": "venue",
};

function setBadge(kind) {
  const [className, text, icon] = BADGES[kind];
  const badge = $("detail-badge");
  badge.className = className;
  badge.innerHTML = `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[icon]}</svg> `;
  badge.append(text);
}

// Sin datos (cargando o boleto no disponible) se ocultan las lineas TicketID, Titular, Fecha y Asiento.
function showTicketInfo(view) {
  for (const [id, key] of Object.entries(DETAIL_FIELDS)) $(id).textContent = view?.[key] ?? "";
  if (view) $("detail-holder").textContent = titular(view.holder);
  $("detail-time").textContent = view?.time ? ` · ${view.time} h` : "";
  for (const line of document.querySelectorAll("#view-detail .ticket-info")) line.hidden = !view;
  if (view && !view.venue) $("detail-venue").parentElement.hidden = true;
}

function setQRVisible(visible) {
  $("qr-card").hidden = !visible;
  $("timer-container").hidden = !visible;
  $("qr-help").hidden = !visible;
}

async function showDetail(ticketId) {
  const nav = switchView("view-detail");
  const msg = $("detail-msg");
  setBadge("pending");
  setQRVisible(false);
  setMessage(msg, "");
  showTicketInfo(null);

  let result;
  try {
    result = await loadTicket(ticketId);
  } catch (err) {
    result = { state: TICKET_STATE.UNAVAILABLE, reason: errorText(err) };
  }
  if (nav !== navigation) return; // el usuario ya salio del detalle

  setBadge(result.state);
  showTicketInfo(result.view);
  if (result.state !== TICKET_STATE.VALID) {
    const code = result.error ? ` (${result.error})` : "";
    setMessage(msg, `No podemos mostrar el código de este boleto: ${result.reason}${code}.`, true);
    return;
  }
  // El status local es informativo; la validacion final la hace el Modulo 6.
  const { status } = result.view;
  if (status === TICKET_STATUS.USADO) {
    // Ingreso ya registrado en la puerta (M6 -> M4): un QR nuevo solo seria rechazado.
    setBadge("used");
    setMessage(msg, "Ya entraste con este boleto: tu ingreso quedó registrado en la puerta.", false);
    return;
  }
  if (status === TICKET_STATUS.VENCIDO) setMessage(msg, "Este evento ya pasó; el código ya no sirve para entrar.");

  const onQRError = (err) => {
    if (nav !== navigation) return;
    setQRVisible(false);
    setMessage(msg, `No pudimos generar tu código: ${errorText(err)}. Vuelve a abrir el boleto.`, true);
  };
  try {
    await initQR(result.ticket, onQRError);
    if (nav === navigation) setQRVisible(true);
  } catch (err) {
    onQRError(err);
  }
}

// ---------- Sesion (login.js, Modulo 1) ----------
// El formulario de login y la sesion los maneja login.js; app.js maneja la wallet y las vistas.

// Al iniciar sesion: si la wallet se vacio al cerrar la sesion anterior, se vuelve a llenar
// (emisor de prueba mientras no este integrado el Modulo 4) y se muestra "Mis boletos".
export function enterWallet() {
  ready = ready.catch(() => {}).then(() => initWallet({ seedDemo: SEED_DEMO }));
  if (M4_INTEGRADO) {
    // Sistema integrado: los boletos reales llegan del Modulo 4 con el JWT de M1.
    ready = ready.then(() => sincronizarBoletos()).catch((err) => {
      console.warn("No se pudo sincronizar con el Modulo 4:", err?.code ?? err?.message);
    });
  }
  ready.catch(logInitError);
  // La sincronizacion de arriba ya trae el estado de M4: no se repite al mostrar la lista.
  return showList({ refresh: false });
}

// Al cerrar sesion: borra los boletos y la clave AES local (clearWallet de storage.js).
export async function exitWallet() {
  stopQR();
  nombreCuenta = null;
  await ready.catch(() => {});
  return closeWallet();
}

export function showLogin() {
  stopQR();
  switchView("view-login");
}

$("btn-back").addEventListener("click", () => showList());
