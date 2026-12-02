"""PKI del sistema (RF-10 a RF-17), construida con la librería `cryptography`.

Jerarquía de dos niveles:

    Boletos Root CA (ECDSA P-256, autofirmada, 10 años, pathLen=1)
      ├── Boletos Services CA (pathLen=0, 5 años) → certificados `service` (mTLS entre servicios)
      ├── Boletos Devices CA  (pathLen=0, 5 años) → certificados `device` (escáneres de acceso)
      └── Boletos Signing CA  (pathLen=0, 5 años) → certificados `signing` (firma de boletos, p. ej. M4)

¿Por qué intermedias? La raíz es el ancla de confianza de todo el sistema; si se usara a diario, su llave
estaría expuesta en cada operación. Con intermedias, la llave raíz **solo** se descifra dentro de
`_emitir_intermedia` (en la práctica, una vez en la vida del sistema) y cada intermedia limita el daño a su
dominio: comprometer la de dispositivos no permite firmar boletos, porque M6 valida la cadena de los boletos
contra la intermedia `signing` y la de los escáneres contra `devices`.

¿Por qué pathLen? `pathLen=1` en la raíz y `pathLen=0` en las intermedias hace que una intermedia no pueda crear
sub-CA: un verificador X.509 rechaza cualquier cadena más larga.

¿Por qué P-256? Seguridad de ~128 bits con llaves y firmas pequeñas (útil en QR y escáneres) y soporte nativo
en WebCrypto, que usa el frontend.
"""
import logging
import re
from datetime import timedelta

from cryptography import x509
from cryptography.exceptions import InvalidTag, UnsupportedAlgorithm
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import ExtendedKeyUsageOID, NameOID
from sqlalchemy import func, select
from sqlalchemy.orm import Session

from boletos_common.config import ConfigError
from boletos_common.crypto import seal, unseal

from . import security_log, settings
from .errores import Conflicto, ErrorValidacion, NoEncontrado
from .models import AutoridadCertificadora, Certificado, Dispositivo, utcnow

log = logging.getLogger("pki")

ORGANIZACION = "Sistema Seguro de Boletos"
CN_RAIZ = "Boletos Root CA"
INTERMEDIAS = {"services": "Boletos Services CA", "devices": "Boletos Devices CA", "signing": "Boletos Signing CA"}
PERFIL_A_CA = {"service": "services", "device": "devices", "signing": "signing"}

VIGENCIA_RAIZ = timedelta(days=3650)
VIGENCIA_INTERMEDIA = timedelta(days=1825)
VIGENCIA_ENTIDAD_FINAL = timedelta(days=365)
VIGENCIA_DISPOSITIVO = timedelta(days=730)
# `notBefore` unos minutos en el pasado para tolerar relojes ligeramente desfasados entre servicios.
TOLERANCIA_RELOJ = timedelta(minutes=5)
VIGENCIA_CRL = timedelta(days=1)  # RF-14
MARGEN_REGENERAR_CRL = timedelta(hours=1)  # se regenera antes de vencer para que nunca se publique una CRL caduca

MAX_DNS = 10
_ETIQUETA_DNS = re.compile(r"^(?!-)[a-z0-9-]{1,63}(?<!-)$")
_NOMBRE_FIRMANTE = re.compile(r"^[A-Za-z0-9][A-Za-z0-9._-]{1,63}$")
_SERIAL_HEX = re.compile(r"^[0-9a-f]{1,40}$")

# Motivos de revocación de RFC 5280 §5.3.1 aplicables a certificados de entidad final.
_MOTIVOS = {
    f.value.lower(): f
    for f in (x509.ReasonFlags.unspecified, x509.ReasonFlags.key_compromise, x509.ReasonFlags.affiliation_changed,
              x509.ReasonFlags.superseded, x509.ReasonFlags.cessation_of_operation,
              x509.ReasonFlags.privilege_withdrawn)
}


