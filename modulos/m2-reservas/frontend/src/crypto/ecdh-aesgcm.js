/**
 * Canal cifrado de la orden de pago (CONTRATOS §5 — RF-26, RF-27).
 *
 *   1. El navegador genera un par efímero ECDH P-256. La privada se crea NO exportable: vive solo
 *      dentro de WebCrypto y muere con la página (secreto perfecto hacia adelante por orden).
 *   2. Manda su pública como punto sin comprimir (0x04‖X‖Y, 65 bytes) en base64url.
 *   3. Con la pública del servidor calcula Z = ECDH(priv_cliente, pub_servidor) — el mismo secreto
 *      que obtiene M3 con su privada — y deriva K = HKDF-SHA256(Z, salt, info="boletos-pagos-v1", 32).
 *      HKDF es necesario porque Z no es uniforme (es una coordenada X de la curva) y el `salt`
 *      aleatorio del servidor hace que K sea distinta en cada handshake aunque se repitieran llaves.
 *   4. Cifra `{lock_token, email, tipo_boleto, cantidad}` con AES-256-GCM, IV aleatorio de 12 bytes
 *      y AAD = `handshake_id|user_id`. La AAD no se cifra pero sí se autentica: si alguien reenvía el
 *      ciphertext con otro handshake u otro usuario, la etiqueta GCM no cuadra y M3 lo rechaza.
 *      WebCrypto devuelve ciphertext‖tag (16 bytes), justo el formato que espera el contrato.
 */

import { canonicalBytes } from './canonical.js';
import { b64uDecode, b64uEncode, fromUtf8, randomBytes, utf8 } from './encoding.js';

const subtle = () => globalThis.crypto.subtle;

export const HKDF_INFO = 'boletos-pagos-v1';
const CURVE = { name: 'ECDH', namedCurve: 'P-256' };

/** Par efímero ECDH P-256; la privada no es exportable. */
export function generateEphemeralKeyPair() {
  return subtle().generateKey(CURVE, false, ['deriveBits']);
}

/** Pública → bytes del punto sin comprimir (65 bytes, prefijo 0x04). */
export async function exportRawPublicKey(publicKey) {
  return new Uint8Array(await subtle().exportKey('raw', publicKey));
}

/** Importa la pública del servidor (65 bytes); WebCrypto valida que el punto esté en la curva. */
export function importPeerPublicKey(rawBytes) {
  if (rawBytes.length !== 65 || rawBytes[0] !== 0x04) {
    throw new Error('La llave pública del servidor no es un punto P-256 sin comprimir');
  }
  return subtle().importKey('raw', rawBytes, CURVE, false, []);
}

/** Z = ECDH(privada, pública del otro lado) — 32 bytes. */
export async function ecdhSharedSecret(privateKey, peerPublicKey) {
  return new Uint8Array(await subtle().deriveBits({ name: 'ECDH', public: peerPublicKey }, privateKey, 256));
}

/**
 * K = HKDF-SHA256(ikm, salt, info, 32 bytes) importada directamente como llave AES-256-GCM no exportable.
 * `extractable` solo se habilita en pruebas para comparar contra la referencia en Python.
 */
export async function hkdfAesKey(ikm, salt, info = HKDF_INFO, { extractable = false } = {}) {
  const base = await subtle().importKey('raw', ikm, 'HKDF', false, ['deriveKey']);
  return subtle().deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt, info: utf8(info) },
    base,
    { name: 'AES-GCM', length: 256 },
    extractable,
    ['encrypt', 'decrypt'],
  );
}

/** AAD exacta del contrato: `handshake_id + "|" + user_id`. */
export function orderAad(handshakeId, userId) {
  return utf8(`${handshakeId}|${userId}`);
}

/** AES-256-GCM: devuelve {iv, ciphertext} en base64url (ciphertext incluye la etiqueta de 16 bytes). */
export async function aesGcmEncrypt(key, plaintextBytes, aadBytes) {
  const iv = randomBytes(12); // IV único por mensaje: reutilizarlo con la misma K rompería GCM
  const ct = await subtle().encrypt({ name: 'AES-GCM', iv, additionalData: aadBytes, tagLength: 128 }, key, plaintextBytes);
  return { iv: b64uEncode(iv), ciphertext: b64uEncode(ct) };
}

export async function aesGcmDecrypt(key, ivB64u, ciphertextB64u, aadBytes) {
  const pt = await subtle().decrypt(
    { name: 'AES-GCM', iv: b64uDecode(ivB64u), additionalData: aadBytes, tagLength: 128 },
    key,
    b64uDecode(ciphertextB64u),
  );
  return new Uint8Array(pt);
}

/**
 * Inicia el handshake del lado del navegador. Devuelve el par (para derivar después) y la pública
 * lista para `POST /api/pagos/handshake`.
 */
export async function startHandshake() {
  const keyPair = await generateEphemeralKeyPair();
  const raw = await exportRawPublicKey(keyPair.publicKey);
  return { keyPair, clientPublicKey: b64uEncode(raw), clientPublicKeyBytes: raw };
}

/**
 * Con la respuesta del handshake, deriva K y cifra la orden.
 * @returns {{iv, ciphertext, details}} — `details` alimenta el panel "Cómo se protege tu orden".
 */
export async function sealOrder({ keyPair, handshake, userId, order }) {
  const serverPub = await importPeerPublicKey(b64uDecode(handshake.server_public_key));
  const salt = b64uDecode(handshake.salt);
  const z = await ecdhSharedSecret(keyPair.privateKey, serverPub);
  const key = await hkdfAesKey(z, salt);
  z.fill(0); // no dejar el secreto compartido en memoria más de lo necesario
  const plaintext = canonicalBytes(order);
  const aad = orderAad(handshake.handshake_id, userId);
  const { iv, ciphertext } = await aesGcmEncrypt(key, plaintext, aad);
  return {
    iv,
    ciphertext,
    details: {
      salt: handshake.salt,
      serverPublicKey: handshake.server_public_key,
      aad: fromUtf8(aad),
      plaintextBytes: plaintext.length,
      ciphertextBytes: b64uDecode(ciphertext).length,
      iv,
    },
  };
}
