"""Motor y sesiones de SQLAlchemy para la base `payments`."""
from boletos_common.config import env
from boletos_common.db import get_db_dependency, make_engine, session_factory

DATABASE_URL = env("DATABASE_URL", required=True) or ""
engine = make_engine(DATABASE_URL)
SessionLocal = session_factory(engine)
get_db = get_db_dependency(SessionLocal)
