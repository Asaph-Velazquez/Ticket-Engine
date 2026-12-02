# Módulo 3 (Laravel) para el sistema integrado. SQLite en un volumen; php artisan serve.
FROM composer:2 AS vendor
WORKDIR /app
COPY composer.json composer.lock ./
RUN composer install --no-dev --no-interaction --no-scripts --prefer-dist --ignore-platform-reqs

FROM php:8.4-cli-alpine
RUN apk add --no-cache sqlite curl \
    && docker-php-ext-install bcmath
WORKDIR /app
COPY . .
COPY --from=vendor /app/vendor ./vendor
RUN rm -f .env bootstrap/cache/*.php \
    && mkdir -p storage/logs storage/framework/cache storage/framework/sessions storage/framework/views database/data \
    && addgroup -S app && adduser -S app -G app \
    && chown -R app:app storage bootstrap/cache database
COPY docker-entrypoint.sh /usr/local/bin/m3-entrypoint
RUN chmod +x /usr/local/bin/m3-entrypoint
USER app
EXPOSE 8000
HEALTHCHECK --interval=10s --timeout=3s --start-period=20s --retries=10 CMD curl -fsS http://127.0.0.1:8000/up || exit 1
ENTRYPOINT ["m3-entrypoint"]