# ------------------------------------------------------------------------------------------------- utilidades
def _nombre(cn: str, ou: str | None = None) -> x509.Name:
    attrs = [x509.NameAttribute(NameOID.COUNTRY_NAME, "MX"),
             x509.NameAttribute(NameOID.ORGANIZATION_NAME, ORGANIZACION)]
    if ou:
        attrs.append(x509.NameAttribute(NameOID.ORGANIZATIONAL_UNIT_NAME, ou))
    attrs.append(x509.NameAttribute(NameOID.COMMON_NAME, cn[:64]))  # X.520: CN de máximo 64 caracteres
    return x509.Name(attrs)


def _key_usage(**activos: bool) -> x509.KeyUsage:
    banderas = dict(digital_signature=False, content_commitment=False, key_encipherment=False,
                    data_encipherment=False, key_agreement=False, key_cert_sign=False, crl_sign=False,
                    encipher_only=False, decipher_only=False)
    banderas.update(activos)
    return x509.KeyUsage(**banderas)


def serial_hex(numero: int) -> str:
    return format(numero, "x")


def normalizar_serial(serial: str) -> str:
    """Acepta el serial en hexadecimal (con o sin `0x`, `:` o mayúsculas) y lo deja en hex minúsculas canónico."""
    s = (serial or "").strip().lower().replace(":", "")
    if s.startswith("0x"):
        s = s[2:]
    if not _SERIAL_HEX.match(s):
        raise ErrorValidacion("Número de serie inválido (se espera hexadecimal)")
    return serial_hex(int(s, 16))


def _aad(nombre_ca: str) -> bytes:
    # AAD de AES-GCM: liga el blob cifrado a su CA; intercambiar blobs entre filas hace fallar el descifrado.
    return b"boletos/M1/ca/" + nombre_ca.encode("ascii")


def _sellar_llave(nombre_ca: str, llave: ec.EllipticCurvePrivateKey) -> bytes:
    """RF-11: la llave privada se serializa (PKCS#8) y se cifra con AES-256-GCM bajo PKI_KEK antes de ir a la BD."""
    der = llave.private_bytes(serialization.Encoding.DER, serialization.PrivateFormat.PKCS8,
                              serialization.NoEncryption())
    return seal(settings.pki_kek(), der, _aad(nombre_ca))


def _abrir_llave(fila: AutoridadCertificadora) -> ec.EllipticCurvePrivateKey:
    try:
        der = unseal(settings.pki_kek(), fila.llave_privada_cifrada, _aad(fila.nombre))
    except InvalidTag as exc:
        raise ConfigError(f"PKI_KEK no corresponde a la llave guardada de la CA {fila.nombre}") from exc
    llave = serialization.load_der_private_key(der, password=None)
    assert isinstance(llave, ec.EllipticCurvePrivateKey)
    return llave


def _llave_intermedia(fila: AutoridadCertificadora) -> ec.EllipticCurvePrivateKey:
    """Descifra la llave de una intermedia. Rechaza la raíz a propósito: la raíz solo se usa en `_emitir_intermedia`."""
    if fila.nombre == "root":
        raise RuntimeError("La llave raíz solo puede usarse para emitir CA intermedias")
    return _abrir_llave(fila)


def _cert(pem: str) -> x509.Certificate:
    return x509.load_pem_x509_certificate(pem.encode("ascii"))


def _pem(cert: x509.Certificate) -> str:
    return cert.public_bytes(serialization.Encoding.PEM).decode("ascii")


def _ski(cert: x509.Certificate) -> x509.SubjectKeyIdentifier:
    return cert.extensions.get_extension_for_class(x509.SubjectKeyIdentifier).value


def _ca(db: Session, nombre: str, bloquear: bool = False) -> AutoridadCertificadora:
    fila = db.get(AutoridadCertificadora, nombre, with_for_update=bloquear or None, populate_existing=bloquear)
    if fila is None:
        raise NoEncontrado(f"CA desconocida: {nombre}")
    return fila


