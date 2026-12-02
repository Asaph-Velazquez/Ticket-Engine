/**
 * Integración general: cliente del Módulo 1 (Auth + PKI) para el validador de puertas.
 *
 *  - Login de operadores:   POST {M1}/auth/login  -> access_token (JWT ES256, 15 min) + refresh_token
 *  - Verificación del JWT:  JWKS de M1 (solo ES256, kid conocido, iss/aud exactos, exp/nbf ±60 s)
 *  - Revalidación:          POST {M1}/auth/refresh (rotativo), POST {M1}/auth/logout
 *  - Escáneres:             POST {M1}/devices/enroll (código de un solo uso + CSR P-256)
 *                           GET  {M1}/pki/ca-chain y {M1}/pki/crl (cadena y revocación offline)
 *
 * Variables (todas opcionales salvo M1_BASE_URL, que activa la integración):
 *   M1_BASE_URL            p. ej. http://m1-auth:8000 (vacía = modo demo con usuarios locales de M6)
 *   M1_JWKS_URL            por defecto {M1_BASE_URL}/.well-known/jwks.json
 *   M1_ISSUER              por defecto https://auth.boletera.local
 *   M1_AUDIENCE            por defecto boletera-api
 *   M1_ALLOWED_ROLES       por defecto staff,admin
 *   M1_TIMEOUT_MS          por defecto 5000
 *   M1_DEVICE_CA_CN        por defecto "Boletera M1 Intermedia de Dispositivos"
 *   M1_CA_ROOT_SHA256      huella SHA-256 (hex, con o sin ':') de la raíz esperada; vacía = confiar en M1
 *   M1_CRL_TTL_SECONDS     vigencia de la CRL en caché, por defecto 300 (lo mismo que su Cache-Control)
 *
 * Sin dependencias: Node >= 18 (fetch global, crypto.X509Certificate, JWK en createPublicKey).
 */
const crypto = require('crypto');

const LEEWAY_SEC = 60;
const JWKS_TTL_MS = 10 * 60 * 1000;
const JWKS_MIN_REFRESH_MS = 30 * 1000;
const CHAIN_TTL_MS = 60 * 60 * 1000;
const CRL_TTL_MS = Math.max(10, parseInt(process.env.M1_CRL_TTL_SECONDS || '300', 10)) * 1000;
const OID_CLIENT_AUTH = '1.3.6.1.5.5.7.3.2';

function cfg() {
  const base = (process.env.M1_BASE_URL || '').trim().replace(/\/+$/, '');
  return {
    base,
    jwksUrl: (process.env.M1_JWKS_URL || '').trim() || (base ? `${base}/.well-known/jwks.json` : ''),
    issuer: process.env.M1_ISSUER || 'https://auth.boletera.local',
    audience: process.env.M1_AUDIENCE || 'boletera-api',
    allowedRoles: (process.env.M1_ALLOWED_ROLES || 'staff,admin')
      .split(',')
      .map((r) => r.trim().toLowerCase())
      .filter(Boolean),
    timeoutMs: parseInt(process.env.M1_TIMEOUT_MS || '5000', 10),
    deviceCaCn: process.env.M1_DEVICE_CA_CN || 'Boletera M1 Intermedia de Dispositivos',
    rootPin: (process.env.M1_CA_ROOT_SHA256 || '').replace(/[^0-9a-fA-F]/g, '').toUpperCase(),
  };
}

function isEnabled() {
  return Boolean(cfg().base);
}

class M1Error extends Error {
  constructor(message, { status = 502, code = 'M1_ERROR', retryAfter = null } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.retryAfter = retryAfter;
  }
}

async function m1Fetch(path, { method = 'GET', body, token, accept = 'application/json' } = {}) {
  const { base, timeoutMs } = cfg();
  if (!base) throw new M1Error('Integración con M1 deshabilitada', { status: 503, code: 'M1_DISABLED' });
  const url = /^https?:\/\//.test(path) ? path : `${base}${path}`;
  const headers = { Accept: accept };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  if (token) headers.Authorization = `Bearer ${token}`;
  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new M1Error(`M1 no responde (${err.name === 'TimeoutError' ? 'tiempo agotado' : err.message})`, {
      status: 503,
      code: 'M1_UNAVAILABLE',
    });
  }
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    /* respuesta no JSON (PEM) */
  }
  return { status: res.status, ok: res.ok, json, text, headers: res.headers };
}

