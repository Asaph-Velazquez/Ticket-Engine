/*
OBJETIVO:
Validar, sin librerías externas, que la llave de firma del Módulo 4 (Ticket Engine) está certificada
por la PKI del Módulo 1 y no ha sido revocada. WebCrypto no interpreta X.509: este archivo trae un
lector DER mínimo (certificados y CRL v2) y usa WebCrypto solo para ECDSA P-256 / SHA-256.

MODELO DE CONFIANZA:
- Ancla: la raíz de la TTP del Módulo 1, fijada por su huella SHA-256 (configuración, nunca la red).
- Cadena: certificado de M4 -> intermedia de Eventos -> raíz. Cada eslabón: firma ECDSA-SHA256,
  nombre del emisor, vigencia, BasicConstraints (CA) y KeyUsage keyCertSign en las CA.
- Certificado de M4: no CA, KeyUsage digitalSignature y EKU de firma de eventos (1.3.6.1.4.1.55555.1.1).
- Revocación: CRL v2 de la intermedia que emitió el certificado, con su firma verificada, vigente
  (nextUpdate + tolerancia) y sin el número de serie del certificado de M4.
- Opcional: la llave del certificado debe ser exactamente la JWK con la que se verifica el JWS.

Solo se aceptan llaves P-256 y firmas ecdsa-with-SHA256 (lo único que emite el Módulo 1).
Ninguna función lanza: verificarCadenaM4 devuelve { ok, codigo, motivo, ... }.

El mismo archivo se usa en el Módulo 6 (modulos/m6/backend/src/pkiCadena.mjs): mantenerlos iguales.
*/

export const EVENT_SIGNING_EKU = "1.3.6.1.4.1.55555.1.1";

const OID = {
  ecdsaSha256: "1.2.840.10045.4.3.2",
  ecPublicKey: "1.2.840.10045.2.1",
  p256: "1.2.840.10045.3.1.7",
  commonName: "2.5.4.3",
  basicConstraints: "2.5.29.19",
  keyUsage: "2.5.29.15",
  extKeyUsage: "2.5.29.37",
  subjectAltName: "2.5.29.17",
  subjectKeyId: "2.5.29.14",
  authorityKeyId: "2.5.29.35",
  crlNumber: "2.5.29.20",
};
// Extensiones que este verificador entiende; una extensión crítica desconocida invalida el certificado.
const KNOWN_CERT_EXTENSIONS = new Set([
  OID.basicConstraints, OID.keyUsage, OID.extKeyUsage, OID.subjectAltName, OID.subjectKeyId, OID.authorityKeyId,
]);

const MAX_CHAIN = 4;
const CLOCK_SKEW_MS = 5 * 60 * 1000;

export const CODIGO = Object.freeze({
  SIN_CONFIGURAR: "SIN_CONFIGURAR", // falta la huella de la raíz
  SIN_CADENA: "SIN_CADENA",         // M4 no publicó certificado
  FORMATO: "FORMATO",               // PEM/DER malformado o algoritmo no soportado
  ANCLA: "ANCLA",                   // la cadena no termina en la raíz fijada
  FIRMA: "FIRMA",                   // un eslabón no está firmado por su emisor
  VIGENCIA: "VIGENCIA",             // certificado vencido o aún no válido
  USO: "USO",                       // BasicConstraints / KeyUsage / EKU incorrectos
  CRL_AUSENTE: "CRL_AUSENTE",       // no hay CRL válida de la intermedia
  CRL_VENCIDA: "CRL_VENCIDA",       // CRL fuera de vigencia
  REVOCADO: "REVOCADO",             // el certificado de M4 aparece en la CRL
  LLAVE_DISTINTA: "LLAVE_DISTINTA", // el certificado es de otra llave
});

class PkiError extends Error {
  constructor(codigo, motivo, extra) { super(motivo); this.codigo = codigo; this.extra = extra; }
}
const fail = (codigo, motivo, extra = undefined) => { throw new PkiError(codigo, motivo, extra); };

