import httpx

from .config import env


def internal_client(timeout: float = 5.0) -> httpx.Client:
    """Cliente para llamadas entre servicios (incluye X-Internal-Key)."""
    return httpx.Client(timeout=timeout, headers={"X-Internal-Key": env("INTERNAL_API_KEY", required=True) or ""})
