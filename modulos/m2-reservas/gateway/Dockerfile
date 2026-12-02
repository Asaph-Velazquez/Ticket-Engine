# Gateway: compila el SPA (frontend/) y lo sirve con nginx junto con el enrutamiento a M1–M6.
# Contexto de build = RAÍZ del repo:
#   docker build -f gateway/Dockerfile -t boletos-gateway .
#   az acr build -r <acr> -f gateway/Dockerfile -t boletos-gateway:<tag> .
# Las imágenes base se pueden cambiar (p. ej. a un espejo de MCR si Docker Hub limita descargas).
ARG NODE_IMAGE=node:22-alpine
ARG NGINX_IMAGE=nginx:1.27-alpine

# ---------- 1) Build del SPA ----------
FROM ${NODE_IMAGE} AS spa
WORKDIR /app
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend/ ./
RUN npm run build

# ---------- 2) nginx sin privilegios ----------
FROM ${NGINX_IMAGE}
COPY gateway/nginx.conf /etc/nginx/nginx.conf
COPY gateway/snippets/ /etc/nginx/snippets/
COPY gateway/gateway.conf.template /etc/nginx/boletos/gateway.conf.template
COPY gateway/entrypoint.sh /usr/local/bin/gateway-entrypoint.sh
COPY --from=spa /app/dist/ /usr/share/nginx/html/

# El usuario nginx (uid 101) solo puede escribir la config renderizada, la caché y /tmp/nginx.
RUN rm -f /etc/nginx/conf.d/default.conf \
 && chmod 0755 /usr/local/bin/gateway-entrypoint.sh \
 && mkdir -p /tmp/nginx \
 && chown -R nginx:nginx /etc/nginx/conf.d /var/cache/nginx /tmp/nginx

USER nginx
EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=3s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null http://127.0.0.1:8080/healthz || exit 1

ENTRYPOINT ["/usr/local/bin/gateway-entrypoint.sh"]
CMD ["nginx", "-g", "daemon off;"]
