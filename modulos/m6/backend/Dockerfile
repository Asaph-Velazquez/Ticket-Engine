# Módulo 6 (validador de puertas) para el sistema integrado.
FROM node:22-alpine
WORKDIR /app
COPY package.json package-lock.json ./
# El package-lock.json del repositorio no coincide con package.json: npm install en lugar de npm ci.
RUN npm install --omit=dev --no-audit --no-fund
COPY . .
RUN rm -f data/ledger_store.json .env && mkdir -p data && chown -R node:node data
USER node
ENV PORT=4000
EXPOSE 4000
HEALTHCHECK --interval=10s --timeout=3s --start-period=15s --retries=10 \
  CMD wget -qO- http://127.0.0.1:4000/api/health >/dev/null || exit 1
CMD ["node", "src/server.js"]
