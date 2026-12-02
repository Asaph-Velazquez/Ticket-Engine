"""Almacén de confianza de M6: cadena de M1, CRL y certificados de dispositivo y de emisor.

Cubre RF-34 (escáner autenticado con certificado de la intermedia `devices`, no revocado) y la
parte de RF-35 que decide si la llave que firmó un boleto es de confianza (certificado de M4
emitido por la intermedia `signing`).

La verificación de cadena se hace paso a paso (en vez de delegarla a una caja negra) para que
cada regla sea visible y defendible:
  1. la raíz es autofirmada y es CA (y, si se configuró `PKI_ROOT_SHA256`, coincide con el pin);
  2. cada intermedia fue firmada por la raíz y es CA;
  3. la hoja fue firmada por la intermedia esperada (`verify_directly_issued_by` compara el
     nombre del emisor y verifica la firma ECDSA con la llave pública de la intermedia);
  4. todas están vigentes (notBefore ≤ ahora ≤ notAfter);
  5. la hoja cumple su perfil: BasicConstraints ca=False, KeyUsage digitalSignature, EKU
     correcto (clientAuth para escáner, codeSigning para el emisor), SAN URI esperado, P-256;
  6. la hoja no aparece en la CRL de su intermedia, y esa CRL tiene firma válida y está vigente.
"""
from __future__ import annotations

import hashlib
import logging
import re
import threading
from dataclasses import dataclass
from datetime import datetime, timezone

from cryptography import x509
from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID

from boletos_common.canonical import canonical_json
from boletos_common.encoding import b64u

from . import clients
from .config import root_pin

log = logging.getLogger("pki")

DEVICE_URI_PREFIX = "urn:boletos:device:"
DEVICE_ID_RE = re.compile(r"^[A-Za-z0-9-]{1,100}$")
# Solo el emisor de boletos puede firmar boletos. La intermedia `signing` también certifica a
# otros firmantes ("eventos/componentes"); exigir este SAN evita que cualquiera de ellos emita boletos.
TICKET_SIGNER_URI = "urn:boletos:signer:emisor-boletos"

CADENA_TTL = 600          # s: las intermedias duran años; se refrescan cada 10 min por si M1 rota
CRL_TTL = 30              # s: contrato §8 ("CRL de devices, cache 30 s")
REINTENTO_MIN = 5         # s: no martillar a M1 si está caído (se conserva lo último válido)
KID_NEGATIVO_TTL = 10     # s: un kid desconocido no provoca una descarga a M4 en cada escaneo
TOLERANCIA_CRL_FUTURA = 300


class CertificadoInvalido(Exception):
    """El certificado (o CRL) no cumple la cadena o el perfil exigido."""


class PKINoDisponible(Exception):
    """No hay material de confianza vigente (M1 o M4 no responden y no hay caché válida) → 503."""


def _dt(ts: float) -> datetime:
    return datetime.fromtimestamp(ts, tz=timezone.utc)


def jwk_thumbprint(public_key: ec.EllipticCurvePublicKey) -> str:
    """Huella RFC 7638: SHA-256 del JWK con solo {crv,kty,x,y} en orden lexicográfico y sin espacios."""
    n = public_key.public_numbers()
    jwk = {"crv": "P-256", "kty": "EC", "x": b64u(n.x.to_bytes(32, "big")), "y": b64u(n.y.to_bytes(32, "big"))}
    return b64u(hashlib.sha256(canonical_json(jwk)).digest())


# ------------------------------------------------------------------ reglas individuales

def _ext(cert: x509.Certificate, cls):
    try:
        return cert.extensions.get_extension_for_class(cls).value
    except x509.ExtensionNotFound:
        return None


def _vigente(cert: x509.Certificate, now: float, nombre: str) -> None:
    t = _dt(now)
    if t < cert.not_valid_before_utc:
        raise CertificadoInvalido(f"{nombre}: todavía no es válido")
    if t > cert.not_valid_after_utc:
        raise CertificadoInvalido(f"{nombre}: expirado")