def _registrar(db: Session, cert: x509.Certificate, emisor: str, perfil: str) -> Certificado:
    fila = Certificado(serial=serial_hex(cert.serial_number), emisor=emisor, perfil=perfil,
                       sujeto=cert.subject.rfc4514_string()[:255], certificado_pem=_pem(cert),
                       no_antes=cert.not_valid_before_utc, no_despues=cert.not_valid_after_utc, estado="valid")
    db.add(fila)
    db.flush()
    return fila


# ------------------------------------------------------------------------------------- jerarquía (RF-10, RF-11)
def asegurar_jerarquia(db: Session) -> None:
    """Crea la raíz y las tres intermedias si faltan; genera la CRL inicial de cada intermedia.

    Se llama al arrancar *dentro* del candado consultivo de `bootstrap.py`, así que dos procesos que arrancan a la
    vez no pueden crear dos jerarquías; además la PK `autoridad_certificadora.nombre` lo impide a nivel de BD.
    """
    raiz = db.get(AutoridadCertificadora, "root")
    if raiz is None:
        if db.scalar(select(func.count()).select_from(AutoridadCertificadora)):
            raise ConfigError("Estado inconsistente de la PKI: hay intermedias sin raíz")
        raiz = _crear_raiz(db)
    for nombre in INTERMEDIAS:
        fila = db.get(AutoridadCertificadora, nombre)
        if fila is None:
            fila = _emitir_intermedia(db, raiz, nombre)
        else:
            _llave_intermedia(fila)  # falla rápido si PKI_KEK cambió
        if fila.crl_pem is None:
            regenerar_crl(db, nombre)


def _crear_raiz(db: Session) -> AutoridadCertificadora:
    """Genera la llave raíz, se autofirma y la sella de inmediato. No se vuelve a usar fuera de `_emitir_intermedia`."""
    llave = ec.generate_private_key(ec.SECP256R1())
    sujeto = _nombre(CN_RAIZ)
    ski = x509.SubjectKeyIdentifier.from_public_key(llave.public_key())
    ahora = utcnow()
    cert = (
        x509.CertificateBuilder()
        .subject_name(sujeto)
        .issuer_name(sujeto)  # autofirmada: emisor = sujeto
        .public_key(llave.public_key())
        .serial_number(x509.random_serial_number())  # 159 bits aleatorios: impredecible (mitiga colisiones de prefijo)
        .not_valid_before(ahora - TOLERANCIA_RELOJ)
        .not_valid_after(ahora + VIGENCIA_RAIZ)
        .add_extension(x509.BasicConstraints(ca=True, path_length=1), critical=True)
        .add_extension(_key_usage(key_cert_sign=True, crl_sign=True), critical=True)
        .add_extension(ski, critical=False)
        .add_extension(x509.AuthorityKeyIdentifier.from_issuer_subject_key_identifier(ski), critical=False)
        .sign(llave, hashes.SHA256())
    )
    fila = AutoridadCertificadora(nombre="root", serial=serial_hex(cert.serial_number), certificado_pem=_pem(cert),
                                  llave_privada_cifrada=_sellar_llave("root", llave))
    del llave  # Python no garantiza borrar memoria, pero acotamos al mínimo la vida de la referencia
    db.add(fila)
    _registrar(db, cert, emisor="root", perfil="root")
    security_log.registrar(db, "cert_issued", sujeto=fila.serial, detalle={"perfil": "root", "cn": CN_RAIZ})
    log.info("CA raíz creada (serial=%s)", fila.serial)
    return fila


