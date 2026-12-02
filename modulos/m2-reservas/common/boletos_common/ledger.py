"""Cadena de hashes para bitácoras a prueba de alteraciones."""
import hashlib
import hmac
from typing import Any, Iterable

from .canonical import canonical_json

GENESIS = "0" * 64


def chain_hash(prev_hash: str, entry: dict[str, Any]) -> str:
    return hashlib.sha256(prev_hash.encode("ascii") + canonical_json(entry)).hexdigest()


def chain_mac(key: bytes, entry_hash: str) -> str:
    return hmac.new(key, entry_hash.encode("ascii"), hashlib.sha256).hexdigest()


def verify_chain(entries: Iterable[tuple[dict[str, Any], str, str, str | None]], key: bytes | None = None):
    """entries: (entrada, prev_hash, entry_hash, mac) en orden. Devuelve (ok, total, índice_del_primer_error)."""
    expected_prev = GENESIS
    count = 0
    for i, (entry, prev_hash, entry_hash, mac) in enumerate(entries):
        count += 1
        if prev_hash != expected_prev or chain_hash(prev_hash, entry) != entry_hash:
            return False, count, i
        if key is not None and mac is not None and not hmac.compare_digest(chain_mac(key, entry_hash), mac):
            return False, count, i
        expected_prev = entry_hash
    return True, count, None