def _emitido_por(cert: x509.Certificate, emisor: x509.Certificate, nombre: str) -> None:
    try:
        cert.verify_directly_issued_by(emisor)
    except (ValueError, TypeError, InvalidSignature) as exc:
        raise CertificadoInvalido(f"{nombre}: no fue emitido por la CA esperada") from exc


def _es_p256(cert: x509.Certificate, nombre: str) -> None:
    llave = cert.public_key()
    if not isinstance(llave, ec.EllipticCurvePublicKey) or not isinstance(llave.curve, ec.SECP256R1):
        raise CertificadoInvalido(f"{nombre}: la llave debe ser EC P-256")


def _es_ca(cert: x509.Certificate, nombre: str) -> None:
    bc = _ext(cert, x509.BasicConstraints)
    if bc is None or not bc.ca:
        raise CertificadoInvalido(f"{nombre}: no es una CA (BasicConstraints)")
    ku = _ext(cert, x509.KeyUsage)
    if ku is not None and not ku.key_cert_sign:
        raise CertificadoInvalido(f"{nombre}: KeyUsage no permite firmar certificados")


def _perfil_entidad_final(cert: x509.Certificate, nombre: str, eku: x509.ObjectIdentifier) -> list[str]:
    """Valida el perfil de hoja (no-CA, digitalSignature, EKU, P-256) y devuelve sus SAN URI."""
    bc = _ext(cert, x509.BasicConstraints)
    if bc is None or bc.ca:
        # Una hoja que fuera CA podría emitir certificados "hijos": se exige ca=False explícito.
        raise CertificadoInvalido(f"{nombre}: debe tener BasicConstraints ca=False")
    ku = _ext(cert, x509.KeyUsage)
    if ku is None or not ku.digital_signature:
        raise CertificadoInvalido(f"{nombre}: KeyUsage debe incluir digitalSignature")
    ekus = _ext(cert, x509.ExtendedKeyUsage)
    if ekus is None or eku not in ekus:
        raise CertificadoInvalido(f"{nombre}: ExtendedKeyUsage no permite este uso")
    _es_p256(cert, nombre)
    san = _ext(cert, x509.SubjectAlternativeName)
    return san.get_values_for_type(x509.UniformResourceIdentifier) if san is not None else []


def _device_id(uris: list[str], nombre: str) -> str:
    """Exactamente un SAN `urn:boletos:device:<id>` con un id de caracteres seguros (va a BD y logs)."""
    ids = [u[len(DEVICE_URI_PREFIX):] for u in uris if u.startswith(DEVICE_URI_PREFIX)]
    if len(ids) != 1 or not DEVICE_ID_RE.fullmatch(ids[0]):
        raise CertificadoInvalido(f"{nombre}: SAN {DEVICE_URI_PREFIX}<id> ausente, repetido o inválido")
    return ids[0]


def _cargar_crl(pem: str, emisor: x509.Certificate, now: float, nombre: str) -> x509.CertificateRevocationList:
    try:
        crl = x509.load_pem_x509_crl(pem.encode())
    except ValueError as exc:
        raise CertificadoInvalido(f"CRL {nombre} mal formada") from exc
    # Una CRL sin firma válida de su intermedia podría ser una lista vacía puesta por un atacante.
    if crl.issuer != emisor.subject or not crl.is_signature_valid(emisor.public_key()):
        raise CertificadoInvalido(f"CRL {nombre}: firma o emisor inválidos")
    if crl.last_update_utc > _dt(now + TOLERANCIA_CRL_FUTURA):
        raise CertificadoInvalido(f"CRL {nombre}: fecha de emisión en el futuro")
    return crl


# ------------------------------------------------------------------ almacén con caché

@dataclass
class Cadena:
    raiz: x509.Certificate
    intermedias: dict[str, x509.Certificate]
    obtenida_en: float


@dataclass
class Dispositivo:
    device_id: str
    serial: str
    certificado: x509.Certificate


