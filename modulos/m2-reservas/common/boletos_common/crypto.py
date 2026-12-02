"""Cifrado autenticado para datos en reposo (llaves privadas, secretos de sesión)."""
import os

from cryptography.hazmat.primitives.ciphers.aead import AESGCM


def seal(kek: bytes, plaintext: bytes, aad: bytes = b"") -> bytes:
    """AES-256-GCM: devuelve nonce(12) || ciphertext || tag."""
    nonce = os.urandom(12)
    return nonce + AESGCM(kek[:32]).encrypt(nonce, plaintext, aad)


def unseal(kek: bytes, blob: bytes, aad: bytes = b"") -> bytes:
    return AESGCM(kek[:32]).decrypt(blob[:12], blob[12:], aad)