function problemDetail(r, fallback) {
  return (r.json && (r.json.detail || r.json.title)) || fallback;
}

// ---------------------------------------------------------------------------------------------
// JWT de M1 (ES256 + JWKS)
// ---------------------------------------------------------------------------------------------
const jwksCache = { keys: new Map(), fetchedAt: 0, inflight: null };

async function refreshJwks(force = false) {
  const now = Date.now();
  if (!force && jwksCache.keys.size && now - jwksCache.fetchedAt < JWKS_TTL_MS) return;
  if (force && now - jwksCache.fetchedAt < JWKS_MIN_REFRESH_MS && jwksCache.keys.size) return;
  if (jwksCache.inflight) return jwksCache.inflight;
  jwksCache.inflight = (async () => {
    try {
      const r = await m1Fetch(cfg().jwksUrl);
      if (!r.ok || !Array.isArray(r.json?.keys)) {
        throw new M1Error(`JWKS de M1 inválido (HTTP ${r.status})`, { code: 'M1_JWKS' });
      }
      const keys = new Map();
      for (const jwk of r.json.keys) {
        if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || !jwk.kid || (jwk.alg && jwk.alg !== 'ES256')) continue;
        keys.set(jwk.kid, crypto.createPublicKey({ key: { kty: 'EC', crv: 'P-256', x: jwk.x, y: jwk.y }, format: 'jwk' }));
      }
      jwksCache.keys = keys;
      jwksCache.fetchedAt = Date.now();
    } finally {
      jwksCache.inflight = null;
    }
  })();
  return jwksCache.inflight;
}

function b64urlJson(part) {
  return JSON.parse(Buffer.from(part, 'base64url').toString('utf8'));
}

/**
 * Verifica un access token de M1. Devuelve los claims o lanza M1Error(401).
 */
async function verifyAccessToken(token) {
  const { issuer, audience } = cfg();
  const parts = String(token || '').split('.');
  if (parts.length !== 3) throw new M1Error('JWT de M1 mal formado', { status: 401, code: 'M1_TOKEN_INVALID' });
  let header;
  let claims;
  try {
    header = b64urlJson(parts[0]);
    claims = b64urlJson(parts[1]);
  } catch {
    throw new M1Error('JWT de M1 mal formado', { status: 401, code: 'M1_TOKEN_INVALID' });
  }
  if (header.alg !== 'ES256' || typeof header.kid !== 'string') {
    throw new M1Error('JWT de M1 con algoritmo o kid no permitido', { status: 401, code: 'M1_TOKEN_INVALID' });
  }
  await refreshJwks(false);
  let key = jwksCache.keys.get(header.kid);
  if (!key) {
    await refreshJwks(true); // rotación de llaves en M1
    key = jwksCache.keys.get(header.kid);
  }
  if (!key) throw new M1Error('kid desconocido en el JWKS de M1', { status: 401, code: 'M1_TOKEN_INVALID' });

  const sig = Buffer.from(parts[2], 'base64url');
  const okSig =
    sig.length === 64 &&
    crypto.verify('sha256', Buffer.from(`${parts[0]}.${parts[1]}`), { key, dsaEncoding: 'ieee-p1363' }, sig);
  if (!okSig) throw new M1Error('Firma ES256 del JWT de M1 inválida', { status: 401, code: 'M1_TOKEN_INVALID' });

  const now = Math.floor(Date.now() / 1000);
  const audOk = Array.isArray(claims.aud) ? claims.aud.includes(audience) : claims.aud === audience;
  if (claims.iss !== issuer) throw new M1Error('iss del JWT de M1 no coincide', { status: 401, code: 'M1_TOKEN_INVALID' });
  if (!audOk) throw new M1Error('aud del JWT de M1 no coincide', { status: 401, code: 'M1_TOKEN_INVALID' });
  if (typeof claims.exp !== 'number' || now > claims.exp + LEEWAY_SEC) {
    throw new M1Error('JWT de M1 expirado', { status: 401, code: 'M1_TOKEN_EXPIRED' });
  }
  if (typeof claims.nbf === 'number' && now + LEEWAY_SEC < claims.nbf) {
    throw new M1Error('JWT de M1 aún no válido (nbf)', { status: 401, code: 'M1_TOKEN_INVALID' });
  }
  if (typeof claims.sub !== 'string' || !claims.sub || typeof claims.role !== 'string') {
    throw new M1Error('JWT de M1 sin sub o role', { status: 401, code: 'M1_TOKEN_INVALID' });
  }
  return claims;
}

