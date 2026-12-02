"""Llave de firma del emisor y su certificado de la PKI de M1.

Ciclo de vida:
1. Al arrancar se carga la llave de BD (descifrándola con ISSUANCE_KEK) o se genera una nueva.
2. En un hilo aparte se pide a M1 el certificado (perfil `signing`) con reintentos y backoff, para que M4
   arranque aunque M1 esté caído. Mientras no haya certificado, emitir responde 503.
3. Con certificado, se firman boletos ES256 con `kid` = huella RFC 7638 de la llave pública.
"""
import logging
import random
import threading
from datetime import datetime, timezone

from boletos_common.crypto import seal, unseal
from boletos_common.encoding import b64u_decode
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID
from sqlalchemy import select, text

from . import clients, config, jws
from .database import SessionLocal
from .models import LlaveFirma

log = logging.getLogger("emision.firma")

# Candado consultivo de PostgreSQL: si dos réplicas arrancan a la vez, solo una genera la llave.
_CANDADO_LLAVE = 0x4D34_4B45  # "M4KE"


class EmisorNoListo(Exception):
    """Aún no hay certificado de M1 para la llave de firma."""


def _aad(kid: str) -> bytes:
    # La AAD amarra el blob cifrado a su kid: cambiar el kid o mover el blob a otra fila rompe el tag GCM.
    return f"boletos-emisor|llave-firma|{kid}".encode()


def _spki(publica: ec.EllipticCurvePublicKey) -> bytes:
    return publica.public_bytes(serialization.Encoding.DER, serialization.PublicFormat.SubjectPublicKeyInfo)


