/**
 * Utilidades de codificación compartidas por todo src/crypto.
 *
 * Todo el sistema usa base64url SIN padding (CONTRATOS §0, `boletos_common.encoding.b64u`).
 * Algunos campos usan base64 estándar (p. ej. `X-Device-Cert: b64(DER)` en §8, o el `map_key`
 * del `hello` en §4), así que el decodificador es tolerante: acepta ambos alfabetos y con o sin '='.
 *
 * Solo se usan APIs estándar (TextEncoder, btoa/atob) para que el mismo código corra en el
 * navegador y en Node ≥ 20 (pruebas en tests/).
 */

const enc = new TextEncoder();
const dec = new TextDecoder('utf-8', { fatal: true });

/** Texto → bytes UTF-8. */
export function utf8(str) {
  return enc.encode(str);
}

/** Bytes UTF-8 → texto (lanza si no es UTF-8 válido). */
export function fromUtf8(bytes) {
  return dec.decode(bytes);
}

/** Normaliza ArrayBuffer / vistas a Uint8Array. */
export function toBytes(data) {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  throw new TypeError('Se esperaban bytes');
}

function bytesToBinary(bytes) {
  let s = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
  }
  return s;
}

/** Bytes → base64 estándar con padding. */
export function b64Encode(data) {
  return btoa(bytesToBinary(toBytes(data)));
}

/** Bytes → base64url sin padding (equivale a `b64u()` de boletos_common). */
export function b64uEncode(data) {
  return b64Encode(data).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * base64 o base64url (con o sin padding) → bytes.
 * Lanza TypeError si la cadena trae caracteres fuera del alfabeto.
 */
export function b64uDecode(str) {
  if (typeof str !== 'string') throw new TypeError('base64 inválido');
  let s = str.trim().replace(/-/g, '+').replace(/_/g, '/').replace(/=+$/, '');
  if (!/^[A-Za-z0-9+/]*$/.test(s) || s.length % 4 === 1) throw new TypeError('base64 inválido');
  s += '='.repeat((4 - (s.length % 4)) % 4);
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Alias semántico: base64 estándar → bytes (mismo decodificador tolerante). */
export const b64Decode = b64uDecode;

export function toHex(data) {
  return Array.from(toBytes(data), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function concatBytes(...parts) {
  const arrays = parts.map(toBytes);
  const out = new Uint8Array(arrays.reduce((n, a) => n + a.length, 0));
  let off = 0;
  for (const a of arrays) {
    out.set(a, off);
    off += a.length;
  }
  return out;
}

/** Bytes aleatorios de un CSPRNG (WebCrypto). Nunca Math.random para material criptográfico. */
export function randomBytes(n) {
  return globalThis.crypto.getRandomValues(new Uint8Array(n));
}

/** SHA-256 → hex (para mostrar huellas como `payload_hash`, RF-52). */
export async function sha256Hex(data) {
  const digest = await globalThis.crypto.subtle.digest('SHA-256', toBytes(data));
  return toHex(digest);
}

/** Extrae el DER del primer bloque PEM (`-----BEGIN ...-----`). */
export function pemToDer(pem) {
  const m = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/.exec(pem || '');
  if (!m) throw new TypeError('PEM inválido');
  return b64Decode(m[2].replace(/\s+/g, ''));
}

/** Acorta valores largos (llaves, hashes) para mostrarlos en la interfaz. */
export function ellipsize(str, head = 10, tail = 6) {
  if (!str) return '';
  return str.length <= head + tail + 1 ? str : `${str.slice(0, head)}…${str.slice(-tail)}`;
}
