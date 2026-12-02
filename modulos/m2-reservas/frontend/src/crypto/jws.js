/**
 * Verificación offline de boletos JWS ES256 (CONTRATOS §6 y §7 — RF-22).
 *
 * Un boleto es un JWS compacto `b64u(header).b64u(canonical(payload)).b64u(r‖s)` firmado por M4 con
 * ECDSA P-256 / SHA-256. La firma va en formato "raw" r‖s (64 bytes, IEEE P1363), que es justo lo que
 * produce y espera WebCrypto, así que no hay conversión DER.
 *
 * El navegador descarga UNA vez la JWK pública de M4 (`GET /api/emision/certificado`), la cachea y a
 * partir de ahí puede comprobar cada boleto sin red: si alguien modifica un solo byte del asiento, de
 * la fecha o del dueño (`sub`), la firma deja de cuadrar. La llave privada nunca sale de M4.
 *
 * Importante: la verificación local sirve para que el usuario confíe en lo que ve en su wallet; la
 * decisión de acceso la toma M6 en la puerta (que además revisa estado, ventana del QR y reingreso).
 */

import { b64uDecode, fromUtf8, sha256Hex, utf8 } from './encoding.js';

const subtle = () => globalThis.crypto.subtle;

export const TICKET_TYP = 'boleto+jws';
export const TICKET_ISS = 'boletos-emisor';
export const TICKET_AUD = 'boletos-acceso';

/** Importa una JWK EC P-256 pública para verificar ES256. */
export function importEs256PublicJwk(jwk) {
  if (!jwk || jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.x || !jwk.y) {
    throw new Error('JWK de M4 inválida (se esperaba EC P-256)');
  }
  // Solo los miembros públicos: si por error llegara `d`, no se importa.
  const pub = { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y, ext: true };
  return subtle().importKey('jwk', pub, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
}

/** Separa y decodifica un JWS compacto sin verificar (para mostrar datos). */
export function decodeJws(jws) {
  if (typeof jws !== 'string') throw new Error('JWS ausente');
  const parts = jws.split('.');
  if (parts.length !== 3) throw new Error('JWS mal formado');
  const [h, p, s] = parts;
  const payloadBytes = b64uDecode(p);
  return {
    header: JSON.parse(fromUtf8(b64uDecode(h))),
    payload: JSON.parse(fromUtf8(payloadBytes)),
    payloadBytes,
    signature: b64uDecode(s),
    signingInput: utf8(`${h}.${p}`),
  };
}

/**
 * Verifica firma, cabecera y claims de un boleto.
 * @param {string} jws
 * @param {CryptoKey} key  llave pública de M4
 * @param {{kid?:string, now?:number}} opts  `now` en segundos UNIX
 * @returns {Promise<{valid:boolean, signatureValid:boolean, reason:string, header?, payload?, payloadHash?, expired?:boolean}>}
 */
export async function verifyTicketJws(jws, key, { kid, now = Math.floor(Date.now() / 1000) } = {}) {
  let d;
  try {
    d = decodeJws(jws);
  } catch (e) {
    return { valid: false, signatureValid: false, reason: e.message || 'JWS mal formado' };
  }
  const { header, payload } = d;
  // Cabecera fija: rechazar `alg` distinto evita ataques de confusión de algoritmo (p. ej. "none" o HS256).
  if (header.alg !== 'ES256') return { valid: false, signatureValid: false, reason: `Algoritmo no permitido: ${header.alg}`, header, payload };
  if (header.typ !== TICKET_TYP) return { valid: false, signatureValid: false, reason: 'Tipo de token incorrecto', header, payload };
  if (kid && header.kid !== kid) return { valid: false, signatureValid: false, reason: 'Firmado con otra llave (kid desconocido)', header, payload, unknownKid: true };
  if (d.signature.length !== 64) return { valid: false, signatureValid: false, reason: 'Firma con longitud inválida', header, payload };

  const signatureValid = await subtle().verify({ name: 'ECDSA', hash: 'SHA-256' }, key, d.signature, d.signingInput);
  const payloadHash = await sha256Hex(d.payloadBytes); // = payload_hash de M4 (RF-52)
  if (!signatureValid) return { valid: false, signatureValid, reason: 'Firma inválida: el boleto fue alterado', header, payload, payloadHash };
  if (payload.iss !== TICKET_ISS || payload.aud !== TICKET_AUD) {
    return { valid: false, signatureValid, reason: 'Emisor o audiencia incorrectos', header, payload, payloadHash };
  }
  const expired = typeof payload.exp === 'number' && now > payload.exp;
  return { valid: true, signatureValid, reason: expired ? 'Firma válida (boleto vencido)' : 'Firma verificada', header, payload, payloadHash, expired };
}

/** Claims de un JWT sin verificar (solo para leer `sub`/`exp` del access token propio). */
export function decodeJwtPayload(token) {
  try {
    return JSON.parse(fromUtf8(b64uDecode(token.split('.')[1])));
  } catch {
    return null;
  }
}