// ---------------------------------------------------------------- DER
function readTlv(buf, pos) {
  if (pos + 2 > buf.length) fail(CODIGO.FORMATO, "DER truncado");
  const start = pos;
  const tag = buf[pos++];
  if ((tag & 0x1f) === 0x1f) fail(CODIGO.FORMATO, "Etiqueta DER no soportada");
  let len = buf[pos++];
  if (len & 0x80) {
    const n = len & 0x7f;
    if (n === 0 || n > 4) fail(CODIGO.FORMATO, "Longitud DER no válida");
    len = 0;
    for (let i = 0; i < n; i++) {
      if (pos >= buf.length) fail(CODIGO.FORMATO, "DER truncado");
      len = len * 256 + buf[pos++];
    }
    if (len < 0x80) fail(CODIGO.FORMATO, "Longitud DER no mínima");
  }
  const end = pos + len;
  if (end > buf.length) fail(CODIGO.FORMATO, "DER truncado");
  return { tag, start, end, value: buf.subarray(pos, end), raw: buf.subarray(start, end) };
}

function children(node) {
  const out = [];
  let pos = 0;
  while (pos < node.value.length) {
    const child = readTlv(node.value, pos);
    out.push(child);
    pos = child.end;
  }
  return out;
}

function expect(node, tag, what) {
  if (!node || node.tag !== tag) fail(CODIGO.FORMATO, `Estructura X.509 inesperada (${what})`);
  return node;
}

function parseOid(node) {
  expect(node, 0x06, "OID");
  const b = node.value;
  if (!b.length) fail(CODIGO.FORMATO, "OID vacío");
  const arcs = [];
  let value = 0;
  for (let i = 0; i < b.length; i++) {
    value = value * 128 + (b[i] & 0x7f);
    if (!(b[i] & 0x80)) {
      if (!arcs.length) {
        const first = value < 80 ? Math.floor(value / 40) : 2;
        arcs.push(first, value - first * 40);
      } else {
        arcs.push(value);
      }
      value = 0;
    }
  }
  return arcs.join(".");
}

function parseTime(node) {
  const s = new TextDecoder().decode(node.value);
  let m;
  if (node.tag === 0x17) {
    m = /^(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s);
    if (!m) fail(CODIGO.FORMATO, "UTCTime no válido");
    const yy = Number(m[1]);
    return Date.UTC(yy >= 50 ? 1900 + yy : 2000 + yy, m[2] - 1, m[3], m[4], m[5], m[6]);
  }
  if (node.tag === 0x18) {
    m = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z$/.exec(s);
    if (!m) fail(CODIGO.FORMATO, "GeneralizedTime no válido");
    return Date.UTC(Number(m[1]), m[2] - 1, m[3], m[4], m[5], m[6]);
  }
  return fail(CODIGO.FORMATO, "Fecha X.509 no válida");
}

// Número de serie como lo escribe el Módulo 1: hexadecimal en minúsculas, sin ceros a la izquierda.
function serialHex(node) {
  expect(node, 0x02, "serie");
  let hex = Array.from(node.value, (x) => x.toString(16).padStart(2, "0")).join("");
  hex = hex.replace(/^0+/, "");
  return hex || "0";
}
export const normalizeSerial = (s) => String(s || "").toLowerCase().replace(/^0x/, "").replace(/[^0-9a-f]/g, "").replace(/^0+/, "") || "0";

function algorithm(node) {
  return parseOid(children(expect(node, 0x30, "AlgorithmIdentifier"))[0]);
}

function commonName(nameNode) {
  for (const rdn of children(expect(nameNode, 0x30, "Name"))) {
    for (const atv of children(rdn)) {
      const [type, val] = children(atv);
      if (parseOid(type) === OID.commonName) return new TextDecoder().decode(val.value);
    }
  }
  return "";
}

function bitStringBytes(node) {
  expect(node, 0x03, "BIT STRING");
  if (!node.value.length) fail(CODIGO.FORMATO, "BIT STRING vacío");
  return { unused: node.value[0], bytes: node.value.subarray(1) };
}

