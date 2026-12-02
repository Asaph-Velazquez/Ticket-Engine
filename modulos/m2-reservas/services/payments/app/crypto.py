"""Criptografía de M3: ECDH P-256 + HKDF-SHA256 (RF-26), AES-256-GCM (RF-27) y firma de webhook (RF-31)."""
import base64
import hashlib
import hmac
import os
import re
import time

from boletos_common.crypto import seal, unseal
from cryptography.hazmat.primitives import hashes
from cryptography.hazmat.primitives.asymmetric import ec
from cryptography.hazmat.primitives.ciphers.aead import AESGCM
from cryptography.hazmat.primitives.kdf.hkdf import HKDF
from cryptography.hazmat.primitives.serialization import Encoding, PublicFormat

from . import config

_B64U = re.compile(r"^[A-Za-z0-9_-]*$")


def b64u_estricto(valor: str, campo: str) -> bytes:
    """base64url sin padding, rechazando caracteres fuera del alfabeto.

    `base64.urlsafe_b64decode` ignora en silencio caracteres inválidos; aquí los rechazamos para que dos
    textos distintos nunca decodifiquen a los mismos bytes.
    """
    if not isinstance(valor, str) or not _B64U.fullmatch(valor) or len(valor) % 4 == 1:
        raise ValueError(f"{campo} no es base64url válido")
    return base64.urlsafe_b64decode(valor + "=" * (-len(valor) % 4))


# --------------------------------------------------------------------------- RF-26: ECDH + HKDF


def cargar_publica_cliente(raw: bytes) -> ec.EllipticCurvePublicKey:
    """Valida la llave pública del navegador: punto P-256 sin comprimir (0x04 || X || Y, 65 bytes).

    `from_encoded_point` comprueba que el punto esté en la curva; sin esa validación un atacante podría
    mandar un punto de otra curva ("invalid curve attack") y extraer bits de nuestra llave privada.
    P-256 tiene cofactor 1, así que no hay subgrupos pequeños que filtrar.
    """
    if len(raw) != 65 or raw[0] != 0x04:
        raise ValueError("La llave pública debe ser un punto P-256 sin comprimir de 65 bytes")
    try:
        return ec.EllipticCurvePublicKey.from_encoded_point(ec.SECP256R1(), raw)
    except ValueError as exc:
        raise ValueError("La llave pública no es un punto válido de P-256") from exc


def derivar_clave(secreto_compartido: bytes, salt: bytes) -> bytes:
    """K = HKDF-SHA256(ECDH, salt, info="boletos-pagos-v1", 32 bytes).

    El secreto ECDH crudo (coordenada X) no es uniforme; HKDF lo convierte en una llave AES de 256 bits
    indistinguible de aleatoria. El salt aleatorio de 32 bytes hace única cada derivación.
    """
    return HKDF(algorithm=hashes.SHA256(), length=32, salt=salt, info=config.HKDF_INFO).derive(secreto_compartido)


def acuerdo_ecdh(publica_cliente: ec.EllipticCurvePublicKey) -> tuple[bytes, bytes, bytes]:
    """Genera un par efímero del servidor y devuelve (publica_servidor_65B, salt, K).

    La privada efímera vive solo dentro de esta función: no se guarda nunca (secreto hacia adelante).
    """
    privada = ec.generate_private_key(ec.SECP256R1())
    compartido = privada.exchange(ec.ECDH(), publica_cliente)
    salt = os.urandom(32)
    k = derivar_clave(compartido, salt)
    publica = privada.public_key().public_bytes(Encoding.X962, PublicFormat.UncompressedPoint)
    return publica, salt, k


def _aad_llave(handshake_id: str, usuario_id: str) -> bytes:
    # La AAD amarra el blob cifrado a su fila: copiar la llave de un handshake a otro rompe el tag GCM.
    return f"handshake|{handshake_id}|{usuario_id}".encode()


def sellar_clave_sesion(k: bytes, handshake_id: str, usuario_id: str) -> bytes:
    return seal(config.payments_kek(), k, _aad_llave(handshake_id, usuario_id))


