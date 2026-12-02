/**
 * Punto 4 de la integración: el Módulo 6 confía en la llave de firma del Módulo 4 solo a través de
 * la PKI del Módulo 1.
 *
 *   Ancla:   raíz de la TTP del Módulo 1 por huella SHA-256 (M6_PKI_ROOT_SHA256 o M6_PKI_ROOT_SHA256_FILE).
 *   Cadena:  GET {M4}/pki/chain.pem (certificado de M4 + intermedia de Eventos + raíz).
 *   CRL:     GET {M1}/pki/crl (CRL v2 firmada por cada intermedia), cacheada y refrescada cada
 *            M6_PKI_REFRESH_MS; una CRL con número menor que la ya aceptada se ignora.
 *
 * Se verifica (src/pkiCadena.mjs, el mismo verificador que usa la Wallet): firma de cada eslabón,
 * raíz fijada, BasicConstraints/KeyUsage de las CA, EKU de firma de eventos y KeyUsage del
 * certificado de M4, vigencias, CRL vigente (nextUpdate + M6_PKI_CRL_GRACE_HOURS) y serie no revocada.
 * La llave aceptada es la del certificado: cryptoEngine.verifyM4Jws rechaza (FAKE) cualquier boleto
 * cuya llave de emisor no sea esa. Fallo de red: se reutiliza la última cadena y CRL descargadas
 * y se vuelve a verificar con la hora actual.
 *
 * Variables:
 *   M6_PKI_ROOT_SHA256       huella hex de la raíz (con o sin ':'); tiene prioridad sobre el archivo.
 *   M6_PKI_ROOT_SHA256_FILE  archivo con la huella (en el sistema integrado lo escribe el enrolamiento).
 *   M6_PKI_CHAIN_URL         por defecto {M4_BASE_URL}/pki/chain.pem
 *   M6_PKI_CRL_URL           por defecto {M4_BASE_URL}/pki/crl (reenvío de M4); en el sistema: http://m1-auth:8000/pki/crl
 *   M6_PKI_CA_CHAIN_URL      opcional: GET /pki/ca-chain de M1 como fuente adicional de intermedias/raíz.
 *   M6_PKI_REFRESH_MS        10000
 *   M6_PKI_CRL_GRACE_HOURS   168 (M1 sirve la misma CRL en caché hasta la siguiente revocación).
 * Sin M6_PKI_ROOT_SHA256 ni M6_PKI_ROOT_SHA256_FILE: comportamiento anterior (sin PKI).
 */
const fs = require('fs');
const crypto = require('crypto');
const { setM4IssuerTrustPolicy } = require('./cryptoEngine');

const MAX_DOWNLOAD = 512 * 1024;

function readPin(env) {
  if (env.M6_PKI_ROOT_SHA256) return String(env.M6_PKI_ROOT_SHA256).trim();
  try {
    return fs.readFileSync(env.M6_PKI_ROOT_SHA256_FILE, 'utf8').trim();
  } catch (err) {
    return '';
  }
}

function pkiEnabled(env = process.env) {
  return Boolean(env.M6_PKI_ROOT_SHA256 || env.M6_PKI_ROOT_SHA256_FILE);
}