function isRoleAllowed(role) {
  return cfg().allowedRoles.includes(String(role || '').toLowerCase());
}

// ---------------------------------------------------------------------------------------------
// Endpoints de cuentas de M1
// ---------------------------------------------------------------------------------------------
function pairFrom(r) {
  if (!r.json?.access_token || !r.json?.refresh_token) {
    throw new M1Error('Respuesta de M1 sin tokens', { code: 'M1_BAD_RESPONSE' });
  }
  return { accessToken: r.json.access_token, refreshToken: r.json.refresh_token, expiresIn: r.json.expires_in };
}

async function login(email, password) {
  const r = await m1Fetch('/auth/login', { method: 'POST', body: { email, password } });
  if (r.status === 200) return pairFrom(r);
  if (r.status === 401 || r.status === 422) {
    throw new M1Error('Correo o contraseña incorrectos.', { status: 401, code: 'INVALID_CREDENTIALS' });
  }
  if (r.status === 429) {
    throw new M1Error(problemDetail(r, 'Demasiados intentos en M1; espera un momento.'), {
      status: 429,
      code: 'M1_RATE_LIMITED',
      retryAfter: r.headers.get('retry-after'),
    });
  }
  throw new M1Error(`M1 respondió HTTP ${r.status} al iniciar sesión`, { code: 'M1_BAD_RESPONSE' });
}

async function refresh(refreshToken) {
  const r = await m1Fetch('/auth/refresh', { method: 'POST', body: { refresh_token: refreshToken } });
  if (r.status === 200) return pairFrom(r);
  if (r.status === 401 || r.status === 422) {
    throw new M1Error(problemDetail(r, 'Sesión de M1 revocada'), { status: 401, code: 'M1_SESSION_REVOKED' });
  }
  throw new M1Error(`M1 respondió HTTP ${r.status} al renovar la sesión`, { code: 'M1_BAD_RESPONSE' });
}

async function logout(accessToken, refreshToken) {
  const r = await m1Fetch('/auth/logout', {
    method: 'POST',
    token: accessToken,
    body: { refresh_token: refreshToken },
  });
  return r.status === 204 || r.status === 200;
}

async function getMe(accessToken) {
  const r = await m1Fetch('/auth/me', { token: accessToken });
  if (r.status !== 200 || !r.json) {
    throw new M1Error(`M1 respondió HTTP ${r.status} en /auth/me`, { status: r.status === 401 ? 401 : 502 });
  }
  return r.json; // { id, email, nombre, role, status, idh, created_at }
}

// ---------------------------------------------------------------------------------------------
// DER mínimo (CSR PKCS#10 y lectura de CRL)
// ---------------------------------------------------------------------------------------------
function derLen(n) {
  if (n < 0x80) return Buffer.from([n]);
  const bytes = [];
  while (n > 0) {
    bytes.unshift(n & 0xff);
    n >>= 8;
  }
  return Buffer.from([0x80 | bytes.length, ...bytes]);
}
function tlv(tag, content) {
  return Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
}
function derOid(oid) {
  const p = oid.split('.').map(Number);
  const out = [40 * p[0] + p[1]];
  for (const v of p.slice(2)) {
    const stack = [v & 0x7f];
    let x = Math.floor(v / 128);
    while (x > 0) {
      stack.unshift((x & 0x7f) | 0x80);
      x = Math.floor(x / 128);
    }
    out.push(...stack);
  }
  return tlv(0x06, Buffer.from(out));
}
const seq = (...items) => tlv(0x30, Buffer.concat(items));

/**
 * CSR PKCS#10 (ECDSA P-256 + SHA-256) con CN. Lo usa un cliente Node (pruebas o escáner sin WebCrypto).
 */
