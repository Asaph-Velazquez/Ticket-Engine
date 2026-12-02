/**
 * Almacenamiento local seguro en IndexedDB (RF-21 wallet cifrada, RF-16 identidad del escáner).
 *
 * Diseño:
 *  - Una llave AES-256-GCM se genera con `extractable: false` y se guarda en IndexedDB como CryptoKey
 *    (el navegador la serializa internamente; JavaScript nunca ve sus bytes y no se puede exportar).
 *  - Cada boleto se guarda cifrado con esa llave: {iv, ct}. La AAD `wallet|<usuario>|<ticket>` ata cada
 *    registro a su ranura, así que copiar el ciphertext de un boleto a la ranura de otro usuario o de
 *    otro boleto hace fallar el descifrado.
 *
 * Qué protege y qué no (para la defensa ante el jurado):
 *  + Un respaldo/copia de los archivos del perfil, otra app o una extensión que lea el disco no obtiene
 *    los boletos en claro ni la llave en un formato exportable.
 *  + Un script inyectado (XSS) no puede robar la llave para descifrar en otra máquina.
 *  − Un XSS activo en esta misma página sí podría pedirle a WebCrypto que descifre mientras corre:
 *    la defensa contra eso es la CSP y no renderizar HTML no confiable (React escapa por defecto).
 *  − Los boletos no son secretos fuertes por sí mismos: el valor real está en el QR dinámico (§7),
 *    cuya llave de sesión también se guarda aquí como CryptoKey no exportable.
 *
 * "Cerrar sesión" borra los boletos y la sesión QR del usuario (dispositivo compartido).
 */

import { canonicalBytes } from './canonical.js';
import { b64uDecode, b64uEncode, fromUtf8, randomBytes, utf8 } from './encoding.js';

const DB_NAME = 'boletos-seguros';
const DB_VERSION = 1;
const STORES = ['keys', 'tickets', 'kv'];

/* ---------- Primitivas puras (probadas en tests/) ---------- */

export async function sealRecord(key, obj, aad) {
  const iv = randomBytes(12);
  const ct = await globalThis.crypto.subtle.encrypt({ name: 'AES-GCM', iv, additionalData: utf8(aad) }, key, canonicalBytes(obj));
  return { iv: b64uEncode(iv), ct: b64uEncode(ct) };
}

export async function openRecord(key, rec, aad) {
  const pt = await globalThis.crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: b64uDecode(rec.iv), additionalData: utf8(aad) },
    key,
    b64uDecode(rec.ct),
  );
  return JSON.parse(fromUtf8(new Uint8Array(pt)));
}

export function generateVaultKey() {
  return globalThis.crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
}

/* ---------- IndexedDB ---------- */

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB no disponible'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of STORES) if (!db.objectStoreNames.contains(s)) db.createObjectStore(s);
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
    req.onblocked = () => reject(new Error('IndexedDB bloqueada por otra pestaña'));
  }).catch((e) => {
    dbPromise = null;
    throw e;
  });
  return dbPromise;
}

function tx(store, mode, fn) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const t = db.transaction(store, mode);
        const result = fn(t.objectStore(store));
        t.oncomplete = () => resolve(result instanceof IDBRequest ? result.result : result);
        t.onerror = () => reject(t.error);
        t.onabort = () => reject(t.error || new Error('Transacción abortada'));
      }),
  );
}

export const idbGet = (store, key) => tx(store, 'readonly', (s) => s.get(key));
export const idbPut = (store, key, value) => tx(store, 'readwrite', (s) => void s.put(value, key));
export const idbDelete = (store, key) => tx(store, 'readwrite', (s) => void s.delete(key));

function idbEntries(store) {
  return openDb().then(
    (db) =>
      new Promise((resolve, reject) => {
        const out = [];
        const req = db.transaction(store, 'readonly').objectStore(store).openCursor();
        req.onsuccess = () => {
          const cur = req.result;
          if (!cur) return resolve(out);
          out.push([cur.key, cur.value]);
          cur.continue();
        };
        req.onerror = () => reject(req.error);
      }),
  );
}

/* ---------- Wallet cifrada (RF-21) ---------- */

let vaultKeyPromise = null;

/** Obtiene (o crea la primera vez) la llave no exportable de la wallet. */
export function getVaultKey() {
  if (!vaultKeyPromise) {
    vaultKeyPromise = (async () => {
      const existing = await idbGet('keys', 'wallet-vault');
      if (existing) return existing;
      const key = await generateVaultKey();
      await idbPut('keys', 'wallet-vault', key);
      return key;
    })().catch((e) => {
      vaultKeyPromise = null;
      throw e;
    });
  }
  return vaultKeyPromise;
}

const ticketSlot = (userId, ticketId) => `${userId}:${ticketId}`;
const ticketAad = (userId, ticketId) => `wallet|${userId}|${ticketId}`;

/** Reemplaza la copia local de los boletos del usuario por la lista recibida del servidor. */
export async function saveWalletTickets(userId, tickets) {
  const key = await getVaultKey();
  const keep = new Set();
  for (const t of tickets) {
    const slot = ticketSlot(userId, t.ticket_id);
    keep.add(slot);
    const sealed = await sealRecord(key, t, ticketAad(userId, t.ticket_id));
    await idbPut('tickets', slot, { userId, ticketId: t.ticket_id, ...sealed, savedAt: Date.now() });
  }
  for (const [slot, rec] of await idbEntries('tickets')) {
    if (rec.userId === userId && !keep.has(slot)) await idbDelete('tickets', slot);
  }
  await idbPut('kv', `wallet-sync:${userId}`, Date.now());
}

/** Descifra los boletos guardados del usuario. Registros alterados se descartan. */
export async function loadWalletTickets(userId) {
  const key = await getVaultKey();
  const out = [];
  let tampered = 0;
  for (const [, rec] of await idbEntries('tickets')) {
    if (rec.userId !== userId) continue;
    try {
      out.push(await openRecord(key, rec, ticketAad(userId, rec.ticketId)));
    } catch {
      tampered++;
    }
  }
  const syncedAt = await idbGet('kv', `wallet-sync:${userId}`);
  return { tickets: out, tampered, syncedAt: syncedAt || null };
}

export async function clearUserData(userId) {
  for (const [slot, rec] of await idbEntries('tickets')) {
    if (rec.userId === userId) await idbDelete('tickets', slot);
  }
  await idbDelete('kv', `wallet-sync:${userId}`);
  await idbDelete('kv', `qr-session:${userId}`);
}

/* ---------- Sesión del QR dinámico (§7) ---------- */

/** Guarda {session_id, exp, identity_hash, key: CryptoKey HMAC no exportable}. */
export const saveQrSession = (userId, session) => idbPut('kv', `qr-session:${userId}`, session);
export const loadQrSession = (userId) => idbGet('kv', `qr-session:${userId}`);

/* ---------- JWK de M4 (RF-22) ---------- */

export const saveIssuerJwk = (data) => idbPut('kv', 'issuer-jwk', { ...data, fetchedAt: Date.now() });
export const loadIssuerJwk = () => idbGet('kv', 'issuer-jwk');

/* ---------- Escáner enrolado (RF-16) ---------- */

/** {device_id, device_name, certificate_pem, chain_pem, serial, privateKey: CryptoKey, enrolled_at} */
export const saveDevice = (device) => idbPut('kv', 'device', device);
export const loadDevice = () => idbGet('kv', 'device');
export const deleteDevice = () => idbDelete('kv', 'device');