function parseExtensions(node) {
  const out = new Map();
  for (const ext of children(expect(node, 0x30, "Extensions"))) {
    const parts = children(ext);
    const id = parseOid(parts[0]);
    let critical = false;
    let valueNode = parts[1];
    if (valueNode?.tag === 0x01) { critical = valueNode.value[0] !== 0; valueNode = parts[2]; }
    expect(valueNode, 0x04, "extnValue");
    if (out.has(id)) fail(CODIGO.FORMATO, "Extensión repetida");
    out.set(id, { critical, value: valueNode.value });
  }
  return out;
}

function parseSpki(node) {
  const [alg, key] = children(expect(node, 0x30, "SubjectPublicKeyInfo"));
  const algParts = children(expect(alg, 0x30, "algoritmo de llave"));
  if (parseOid(algParts[0]) !== OID.ecPublicKey || !algParts[1] || algParts[1].tag !== 0x06
      || parseOid(algParts[1]) !== OID.p256) {
    fail(CODIGO.FORMATO, "Solo se aceptan llaves ECDSA P-256");
  }
  const { unused, bytes } = bitStringBytes(key);
  if (unused !== 0 || bytes.length !== 65 || bytes[0] !== 0x04) fail(CODIGO.FORMATO, "Punto P-256 no válido");
  return { der: node.raw, x: bytes.subarray(1, 33), y: bytes.subarray(33, 65) };
}

export function parseCertificate(der) {
  const top = readTlv(der, 0);
  if (top.end !== der.length) fail(CODIGO.FORMATO, "Datos sobrantes tras el certificado");
  const [tbs, sigAlg, sigValue] = children(expect(top, 0x30, "Certificate"));
  const f = children(expect(tbs, 0x30, "TBSCertificate"));
  let i = 0;
  let version = 1;
  if (f[i]?.tag === 0xa0) { version = children(f[i])[0].value[0] + 1; i++; }
  const serial = serialHex(f[i++]);
  const tbsAlg = algorithm(f[i++]);
  const issuer = expect(f[i++], 0x30, "issuer");
  const validity = children(expect(f[i++], 0x30, "validity"));
  const subject = expect(f[i++], 0x30, "subject");
  const spki = parseSpki(f[i++]);
  let extensions = new Map();
  for (; i < f.length; i++) {
    if (f[i].tag === 0xa3) extensions = parseExtensions(children(f[i])[0]);
  }
  const outerAlg = algorithm(sigAlg);
  if (outerAlg !== OID.ecdsaSha256 || tbsAlg !== OID.ecdsaSha256) fail(CODIGO.FORMATO, "Firma distinta de ecdsa-with-SHA256");
  const sig = bitStringBytes(sigValue);
  if (sig.unused !== 0) fail(CODIGO.FORMATO, "Firma no válida");

  const cert = {
    der, version, serial, tbs: tbs.raw, signature: sig.bytes,
    issuerDer: issuer.raw, subjectDer: subject.raw,
    issuerCN: commonName(issuer), subjectCN: commonName(subject),
    notBefore: parseTime(validity[0]), notAfter: parseTime(validity[1]),
    spki, extensions,
    basicConstraints: { ca: false, pathLen: null, present: false },
    keyUsage: null, // null = extensión ausente
    eku: null,
    unknownCritical: [],
  };
  for (const [id, ext] of extensions) {
    const node = readTlv(ext.value, 0);
    if (id === OID.basicConstraints) {
      const parts = children(expect(node, 0x30, "BasicConstraints"));
      let k = 0;
      const bc = { ca: false, pathLen: null, present: true };
      if (parts[k]?.tag === 0x01) { bc.ca = parts[k].value[0] !== 0; k++; }
      if (parts[k]?.tag === 0x02) bc.pathLen = Number.parseInt(serialHex(parts[k]), 16);
      cert.basicConstraints = bc;
    } else if (id === OID.keyUsage) {
      const { bytes } = bitStringBytes(node);
      const b0 = bytes[0] ?? 0;
      cert.keyUsage = { digitalSignature: Boolean(b0 & 0x80), keyCertSign: Boolean(b0 & 0x04), crlSign: Boolean(b0 & 0x02) };
    } else if (id === OID.extKeyUsage) {
      cert.eku = children(expect(node, 0x30, "ExtendedKeyUsage")).map(parseOid);
    } else if (ext.critical && !KNOWN_CERT_EXTENSIONS.has(id)) {
      cert.unknownCritical.push(id);
    }
  }
  return cert;
}

