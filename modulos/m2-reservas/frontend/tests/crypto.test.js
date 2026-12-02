/**
 * Pruebas de los helpers criptográficos del navegador contra referencias en Python (`cryptography`).
 * Ejecutar: `npm test` (usa node:test, sin dependencias extra; Node ≥ 20 trae WebCrypto global).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { canonicalJson, parseJsonRaw, pythonFloatRepr, toPlain } from '../src/crypto/canonical.js';
import { b64Encode, b64uDecode, b64uEncode, fromUtf8, utf8 } from '../src/crypto/encoding.js';
import { aesGcmDecrypt, hkdfAesKey, orderAad, sealOrder, startHandshake } from '../src/crypto/ecdh-aesgcm.js';
import { MapFeedVerifier } from '../src/crypto/hmac.js';
import { importEs256PublicJwk, verifyTicketJws } from '../src/crypto/jws.js';
import { buildQrContent, generateDynamicQr, importSessionKey, parseQrContent, qrMac, qrWindow } from '../src/crypto/qr.js';
import { buildDeviceCsr, deviceAuthHeaders, generateDeviceKeyPair } from '../src/crypto/device.js';
import { generateVaultKey, openRecord, sealRecord } from '../src/crypto/storage.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const py = (cmd, input = {}) =>
  JSON.parse(execFileSync('python3', ['-I', path.join(here, 'py', 'ref.py'), cmd], { input: JSON.stringify(input), encoding: 'utf8' }));

test('JSON canónico idéntico a json.dumps(sort_keys, separators, ensure_ascii=False)', () => {
  const texts = [
    '{"b": 1, "a": [3, 2, {"z": null, "y": true}], "ñ": "Balcón — “VIP”", "ts": 1700000000.25}',
    '{"evento_id": "e1", "version": 12, "ts": 1732467600.123456, "x": 1.0, "y": 1e-05, "z": 1e16, "neg": -0.5}',
    '{"ctrl": "a\\nb\\t\\u0001\\"q\\"\\\\", "emoji": "\\ud83c\\udfab", "\\u00e9": 1, "e": 2, "Z": 3}',
  ];
  const { canonical } = py('canonical', { texts });
  texts.forEach((t, i) => assert.equal(canonicalJson(parseJsonRaw(t)), canonical[i]));
  // Objetos construidos en JS (enteros y cadenas) también coinciden
  assert.equal(canonicalJson({ v: 1, b: 'á', a: [1, 2] }), '{"a":[1,2],"b":"á","v":1}');
});

test('repr(float) de Python reproducido para números JS', () => {
  const floats = [0.1, 1.5, 1e-5, 0.0001, 123456.789, 1e16 + 2, 1.7e308, 5e-324, -2.5e-7, 1732467600.5, 0.30000000000000004];
  const { reprs } = py('canonical', { texts: [], floats });
  floats.forEach((f, i) => {
    const expected = reprs[i];
    if (Number.isInteger(f)) return; // los enteros JS se serializan como int
    assert.equal(pythonFloatRepr(f), expected, `repr(${f})`);
  });
});

test('ECDH P-256 + HKDF-SHA256 + AES-256-GCM interoperan con M3 (Python)', async () => {
  const { keyPair, clientPublicKey, clientPublicKeyBytes } = await startHandshake();
  assert.equal(clientPublicKeyBytes.length, 65);
  assert.equal(clientPublicKeyBytes[0], 0x04);
  const hs = py('ecdh_server', { client_public_key: clientPublicKey });
  const order = { lock_token: 'abc.def', email: 'comprador@ejemplo.mx', tipo_boleto: 'general', cantidad: 2 };
  const userId = '7f6c1e2a-0000-4000-8000-000000000001';
  const sealed = await sealOrder({ keyPair, handshake: hs, userId, order });
  assert.equal(b64uDecode(sealed.iv).length, 12);
  const { plaintext } = py('aesgcm_decrypt', { key_hex: hs.key_hex, iv: sealed.iv, ciphertext: sealed.ciphertext, aad: `${hs.handshake_id}|${userId}` });
  assert.deepEqual(JSON.parse(plaintext), order);

  // Otra AAD (otro usuario) ⇒ el servidor no puede descifrar
  assert.throws(() => py('aesgcm_decrypt', { key_hex: hs.key_hex, iv: sealed.iv, ciphertext: sealed.ciphertext, aad: `${hs.handshake_id}|otro` }));

  // Round-trip local con una K conocida
  const ikm = utf8('x'.repeat(32));
  const k = await hkdfAesKey(ikm, new Uint8Array(32));
  const aad = orderAad('h', 'u');
  const { aesGcmEncrypt } = await import('../src/crypto/ecdh-aesgcm.js');
  const ct = await aesGcmEncrypt(k, utf8('hola'), aad);
  assert.equal(fromUtf8(await aesGcmDecrypt(k, ct.iv, ct.ciphertext, aad)), 'hola');
  await assert.rejects(aesGcmDecrypt(k, ct.iv, ct.ciphertext, orderAad('h', 'v')));
});

test('MAC del QR dinámico coincide con la referencia de M5/M6', async () => {
  const ref = {
    qr_master_key: 'sF8QzBg9jAwg8g1Ku221ckyOKhJxrFnVShv5IprGiRc=',
    session_id: b64uEncode(utf8('0123456789abcdef')),
    identity_hash: 'a'.repeat(64),
    exp: 1764000000,
    ticket_id: '3b1d6c1e-5f1a-4b7e-9d7a-2c9b8e0f1a2b',
    w: qrWindow(Date.UTC(2026, 11, 8, 19, 0, 7)),
    jws: 'aaa.bbb.ccc',
  };
  const out = py('qr', ref);
  const key = await importSessionKey(out.sk_session);
  assert.equal(await qrMac(key, ref.ticket_id, ref.w), out.mac);
  const built = buildQrContent({ jws: ref.jws, sessionId: ref.session_id, exp: ref.exp, w: ref.w, mac: out.mac });
  assert.equal(built, out.content);
  const parsed = parseQrContent(built);
  assert.equal(parsed.w, ref.w);
  assert.equal(parsed.mac, out.mac);

  // generateDynamicQr usa la ventana del reloj dado
  const nowMs = ref.w * 15000 + 3000;
  const dyn = await generateDynamicQr({ sessionKey: key, ticketId: ref.ticket_id, jws: ref.jws, sessionId: ref.session_id, exp: ref.exp }, nowMs);
  assert.equal(dyn.content, out.content);
  assert.equal(dyn.msLeft, 12000);
});

test('JWS ES256 firmado en Python se verifica en el navegador; alterado se rechaza', async () => {
  const payload = {
    v: 1, iss: 'boletos-emisor', aud: 'boletos-acceso', jti: 't-1', sub: 'f'.repeat(64),
    evt: { id: 'e1', nombre: 'Noche de Jazz ESCOM', fecha: '2026-12-08', inicio: '19:00' },
    seat: { id: 's1', zona: 'PLATEA', fila: 'A', numero: 7 },
    pay: { orden_id: 'o1', payment_intent_id: 'pi_sim_1' },
    iat: 1700000000, nbf: 1700000000, exp: 4102444800,
  };
  const { jws, jwk, kid, payload_hash } = py('jws', { payload });
  const key = await importEs256PublicJwk(jwk);
  const ok = await verifyTicketJws(jws, key, { kid });
  assert.equal(ok.valid, true, ok.reason);
  assert.equal(ok.payloadHash, payload_hash);
  assert.equal(ok.payload.seat.numero, 7);

  // Cambiar el asiento (re-codificando el payload) invalida la firma
  const [h, , s] = jws.split('.');
  const forged = `${h}.${b64uEncode(utf8(JSON.stringify({ ...payload, seat: { ...payload.seat, numero: 8 } })))}.${s}`;
  const bad = await verifyTicketJws(forged, key, { kid });
  assert.equal(bad.valid, false);
  assert.equal(bad.signatureValid, false);

  // kid distinto ⇒ no se confía; alg "none" ⇒ rechazado
  assert.equal((await verifyTicketJws(jws, key, { kid: 'otro' })).valid, false);
  const none = `${b64uEncode(utf8('{"alg":"none","typ":"boleto+jws"}'))}.${jws.split('.')[1]}.`;
  assert.equal((await verifyTicketJws(none, key)).valid, false);
});

test('Mapa en vivo: HMAC por conexión verificado; mensajes alterados o viejos se rechazan', async () => {
  const eventoId = 'evt-9';
  const messages = [
    ['snapshot', { evento_id: eventoId, version: 41, ts: 1732467600.731, asientos: [{ id: 'a1', estado: 'DISPONIBLE' }, { id: 'a2', estado: 'VENDIDO' }] }],
    ['seat_update', { evento_id: eventoId, asiento_id: 'a1', estado: 'BLOQUEADO', version: 5, ts: 1732467601.5 }],
    ['seat_update', { evento_id: eventoId, asiento_id: 'a1', estado: 'DISPONIBLE', version: 3, ts: 1732467602.0 }],
    ['seat_update', { evento_id: eventoId, asiento_id: 'a3', estado: 'BLOQUEADO', version: 2, ts: 1732467603.25, nota: 'Balcón ñ' }],
  ];
  const ref = py('map', { map_hmac_key: 'c5AetpdBGeij1USBxWzzIGpTkS0m5Mc6IhG4xAExIxY=', conn_id: 'c-123', evento_id: eventoId, messages });
  for (const transport of [ref.messages, ref.messages_compact]) {
    const v = new MapFeedVerifier(eventoId);
    const results = [];
    for (const m of transport) results.push(await v.handle(m));
    assert.equal(results[0].ok, true); // hello
    assert.equal(results[1].ok, true); // snapshot
    assert.equal(results[1].payload.asientos[1].estado, 'VENDIDO');
    assert.equal(results[2].ok, true); // v5
    assert.equal(results[3].ok, false); // v3 < v5 ⇒ replay
    assert.equal(results[4].ok, true, results[4].reason); // float con .25 y texto no ASCII
    // Alterar el estado sin re-firmar ⇒ rechazado
    const tampered = transport[2].replace('BLOQUEADO', 'VENDIDO');
    assert.equal((await v.handle(tampered)).ok, false);
    assert.equal(v.rejected, 2);
  }
  // Sin hello no hay llave ⇒ todo firmado se rechaza
  const v2 = new MapFeedVerifier(eventoId);
  assert.equal((await v2.handle(ref.messages[1])).ok, false);
});

test('Firma del escáner (r‖s sobre timestamp.body) verificable por M6 y CSR válido', async () => {
  const keys = await generateDeviceKeyPair();
  assert.equal(keys.privateKey.extractable, false);
  const csrPem = await buildDeviceCsr(keys, 'Escáner Puerta 1');
  const csr = py('csr', { csr_pem: csrPem });
  assert.equal(csr.signature_valid, true);
  assert.equal(csr.curve, 'secp256r1');
  assert.equal(csr.cn, 'Escaner Puerta 1');
  assert.equal(csr.hash, 'sha256');

  // Certificado ficticio: solo importa que el header sea b64(DER); aquí se usa el DER del SPKI.
  const spki = new Uint8Array(await crypto.subtle.exportKey('spki', keys.publicKey));
  const fakePem = `-----BEGIN CERTIFICATE-----\n${b64Encode(spki)}\n-----END CERTIFICATE-----`;
  const body = JSON.stringify({ qr: 'B1~x~y~1~2~z', evento_id: 'e1' });
  const h = await deviceAuthHeaders({ privateKey: keys.privateKey, certificate_pem: fakePem }, body, 1764000000);
  assert.equal(h['X-Device-Timestamp'], '1764000000');
  assert.equal(h['X-Device-Cert'], b64Encode(spki));
  assert.equal(b64uDecode(h['X-Device-Signature']).length, 64);
  const ok = py('device_verify', { spki_b64: b64Encode(spki), timestamp: h['X-Device-Timestamp'], body, signature: h['X-Device-Signature'] });
  assert.equal(ok.ok, true);
  const bad = py('device_verify', { spki_b64: b64Encode(spki), timestamp: '1764000001', body, signature: h['X-Device-Signature'] });
  assert.equal(bad.ok, false);
});

test('Bóveda local: AES-GCM con AAD por ranura', async () => {
  const key = await generateVaultKey();
  assert.equal(key.extractable, false);
  const rec = await sealRecord(key, { ticket_id: 't1', jws: 'a.b.c' }, 'wallet|u1|t1');
  assert.deepEqual(await openRecord(key, rec, 'wallet|u1|t1'), { jws: 'a.b.c', ticket_id: 't1' });
  await assert.rejects(openRecord(key, rec, 'wallet|u2|t1'));
});

test('base64url tolerante y parser JSON estricto', () => {
  const bytes = new Uint8Array([251, 255, 191, 0, 1]);
  assert.equal(b64uEncode(bytes), '-_-_AAE');
  assert.deepEqual(b64uDecode('-_-_AAE'), bytes);
  assert.deepEqual(b64uDecode('+/+/AAE='), bytes);
  assert.throws(() => b64uDecode('**'));
  assert.throws(() => parseJsonRaw('{"a":1,}'));
  assert.deepEqual(toPlain(parseJsonRaw('{"a":[1.5,{"b":2}]}')), { a: [1.5, { b: 2 }] });
});
