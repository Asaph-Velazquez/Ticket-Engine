# Guía para implementar un microservicio

Lee primero `docs/CONTRATOS.md`: es la fuente de verdad. No cambies rutas, payloads ni nombres de variables
sin dejarlo anotado en tu reporte final.

## Estructura obligatoria
```
services/<svc>/
  app/__init__.py
  app/main.py        # app = create_app("Título", "M#"); routers; lifespan (ensure_database + create_all + seeds)
  app/models.py      # SQLAlchemy 2.0 (Mapped/mapped_column) sobre boletos_common.db.Base
  app/<más módulos>  # crypto.py, routes_*.py, schemas.py, etc.
  tests/conftest.py
  tests/test_*.py
  requirements.txt   # dependencias propias además de boletos_common
```
- Python 3.12+, FastAPI, SQLAlchemy 2.0 **síncrono** con psycopg 3 (`postgresql+psycopg://`). Endpoints `def` normales
  (FastAPI los corre en threadpool), salvo WebSocket/SSE que son `async`.
- Al arrancar (lifespan): `ensure_database(DATABASE_URL)`, `Base.metadata.create_all(engine)`, y datos demo si `DEMO_SEED=1`.
  Usa `CREATE ... IF NOT EXISTS` / comprobaciones para que reiniciar sea idempotente.
- Usa `boletos_common`: `create_app`, `auth.current_user("admin")`, `auth.require_internal`, `http.internal_client()`,
  `canonical.canonical_json`, `encoding.b64u`, `crypto.seal/unseal`, `ledger.chain_hash/chain_mac/verify_chain`,
  `config.env/env_secret`.
- Secretos solo por variables de entorno (`env_secret("PKI_KEK")`). Nunca los escribas en logs ni respuestas.
- Comparaciones de MAC/tokens con `hmac.compare_digest`. Aleatoriedad con `secrets`/`os.urandom`.
- Las llamadas a otros servicios van en funciones pequeñas en `app/clients.py` para poder simularlas en pruebas.
- Docstrings y mensajes de error en español. Comentarios que expliquen el *por qué* de cada decisión criptográfica
  y el RF que cubre (`# RF-44`), porque el equipo tiene que defender el código ante un jurado.

## Entorno local
- `scripts/dev-infra.sh` levanta PostgreSQL (127.0.0.1:5432, usuario `postgres`, sin contraseña) y Redis (127.0.0.1:6379),
  y crea `.env.dev` con todos los secretos. Es idempotente; córrelo antes de probar.
- `scripts/run-service.sh <svc>` arranca un servicio con `.env.dev` y `DATABASE_URL=${PG_BASE}/<svc>`.
- Dependencias ya instaladas en el sistema (fastapi, sqlalchemy, psycopg, httpx, cryptography, argon2-cffi, PyJWT, redis,
  pydantic[email], stripe, pytest). Si necesitas otra: `pip install --break-system-packages <pkg>` y agrégala a tu requirements.txt.

## Pruebas
- `PYTHONPATH=common:services/<svc> python3 -m pytest -q services/<svc>/tests` desde la raíz del repo.
- Usa una base de datos de pruebas propia (`<svc>_test`) en el PostgreSQL local; en `conftest.py` carga `.env.dev`, fija
  `DATABASE_URL=postgresql+psycopg://postgres@127.0.0.1:5432/<svc>_test`, y la recrea por sesión de pruebas.
  Redis de pruebas: base 15 (`redis://127.0.0.1:6379/15`).
- Para tokens de usuario: `from boletos_common.testing import install_test_jwks, make_token`.
- Simula las llamadas a otros servicios con `monkeypatch` sobre `app.clients`.
- Cubre al menos: el camino feliz de cada RF y los casos de seguridad (firma alterada, reúso, rol incorrecto, etc.).