def abrir_clave_sesion(blob: bytes, handshake_id: str, usuario_id: str) -> bytes:
    return unseal(config.payments_kek(), blob, _aad_llave(handshake_id, usuario_id))


# --------------------------------------------------------------------------- RF-27: orden cifrada


def aad_orden(handshake_id: str, usuario_id: str) -> bytes:
    """AAD = handshake_id|user_id: el texto cifrado solo es válido para ESE handshake y ESE usuario,
    así no se puede reenviar la orden cifrada de otra persona ni moverla a otra sesión."""
    return f"{handshake_id}|{usuario_id}".encode()


def descifrar_orden(k: bytes, iv: bytes, ciphertext: bytes, aad: bytes) -> bytes:
    """AES-256-GCM: confidencialidad + integridad. Si un solo bit del ct, tag, IV o AAD cambia → InvalidTag."""
    return AESGCM(k).decrypt(iv, ciphertext, aad)


def sellar_secreto(valor: str, contexto: str) -> bytes:
    return seal(config.payments_kek(), valor.encode(), contexto.encode())


def abrir_secreto(blob: bytes, contexto: str) -> str:
    return unseal(config.payments_kek(), blob, contexto.encode()).decode()


# --------------------------------------------------------------------------- RF-31: firma del webhook


class FirmaWebhookInvalida(Exception):
    """La firma del webhook no es válida (mensaje en español, apto para la respuesta HTTP)."""


def firmar_webhook(payload: bytes, secreto: str, timestamp: int | None = None) -> str:
    """Esquema de Stripe: `t=<ts>,v1=<hex HMAC-SHA256(secret, f"{t}.{body}")>`.

    El timestamp va dentro del MAC: un atacante no puede "refrescar" un evento viejo para pasar la ventana.
    """
    t = int(time.time()) if timestamp is None else int(timestamp)
    mac = hmac.new(secreto.encode(), f"{t}.".encode() + payload, hashlib.sha256).hexdigest()
    return f"t={t},v1={mac}"


def verificar_firma_webhook(payload: bytes, encabezado: str | None, secreto: str,
                            tolerancia: int = config.WEBHOOK_TOLERANCIA_SEGUNDOS, ahora: int | None = None) -> int:
    """Verifica `Stripe-Signature`. Devuelve el timestamp firmado o lanza FirmaWebhookInvalida.

    - Acepta varias firmas `v1` (Stripe manda dos durante la rotación del secreto); basta que una coincida.
    - Ignora otros esquemas (`v0` es de pruebas de Stripe y no debe aceptarse).
    - Compara con `hmac.compare_digest` (tiempo constante, sin oráculo de tiempos).
    - Rechaza timestamps fuera de ±tolerancia: anti-replay y anti-eventos "del futuro".
    """
    if not encabezado:
        raise FirmaWebhookInvalida("Falta el encabezado Stripe-Signature")
    timestamps: list[str] = []
    firmas: list[str] = []
    for parte in encabezado.split(","):
        clave, sep, valor = parte.strip().partition("=")
        if not sep:
            continue
        if clave == "t":
            timestamps.append(valor.strip())
        elif clave == "v1":
            firmas.append(valor.strip().lower())
    if len(timestamps) != 1 or not timestamps[0].isdigit():
        raise FirmaWebhookInvalida("Encabezado Stripe-Signature sin timestamp válido")
    if not firmas:
        raise FirmaWebhookInvalida("Encabezado Stripe-Signature sin firma v1")
    t = int(timestamps[0])
    ahora = int(time.time()) if ahora is None else ahora
    if abs(ahora - t) > tolerancia:
        raise FirmaWebhookInvalida("Timestamp del webhook fuera de la tolerancia de 300 s")
    esperado = hmac.new(secreto.encode(), f"{t}.".encode() + payload, hashlib.sha256).hexdigest()
    # Se comparan todas (sin cortar en la primera) para no revelar por tiempos cuál coincidió.
    coincide = False
    for firma in firmas:
        coincide |= hmac.compare_digest(esperado.encode(), firma.encode())
    if not coincide:
        raise FirmaWebhookInvalida("Firma del webhook inválida")
    return t