export function parseCrl(der) {
  const top = readTlv(der, 0);
  if (top.end !== der.length) fail(CODIGO.FORMATO, "Datos sobrantes tras la CRL");
  const [tbs, sigAlg, sigValue] = children(expect(top, 0x30, "CertificateList"));
  const f = children(expect(tbs, 0x30, "TBSCertList"));
  let i = 0;
  if (f[i]?.tag === 0x02) i++; // versión (v2)
  const tbsAlg = algorithm(f[i++]);
  const issuer = expect(f[i++], 0x30, "issuer de la CRL");
  const thisUpdate = parseTime(f[i++]);
  let nextUpdate = null;
  if (f[i] && (f[i].tag === 0x17 || f[i].tag === 0x18)) nextUpdate = parseTime(f[i++]);
  const revoked = new Map();
  if (f[i]?.tag === 0x30) {
    for (const entry of children(f[i])) {
      const [serial, date] = children(entry);
      revoked.set(serialHex(serial), parseTime(date));
    }
    i++;
  }
  let crlNumber = null;
  if (f[i]?.tag === 0xa0) {
    const ext = parseExtensions(children(f[i])[0]);
    const num = ext.get(OID.crlNumber);
    if (num) crlNumber = BigInt(`0x${serialHex(readTlv(num.value, 0))}`);
    for (const [id, e] of ext) {
      if (e.critical && id !== OID.crlNumber && id !== OID.authorityKeyId) fail(CODIGO.FORMATO, "Extensión crítica desconocida en la CRL");
    }
  }
  const outerAlg = algorithm(sigAlg);
  if (outerAlg !== OID.ecdsaSha256 || tbsAlg !== OID.ecdsaSha256) fail(CODIGO.FORMATO, "CRL sin ecdsa-with-SHA256");
  const sig = bitStringBytes(sigValue);
  return { der, tbs: tbs.raw, signature: sig.bytes, issuerDer: issuer.raw, issuerCN: commonName(issuer), thisUpdate, nextUpdate, revoked, crlNumber };
}

// ---------------------------------------------------------------- PEM, bytes
function b64ToBytes(b64) {
  const s = atob(b64);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

/** Extrae los bloques PEM con la etiqueta dada ("CERTIFICATE" o "X509 CRL") en DER. */
export function pemBlocks(pem, label) {
  if (typeof pem !== "string") return [];
  const re = new RegExp(`-----BEGIN ${label}-----([A-Za-z0-9+/=\\s]+?)-----END ${label}-----`, "g");
  const out = [];
  for (const m of pem.matchAll(re)) out.push(b64ToBytes(m[1].replace(/\s+/g, "")));
  return out;
}

const equalBytes = (a, b) => a.length === b.length && a.every((x, i) => x === b[i]);
const hex = (bytes) => Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, "0")).join("");
const b64u = (bytes) => btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
export const normalizeFingerprint = (s) => String(s || "").toLowerCase().replace(/[^0-9a-f]/g, "");

export async function sha256Hex(bytes) {
  return hex(await globalThis.crypto.subtle.digest("SHA-256", bytes));
}

function derSignatureToP1363(der) {
  const seq = readTlv(der, 0);
  const [r, s] = children(expect(seq, 0x30, "firma ECDSA"));
  const out = new Uint8Array(64);
  [r, s].forEach((n, idx) => {
    let v = expect(n, 0x02, "entero de la firma").value;
    while (v.length > 1 && v[0] === 0) v = v.subarray(1);
    if (v.length > 32) fail(CODIGO.FORMATO, "Firma ECDSA no válida");
    out.set(v, idx * 32 + (32 - v.length));
  });
  return out;
}

