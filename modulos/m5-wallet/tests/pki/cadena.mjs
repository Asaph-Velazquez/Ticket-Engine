// Verificador de la cadena X.509 del Módulo 4 hasta la raíz del Módulo 1 (src/js/pki-cadena.js).
// Usa la PKI de PRUEBA de tests/pki/fixtures (generar-fixtures.py), válida 2026-01-01..2036-01-01.
import { webcrypto } from "node:crypto";
import { readFileSync } from "node:fs";
if (!globalThis.crypto) globalThis.crypto = webcrypto;
const { verificarCadenaM4, parseCertificate, pemBlocks, CODIGO, EVENT_SIGNING_EKU } = await import("../../src/js/pki-cadena.js");

const fx = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "ascii");
const meta = JSON.parse(fx("meta.json"));
const NOW = Date.UTC(2027, 0, 1);
const chain = (leaf, ...cas) => [leaf, ...cas].map(fx).join("");
const base = { chainPem: chain("leaf.pem", "events.pem", "root.pem"), crlPem: fx("crl-empty.pem"), rootSha256: meta.rootSha256, now: NOW };

let ok = 0, total = 0;
const check = (name, cond, extra = "") => { total++; if (cond) ok++; console.log(`${cond ? "OK   " : "FALLO"} | PKI M1/M4 | ${name}${cond ? "" : ` ${extra}`}`); };
const expectCode = async (name, opts, code) => {
  const r = await verificarCadenaM4({ ...base, ...opts });
  check(name, !r.ok && r.codigo === code, JSON.stringify(r));
  return r;
};

// Lector DER
const leaf = parseCertificate(pemBlocks(fx("leaf.pem"), "CERTIFICATE")[0]);
check("DER: serie, CN, EKU y KeyUsage del certificado de M4",
  leaf.serial === meta.leafSerial && leaf.subjectCN === "m4-tickets" && leaf.eku.includes(EVENT_SIGNING_EKU)
  && leaf.keyUsage.digitalSignature && !leaf.basicConstraints.ca);
check("DER: vigencia leída", leaf.notBefore === Date.UTC(2026, 0, 1) && leaf.notAfter === Date.UTC(2036, 0, 1));

// Caso válido
const good = await verificarCadenaM4({ ...base, expectedJwk: meta.leafJwk });
check("cadena válida hasta la raíz fijada, sin revocar", good.ok && good.certificado.serie === meta.leafSerial, JSON.stringify(good));
check("devuelve la JWK certificada", good.ok && good.certificado.jwk.x === meta.leafJwk.x && good.certificado.jwk.y === meta.leafJwk.y);
check("huella con ':' y mayúsculas también sirve",
  (await verificarCadenaM4({ ...base, rootSha256: meta.rootSha256.toUpperCase().match(/../g).join(":") })).ok);
check("raíz tomada de otra fuente (extraPem = /pki/ca-chain de M1)",
  (await verificarCadenaM4({ ...base, chainPem: fx("leaf.pem"), extraPem: chain("events.pem", "services.pem", "root.pem") })).ok);

// Ancla y firmas
await expectCode("sin huella configurada", { rootSha256: "" }, CODIGO.SIN_CONFIGURAR);
await expectCode("sin certificado publicado por M4", { chainPem: "" }, CODIGO.SIN_CADENA);
await expectCode("otra raíz fijada", { rootSha256: meta.rogueRootSha256 }, CODIGO.ANCLA);
await expectCode("cadena apócrifa con los mismos nombres", { chainPem: chain("leaf-rogue.pem", "rogue-events.pem", "rogue-root.pem") }, CODIGO.ANCLA);
await expectCode("hoja apócrifa con la intermedia real", { chainPem: chain("leaf-rogue.pem", "events.pem", "root.pem") }, CODIGO.FIRMA);
await expectCode("falta la intermedia", { chainPem: chain("leaf.pem", "root.pem") }, CODIGO.FIRMA);
await expectCode("cadena sin la raíz (no hay quien firme la intermedia)", { chainPem: chain("leaf.pem", "events.pem") }, CODIGO.FIRMA);

// Uso y vigencia
await expectCode("EKU distinto de firma de eventos", { chainPem: chain("leaf-wrong-eku.pem", "events.pem", "root.pem") }, CODIGO.USO);
await expectCode("intermedia usada como hoja (es CA)", { chainPem: chain("events.pem", "root.pem") }, CODIGO.USO);
await expectCode("certificado de M4 vencido", { chainPem: chain("leaf-expired.pem", "events.pem", "root.pem") }, CODIGO.VIGENCIA);
await expectCode("antes de la vigencia", { now: Date.UTC(2025, 0, 1) }, CODIGO.VIGENCIA);
await expectCode("JWK distinta de la certificada", { chainPem: chain("leaf-other-key.pem", "events.pem", "root.pem"), expectedJwk: meta.leafJwk }, CODIGO.LLAVE_DISTINTA);

// Revocación
const rev = await expectCode("revocado en la CRL de M1", { crlPem: fx("crl-revoked.pem") }, CODIGO.REVOCADO);
check("el motivo indica la serie revocada", rev.motivo?.includes(meta.leafSerial));
await expectCode("sin CRL", { crlPem: "" }, CODIGO.CRL_AUSENTE);
await expectCode("solo la CRL de otra intermedia", { crlPem: fx("crl-services-only.pem") }, CODIGO.CRL_AUSENTE);
await expectCode("CRL falsificada (otra llave, mismo nombre)", { crlPem: fx("crl-forged.pem") }, CODIGO.CRL_AUSENTE);
await expectCode("CRL vencida", { crlPem: fx("crl-expired.pem") }, CODIGO.CRL_VENCIDA);
check("CRL vencida dentro de la tolerancia", (await verificarCadenaM4({ ...base, crlPem: fx("crl-expired.pem"), crlGraceMs: 400 * 86400e3 })).ok);
const mixed = await verificarCadenaM4({ ...base, crlPem: fx("crl-forged.pem") + fx("crl-revoked.pem") });
check("una CRL falsificada no oculta la revocación", !mixed.ok && mixed.codigo === CODIGO.REVOCADO);
check("emitido por otra intermedia: exige la CRL de esa intermedia",
  (await verificarCadenaM4({ ...base, chainPem: chain("leaf-by-services.pem", "services.pem", "root.pem") })).ok);

// Entradas malformadas: nunca lanza
const broken = fx("leaf.pem").replace(/M[A-Za-z]{3}/, "AAAA");
await expectCode("PEM alterado", { chainPem: broken + fx("events.pem") + fx("root.pem") }, CODIGO.FORMATO);
check("entrada basura no lanza", !(await verificarCadenaM4({ chainPem: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----", crlPem: 5, rootSha256: meta.rootSha256 })).ok);

console.log(`\n${ok}/${total} pruebas correctas`);
if (ok !== total) process.exit(1);
