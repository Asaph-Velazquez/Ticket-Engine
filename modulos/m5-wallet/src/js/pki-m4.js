/*
OBJETIVO:
Confiar en la llave pública del Módulo 4 solo si está certificada por la PKI del Módulo 1.

CONFIGURACIÓN (window.WALLET_ENV, que en el sistema integrado sirve el gateway en /wallet/env.js):
  pkiRootSha256     huella SHA-256 (hex) del certificado raíz de la TTP del Módulo 1. Vacía = sin PKI:
                    la wallet confía en publicKeyJwk tal como llega (comportamiento anterior).
  pkiCrlGraceHours  tolerancia tras el nextUpdate de la CRL (por defecto 168 h), para poder abrir
                    boletos sin conexión con la última CRL descargada.

FLUJO:
- Tras descargar los boletos, api-m4.js llama a descargarCadenaM4(): pide al Módulo 4
  GET /pki/chain.pem (su certificado + intermedia + raíz) y GET /pki/crl (la CRL del Módulo 1 que M4
  reenvía sin modificarla; está firmada por la intermedia). Ambos se guardan en la tabla keys para
  poder verificar sin conexión. Si una descarga falla se conserva la copia anterior.
- Al abrir un boleto, wallet.js llama a problemaDeCadenaM4(): verifica la cadena hasta la raíz fijada,
  el EKU de firma de eventos, la vigencia, la CRL y que la llave certificada sea la del JWS.
  La raíz NUNCA se toma de la red como ancla: solo se compara con la huella configurada.
*/

import { db } from "./storage.js";
import { M4_BASE_URL } from "./config.js";
import { verificarCadenaM4 } from "./pki-cadena.js";

const env = globalThis.WALLET_ENV ?? {};
export const PKI_ROOT_SHA256 = typeof env.pkiRootSha256 === "string" ? env.pkiRootSha256.trim() : "";
export const PKI_CONFIGURADA = Boolean(PKI_ROOT_SHA256);
const graceHours = Number(env.pkiCrlGraceHours ?? 168);
export const PKI_CRL_GRACE_MS = (Number.isFinite(graceHours) && graceHours >= 0 ? graceHours : 168) * 3600e3;

export const PKI_ENTRY_ID = "issuer-pki";

async function fetchText(fetchImpl, url, accept) {
  try {
    const res = await fetchImpl(url, { headers: { Accept: accept }, cache: "no-store" });
    if (!res.ok) return null;
    const text = await res.text();
    return text.length <= 256 * 1024 ? text : null;
  } catch {
    return null; // sin conexión: se usa la copia guardada
  }
}

/** Descarga y guarda la cadena y la CRL. Devuelve qué se pudo actualizar, o null sin PKI. */
export async function descargarCadenaM4({ database = db, fetchImpl = globalThis.fetch, baseUrl = M4_BASE_URL,
  enabled = PKI_CONFIGURADA } = {}) {
  if (!enabled || !baseUrl) return null;
  const base = baseUrl.replace(/\/+$/, "");
  const [chainPem, crlPem] = await Promise.all([
    fetchText(fetchImpl, `${base}/pki/chain.pem`, "application/pem-certificate-chain"),
    fetchText(fetchImpl, `${base}/pki/crl`, "application/pkix-crl"),
  ]);
  const previo = (await database.keys.get(PKI_ENTRY_ID)) ?? {};
  await database.keys.put({
    id: PKI_ENTRY_ID,
    chainPem: chainPem ?? previo.chainPem ?? null,
    crlPem: crlPem ?? previo.crlPem ?? null,
    chainAt: chainPem ? Date.now() : previo.chainAt ?? null,
    crlAt: crlPem ? Date.now() : previo.crlAt ?? null,
  });
  return { chain: Boolean(chainPem), crl: Boolean(crlPem) };
}

/** null si la llave del emisor es confiable por la PKI de M1 (o si no hay PKI configurada); si no, el motivo. */
export async function problemaDeCadenaM4(issuerJwk, { database = db, now = Date.now(), rootSha256 = PKI_ROOT_SHA256,
  crlGraceMs = PKI_CRL_GRACE_MS } = {}) {
  if (!rootSha256) return null;
  const entry = await database.keys.get(PKI_ENTRY_ID).catch(() => null);
  const result = await verificarCadenaM4({
    chainPem: entry?.chainPem, crlPem: entry?.crlPem, rootSha256, now, crlGraceMs,
    expectedJwk: issuerJwk ?? { x: "", y: "" },
  });
  return result.ok ? null : `Cadena de confianza del Módulo 1: ${result.motivo}`;
}

export const borrarCadenaM4 = ({ database = db } = {}) => database.keys.delete(PKI_ENTRY_ID);