def _emitir_intermedia(db: Session, raiz: AutoridadCertificadora, nombre: str) -> AutoridadCertificadora:
    """ÚNICA función que descifra y usa la llave raíz (RF-10, RF-11)."""
    raiz_cert = _cert(raiz.certificado_pem)
    llave = ec.generate_private_key(ec.SECP256R1())
    ahora = utcnow()
    llave_raiz = _abrir_llave(raiz)
    try:
        cert = (
            x509.CertificateBuilder()
            .subject_name(_nombre(INTERMEDIAS[nombre]))
            .issuer_name(raiz_cert.subject)
            .public_key(llave.public_key())
            .serial_number(x509.random_serial_number())
            .not_valid_before(ahora - TOLERANCIA_RELOJ)
            # Una CA no debe vivir más que su emisor: se recorta a la vigencia de la raíz.
            .not_valid_after(min(ahora + VIGENCIA_INTERMEDIA, raiz_cert.not_valid_after_utc))
            .add_extension(x509.BasicConstraints(ca=True, path_length=0), critical=True)
            .add_extension(_key_usage(key_cert_sign=True, crl_sign=True), critical=True)
            .add_extension(x509.SubjectKeyIdentifier.from_public_key(llave.public_key()), critical=False)
            .add_extension(x509.AuthorityKeyIdentifier.from_issuer_subject_key_identifier(_ski(raiz_cert)),
                           critical=False)
            .sign(llave_raiz, hashes.SHA256())
        )
    finally:
        del llave_raiz
    fila = AutoridadCertificadora(nombre=nombre, serial=serial_hex(cert.serial_number), certificado_pem=_pem(cert),
                                  llave_privada_cifrada=_sellar_llave(nombre, llave))
    db.add(fila)
    _registrar(db, cert, emisor="root", perfil="intermediate")
    security_log.registrar(db, "cert_issued", sujeto=fila.serial,
                           detalle={"perfil": "intermediate", "ca": nombre, "cn": INTERMEDIAS[nombre]})
    log.info("CA intermedia %s creada (serial=%s)", nombre, fila.serial)
    return fila


def cadena_ca(db: Session) -> dict:
    """RF-15: `{"root": pem, "intermediates": {"services": pem, "devices": pem, "signing": pem}}`."""
    return {"root": _ca(db, "root").certificado_pem,
            "intermediates": {n: _ca(db, n).certificado_pem for n in INTERMEDIAS}}


def cadena_pem(db: Session, ca_nombre: str) -> str:
    """Cadena para una entidad final: intermedia emisora seguida de la raíz."""
    return _ca(db, ca_nombre).certificado_pem + _ca(db, "root").certificado_pem


# ------------------------------------------------------------------------------------------ CSR (RF-12, RF-13)
def cargar_csr(csr_pem: str) -> x509.CertificateSigningRequest:
    """Valida un CSR PKCS#10: formato, llave EC P-256, algoritmo de hash fuerte y firma (prueba de posesión)."""
    if not isinstance(csr_pem, str) or not csr_pem.strip():
        raise ErrorValidacion("Falta el CSR")
    try:
        csr = x509.load_pem_x509_csr(csr_pem.strip().encode("ascii"))
    except (ValueError, UnicodeEncodeError) as exc:
        raise ErrorValidacion("CSR mal formado (se espera PEM PKCS#10)") from exc
    try:
        llave = csr.public_key()
        algoritmo = csr.signature_hash_algorithm
    except (UnsupportedAlgorithm, ValueError) as exc:
        raise ErrorValidacion("El CSR usa un algoritmo no soportado") from exc
    if not isinstance(llave, ec.EllipticCurvePublicKey) or not isinstance(llave.curve, ec.SECP256R1):
        raise ErrorValidacion("La llave del CSR debe ser EC P-256")
    if not isinstance(algoritmo, (hashes.SHA256, hashes.SHA384, hashes.SHA512)):
        raise ErrorValidacion("El CSR debe firmarse con SHA-256 o superior")
    # Prueba de posesión: la firma del CSR solo puede generarla quien tiene la llave privada correspondiente a la
    # llave pública del CSR. Así nadie obtiene un certificado para una llave ajena. La llave privada nunca viaja.
    if not csr.is_signature_valid:
        raise ErrorValidacion("La firma del CSR no es válida")
    return csr