def _cargar_cadena(now: float) -> Cadena:
    datos = clients.fetch_ca_chain()
    raiz = x509.load_pem_x509_certificate(datos["root"].encode())
    pin = root_pin()
    if pin and raiz.fingerprint(hashes.SHA256()).hex() != pin:
        raise CertificadoInvalido("La CA raíz de M1 no coincide con PKI_ROOT_SHA256")
    _emitido_por(raiz, raiz, "CA raíz")  # autofirmada
    _es_ca(raiz, "CA raíz")
    _vigente(raiz, now, "CA raíz")
    intermedias = {}
    for nombre in ("devices", "signing"):
        inter = x509.load_pem_x509_certificate(datos["intermediates"][nombre].encode())
        _emitido_por(inter, raiz, f"Intermedia {nombre}")
        _es_ca(inter, f"Intermedia {nombre}")
        _vigente(inter, now, f"Intermedia {nombre}")
        intermedias[nombre] = inter
    return Cadena(raiz=raiz, intermedias=intermedias, obtenida_en=now)


class AlmacenConfianza:
    """Caché thread-safe de la cadena de M1, sus CRL y los certificados de M4 por `kid`."""

    def __init__(self) -> None:
        self._lock = threading.RLock()
        self.reset()

    def reset(self) -> None:
        with self._lock:
            self._cadena: Cadena | None = None
            self._intento_cadena = 0.0
            self._crls: dict[str, x509.CertificateRevocationList] = {}
            self._crl_obtenidas_en = 0.0
            self._intento_crl = 0.0
            self._emisores: dict[str, x509.Certificate] = {}
            self._kid_negativo: dict[str, tuple[float, str]] = {}

    # ----- cadena
    def cadena(self, now: float, forzar: bool = False) -> Cadena:
        with self._lock:
            vencida = self._cadena is None or now - self._cadena.obtenida_en > CADENA_TTL
            puede_reintentar = self._cadena is None or now - self._intento_cadena >= REINTENTO_MIN
            if (vencida or forzar) and puede_reintentar:
                self._intento_cadena = now
                try:
                    self._cadena = _cargar_cadena(now)
                except Exception as exc:  # noqa: BLE001 - red, JSON o certificados inválidos
                    if self._cadena is None:
                        raise PKINoDisponible("No se pudo obtener la cadena de CA de identidad") from exc
                    log.warning("No se pudo refrescar la cadena de CA; se usa la anterior: %s", exc)
            return self._cadena

    # ----- CRL
    def crl(self, ca: str, now: float) -> x509.CertificateRevocationList:
        with self._lock:
            cad = self.cadena(now)
            vieja = ca not in self._crls or now - self._crl_obtenidas_en > CRL_TTL
            if vieja and (ca not in self._crls or now - self._intento_crl >= REINTENTO_MIN):
                self._intento_crl = now
                try:
                    pems = clients.fetch_crls()
                    self._crls = {n: _cargar_crl(pems[n], cad.intermedias[n], now, n) for n in ("devices", "signing")}
                    self._crl_obtenidas_en = now
                except Exception as exc:  # noqa: BLE001
                    log.warning("No se pudo refrescar la CRL: %s", exc)
            crl = self._crls.get(ca)
            # Sin CRL vigente NO se puede saber si un certificado fue revocado → se falla cerrado.
            # Si M1 cae, se sigue usando la última CRL válida mientras no pase su nextUpdate.
            if crl is None:
                raise PKINoDisponible(f"No hay CRL de {ca} disponible")
            if crl.next_update_utc is not None and crl.next_update_utc <= _dt(now):
                raise PKINoDisponible(f"La CRL de {ca} está vencida (nextUpdate {crl.next_update_utc:%Y-%m-%d %H:%M} UTC)")
            return crl

    def _no_revocado(self, cert: x509.Certificate, ca: str, now: float, nombre: str) -> None:
        if self.crl(ca, now).get_revoked_certificate_by_serial_number(cert.serial_number) is not None:
            raise CertificadoInvalido(f"{nombre}: certificado revocado")

    # ----- dispositivos (RF-34)
    def verificar_dispositivo(self, der: bytes, now: float) -> Dispositivo:
        try:
            cert = x509.load_der_x509_certificate(der)
        except ValueError as exc:
            raise CertificadoInvalido("Certificado de dispositivo mal formado") from exc
        nombre = "Certificado de dispositivo"
        cad = self.cadena(now)
        try:
            _emitido_por(cert, cad.intermedias["devices"], nombre)
        except CertificadoInvalido:
            # Quizá M1 regeneró su PKI: se fuerza una recarga (limitada por REINTENTO_MIN) y se reintenta.
            cad = self.cadena(now, forzar=True)
            _emitido_por(cert, cad.intermedias["devices"], nombre)
        _vigente(cad.intermedias["devices"], now, "Intermedia devices")
        _vigente(cert, now, nombre)
        device_id = _device_id(_perfil_entidad_final(cert, nombre, ExtendedKeyUsageOID.CLIENT_AUTH), nombre)
        self._no_revocado(cert, "devices", now, nombre)
        return Dispositivo(device_id=device_id, serial=format(cert.serial_number, "x"), certificado=cert)

    # ----- emisor de boletos (RF-35)
    def _validar_emisor(self, datos: dict, now: float) -> tuple[str, x509.Certificate]:
        nombre = "Certificado del emisor"
        try:
            cert = x509.load_pem_x509_certificate(str(datos["certificate_pem"]).encode())
        except (KeyError, ValueError) as exc:
            raise CertificadoInvalido(f"{nombre}: mal formado") from exc
        cad = self.cadena(now)
        try:
            _emitido_por(cert, cad.intermedias["signing"], nombre)
        except CertificadoInvalido:
            cad = self.cadena(now, forzar=True)
            _emitido_por(cert, cad.intermedias["signing"], nombre)
        _vigente(cert, now, nombre)
        if TICKET_SIGNER_URI not in _perfil_entidad_final(cert, nombre, ExtendedKeyUsageOID.CODE_SIGNING):
            raise CertificadoInvalido(f"{nombre}: no está autorizado para firmar boletos")
        # El kid se calcula de la llave DEL CERTIFICADO; el campo `jwk` de la respuesta se ignora,
        # así M4 (o quien se haga pasar por M4) no puede asociar un kid a una llave no certificada.
        kid = jwk_thumbprint(cert.public_key())
        if datos.get("kid") != kid:
            raise CertificadoInvalido(f"{nombre}: el kid no corresponde a la llave certificada")
        return kid, cert

    def llave_emisor(self, kid: str, now: float) -> ec.EllipticCurvePublicKey:
        """Llave pública del emisor de boletos para `kid`, validada contra la intermedia `signing`."""
        with self._lock:
            cert = self._emisores.get(kid)
            if cert is None:
                negativo = self._kid_negativo.get(kid)
                if negativo and now - negativo[0] < KID_NEGATIVO_TTL:
                    raise CertificadoInvalido(negativo[1])
                try:
                    datos = clients.fetch_issuer_certificate()
                except Exception as exc:  # noqa: BLE001
                    raise PKINoDisponible("No se pudo obtener el certificado del emisor (M4)") from exc
                try:
                    kid_cert, cert_nuevo = self._validar_emisor(datos, now)
                except CertificadoInvalido as exc:
                    self._kid_negativo[kid] = (now, str(exc))
                    raise
                self._emisores[kid_cert] = cert_nuevo
                cert = self._emisores.get(kid)
                if cert is None:
                    motivo = "Llave de firma (kid) desconocida"
                    self._kid_negativo[kid] = (now, motivo)
                    raise CertificadoInvalido(motivo)
        # Vigencia y revocación se revisan en CADA uso (la CRL se refresca cada 30 s), no solo al
        # descargar: así revocar el certificado de M4 deja de aceptar sus boletos casi de inmediato.
        _vigente(cert, now, "Certificado del emisor")
        self._no_revocado(cert, "signing", now, "Certificado del emisor")
        return cert.public_key()


almacen = AlmacenConfianza()