function buildCsrPem(privateKey, commonName) {
  const key = typeof privateKey === 'string' ? crypto.createPrivateKey(privateKey) : privateKey;
  const spki = crypto.createPublicKey(key).export({ type: 'spki', format: 'der' });
  const name = seq(tlv(0x31, seq(derOid('2.5.4.3'), tlv(0x0c, Buffer.from(String(commonName), 'utf8')))));
  const cri = seq(tlv(0x02, Buffer.from([0])), name, spki, Buffer.from([0xa0, 0x00]));
  const sig = crypto.sign('sha256', cri, { key, dsaEncoding: 'der' });
  const csr = seq(cri, seq(derOid('1.2.840.10045.4.3.2')), tlv(0x03, Buffer.concat([Buffer.from([0]), sig])));
  const b64 = csr.toString('base64').match(/.{1,64}/g).join('\n');
  return `-----BEGIN CERTIFICATE REQUEST-----\n${b64}\n-----END CERTIFICATE REQUEST-----\n`;
}

function readTlv(buf, offset) {
  const tag = buf[offset];
  let len = buf[offset + 1];
  let hdr = 2;
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4) throw new Error('Longitud DER no soportada');
    len = 0;
    for (let i = 0; i < n; i += 1) len = len * 256 + buf[offset + 2 + i];
    hdr += n;
  }
  const start = offset + hdr;
  const end = start + len;
  if (end > buf.length) throw new Error('DER truncado');
  return { tag, start, end, raw: buf.subarray(offset, end), content: buf.subarray(start, end) };
}
function children(buf) {
  const out = [];
  let off = 0;
  while (off < buf.length) {
    const t = readTlv(buf, off);
    out.push(t);
    off = t.end;
  }
  return out;
}
function derTime(t) {
  const s = t.content.toString('ascii');
  const m = t.tag === 0x17 ? s.match(/^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/) : s.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/);
  if (!m) return null;
  let year = Number(m[1]);
  if (t.tag === 0x17) year += year < 50 ? 2000 : 1900;
  return Date.UTC(year, Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
}
function normSerial(hexOrBuf) {
  const hex = Buffer.isBuffer(hexOrBuf) ? hexOrBuf.toString('hex') : String(hexOrBuf);
  return hex.toLowerCase().replace(/[^0-9a-f]/g, '').replace(/^0+(?=.)/, '');
}

/** Lee una CRL DER: verifica su firma con issuerKey y devuelve { serials:Set, thisUpdate, nextUpdate }. */
function parseCrl(der, issuerKey) {
  const outer = readTlv(der, 0);
  const [tbs, , sigBits] = children(outer.content);
  const sig = sigBits.content.subarray(1);
  if (!crypto.verify('sha256', tbs.raw, { key: issuerKey, dsaEncoding: 'der' }, sig)) return null;
  const parts = children(tbs.content);
  let i = 0;
  if (parts[i].tag === 0x02) i += 1; // version
  i += 2; // signature AlgorithmIdentifier + issuer Name
  const thisUpdate = derTime(parts[i]);
  i += 1;
  let nextUpdate = null;
  if (parts[i] && (parts[i].tag === 0x17 || parts[i].tag === 0x18)) {
    nextUpdate = derTime(parts[i]);
    i += 1;
  }
  const serials = new Set();
  if (parts[i] && parts[i].tag === 0x30) {
    for (const entry of children(parts[i].content)) {
      const [serial] = children(entry.content);
      serials.add(normSerial(serial.content));
    }
  }
  return { serials, thisUpdate, nextUpdate };
}

function pemBlocks(pem, label) {
  const re = new RegExp(`-----BEGIN ${label}-----([\\s\\S]*?)-----END ${label}-----`, 'g');
  const out = [];
  let m;
  while ((m = re.exec(pem)) !== null) out.push(Buffer.from(m[1].replace(/\s+/g, ''), 'base64'));
  return out;
}

// ---------------------------------------------------------------------------------------------
// PKI de M1: cadena, CRL y certificados de dispositivo
// ---------------------------------------------------------------------------------------------
const chainCache = { certs: null, fetchedAt: 0 };
const crlCache = { serials: null, fetchedAt: 0, inflight: null, lastError: null };

function subjectCn(cert) {
  const m = String(cert.subject).match(/(?:^|\n)CN=([^\n]+)/);
  return m ? m[1].trim() : null;
}