def _validar_dns(nombres: list[str] | None) -> list[str]:
    if not nombres:
        raise ErrorValidacion("El perfil service requiere al menos un nombre DNS (dns_names)")
    if len(nombres) > MAX_DNS:
        raise ErrorValidacion(f"Máximo {MAX_DNS} nombres DNS por certificado")
    salida: list[str] = []
    for n in nombres:
        limpio = (n if isinstance(n, str) else "").strip().lower().rstrip(".")
        # Sin comodines (*): cada servicio recibe exactamente los nombres que va a usar (mínimo privilegio).
        if not limpio or len(limpio) > 253 or not all(_ETIQUETA_DNS.match(e) for e in limpio.split(".")):
            raise ErrorValidacion("Nombre DNS inválido en dns_names")
        if limpio not in salida:
            salida.append(limpio)
    return salida


def validar_nombre_firmante(nombre: str | None) -> str:
    if not nombre or not _NOMBRE_FIRMANTE.match(nombre):
        raise ErrorValidacion("El perfil signing requiere `name` (2-64 caracteres: letras, dígitos, . _ -)")
    return nombre


def _cdp(ca_nombre: str) -> x509.CRLDistributionPoints | None:
    """Punto de distribución de la CRL (RFC 5280 §4.2.1.13), para que un verificador sepa dónde consultarla."""
    base = settings.public_base_url()
    if not base:
        return None
    url = f"{base}/pki/crl/{ca_nombre}"
    return x509.CRLDistributionPoints([x509.DistributionPoint(full_name=[x509.UniformResourceIdentifier(url)],
                                                              relative_name=None, reasons=None, crl_issuer=None)])


def emitir_certificado(db: Session, perfil: str, csr: x509.CertificateSigningRequest, *,
                       dns_names: list[str] | None = None, nombre: str | None = None,
                       device_id: str | None = None, actor: str | None = None,
                       ip: str | None = None) -> tuple[Certificado, str]:
    """Firma un CSR según el perfil (RF-12, RF-13). Devuelve `(fila_certificado, chain_pem)`.

    **Del CSR solo se toma la llave pública.** Sujeto, extensiones y vigencia los decide la CA según el perfil:
    si se copiaran las extensiones pedidas, un solicitante podría pedir `CA=TRUE` o un EKU que no le corresponde.
    """
    if perfil not in PERFIL_A_CA:
        raise ErrorValidacion("Perfil de certificado desconocido")
    ca_nombre = PERFIL_A_CA[perfil]

    if perfil == "service":
        nombres = _validar_dns(dns_names)
        sujeto = _nombre(nombre or nombres[0], "services")
        # Llave EC: no hay "keyEncipherment" (eso es de RSA); en TLS con ECDHE la llave firma (digitalSignature)
        # y en ECDH estático acuerda llaves (keyAgreement).
        ku = _key_usage(digital_signature=True, key_agreement=True)
        eku = [ExtendedKeyUsageOID.SERVER_AUTH, ExtendedKeyUsageOID.CLIENT_AUTH]  # mTLS: actúa como servidor y cliente
        san: list[x509.GeneralName] = [x509.DNSName(n) for n in nombres]
        vigencia = VIGENCIA_ENTIDAD_FINAL
    elif perfil == "device":
        if not device_id:
            raise ErrorValidacion("Falta device_id")
        sujeto = _nombre(nombre or f"device-{device_id}", "devices")
        ku = _key_usage(digital_signature=True)  # el escáner solo firma sus peticiones
        eku = [ExtendedKeyUsageOID.CLIENT_AUTH]
        san = [x509.UniformResourceIdentifier(f"urn:boletos:device:{device_id}")]  # identidad verificable por M6
        vigencia = VIGENCIA_DISPOSITIVO
    else:  # signing
        nombre = validar_nombre_firmante(nombre)
        sujeto = _nombre(nombre, "signing")
        # contentCommitment (antes nonRepudiation): la firma compromete al firmante con el contenido (el boleto).
        ku = _key_usage(digital_signature=True, content_commitment=True)
        eku = [ExtendedKeyUsageOID.CODE_SIGNING]
        san = [x509.UniformResourceIdentifier(f"urn:boletos:signer:{nombre}")]
        vigencia = VIGENCIA_ENTIDAD_FINAL

    ca_fila = _ca(db, ca_nombre)
    ca_cert = _cert(ca_fila.certificado_pem)
    publica = csr.public_key()
    ahora = utcnow()
    builder = (
        x509.CertificateBuilder()
        .subject_name(sujeto)
        .issuer_name(ca_cert.subject)
        .public_key(publica)
        .serial_number(x509.random_serial_number())
        .not_valid_before(ahora - TOLERANCIA_RELOJ)
        .not_valid_after(min(ahora + vigencia, ca_cert.not_valid_after_utc))
        .add_extension(x509.BasicConstraints(ca=False, path_length=None), critical=True)  # no puede emitir certificados
        .add_extension(ku, critical=True)
        .add_extension(x509.ExtendedKeyUsage(eku), critical=False)
        .add_extension(x509.SubjectAlternativeName(san), critical=False)
        # SKI/AKI: permiten construir la cadena sin ambigüedad (qué llave emitió a quién), incluso tras rotar CA.
        .add_extension(x509.SubjectKeyIdentifier.from_public_key(publica), critical=False)
        .add_extension(x509.AuthorityKeyIdentifier.from_issuer_subject_key_identifier(_ski(ca_cert)), critical=False)
    )
    cdp = _cdp(ca_nombre)
    if cdp is not None:
        builder = builder.add_extension(cdp, critical=False)
    llave_ca = _llave_intermedia(ca_fila)
    try:
        cert = builder.sign(llave_ca, hashes.SHA256())
    finally:
        del llave_ca
    fila = _registrar(db, cert, emisor=ca_nombre, perfil=perfil)
    security_log.registrar(db, "cert_issued", actor=actor, sujeto=fila.serial, ip=ip,
                           detalle={"perfil": perfil, "ca": ca_nombre, "cn": sujeto.get_attributes_for_oid(
                               NameOID.COMMON_NAME)[0].value})
    return fila, cadena_pem(db, ca_nombre)


