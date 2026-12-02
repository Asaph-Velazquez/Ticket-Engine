// Verificación del JWS ES256 que emite el Módulo 4 (integración general).
import { webcrypto } from "node:crypto";
if (!globalThis.crypto) globalThis.crypto = webcrypto;
const { verifyJws, isCompactJws, toB64u, importPublicKeyJwk } = await import("../../src/js/cripto.js");

const enc = new TextEncoder();
let ok = 0, total = 0;
const check = (name, cond) => { total++; if (cond) ok++; console.log(`${cond ? "OK   " : "FALLO"} | JWS M4    | ${name}`); };

const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
const pub = await importPublicKeyJwk({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y });
const b64json = (o) => toB64u(enc.encode(JSON.stringify(o)));
async function jws(header, claims, key = pair.privateKey) {
  const input = `${b64json(header)}.${b64json(claims)}`;
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, enc.encode(input));
  return `${input}.${toB64u(sig)}`;
}
const claims = { iss: "ticket-engine", jti: "3f6c1d2e-0000-4000-8000-000000000001", seatId: "A-12", sub: "usr-1" };
const token = await jws({ alg: "ES256", typ: "JWT", kid: "k" }, claims);

check("token compacto reconocido", isCompactJws(token) && !isCompactJws("MEYCIQ...=="));
check("firma válida devuelve los claims", (await verifyJws(token, pub))?.jti === claims.jti);
const [h, , s] = token.split(".");
check("payload alterado -> null", (await verifyJws(`${h}.${b64json({ ...claims, seatId: "VIP-1" })}.${s}`, pub)) === null);
const other = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
check("firmado por otra llave -> null", (await verifyJws(await jws({ alg: "ES256" }, claims, other.privateKey), pub)) === null);
check("alg distinto de ES256 -> null", (await verifyJws(await jws({ alg: "HS256" }, claims), pub)) === null);

console.log(`\n${ok}/${total} pruebas correctas`);
if (ok !== total) process.exit(1);