async function verifySignature(issuerSpkiDer, data, derSignature) {
  try {
    const subtle = globalThis.crypto.subtle;
    const key = await subtle.importKey("spki", issuerSpkiDer, { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    return await subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, derSignatureToP1363(derSignature), data);
  } catch {
    return false;
  }
}

const fecha = (ms) => new Date(ms).toISOString();

function checkValidity(cert, now, quien) {
  if (now + CLOCK_SKEW_MS < cert.notBefore) fail(CODIGO.VIGENCIA, `El certificado ${quien} aún no es válido (desde ${fecha(cert.notBefore)})`);
  if (now > cert.notAfter) fail(CODIGO.VIGENCIA, `El certificado ${quien} venció el ${fecha(cert.notAfter)}`);
  if (cert.unknownCritical.length) fail(CODIGO.USO, `El certificado ${quien} tiene extensiones críticas desconocidas`);
}

// ---------------------------------------------------------------- verificación completa
/**
 * Verifica la cadena del Módulo 4 hasta la raíz fijada del Módulo 1 y su estado en la CRL.
 * @param {object} o
 * @param {string} o.chainPem    certificado de M4 primero y después intermedia(s) y raíz (PEM).
 * @param {string} [o.extraPem]  certificados adicionales (p. ej. GET /pki/ca-chain de M1).
 * @param {string} o.crlPem      CRL(s) v2 en PEM (GET /pki/crl de M1, o el reenvío de M4).
 * @param {string} o.rootSha256  huella SHA-256 (hex, con o sin ':') del certificado raíz.
 * @param {number} [o.now]       instante de la verificación (ms).
 * @param {number} [o.crlGraceMs] tolerancia tras nextUpdate de la CRL.
 * @param {object} [o.expectedJwk] { x, y } de la llave que debe estar certificada.
 */
export async function verificarCadenaM4({ chainPem, extraPem = "", crlPem, rootSha256, now = Date.now(), crlGraceMs = 0, expectedJwk = null } = {}) {
  try {
    const pin = normalizeFingerprint(rootSha256);
    if (pin.length !== 64) fail(CODIGO.SIN_CONFIGURAR, "No hay huella SHA-256 de la raíz del Módulo 1 configurada");
    const ders = pemBlocks(chainPem, "CERTIFICATE");
    if (!ders.length) fail(CODIGO.SIN_CADENA, "El Módulo 4 no publicó su certificado del Módulo 1");
    const leaf = parseCertificate(ders[0]);
    const pool = [...ders.slice(1), ...pemBlocks(extraPem, "CERTIFICATE")].map(parseCertificate);

    // Certificado de M4 (hoja).
    if (leaf.basicConstraints.ca) fail(CODIGO.USO, "El certificado de M4 no puede ser de una CA");
    if (!leaf.keyUsage?.digitalSignature) fail(CODIGO.USO, "El certificado de M4 no permite firma digital (KeyUsage)");
    if (!leaf.eku?.includes(EVENT_SIGNING_EKU)) fail(CODIGO.USO, "El certificado de M4 no es de firma de eventos (EKU)");
    checkValidity(leaf, now, "de M4");
    if (expectedJwk) {
      if (b64u(leaf.spki.x) !== expectedJwk.x || b64u(leaf.spki.y) !== expectedJwk.y) {
        fail(CODIGO.LLAVE_DISTINTA, "La llave pública del Módulo 4 no es la del certificado emitido por el Módulo 1");
      }
    }

    // Construcción de la ruta hasta la raíz fijada.
    const path = [leaf];
    let current = leaf;
    let rootReached = false;
    for (let depth = 0; depth < MAX_CHAIN && !rootReached; depth++) {
      let issuer = null;
      for (const cand of pool) {
        if (path.includes(cand) || !equalBytes(cand.subjectDer, current.issuerDer)) continue;
        if (await verifySignature(cand.spki.der, current.tbs, current.signature)) { issuer = cand; break; }
      }
      if (!issuer) fail(CODIGO.FIRMA, `«${current.subjectCN}» no está firmado por ninguna CA de la cadena del Módulo 1`);
      const k = path.length; // posición del emisor en la ruta (hoja = 0)
      if (!issuer.basicConstraints.ca) fail(CODIGO.USO, `«${issuer.subjectCN}» no es una CA`);
      if (issuer.keyUsage && !issuer.keyUsage.keyCertSign) fail(CODIGO.USO, `«${issuer.subjectCN}» no puede firmar certificados`);
      if (issuer.basicConstraints.pathLen !== null && k - 1 > issuer.basicConstraints.pathLen) fail(CODIGO.USO, `«${issuer.subjectCN}» excede su pathLen`);
      checkValidity(issuer, now, `«${issuer.subjectCN}»`);
      path.push(issuer);
      if (equalBytes(issuer.subjectDer, issuer.issuerDer)) {
        if (await sha256Hex(issuer.der) !== pin) fail(CODIGO.ANCLA, "La cadena termina en una raíz distinta de la fijada para el Módulo 1");
        if (!(await verifySignature(issuer.spki.der, issuer.tbs, issuer.signature))) fail(CODIGO.FIRMA, "La raíz no está autofirmada correctamente");
        rootReached = true;
      }
      current = issuer;
    }
    if (!rootReached) fail(CODIGO.ANCLA, "La cadena no llega a la raíz fijada del Módulo 1");

    // Revocación: CRL de la CA que emitió el certificado de M4.
    const leafIssuer = path[1];
    let best = null;
    for (const der of pemBlocks(crlPem, "X509 CRL")) {
      let crl;
      try { crl = parseCrl(der); } catch { continue; }
      if (!equalBytes(crl.issuerDer, leafIssuer.subjectDer)) continue;
      if (leafIssuer.keyUsage && !leafIssuer.keyUsage.crlSign) continue;
      if (!(await verifySignature(leafIssuer.spki.der, crl.tbs, crl.signature))) continue;
      if (!best || (crl.crlNumber ?? -1n) > (best.crlNumber ?? -1n) || crl.thisUpdate > best.thisUpdate) best = crl;
    }
    if (!best) fail(CODIGO.CRL_AUSENTE, "No hay una CRL válida de la intermedia de Eventos del Módulo 1");
    if (best.thisUpdate > now + CLOCK_SKEW_MS) fail(CODIGO.CRL_VENCIDA, "La CRL del Módulo 1 tiene fecha futura");
    if (best.nextUpdate === null || now > best.nextUpdate + crlGraceMs) {
      fail(CODIGO.CRL_VENCIDA, `La CRL del Módulo 1 venció (nextUpdate ${best.nextUpdate ? fecha(best.nextUpdate) : "ausente"})`);
    }
    const crlInfo = { numero: best.crlNumber === null ? null : best.crlNumber.toString(), emitida: fecha(best.thisUpdate), siguiente: fecha(best.nextUpdate) };
    const revokedAt = best.revoked.get(leaf.serial);
    if (revokedAt !== undefined) {
      fail(CODIGO.REVOCADO, `El Módulo 1 revocó el certificado de firma del Módulo 4 (serie ${leaf.serial}, ${fecha(revokedAt)})`,
        { crl: crlInfo, certificado: { serie: leaf.serial } });
    }

    const root = path[path.length - 1];
    return {
      ok: true,
      codigo: null,
      motivo: null,
      certificado: {
        serie: leaf.serial, sujeto: leaf.subjectCN, emisor: leaf.issuerCN,
        vigenteDesde: fecha(leaf.notBefore), vigenteHasta: fecha(leaf.notAfter),
        spkiDer: leaf.spki.der, jwk: { kty: "EC", crv: "P-256", x: b64u(leaf.spki.x), y: b64u(leaf.spki.y) },
      },
      raiz: { sujeto: root.subjectCN, sha256: pin },
      crl: crlInfo,
    };
  } catch (err) {
    if (err instanceof PkiError) return { ...(err.extra ?? {}), ok: false, codigo: err.codigo, motivo: err.message };
    return { ok: false, codigo: CODIGO.FORMATO, motivo: "No se pudo interpretar la cadena o la CRL del Módulo 1" };
  }
}
