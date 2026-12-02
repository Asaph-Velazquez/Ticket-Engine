// Ejecutar: npm run test:integracion
// Integracion de la sesion (auth.js con el Modulo 1 simulado, rama front) con la wallet
// (wallet.js + storage.js, ramas back/cripto/demo-falsificacion): login -> boletos -> cerrar sesion -> login.
import "fake-indexeddb/auto"; // IndexedDB simulada, antes de importar storage.js
import { webcrypto } from "node:crypto";

// auth.js guarda el refresh_token en sessionStorage, que Node no tiene: se simula en memoria.
if (!globalThis.crypto) globalThis.crypto = webcrypto;
if (!globalThis.sessionStorage) {
  const data = new Map();
  globalThis.sessionStorage = {
    getItem: (k) => (data.has(k) ? data.get(k) : null),
    setItem: (k, v) => data.set(k, String(v)),
    removeItem: (k) => data.delete(k),
    clear: () => data.clear(),
  };
}

const S = await import("../../src/js/storage.js");
const W = await import("../../src/js/wallet.js");
const A = await import("../../src/js/auth.js");
const { DEMO_TICKETS } = await import("../../src/js/emisor-prueba.js");

const results = [];
async function test(group, name, fn) {
  let pass = false, detail = "";
  try {
    const got = await fn();
    pass = got === true;
    if (!pass) detail = ` (obtuvo: ${JSON.stringify(got)})`;
  } catch (e) {
    detail = ` (excepcion: ${e?.name} ${e?.status ?? e?.code ?? ""} ${e?.message})`;
  }
  results.push({ group, name, pass, detail });
}

const T = W.TICKET_STATE;
const USER = { email: "demo@wallet.local", password: "demo1234" }; // usuario de auth-simulado.js
const statusOf = (p) => p.then(() => "sin error", (e) => e.status);
const ids = async (o) => (await S.listTickets(o)).map((t) => t.ticketId).sort().join();
let dbCount = 0;
const newDB = () => S.createDB(`sesion-${++dbCount}`);

const changes = [];
A.onCambioSesion((active) => changes.push(active));

// ---------- Modulo 1 (simulado) ----------
{
  const G = "Sesion";
  await test(G, "config.js en modo simulado", async () => A.MODO_SIMULADO === true);
  await test(G, "sin sesion al iniciar", async () => !A.haySesion() && (await A.restaurarSesion()) === false);
  await test(G, "contraseña incorrecta -> 401", async () => (await statusOf(A.login(USER.email, "mala"))) === 401);
  await test(G, "campos vacios -> 422", async () => (await statusOf(A.login("", ""))) === 422);
  await test(G, "login correcto: access_token en memoria y refresh_token en sessionStorage", async () => {
    await A.login(USER.email, USER.password);
    return A.haySesion() && sessionStorage.getItem("wallet.refresh_token")?.startsWith("sim-refresh.");
  });
  await test(G, "onCambioSesion avisa el inicio de sesion", async () => changes.at(-1) === true);
  await test(G, "restaurarSesion renueva (rota) el refresh_token", async () => {
    const before = sessionStorage.getItem("wallet.refresh_token");
    return (await A.restaurarSesion()) === true && sessionStorage.getItem("wallet.refresh_token") !== before;
  });
  await test(G, "el usuario de M1 es el titular de los boletos de prueba de la wallet", async () => {
    const user = await A.obtenerUsuario();
    return user.email === USER.email && DEMO_TICKETS.every((t) => t.titular === user.nombre);
  });
}

// ---------- Wallet durante la sesion ----------
const database = newDB();
const o = { database };
{
  const G = "Wallet";
  await W.initWallet(o);
  await test(G, "al entrar se guardan los boletos de prueba", async () => (await ids(o)) === "BOL-001,BOL-002,BOL-003");
  await test(G, "BOL-001 verifica su firma ECDSA", async () => (await W.loadTicket("BOL-001", o)).state === T.VALID);
}

// ---------- Cerrar sesion: logout (front) + closeWallet/clearWallet (back) ----------
{
  const G = "Logout";
  const removed = await W.closeWallet(o);
  await A.logout();

  await test(G, "closeWallet regresa cuantos boletos borro", async () => removed === 3);
  await test(G, "no quedan boletos en IndexedDB", async () => (await database.tickets.count()) === 0);
  await test(G, "se borra la clave AES local", async () => (await database.keys.get(S.STORAGE_KEY_ID)) === undefined);
  await test(G, "se borra la clave del emisor de prueba", async () => (await database.keys.get(W.ISSUER_KEY_ID)) === undefined);
  await test(G, "logout borra los tokens", async () => !A.haySesion() && sessionStorage.getItem("wallet.refresh_token") === null);
  await test(G, "onCambioSesion avisa el cierre de sesion", async () => changes.at(-1) === false);
  await test(G, "sin sesion, /auth/me se rechaza", async () => (await statusOf(A.obtenerUsuario())) === 401);
}

// ---------- Volver a iniciar sesion ----------
{
  const G = "Re-login";
  await A.login(USER.email, USER.password);
  await W.initWallet(o);
  await test(G, "la wallet vuelve a llenarse con boletos nuevos", async () => (await ids(o)) === "BOL-001,BOL-002,BOL-003");
  await test(G, "los boletos validos verifican con la clave nueva del emisor", async () =>
    (await Promise.all(DEMO_TICKETS.map((t) => W.loadTicket(t.ticketId, o)))).every((r) => r.state === T.VALID));
  await test(G, "el boleto alterado BOL-003 sigue siendo INVALIDO", async () =>
    (await W.loadTicket("BOL-003", o)).state === T.INVALID);
  await test(G, "con demoIssuer: false se conserva la clave del emisor (Modulo 4)", async () => {
    const other = { database: newDB() };
    await W.initWallet(other);
    await W.closeWallet({ ...other, demoIssuer: false });
    return (await S.getIssuerKey(other)) !== null && (await other.database.tickets.count()) === 0;
  });
  await A.logout();
}

// ---------- Bloqueo por intentos fallidos (429) ----------
{
  const G = "429";
  const statuses = [];
  for (let i = 0; i < 5; i++) statuses.push(await statusOf(A.login(USER.email, "mala")));
  await test(G, "4 intentos fallidos -> 401 y el quinto -> 429", async () =>
    statuses.slice(0, 4).every((s) => s === 401) && statuses[4] === 429);
  await test(G, "durante el bloqueo la contraseña correcta tambien recibe 429 con Retry-After", async () => {
    try { await A.login(USER.email, USER.password); return false; } catch (e) { return e.status === 429 && e.retryAfter > 0; }
  });
}

// ---------- Resultados ----------
let fails = 0;
for (const r of results) {
  if (!r.pass) fails++;
  console.log(`${r.pass ? "OK   " : "FALLO"} | ${r.group.padEnd(8)} | ${r.name}${r.detail}`);
}
console.log(`\n${results.length - fails}/${results.length} pruebas correctas`);
process.exit(fails ? 1 : 0);