class Firmador:
    def __init__(self):
        self._lock = threading.RLock()
        self._privada: ec.EllipticCurvePrivateKey | None = None
        self.kid: str | None = None
        self.jwk: dict | None = None
        self._cert_pem: str | None = None
        self._cadena_pem: str | None = None
        self._publicas: dict[str, ec.EllipticCurvePublicKey] = {}

    # ------------------------------------------------------------------ llave

    def cargar_o_generar(self) -> None:
        kek = config.issuance_kek()
        with SessionLocal() as db, db.begin():
            db.execute(text("SELECT pg_advisory_xact_lock(:k)"), {"k": _CANDADO_LLAVE})
            fila = db.scalar(select(LlaveFirma).where(LlaveFirma.activa.is_(True)).order_by(LlaveFirma.creado_en.desc()))
            if fila is None:
                privada = ec.generate_private_key(ec.SECP256R1())
                jwk = jws.jwk_publica(privada.public_key())
                der = privada.private_bytes(serialization.Encoding.DER, serialization.PrivateFormat.PKCS8,
                                            serialization.NoEncryption())
                fila = LlaveFirma(kid=jwk["kid"], llave_cifrada=seal(kek, der, _aad(jwk["kid"])), jwk_publica=jwk,
                                  activa=True, creado_en=datetime.now(timezone.utc))
                db.add(fila)
                log.info("Llave de firma nueva generada (kid=%s)", jwk["kid"])
            else:
                der = unseal(kek, fila.llave_cifrada, _aad(fila.kid))
                privada = serialization.load_der_private_key(der, password=None)
                if not isinstance(privada, ec.EllipticCurvePrivateKey) or privada.curve.name != "secp256r1":
                    raise RuntimeError("La llave de firma guardada no es EC P-256")
                if jws.thumbprint_rfc7638(privada.public_key()) != fila.kid:
                    raise RuntimeError("El kid guardado no corresponde a la llave de firma")
            # Llaves públicas de todas las versiones: los boletos firmados antes de una rotación siguen verificando.
            publicas = {f.kid: _publica_desde_jwk(f.jwk_publica) for f in db.scalars(select(LlaveFirma))}
            publicas[fila.kid] = privada.public_key()
            with self._lock:
                self._privada, self.kid, self.jwk = privada, fila.kid, dict(fila.jwk_publica)
                self._cert_pem, self._cadena_pem = fila.certificado_pem, fila.cadena_pem
                self._publicas = publicas

    def publica(self, kid: str) -> ec.EllipticCurvePublicKey | None:
        with self._lock:
            return self._publicas.get(kid)

    # ------------------------------------------------------------------ certificado

    def listo(self) -> bool:
        with self._lock:
            return self._privada is not None and self._cert_pem is not None

    def certificado(self) -> dict:
        with self._lock:
            if self._cert_pem is None:
                raise EmisorNoListo()
            return {"kid": self.kid, "jwk": dict(self.jwk), "certificate_pem": self._cert_pem,
                    "chain_pem": self._cadena_pem}

    def construir_csr(self) -> str:
        """CSR firmado con nuestra llave: prueba a M1 que poseemos la privada sin enviarla (RF-12)."""
        with self._lock:
            privada = self._privada
        nombre = config.NOMBRE_FIRMANTE
        csr = (
            x509.CertificateSigningRequestBuilder()
            .subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, nombre),
                                     x509.NameAttribute(NameOID.ORGANIZATION_NAME, "Sistema de Boletos ESCOM")]))
            .add_extension(x509.SubjectAlternativeName(
                [x509.UniformResourceIdentifier(f"urn:boletos:signer:{nombre}")]), critical=False)
            .sign(privada, hashes.SHA256())
        )
        return csr.public_bytes(serialization.Encoding.PEM).decode()

    def _validar_certificado(self, cert_pem: str, cadena_pem: str) -> x509.Certificate:
        """No confiamos ciegamente en la respuesta: el certificado debe ser de NUESTRA llave, estar vigente
        y estar firmado por una CA incluida en la cadena (la intermedia `signing`)."""
        cert = x509.load_pem_x509_certificate(cert_pem.encode())
        with self._lock:
            propia = _spki(self._privada.public_key())
        if _spki(cert.public_key()) != propia:
            raise ValueError("El certificado de M1 no corresponde a la llave del emisor")
        ahora = datetime.now(timezone.utc)
        if not cert.not_valid_before_utc <= ahora < cert.not_valid_after_utc:
            raise ValueError("El certificado de M1 no está vigente")
        cadena = x509.load_pem_x509_certificates(cadena_pem.encode()) if cadena_pem.strip() else []
        emisor = next((c for c in cadena if c.subject == cert.issuer), None)
        if emisor is None:
            raise ValueError("La cadena de M1 no incluye la CA emisora del certificado")
        cert.verify_directly_issued_by(emisor)  # lanza si la firma no es de esa CA
        return cert

    def asegurar_certificado(self) -> bool:
        """Pide el certificado a M1 si aún no lo tenemos. Lanza si M1 falla (el hilo reintenta)."""
        if self.listo():
            return True
        resp = clients.firmar_csr(self.construir_csr(), config.PERFIL_CSR, config.NOMBRE_FIRMANTE)
        cert_pem, cadena_pem = str(resp.get("certificate_pem") or ""), str(resp.get("chain_pem") or "")
        cert = self._validar_certificado(cert_pem, cadena_pem)
        serial = str(resp.get("serial") or format(cert.serial_number, "x"))
        with SessionLocal() as db:
            fila = db.get(LlaveFirma, self.kid, with_for_update=True)
            fila.certificado_pem, fila.cadena_pem, fila.serial = cert_pem, cadena_pem, serial
            fila.certificado_en = datetime.now(timezone.utc)
            db.commit()
        with self._lock:
            self._cert_pem, self._cadena_pem = cert_pem, cadena_pem
        log.info("Certificado del emisor obtenido de M1 (serial=%s, kid=%s)", serial, self.kid)
        return True

    def iniciar_hilo_certificado(self, alto: threading.Event, base: float = config.CERT_REINTENTO_BASE,
                                 tope: float = config.CERT_REINTENTO_TOPE) -> threading.Thread:
        """Reintenta con backoff exponencial + jitter hasta obtener el certificado (o hasta apagar)."""

        def _bucle():
            espera = base
            while not alto.is_set() and not self.listo():
                try:
                    self.asegurar_certificado()
                    return
                except Exception as exc:  # noqa: BLE001 - M1 caído, respuesta inválida, etc.
                    log.warning("No se obtuvo el certificado de M1 (%s); reintento en %.1f s", exc, espera)
                if alto.wait(espera + random.uniform(0, espera / 4)):
                    return
                espera = min(espera * 2, tope)

        hilo = threading.Thread(target=_bucle, name="m4-certificado", daemon=True)
        hilo.start()
        return hilo

    # ------------------------------------------------------------------ firma

    def firmar(self, payload: dict) -> tuple[str, str]:
        """Devuelve (jws, kid). Solo firma con certificado: M6 valida la cadena contra la PKI de M1, así que
        un boleto firmado con una llave sin certificar sería rechazado en la puerta."""
        with self._lock:
            if self._privada is None or self._cert_pem is None:
                raise EmisorNoListo()
            privada, kid = self._privada, self.kid
        header = {"alg": config.JWS_ALG, "typ": config.JWS_TYP, "kid": kid}
        return jws.firmar_compacto(privada, header, payload), kid


def _publica_desde_jwk(jwk: dict) -> ec.EllipticCurvePublicKey:
    # EllipticCurvePublicNumbers.public_key() valida que el punto esté en la curva.
    return ec.EllipticCurvePublicNumbers(int.from_bytes(b64u_decode(jwk["x"]), "big"),
                                         int.from_bytes(b64u_decode(jwk["y"]), "big"), ec.SECP256R1()).public_key()


firmador = Firmador()
