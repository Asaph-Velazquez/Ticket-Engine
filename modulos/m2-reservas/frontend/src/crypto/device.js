/**
 * Identidad criptográfica del escáner de acceso (CONTRATOS §3 PKI y §8 — RF-16, RF-34).
 *
 * Enrolamiento (una sola vez por dispositivo):
 *   1. Se genera un par ECDSA P-256 con la privada NO exportable: ni siquiera el código de esta página
 *      puede leerla; solo pedirle a WebCrypto que firme. Se guarda como CryptoKey en IndexedDB.
 *   2. Se arma un CSR PKCS#10 (firmado con esa privada — prueba de posesión) con @peculiar/x509.
 *   3. `POST /api/devices/enroll {code, csr_pem}` con el código de un solo uso que dio el admin.
 *      La CA intermedia `devices` de M1 devuelve un certificado X.509 (EKU clientAuth,
 *      SAN `urn:boletos:device:<id>`). La llave privada nunca viaja.
 *
 * Cada petición de validación se firma:
 *   X-Device-Cert:      b64(DER del certificado)
 *   X-Device-Timestamp: <unix>
 *   X-Device-Signature: b64u(ECDSA-P256-SHA256 en formato r‖s sobre (timestamp + "." + body))
 * El timestamp entra en la firma para que M6 rechace repeticiones fuera de ±60 s, y el body exacto
 * (los mismos bytes que se envían) para que nadie cambie el QR o el evento en tránsito.
 * M6 valida la cadena contra la intermedia `devices` y la CRL: revocar el certificado (RF-17) deja al
 * dispositivo fuera aunque conserve su llave.
 */

import { b64Encode, b64uEncode, pemToDer, utf8 } from './encoding.js';

const subtle = () => globalThis.crypto.subtle;
const ALG = { name: 'ECDSA', namedCurve: 'P-256' };
const SIGN = { name: 'ECDSA', hash: 'SHA-256' };

/** Par del dispositivo: privada no exportable (la pública siempre es exportable en WebCrypto). */
export function generateDeviceKeyPair() {
  return subtle().generateKey(ALG, false, ['sign', 'verify']);
}

/** CN seguro para el sujeto del CSR (sin comas ni signos que haya que escapar en un DN). */
export function sanitizeCommonName(name) {
  const cleaned = String(name || '')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^A-Za-z0-9 ._-]/g, '')
    .trim()
    .slice(0, 64);
  return cleaned || 'Escaner';
}

/** @peculiar/x509 se carga bajo demanda: solo lo necesita la pantalla de enrolamiento. */
async function loadX509() {
  const mod = await import('@peculiar/x509');
  const x509 = mod.Pkcs10CertificateRequestGenerator ? mod : mod.default; // ESM (Vite) o CJS (Node)
  x509.cryptoProvider.set(globalThis.crypto);
  return x509;
}

/** Construye un CSR PKCS#10 en PEM firmado con la privada del dispositivo (prueba de posesión). */
export async function buildDeviceCsr(keys, deviceName) {
  const x509 = await loadX509();
  const csr = await x509.Pkcs10CertificateRequestGenerator.create({
    name: `CN=${sanitizeCommonName(deviceName)}, O=Boletos Seguros, OU=Escaneres`,
    keys,
    signingAlgorithm: SIGN,
  });
  return csr.toString('pem');
}

/** Datos legibles de un certificado (para mostrar serie, sujeto y vigencia). */
export async function describeCertificate(certPem) {
  const x509 = await loadX509();
  const cert = new x509.X509Certificate(certPem);
  return {
    subject: cert.subject,
    issuer: cert.issuer,
    serial: cert.serialNumber,
    notBefore: cert.notBefore,
    notAfter: cert.notAfter,
  };
}

/** Header `X-Device-Cert`: DER del certificado en base64 estándar. */
export function certHeaderValue(certPem) {
  return b64Encode(pemToDer(certPem));
}

/** Firma `timestamp + "." + body` → firma r‖s en base64url. */
export async function signDeviceMessage(privateKey, timestamp, body) {
  const sig = await subtle().sign(SIGN, privateKey, utf8(`${timestamp}.${body}`));
  return b64uEncode(sig); // WebCrypto ya entrega r‖s (64 bytes), el formato del contrato
}

/**
 * Headers firmados para una petición del escáner.
 * @param {{privateKey:CryptoKey, certificate_pem:string}} device
 * @param {string} body  el texto EXACTO que se enviará ("" en GET)
 * @param {number} nowSec  reloj corregido en segundos UNIX
 */
export async function deviceAuthHeaders(device, body, nowSec) {
  const ts = String(Math.floor(nowSec));
  return {
    'X-Device-Cert': certHeaderValue(device.certificate_pem),
    'X-Device-Timestamp': ts,
    'X-Device-Signature': await signDeviceMessage(device.privateKey, ts, body),
  };
}
