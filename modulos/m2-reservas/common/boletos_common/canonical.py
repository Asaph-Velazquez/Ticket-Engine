import hashlib
import json
from typing import Any


def canonical_json(obj: Any) -> bytes:
    """Serialización determinista usada para firmas, MAC y hashes."""
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def sha256_hex(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()