# ------------------------------------------------------------------------------------- revocación y CRL (RF-14)
def interpretar_motivo(motivo: str | None) -> tuple[x509.ReasonFlags, str | None]:
    """Acepta un código RFC 5280 (`keyCompromise`, `key_compromise`, ...) o texto libre (→ `unspecified`)."""
    texto = (motivo or "").strip()[:200] or None
    clave = re.sub(r"[\s_-]", "", texto or "unspecified").lower()
    if clave in _MOTIVOS:
        return _MOTIVOS[clave], None
    return x509.ReasonFlags.unspecified, texto


def revocar(db: Session, serial: str, motivo: str | None, *, actor: str | None = None,
            ip: str | None = None) -> Certificado:
    """Revoca un certificado de entidad final y regenera la CRL firmada de su intermedia (RF-14, RF-17)."""
    s = normalizar_serial(serial)
    fila = db.get(Certificado, s, with_for_update=True, populate_existing=True)
    if fila is None:
        raise NoEncontrado("Certificado no encontrado")
    if fila.perfil in ("root", "intermediate"):
        # Revocar una CA exigiría una CRL firmada por la raíz, y la llave raíz no se usa para operar.
        raise ErrorValidacion("Los certificados de CA no se revocan desde la API")
    if fila.estado == "revoked":
        raise Conflicto("El certificado ya estaba revocado")
    codigo, texto = interpretar_motivo(motivo)
    ahora = utcnow()
    fila.estado = "revoked"
    fila.revocado_en = ahora
    fila.motivo_codigo = codigo.value
    fila.motivo_texto = texto
    # Si el certificado era de un escáner, el dispositivo deja de estar activo (RF-17).
    disp = db.scalar(select(Dispositivo).where(Dispositivo.serial == s).with_for_update())
    if disp is not None and disp.revocado_en is None:
        disp.activo = False
        disp.revocado_en = ahora
        security_log.registrar(db, "device_revoked", actor=actor, sujeto=disp.id, ip=ip,
                               detalle={"serial": s, "via": "pki_revoke"})
    db.flush()
    regenerar_crl(db, fila.emisor)
    security_log.registrar(db, "cert_revoked", actor=actor, sujeto=s, ip=ip,
                           detalle={"ca": fila.emisor, "perfil": fila.perfil, "motivo": codigo.value})
    return fila