function createM4Pki({ m4BaseUrl = '', env = process.env, fetchImpl = globalThis.fetch, now = () => Date.now(),
  log = console } = {}) {
  if (!pkiEnabled(env)) {
    setM4IssuerTrustPolicy(null);
    return { enabled: false, refresh: async () => null, refreshIfDue: async () => null, status: () => ({ enabled: false }) };
  }
  const base = String(m4BaseUrl || '').replace(/\/+$/, '');
  const chainUrl = env.M6_PKI_CHAIN_URL || `${base}/pki/chain.pem`;
  const crlUrl = env.M6_PKI_CRL_URL || `${base}/pki/crl`;
  const caChainUrl = env.M6_PKI_CA_CHAIN_URL || '';
  const refreshMs = Number.parseInt(env.M6_PKI_REFRESH_MS || '10000', 10);
  const graceHours = Number(env.M6_PKI_CRL_GRACE_HOURS ?? 168);
  const crlGraceMs = (Number.isFinite(graceHours) && graceHours >= 0 ? graceHours : 168) * 3600e3;
  const lib = import('./pkiCadena.mjs');

  const state = {
    enabled: true, ok: false, codigo: 'PENDIENTE', motivo: 'Aún no se verifica la cadena del Módulo 4',
    chainUrl, crlUrl, caChainUrl: caChainUrl || null, checkedAt: null, certificado: null, raiz: null, crl: null,
    descargas: [],
  };
  let chainPem = null;
  let extraPem = '';
  let acceptedCrlPem = null;
  let maxCrlNumber = null;
  let trustedSpki = null;
  let lastRefresh = 0;
  let running = null;
  const spkiCache = new Map();

  // Política instalada desde el arranque: hasta la primera verificación exitosa, nada es confiable.
  setM4IssuerTrustPolicy((publicKeyPem) => {
    if (!trustedSpki || !publicKeyPem) return false;
    let der = spkiCache.get(publicKeyPem);
    if (!der) {
      der = crypto.createPublicKey(publicKeyPem).export({ type: 'spki', format: 'der' });
      if (spkiCache.size > 64) spkiCache.clear();
      spkiCache.set(publicKeyPem, der);
    }
    return der.equals(trustedSpki);
  });

  async function fetchText(url, accept) {
    const res = await fetchImpl(url, { headers: { Accept: accept }, signal: AbortSignal.timeout(8000) });
    if (!res.ok) throw new Error(`${url} respondió HTTP ${res.status}`);
    const text = await res.text();
    if (text.length > MAX_DOWNLOAD) throw new Error(`${url} excede ${MAX_DOWNLOAD} bytes`);
    return text;
  }

  async function doRefresh() {
    const { verificarCadenaM4 } = await lib;
    const descargas = [];
    const pull = async (url, accept) => {
      try {
        return await fetchText(url, accept);
      } catch (err) {
        descargas.push(err.message);
        return null;
      }
    };
    const [chain, crl, extra] = await Promise.all([
      pull(chainUrl, 'application/pem-certificate-chain'),
      pull(crlUrl, 'application/pkix-crl'),
      caChainUrl ? pull(caChainUrl, 'application/x-pem-file') : Promise.resolve(null),
    ]);
    if (chain !== null) chainPem = chain;
    if (extra !== null) extraPem = extra;
    const pin = readPin(env);
    const verify = (crlPem) => verificarCadenaM4({ chainPem, extraPem, crlPem, rootSha256: pin, now: now(), crlGraceMs });

    let result = await verify(crl ?? acceptedCrlPem);
    const numero = result.crl?.numero != null ? BigInt(result.crl.numero) : null;
    if (crl !== null && numero !== null && maxCrlNumber !== null && numero < maxCrlNumber && acceptedCrlPem) {
      descargas.push(`CRL número ${numero} más antigua que la aceptada (${maxCrlNumber}); se ignora`);
      result = await verify(acceptedCrlPem);
    } else if (crl !== null && numero !== null) {
      acceptedCrlPem = crl;
      if (maxCrlNumber === null || numero > maxCrlNumber) maxCrlNumber = numero;
    }

    const before = state.ok ? 'ok' : state.codigo;
    trustedSpki = result.ok ? Buffer.from(result.certificado.spkiDer) : null;
    const { spkiDer, ...certificado } = result.certificado ?? {};
    Object.assign(state, {
      ok: result.ok,
      codigo: result.codigo,
      motivo: result.motivo,
      checkedAt: new Date(now()).toISOString(),
      certificado: result.certificado ? certificado : null,
      raiz: result.raiz ?? null,
      crl: result.crl ?? null,
      descargas,
    });
    const after = state.ok ? 'ok' : state.codigo;
    if (before !== after) {
      if (state.ok) {
        log.log(`[M4/PKI] Llave del Módulo 4 certificada por el Módulo 1 (serie ${certificado.serie}, vence ${certificado.vigenteHasta}).`);
      } else {
        log.warn(`[M4/PKI] Los boletos del Módulo 4 se rechazan (FAKE): ${state.motivo}`);
      }
    }
    lastRefresh = now();
    return status();
  }

  function refresh() {
    if (!running) running = doRefresh().finally(() => { running = null; });
    return running;
  }

  function refreshIfDue() {
    return now() - lastRefresh >= refreshMs || !state.checkedAt ? refresh() : Promise.resolve(status());
  }

  function status() {
    return JSON.parse(JSON.stringify(state));
  }

  return { enabled: true, refresh, refreshIfDue, status };
}

module.exports = { createM4Pki, pkiEnabled };
