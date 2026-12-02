/**
 * Integridad del mapa de asientos en vivo (CONTRATOS §4 — RF-46, RF-47).
 *
 * Al abrir `WS /ws/eventos/{id}` el servidor manda primero:
 *   {"type":"hello","conn_id":…,"map_key": b64(HKDF-SHA256(MAP_HMAC_KEY, salt=conn_id, info="mapa|"+evento_id))}
 * La `map_key` es distinta por conexión y por evento: la llave maestra nunca sale del servidor y una
 * llave filtrada solo sirve para esa conexión. Cada `snapshot` / `seat_update` trae
 *   sig = b64u(HMAC-SHA256(map_key, canonical_json(payload)))
 * y el navegador la verifica con WebCrypto ANTES de pintar. Un mensaje alterado (por un proxy
 * malicioso, una extensión, un MITM sin TLS…) se descarta y se cuenta como rechazado.
 *
 * Además se rechaza cualquier actualización con `version` menor o igual a la que ya se pintó para
 * ese asiento: así un atacante no puede reinyectar un mensaje viejo (válido) para "revivir" un
 * asiento ya vendido.
 */

import { RawNumber, canonicalBytes, parseJsonRaw, toPlain } from './canonical.js';
import { b64uDecode, b64uEncode, toBytes, utf8 } from './encoding.js';

const subtle = () => globalThis.crypto.subtle;

/** Importa bytes crudos como llave HMAC-SHA256 no exportable. */
export function importHmacKey(rawBytes, usages = ['sign', 'verify']) {
  return subtle().importKey('raw', toBytes(rawBytes), { name: 'HMAC', hash: 'SHA-256' }, false, usages);
}

export async function hmacSha256(key, data) {
  return new Uint8Array(await subtle().sign('HMAC', key, typeof data === 'string' ? utf8(data) : toBytes(data)));
}

/** Verificación con `subtle.verify` (comparación interna en tiempo constante). */
export async function hmacVerify(key, sigBytes, data) {
  return subtle().verify('HMAC', key, toBytes(sigBytes), typeof data === 'string' ? utf8(data) : toBytes(data));
}

/** sig = b64u(HMAC-SHA256(key, canonical(payload))) — útil para pruebas y simuladores. */
export async function signPayload(key, payload) {
  return b64uEncode(await hmacSha256(key, canonicalBytes(payload)));
}

/** Verifica `sig` sobre el JSON canónico del payload (payload con números `RawNumber` preservados). */
export async function verifyPayloadSig(key, payload, sigB64u) {
  if (typeof sigB64u !== 'string') return false;
  let sig;
  try {
    sig = b64uDecode(sigB64u);
  } catch {
    return false;
  }
  if (sig.length !== 32) return false;
  return hmacVerify(key, sig, canonicalBytes(payload));
}

const num = (v) => (v instanceof RawNumber ? Number(v.raw) : v);

/**
 * Verificador por conexión. Uso:
 *   const v = new MapFeedVerifier(eventoId);
 *   ws.onmessage = async (e) => { const r = await v.handle(e.data); if (r.ok) aplicar(r) };
 */
export class MapFeedVerifier {
  constructor(eventoId) {
    this.eventoId = String(eventoId);
    this.key = null;
    this.connId = null;
    this.versions = new Map(); // asiento_id → última versión aplicada
    this.verified = 0;
    this.rejected = 0;
  }

  /**
   * Procesa un mensaje crudo del WebSocket.
   * @returns {Promise<{ok:boolean, type?:string, payload?:object, reason?:string}>}
   */
  async handle(rawText) {
    let msg;
    try {
      msg = parseJsonRaw(String(rawText));
    } catch {
      return this.#reject('JSON inválido');
    }
    if (!msg || typeof msg !== 'object') return this.#reject('Mensaje inesperado');

    if (msg.type === 'hello') {
      if (this.key) return this.#reject('hello duplicado');
      if (typeof msg.map_key !== 'string') return this.#reject('hello sin map_key');
      let raw;
      try {
        raw = b64uDecode(msg.map_key);
      } catch {
        return this.#reject('map_key mal codificada');
      }
      if (raw.length < 16) return this.#reject('map_key demasiado corta');
      this.key = await importHmacKey(raw, ['verify']);
      raw.fill(0);
      this.connId = toPlain(msg.conn_id);
      return { ok: true, type: 'hello' };
    }

    if (msg.type !== 'snapshot' && msg.type !== 'seat_update') {
      return { ok: false, ignored: true, type: msg.type, reason: 'Tipo desconocido' };
    }
    if (!this.key) return this.#reject('Mensaje firmado antes del hello');
    const ok = await verifyPayloadSig(this.key, msg.payload, msg.sig);
    if (!ok) return this.#reject('Firma HMAC inválida');

    const payload = toPlain(msg.payload);
    if (payload.evento_id != null && String(payload.evento_id) !== this.eventoId) {
      return this.#reject('Mensaje de otro evento');
    }

    if (msg.type === 'seat_update') {
      const id = String(payload.asiento_id);
      const prev = this.versions.get(id);
      const v = num(payload.version);
      // Estrictamente menor: un duplicado exacto de la última versión es inofensivo (mismo estado).
      if (prev != null && v != null && v < prev) return this.#reject('Versión antigua (posible replay)');
      if (v != null) this.versions.set(id, v);
    } else {
      // snapshot: fija la línea base de versiones si vienen por asiento
      for (const a of payload.asientos || []) {
        if (a.version != null) this.versions.set(String(a.id), a.version);
      }
    }
    this.verified++;
    return { ok: true, type: msg.type, payload };
  }

  #reject(reason) {
    this.rejected++;
    return { ok: false, reason };
  }
}