def regenerar_crl(db: Session, ca_nombre: str, solo_si_vence: bool = False) -> str:
    """Firma una CRL nueva (válida 1 día) con la llave de la intermedia.

    La fila de la CA se bloquea (`SELECT ... FOR UPDATE`) para que `CRLNumber` sea estrictamente creciente aunque
    haya revocaciones concurrentes: un verificador usa ese número para descartar CRL viejas reinyectadas.
    """
    if ca_nombre not in INTERMEDIAS:
        raise NoEncontrado("CA desconocida (usa services, devices o signing)")
    fila = _ca(db, ca_nombre, bloquear=True)
    ahora = utcnow()
    if solo_si_vence and fila.crl_pem and fila.crl_siguiente and fila.crl_siguiente - ahora > MARGEN_REGENERAR_CRL:
        return fila.crl_pem
    ca_cert = _cert(fila.certificado_pem)
    numero = (fila.crl_numero or 0) + 1
    builder = (
        x509.CertificateRevocationListBuilder()
        .issuer_name(ca_cert.subject)
        .last_update(ahora)
        .next_update(ahora + VIGENCIA_CRL)
        .add_extension(x509.CRLNumber(numero), critical=False)
        .add_extension(x509.AuthorityKeyIdentifier.from_issuer_subject_key_identifier(_ski(ca_cert)), critical=False)
    )
    revocados = db.scalars(select(Certificado).where(Certificado.emisor == ca_nombre, Certificado.estado == "revoked")
                           .order_by(Certificado.revocado_en)).all()
    for c in revocados:
        entrada = x509.RevokedCertificateBuilder().serial_number(int(c.serial, 16)).revocation_date(c.revocado_en)
        # RFC 5280 §5.3.1: el motivo `unspecified` NO debe incluirse como extensión.
        if c.motivo_codigo and c.motivo_codigo != x509.ReasonFlags.unspecified.value:
            entrada = entrada.add_extension(x509.CRLReason(x509.ReasonFlags(c.motivo_codigo)), critical=False)
        builder = builder.add_revoked_certificate(entrada.build())
    llave = _llave_intermedia(fila)
    try:
        crl = builder.sign(llave, hashes.SHA256())
    finally:
        del llave
    fila.crl_pem = crl.public_bytes(serialization.Encoding.PEM).decode("ascii")
    fila.crl_numero = numero
    fila.crl_siguiente = ahora + VIGENCIA_CRL
    db.flush()
    return fila.crl_pem


def obtener_crl(db: Session, ca_nombre: str) -> str:
    """CRL vigente; si está por vencer se regenera (así siempre hay una CRL válida aunque no haya revocaciones)."""
    if ca_nombre not in INTERMEDIAS:
        raise NoEncontrado("CA desconocida (usa services, devices o signing)")
    fila = _ca(db, ca_nombre)
    if fila.crl_pem and fila.crl_siguiente and fila.crl_siguiente - utcnow() > MARGEN_REGENERAR_CRL:
        return fila.crl_pem
    return regenerar_crl(db, ca_nombre, solo_si_vence=True)


def estado_certificado(db: Session, serial: str) -> dict:
    """RF-15: estado de un certificado por número de serie."""
    fila = db.get(Certificado, normalizar_serial(serial))
    if fila is None:
        raise NoEncontrado("Certificado no encontrado")
    return {"serial": fila.serial, "status": fila.estado, "certificate_pem": fila.certificado_pem,
            "perfil": fila.perfil, "emisor": fila.emisor,
            "revocado_en": fila.revocado_en, "motivo": fila.motivo_codigo if fila.estado == "revoked" else None}