async function getCaChain(force = false) {
  if (!force && chainCache.certs && Date.now() - chainCache.fetchedAt < CHAIN_TTL_MS) return chainCache.certs;
  const r = await m1Fetch('/pki/ca-chain', { accept: 'application/x-pem-file' });
  if (!r.ok) throw new M1Error(`M1 respondió HTTP ${r.status} en /pki/ca-chain`, { code: 'M1_PKI' });
  const certs = pemBlocks(r.text, 'CERTIFICATE').map((der) => new crypto.X509Certificate(der));
  const roots = certs.filter((c) => c.checkIssued(c) && c.verify(c.publicKey));
  if (roots.length !== 1) throw new M1Error('La cadena de M1 no trae una raíz autofirmada única', { code: 'M1_PKI' });
  const { rootPin } = cfg();
  if (rootPin && roots[0].fingerprint256.replace(/:/g, '').toUpperCase() !== rootPin) {
    throw new M1Error('La raíz de la cadena de M1 no coincide con M1_CA_ROOT_SHA256', { code: 'M1_PKI' });
  }
  chainCache.certs = { all: certs, root: roots[0] };
  chainCache.fetchedAt = Date.now();
  return chainCache.certs;
}

async function getDeviceCa() {
  const { all, root } = await getCaChain();
  const ca = all.find((c) => subjectCn(c) === cfg().deviceCaCn);
  if (!ca || !ca.checkIssued(root) || !ca.verify(root.publicKey)) {
    throw new M1Error('Intermedia de dispositivos de M1 ausente o no firmada por la raíz', { code: 'M1_PKI' });
  }
  return ca;
}

async function refreshCrl() {
  if (crlCache.inflight) return crlCache.inflight;
  crlCache.inflight = (async () => {
    try {
      const ca = await getDeviceCa();
      const r = await m1Fetch('/pki/crl', { accept: 'application/pkix-crl' });
      if (!r.ok) throw new M1Error(`M1 respondió HTTP ${r.status} en /pki/crl`, { code: 'M1_PKI' });
      let found = null;
      for (const der of pemBlocks(r.text, 'X509 CRL')) {
        const parsed = parseCrl(der, ca.publicKey); // solo la CRL firmada por la intermedia de dispositivos
        if (parsed) found = parsed;
      }
      if (!found) throw new M1Error('M1 no publicó una CRL válida de dispositivos', { code: 'M1_PKI' });
      if (found.nextUpdate && Date.now() > found.nextUpdate) {
        console.warn('[M1] La CRL de dispositivos está vencida (nextUpdate en el pasado).');
      }
      crlCache.serials = found.serials;
      crlCache.fetchedAt = Date.now();
      crlCache.lastError = null;
    } catch (err) {
      crlCache.lastError = err.message;
      throw err;
    } finally {
      crlCache.inflight = null;
    }
  })();
  return crlCache.inflight;
}

/**
 * ¿Está revocado el certificado? Usa la CRL en caché (5 min). Si M1 no responde y ya había CRL,
 * usa la última conocida; si nunca se obtuvo, lanza (falla cerrado al enrolar/iniciar sesión).
 */
async function isSerialRevoked(serial) {
  if (!crlCache.serials || Date.now() - crlCache.fetchedAt > CRL_TTL_MS) {
    try {
      await refreshCrl();
    } catch (err) {
      if (!crlCache.serials) throw err;
      console.warn(`[M1] CRL no actualizada, se usa la última conocida: ${err.message}`);
    }
  }
  return crlCache.serials.has(normSerial(serial));
}

/**
 * Valida un certificado de dispositivo emitido por M1: cadena hasta la raíz, vigencia,
 * EKU clientAuth, CN device-<uuid> y que no esté en la CRL.
 */
