// Panel de administración de M1 (PM-02 a PM-05). Sin dependencias ni build.
// El access token vive SOLO en memoria: al recargar la página hay que volver a entrar.
"use strict";
(() => {
const integration = window.M1AdminIntegration;
const gatewayUI = location.pathname.startsWith('/m1/ui/');

const state = { token: null, refresh: null, me: null };
const $ = (sel) => document.querySelector(sel);

// Nombres para personas; la API sigue usando los valores técnicos.
const ROLE = { buyer: "Comprador", staff: "Personal de puerta", admin: "Administrador" };
const USER_STATUS = { ACTIVE: "Activa", LOCKED: "Bloqueada", DEACTIVATED: "Desactivada" };
const DEVICE_STATUS = { ACTIVE: "Activo", REVOKED: "Desactivado", DEACTIVATED: "Desactivado" };
const CERT_STATUS = { VALID: "Vigente", REVOKED: "Revocado" };
const PROFILE = { "event-signing": "Firma de boletos", service: "Servicio", device: "Escáner" };
const REASON = {
  keyCompromise: "Llave filtrada o perdida", cessationOfOperation: "Ya no se usa", superseded: "Reemplazado",
  affiliationChanged: "Cambió de responsable", unspecified: "Otro motivo",
};
const ACTION = {
  "login.success": "Inició sesión",
  "login.failed": "Intento de entrada fallido",
  "account.locked": "Cuenta bloqueada por intentos",
  "refresh.reuse_detected": "Sesión robada detectada y cerrada",
  "user.registered": "Se registró una cuenta",
  "user.created": "Un admin creó una cuenta",
  "user.role_changed": "Cambio de rol",
  "user.status_changed": "Cuenta activada o desactivada",
  "certificate.issued": "Certificado emitido",
  "certificate.revoked": "Certificado revocado",
  "crl.published": "Lista de revocados publicada",
  "device.enrollment_code_created": "Código para escáner generado",
  "device.enrolled": "Escáner conectado",
  "device.revoked": "Escáner desactivado",
  "jwt.key_rotated": "Llave de sesión cambiada",
};

function el(tag, attrs = {}, ...children) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") node.className = v;
    else if (k.startsWith("on")) node.addEventListener(k.slice(2), v);
    else node.setAttribute(k, v);
  }
  for (const c of children) node.append(c instanceof Node ? c : document.createTextNode(c ?? ""));
  return node; // textContent siempre: nada de innerHTML con datos del servidor (XSS)
}

function svgIcon(id) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("class", "icon");
  svg.setAttribute("aria-hidden", "true");
  const use = document.createElementNS(ns, "use");
  use.setAttribute("href", `#${id}`);
  svg.append(use);
  return svg;
}

let toastTimer;
function toast(msg, isError = false) {
  const t = $("#toast");
  t.textContent = msg;
  t.className = "toast" + (isError ? " error-bg" : "");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.add("hidden"), 4000);
}

function friendlyError(status, detail) {
  if (status === 422 || Array.isArray(detail)) return "Revisa los datos: falta algo o no tiene el formato correcto.";
  if (status === 429) return "Demasiados intentos seguidos. Espera un minuto e inténtalo de nuevo.";
  if (status === 403) return "Tu cuenta no tiene permiso para hacer esto.";
  if (status >= 500) return "El servidor tuvo un problema. Inténtalo de nuevo en un momento.";
  return typeof detail === "string" && detail ? detail : `Algo salió mal (código ${status}).`;
}

