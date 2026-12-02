"""Fábrica de aplicaciones FastAPI con encabezados de seguridad, /health y guardia del gateway."""
import hmac
import json
import logging
import time
import uuid

from fastapi import FastAPI, Request
from fastapi.responses import JSONResponse

from .config import env

SECURITY_HEADERS = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Cache-Control": "no-store",
    "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
}


class GatewayGuard:
    """Solo atiende a quien llega por el gateway o es otro servicio.

    En Azure los entornos "express" de Container Apps no tienen ingress interno con descubrimiento
    de servicios: cada app se llama por su URL pública. Para que eso no abra un atajo que se salte
    el gateway (CSP, límite de peticiones, bloqueo de /internal), con GATEWAY_SHARED_KEY definida
    se exige una de dos llaves:
      - X-Gateway-Key = GATEWAY_SHARED_KEY  (la pone nginx; borra la que mande el cliente)
      - X-Internal-Key = INTERNAL_API_KEY   (llamadas servicio a servicio)
    Ambas se comparan en tiempo constante. Exentos: /health (sondas de Azure) y /.well-known/
    (JWKS, público por definición). Sin GATEWAY_SHARED_KEY (local, Docker) no hace nada.
    Es ASGI puro para cubrir también el WebSocket del mapa.
    """

    def __init__(self, app):
        self.app = app

    @staticmethod
    def _coincide(recibida: bytes | None, esperada: str) -> bool:
        return bool(recibida and esperada and hmac.compare_digest(recibida, esperada.encode()))

    def _autorizado(self, scope) -> bool:
        llave_gw = env("GATEWAY_SHARED_KEY") or ""
        if not llave_gw:
            return True
        ruta = scope.get("path", "")
        if ruta == "/health" or ruta.startswith("/.well-known/"):
            return True
        headers = dict(scope.get("headers") or [])
        return self._coincide(headers.get(b"x-gateway-key"), llave_gw) or self._coincide(
            headers.get(b"x-internal-key"), env("INTERNAL_API_KEY") or ""
        )

    async def __call__(self, scope, receive, send):
        if scope["type"] not in ("http", "websocket") or self._autorizado(scope):
            await self.app(scope, receive, send)
            return
        if scope["type"] == "websocket":
            await receive()  # websocket.connect
            await send({"type": "websocket.close", "code": 1008})
            return
        cuerpo = json.dumps({"detail": "Acceso directo no permitido: usa el gateway"}).encode()
        await send({"type": "http.response.start", "status": 403, "headers": [
            (b"content-type", b"application/json"), (b"content-length", str(len(cuerpo)).encode()),
            (b"cache-control", b"no-store"), (b"x-content-type-options", b"nosniff")]})
        await send({"type": "http.response.body", "body": cuerpo})


def create_app(title: str, modulo: str, version: str = "1.0.0", **kwargs) -> FastAPI:
    logging.basicConfig(level=logging.INFO, format=f"%(asctime)s [{modulo}] %(levelname)s %(name)s: %(message)s")
    app = FastAPI(title=title, version=version, **kwargs)
    log = logging.getLogger("http")

    @app.middleware("http")
    async def _security(request: Request, call_next):
        rid = request.headers.get("X-Request-Id") or uuid.uuid4().hex[:16]
        start = time.perf_counter()
        try:
            response = await call_next(request)
        except Exception:  # noqa: BLE001
            log.exception("Error no controlado en %s %s", request.method, request.url.path)
            response = JSONResponse({"detail": "Error interno"}, status_code=500)
        for k, v in SECURITY_HEADERS.items():
            response.headers.setdefault(k, v)
        response.headers["X-Request-Id"] = rid
        if request.url.path != "/health":
            log.info("%s %s -> %s (%.1f ms)", request.method, request.url.path, response.status_code,
                     (time.perf_counter() - start) * 1000)
        return response

    # Se agrega al final para que quede por fuera de todo: rechaza antes de tocar la app.
    app.add_middleware(GatewayGuard)

    @app.get("/health", tags=["salud"])
    def health():
        return {"status": "ok", "modulo": modulo}

    return app