async function verifyDeviceCertificate(certPem) {
  let cert;
  try {
    cert = new crypto.X509Certificate(String(certPem || ''));
  } catch {
    throw new M1Error('Certificado de dispositivo ilegible', { status: 401, code: 'DEVICE_INVALID' });
  }
  const ca = await getDeviceCa();
  if (!cert.checkIssued(ca) || !cert.verify(ca.publicKey)) {
    throw new M1Error('El certificado no lo emitió la intermedia de dispositivos de M1', { status: 401, code: 'DEVICE_INVALID' });
  }
  const now = Date.now();
  if (now < Date.parse(cert.validFrom) || now > Date.parse(cert.validTo)) {
    throw new M1Error('Certificado de dispositivo fuera de vigencia', { status: 401, code: 'DEVICE_INVALID' });
  }
  const eku = Array.isArray(cert.keyUsage) ? cert.keyUsage : [];
  if (!eku.includes(OID_CLIENT_AUTH)) {
    throw new M1Error('El certificado no es de autenticación de cliente', { status: 401, code: 'DEVICE_INVALID' });
  }
  const cn = subjectCn(cert);
  if (!cn || !/^device-[0-9a-f-]{36}$/i.test(cn)) {
    throw new M1Error('CN de dispositivo inesperado', { status: 401, code: 'DEVICE_INVALID' });
  }
  const serial = normSerial(cert.serialNumber);
  if (await isSerialRevoked(serial)) {
    throw new M1Error('El dispositivo fue revocado en M1', { status: 401, code: 'DEVICE_REVOKED' });
  }
  return { cert, deviceId: cn.slice('device-'.length), commonName: cn, serial, notAfter: cert.validTo };
}

/** Firma ES256 del dispositivo (P1363 base64url, la que produce WebCrypto; también acepta DER). */
function verifyDeviceSignature(cert, message, signatureB64u) {
  const sig = Buffer.from(String(signatureB64u || ''), 'base64url');
  if (!sig.length) return false;
  try {
    return crypto.verify('sha256', Buffer.from(message, 'utf8'), {
      key: cert.publicKey,
      dsaEncoding: sig.length === 64 ? 'ieee-p1363' : 'der',
    }, sig);
  } catch {
    return false;
  }
}

/** Reenvía el enrolamiento a M1 y comprueba que el certificado corresponda al CSR enviado. */
async function enrollDevice(code, csrPem) {
  const r = await m1Fetch('/devices/enroll', { method: 'POST', body: { code, csr_pem: csrPem } });
  if (r.status === 400 || r.status === 422) {
    throw new M1Error(problemDetail(r, 'Código de enrolamiento o CSR inválido'), { status: 400, code: 'ENROLL_REJECTED' });
  }
  if (r.status !== 201 && r.status !== 200) {
    throw new M1Error(`M1 respondió HTTP ${r.status} al enrolar`, { code: 'M1_BAD_RESPONSE' });
  }
  const cert = new crypto.X509Certificate(r.json.certificate_pem);
  const csrSpki = crypto
    .createPublicKey({ key: extractCsrSpki(csrPem), format: 'der', type: 'spki' })
    .export({ type: 'spki', format: 'der' });
  if (!cert.publicKey.export({ type: 'spki', format: 'der' }).equals(csrSpki)) {
    throw new M1Error('El certificado de M1 no corresponde a la llave del CSR', { code: 'M1_BAD_RESPONSE' });
  }
  return r.json; // { device_id, nombre, cert_serial, certificate_pem, ca_chain_pem, enrolled_at }
}

function extractCsrSpki(csrPem) {
  const [der] = pemBlocks(String(csrPem), 'CERTIFICATE REQUEST');
  if (!der) throw new M1Error('CSR PEM inválido', { status: 400, code: 'ENROLL_REJECTED' });
  const cri = children(readTlv(der, 0).content)[0];
  const [, , spki] = children(cri.content);
  return spki.raw;
}

function status() {
  const c = cfg();
  return {
    enabled: Boolean(c.base),
    baseUrl: c.base || null,
    issuer: c.issuer,
    audience: c.audience,
    allowedRoles: c.allowedRoles,
    jwksKeys: jwksCache.keys.size,
    jwksFetchedAt: jwksCache.fetchedAt ? new Date(jwksCache.fetchedAt).toISOString() : null,
    crlFetchedAt: crlCache.fetchedAt ? new Date(crlCache.fetchedAt).toISOString() : null,
    crlRevokedDevices: crlCache.serials ? crlCache.serials.size : null,
    crlLastError: crlCache.lastError,
  };
}

module.exports = {
  M1Error,
  isEnabled,
  isRoleAllowed,
  verifyAccessToken,
  refreshJwks,
  login,
  refresh,
  logout,
  getMe,
  enrollDevice,
  verifyDeviceCertificate,
  verifyDeviceSignature,
  isSerialRevoked,
  buildCsrPem,
  status,
};
