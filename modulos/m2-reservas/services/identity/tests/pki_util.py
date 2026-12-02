"""Utilidades de prueba para la PKI: generación de CSR y lectura de la cadena publicada."""
from cryptography import x509
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.x509.oid import NameOID


def generar_csr(cn: str = "solicitante", llave=None, extensiones: list[tuple[x509.ExtensionType, bool]] = (),
                hash_alg=None):
    """Devuelve (llave_privada, csr_pem). La llave se queda del lado del solicitante (nunca se envía)."""
    llave = llave or ec.generate_private_key(ec.SECP256R1())
    b = x509.CertificateSigningRequestBuilder().subject_name(x509.Name([x509.NameAttribute(NameOID.COMMON_NAME, cn)]))
    for ext, critica in extensiones:
        b = b.add_extension(ext, critical=critica)
    csr = b.sign(llave, hash_alg or hashes.SHA256())
    return llave, csr.public_bytes(serialization.Encoding.PEM).decode()


def cadena(client) -> tuple[x509.Certificate, dict[str, x509.Certificate]]:
    data = client.get("/pki/ca-chain").json()
    raiz = x509.load_pem_x509_certificate(data["root"].encode())
    inter = {k: x509.load_pem_x509_certificate(v.encode()) for k, v in data["intermediates"].items()}
    return raiz, inter


def ext(cert, clase):
    return cert.extensions.get_extension_for_class(clase)


def ski(cert) -> bytes:
    return ext(cert, x509.SubjectKeyIdentifier).value.digest