async function api(path, { method = "GET", body, query } = {}) {
  if (integration) return integration.request(path, { method, body, query });
  const url = new URL(gatewayUI && !path.startsWith('/auth/') ? `/m1${path}` : path, location.origin);
  if (query) Object.entries(query).forEach(([k, v]) => v !== "" && v != null && url.searchParams.set(k, v));
  let res;
  try {
    res = await fetch(url, {
      method,
      headers: {
        "Content-Type": "application/json",
        ...(state.token ? { Authorization: `Bearer ${state.token}` } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (_) {
    throw new Error("No hay conexión con el servidor. Revisa que esté encendido.");
  }
  if (res.status === 204) return null;
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (res.status === 401 && state.token) logout(true);
    const err = new Error(friendlyError(res.status, data.detail));
    err.status = res.status;
    throw err;
  }
  return data;
}

function decodeJwt(token) {
  const part = (p) => JSON.parse(atob(p.replace(/-/g, "+").replace(/_/g, "/")));
  const [h, p] = token.split(".");
  return { header: part(h), claims: part(p) };
}

const dateFmt = new Intl.DateTimeFormat("es-MX", { dateStyle: "medium", timeStyle: "short" });
const fmt = (iso) => (iso ? dateFmt.format(new Date(iso)) : "—");
const badge = (value, labels) =>
  el("span", { class: `badge b-${String(value).toLowerCase()}` }, labels[value] ?? String(value));

function confirmDialog(text, withReason = false, okLabel = "Confirmar") {
  return new Promise((resolve) => {
    const dlg = $("#confirm");
    $("#confirm-text").textContent = text;
    $("#confirm-ok").textContent = okLabel;
    $("#reason-wrap").classList.toggle("hidden", !withReason);
    dlg.onclose = () => resolve(dlg.returnValue === "ok" ? $("#reason").value : null);
    dlg.showModal();
  });
}

// --- Sesión -----------------------------------------------------------------------------
$("#login-form")?.addEventListener("submit", async (e) => {
  e.preventDefault();
  $("#login-error").textContent = "";
  const form = new FormData(e.target);
  try {
    let tokens;
    try {
      tokens = await api("/auth/login", {
        method: "POST",
        body: { email: form.get("email"), password: form.get("password") },
      });
    } catch (err) {
      if (err.status === 401) throw new Error("El correo o la contraseña no son correctos.");
      throw err;
    }
    state.token = tokens.access_token;
    state.refresh = tokens.refresh_token;
    state.me = await api("/auth/me");
    if (state.me.role !== "admin") {
      state.token = null;
      throw new Error("Esta cuenta existe, pero no es de administración.");
    }
    e.target.reset();
    showApp();
  } catch (err) {
    $("#login-error").textContent = err.message;
  }
});

async function logout(expired = false) {
  if (integration) return integration.logout();
  try {
    if (state.token && state.refresh && !expired) {
      await api("/auth/logout", { method: "POST", body: { refresh_token: state.refresh } });
    }
  } catch (_) { /* ignorar */ }
  Object.assign(state, { token: null, refresh: null, me: null });
  $("#app-view").classList.add("hidden");
  $("#session").classList.add("hidden");
  $("#login-view").classList.remove("hidden");
  if (expired) toast("Tu sesión terminó. Vuelve a entrar.", true);
}
$("#logout")?.addEventListener("click", () => logout());

function showApp() {
  $("#login-view").classList.add("hidden");
  $("#app-view").classList.remove("hidden");
  $("#session").classList.remove("hidden");
  $("#whoami").textContent = state.me.nombre || state.me.email;
  const { header, claims } = decodeJwt(state.token);
  $("#token-body").replaceChildren(
    el("code", {}, `alg=${header.alg}`), " ",
    el("code", {}, `kid=${header.kid}`), " ",
    el("code", {}, `role=${claims.role}`), " ",
    el("code", {}, `idh=${String(claims.idh ?? "").slice(0, 16)}…`), " ",
    el("span", { class: "muted" }, `vence a las ${new Date(claims.exp * 1000).toLocaleTimeString("es-MX", { hour: "2-digit", minute: "2-digit" })}`),
  );
  loadUsers();
}

// --- Pestañas -----------------------------------------------------------------------------
const loaders = { users: loadUsers, enroll: () => {}, certs: loadCerts, devices: loadDevices, audit: loadAudit };
function activate(tab) {
  if (!Object.hasOwn(loaders, tab)) return;
  document.querySelectorAll(".tabs button").forEach((b) => {
    b.classList.toggle("active", b.dataset.tab === tab);
    b.setAttribute("aria-pressed", String(b.dataset.tab === tab));
  });
  document.querySelectorAll(".tab").forEach((t) => t.classList.toggle("hidden", t.id !== `tab-${tab}`));
  integration?.onSectionChange(tab);
  return loaders[tab]();
}
document.querySelectorAll(".tabs button").forEach((btn) =>
  btn.addEventListener("click", () => activate(btn.dataset.tab)),
);

function emptyRow(tbody, cols, text) {
  tbody.replaceChildren(el("tr", {}, el("td", { colspan: String(cols), class: "empty" }, text)));
}

// --- Personas (PM-03) -------------------------------------------------------------------------
async function loadUsers() {
  const tbody = $("#users-body");
  try {
    const data = await api("/admin/users", { query: { q: $("#user-q").value, role: $("#user-role").value } });
    if (!data.items.length) return emptyRow(tbody, 6, "Ninguna cuenta coincide con la búsqueda.");
    tbody.replaceChildren(...data.items.map((u) => {
      const roleSel = el("select", { "aria-label": `Rol de ${u.email}` }, ...Object.entries(ROLE).map(([value, label]) => {
        const o = el("option", { value }, label);
        if (value === u.role) o.selected = true;
        return o;
      }));
      roleSel.addEventListener("change", async () => {
        try {
          await api(`/admin/users/${u.id}`, { method: "PATCH", body: { role: roleSel.value } });
          toast(`${u.nombre || u.email} ahora es ${ROLE[roleSel.value].toLowerCase()}.`);
          u.role = roleSel.value;
        } catch (err) { toast(err.message, true); roleSel.value = u.role; }
      });
      const toggle = u.status === "ACTIVE"
        ? el("button", { class: "ghost danger", onclick: () => setStatus(u, "DEACTIVATED") }, "Desactivar")
        : el("button", { class: "ghost", onclick: () => setStatus(u, "ACTIVE") }, u.status === "LOCKED" ? "Desbloquear" : "Activar");
      return el("tr", {}, el("td", {}, u.nombre), el("td", {}, u.email), el("td", {}, roleSel),
        el("td", {}, badge(u.status, USER_STATUS)), el("td", {}, String(u.failed_attempts)), el("td", {}, toggle));
    }));
  } catch (err) { emptyRow(tbody, 6, err.message); }
}
async function setStatus(u, status) {
  if (status === "DEACTIVATED" &&
      !(await confirmDialog(`¿Desactivar la cuenta de ${u.email}? Se cerrarán todas sus sesiones y no podrá entrar.`, false, "Desactivar"))) return;
  try {
    await api(`/admin/users/${u.id}`, { method: "PATCH", body: { status } });
    toast(status === "ACTIVE" ? "Cuenta activada." : "Cuenta desactivada.");
    loadUsers();
  } catch (err) { toast(err.message, true); }
}
$("#user-search").addEventListener("click", loadUsers);
$("#user-q").addEventListener("keydown", (e) => { if (e.key === "Enter") loadUsers(); });
$("#user-create").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  try {
    await api("/admin/users", { method: "POST", body: f });
    e.target.reset();
    toast(`Cuenta creada para ${f.email}.`);
    loadUsers();
  } catch (err) { toast(err.message, true); }
});

// --- Agregar escáner (PM-04) ------------------------------------------------------------------------
$("#enroll-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const f = Object.fromEntries(new FormData(e.target));
  try {
    const r = await api("/devices/enrollment-codes", { method: "POST", body: f });
    const box = $("#enroll-result");
    box.replaceChildren(
      el("p", {}, el("strong", {}, `Código para «${r.device_name}»`)),
      el("code", { class: "big" }, r.enrollment_code),
      el("p", { class: "muted" }, `Escríbelo en el escáner. Solo lo verás esta vez y vence el ${fmt(r.expires_at)}.`),
      el("p", {}, el("button", {
        class: "ghost",
        onclick: () => navigator.clipboard.writeText(r.enrollment_code).then(() => toast("Código copiado."), () => toast("No se pudo copiar; cópialo a mano.", true)),
      }, "Copiar código")),
    );
    box.classList.remove("hidden");
    e.target.reset();
  } catch (err) { toast(err.message, true); }
});

// --- Certificados (PM-04) -------------------------------------------------------------------------
async function loadCerts() {
  const tbody = $("#certs-body");
  try {
    const rows = await api("/pki/certificates", { query: { profile: $("#cert-profile").value, status: $("#cert-status").value } });
    if (!rows.length) return emptyRow(tbody, 5, "No hay certificados con ese filtro.");
    tbody.replaceChildren(...rows.map((c) => el("tr", {},
      el("td", {}, (/CN=([^,]+)/.exec(c.subject) || [, c.subject])[1], el("div", { class: "sub muted" }, `Serie ${c.serial.slice(0, 12)}…`)),
      el("td", {}, PROFILE[c.profile] ?? c.profile),
      el("td", {}, fmt(c.not_after)),
      el("td", {}, badge(c.status, CERT_STATUS)),
      el("td", {}, c.status === "VALID"
        ? el("button", { class: "ghost danger", onclick: () => revokeCert(c) }, "Revocar")
        : el("span", { class: "muted" }, REASON[c.reason] ?? c.reason ?? "")),
    )));
  } catch (err) { emptyRow(tbody, 5, err.message); }
}
async function revokeCert(c) {
  const reason = await confirmDialog(
    `¿Revocar el certificado de «${(/CN=([^,]+)/.exec(c.subject) || [, c.subject])[1]}»? Dejará de ser válido en todo el sistema y no se puede deshacer.`, true, "Revocar");
  if (!reason) return;
  try { await api("/pki/revoke", { method: "POST", body: { serial_number: c.serial, reason } }); toast("Certificado revocado."); loadCerts(); }
  catch (err) { toast(err.message, true); }
}
$("#cert-search").addEventListener("click", loadCerts);

// --- Escáneres -----------------------------------------------------------------------------------
async function loadDevices() {
  const tbody = $("#devices-body");
  try {
    const rows = await api("/devices");
    if (!rows.length) return emptyRow(tbody, 5, "Todavía no hay escáneres. Usa «Agregar escáner» para conectar el primero.");
    tbody.replaceChildren(...rows.map((d) => el("tr", {},
      el("td", {}, d.nombre),
      el("td", {}, fmt(d.enrolled_at)),
      el("td", {}, badge(d.status, DEVICE_STATUS)),
      el("td", { class: "sub" }, d.cert_serial ? `Serie ${d.cert_serial.slice(0, 12)}…` : "—"),
      el("td", {}, d.status === "ACTIVE" ? el("button", { class: "ghost danger", onclick: () => revokeDevice(d) }, "Desactivar") : ""),
    )));
  } catch (err) { emptyRow(tbody, 5, err.message); }
}
async function revokeDevice(d) {
  if (!(await confirmDialog(`¿Desactivar «${d.nombre}»? Ya no podrá validar boletos y habrá que conectarlo de nuevo.`, false, "Desactivar"))) return;
  try { await api(`/devices/${d.id}/revoke`, { method: "POST" }); toast("Escáner desactivado."); loadDevices(); }
  catch (err) { toast(err.message, true); }
}

// --- Actividad (PM-05) ---------------------------------------------------------------------------------
const actionSel = $("#audit-action");
actionSel.append(el("option", { value: "" }, "Todo lo que pasó"),
  ...Object.entries(ACTION).map(([value, label]) => el("option", { value }, label)));

async function loadAudit() {
  const tbody = $("#audit-body");
  const since = $("#audit-since").value;
  try {
    const data = await api("/admin/audit", { query: { action: actionSel.value, since: since ? `${since}T00:00:00Z` : "" } });
    if (!data.items.length) return emptyRow(tbody, 6, "No hay actividad con ese filtro.");
    tbody.replaceChildren(...data.items.map((a) => el("tr", {},
      el("td", {}, fmt(a.timestamp)),
      el("td", {}, ACTION[a.action] ?? a.action),
      el("td", {}, (a.actor || "").slice(0, 36)),
      el("td", {}, (a.target || "").slice(0, 40)),
      el("td", { class: "sub" }, a.ip_address || ""),
      el("td", {}, a.tsa_token ? el("span", { class: "yes", title: "Con sello de tiempo" }, svgIcon("i-check")) : ""),
    )));
  } catch (err) { emptyRow(tbody, 6, err.message); }
}
$("#audit-search").addEventListener("click", loadAudit);
$("#rotate-key").addEventListener("click", async () => {
  if (!(await confirmDialog("¿Cambiar la llave de sesión? Las sesiones abiertas siguen funcionando durante la transición.", false, "Cambiar llave"))) return;
  try { await api("/admin/signing-keys/rotate", { method: "POST" }); toast("Llave de sesión cambiada."); loadAudit(); }
  catch (err) { toast(err.message, true); }
});
if (integration) {
  $("#token-info").classList.add("hidden");
  window.M1AdminPanel = {
    start(me) { state.me = me; $("#app-view").classList.remove("hidden"); },
    activate,
    stop() {
      Object.assign(state, { token: null, refresh: null, me: null });
      $("#app-view").classList.add("hidden");
      for (const id of ["users-body", "devices-body", "certs-body", "audit-body", "enroll-result"]) $("#" + id).replaceChildren();
      $("#enroll-result").classList.add("hidden");
      $("#user-create").reset(); $("#enroll-form").reset();
      $("#confirm").close("cancel");
      clearTimeout(toastTimer); $("#toast").classList.add("hidden");
    },
  };
}
if (gatewayUI && !integration) document.querySelectorAll('a[href^="/pki/"]').forEach((link) => link.setAttribute('href', `/m1${link.getAttribute('href')}`));
})();
