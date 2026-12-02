# syntax=docker/dockerfile:1
# Imagen genérica para los 6 microservicios (M1–M6).
#
#   docker build -f docker/service.Dockerfile --build-arg SVC=identity -t boletos-identity .
#   az acr build -r <acr> -f docker/service.Dockerfile --build-arg SVC=identity -t boletos-identity:<tag> .
#
# El contexto de build es la RAÍZ del repo (necesita common/ y services/<svc>/).
# PYTHON_IMAGE se puede cambiar por un espejo si Docker Hub limita las descargas.
ARG PYTHON_IMAGE=python:3.12-slim
FROM ${PYTHON_IMAGE}

ARG SVC
LABEL org.opencontainers.image.title="boletos-${SVC}" \
      org.opencontainers.image.description="Microservicio ${SVC} del Sistema Seguro de Emisión y Validación de Boletos Digitales"

# FORWARDED_ALLOW_IPS: uvicorn --proxy-headers solo confía en X-Forwarded-* de estas IPs. En compose
# los servicios no publican puerto; en Azure (express) tienen URL propia, pero sin X-Gateway-Key o
# X-Internal-Key responden 403 (boletos_common.app.GatewayGuard). Así el único cliente que llega a
# las rutas es el gateway, que sobrescribe X-Forwarded-For con la IP real del cliente.
ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    PIP_DISABLE_PIP_VERSION_CHECK=1 \
    SERVICE_NAME=${SVC} \
    FORWARDED_ALLOW_IPS="*"

# Usuario sin privilegios (uid fijo para que los volúmenes/permisos sean predecibles).
RUN test -n "${SVC}" || { echo "ERROR: falta --build-arg SVC=<identity|catalog|payments|issuance|wallet|access>" >&2; exit 1; } \
 && groupadd --system --gid 10001 boletos \
 && useradd --system --uid 10001 --gid boletos --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin boletos

# 1) Librería compartida (capa cacheable: solo cambia si cambia common/).
# Solo catalog: redis-server para el modo EMBEDDED_REDIS (entornos express sin sidecars).
RUN if [ "${SVC}" = "catalog" ]; then \
      apt-get update && apt-get install -y --no-install-recommends redis-server \
      && rm -rf /var/lib/apt/lists/*; \
    fi
COPY docker/entrypoint.sh /usr/local/bin/boletos-entrypoint.sh
COPY common/ /tmp/build/common/
RUN pip install /tmp/build/common && rm -rf /tmp/build

# 2) Dependencias propias del servicio. requirements.txt es opcional: el comodín junto a un archivo
#    que siempre existe evita que COPY falle si el servicio no lo tiene. Se ignoran referencias a
#    boletos-common o rutas locales (-e ../..), porque la librería ya se instaló arriba.
COPY common/pyproject.toml services/${SVC}/requirements*.txt /tmp/req/
RUN if [ -f /tmp/req/requirements.txt ]; then \
      grep -viE '^[[:space:]]*(-e[[:space:]]|\.\.?/)|boletos[-_]common' /tmp/req/requirements.txt > /tmp/req/filtrado.txt || true; \
      pip install -r /tmp/req/filtrado.txt; \
    fi \
 && rm -rf /tmp/req

# 3) Código del servicio: propiedad de root y solo lectura para el usuario de ejecución.
COPY services/${SVC}/ /srv/service/
WORKDIR /srv/service
ENV PYTHONPATH=/srv/service

USER 10001:10001
EXPOSE 8000

# Docker/compose usan este HEALTHCHECK; Azure Container Apps usa las sondas definidas en Terraform.
HEALTHCHECK --interval=15s --timeout=3s --start-period=40s --retries=5 \
  CMD ["python", "-c", "import sys,urllib.request; sys.exit(0 if urllib.request.urlopen('http://127.0.0.1:8000/health', timeout=2).status == 200 else 1)"]

ENTRYPOINT ["/usr/local/bin/boletos-entrypoint.sh"]
CMD ["uvicorn", "app.main:app", "--host", "0.0.0.0", "--port", "8000", "--proxy-headers"]
