/*
SERVICE WORKER - Wallet Digital
Permite abrir la wallet sin conexión.

- Al instalarse guarda en caché los archivos base de la aplicación (APP_SHELL).
- Las peticiones GET del mismo origen se responden desde la caché y,
  si hay red, se actualiza la copia en segundo plano (stale-while-revalidate).
- Cualquier archivo del mismo origen que no esté en APP_SHELL se guarda la
  primera vez que se descarga con conexión.

Al cambiar archivos de la app, subir CACHE_VERSION para que los clientes
descarguen la versión nueva y se borre la caché anterior.
*/

// v17: integración de front (v16) y demo-falsificacion (v4); debe ser mayor que ambas.
// v19: verificador de la cadena PKI del Modulo 1 (pki-cadena.js, pki-m4.js).
const CACHE_VERSION = 'v25';
const CACHE_NAME = `wallet-qr-${CACHE_VERSION}`;

// Todos los archivos que necesita la wallet para abrir sin conexión,
// incluidos los módulos ES que importa app.js (si falta uno, la app no arranca).
const APP_SHELL = [
  './',
  './index.html',
  './manifest.json',
  './src/css/styles.css',
  './src/css/experience.css',
  './src/css/theme.css',
  './src/fonts/space-grotesk-latin-700-normal.woff2',
  './src/fonts/dm-sans-latin-400-normal.woff2',
  './src/js/vendor/gsap.min.js',
  './src/js/experience.js',
  './src/img/icon.svg',
  './src/img/icon-32.png',
  './src/img/icon-180.png',
  './src/img/icon-192.png',
  './src/img/icon-512.png',
  './src/img/icon-maskable-512.png',
  './src/fonts/manrope.woff2',
  './src/js/vendor/qrcode.min.js',
  './src/js/app.js',
  './src/js/config.js',
  './src/js/auth.js',
  './src/js/auth-simulado.js',
  './src/js/login.js',
  './src/js/api-m4.js',
  './src/js/wallet.js',
  './src/js/qr-dinamico.js',
  './src/js/storage.js',
  './src/js/cripto.js',
  './src/js/pki-cadena.js',
  './src/js/pki-m4.js',
  './src/js/emisor-prueba.js',
  './src/js/demo-consola.js',
  './src/js/vendor/dexie.mjs',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(APP_SHELL))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys
          .filter((key) => key.startsWith('wallet-qr-') && key !== CACHE_NAME)
          .map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  // Nunca guardar en caché respuestas autenticadas (p. ej. /auth/me)
  if (request.headers.has('Authorization')) return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // Cadena y CRL de la PKI (/m4/pki/*): primero la red, para que una revocación se vea de inmediato;
  // sin conexión, la última copia guardada.
  if (url.pathname.includes('/pki/')) {
    event.respondWith(
      caches.open(CACHE_NAME).then(async (cache) => {
        try {
          const response = await fetch(request);
          if (response && response.ok) cache.put(request, response.clone());
          return response;
        } catch {
          return (await cache.match(request)) || new Response('Sin conexión', { status: 503 });
        }
      })
    );
    return;
  }

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      // ignoreSearch: "index.html?x=1" usa la misma copia que "index.html"
      const cached = await cache.match(request, { ignoreSearch: true });

      const network = fetch(request)
        .then((response) => {
          if (response && response.ok) {
            cache.put(request, response.clone());
          }
          return response;
        })
        .catch(() => null);

      if (cached) {
        event.waitUntil(network);
        return cached;
      }

      const response = await network;
      if (response) return response;

      // Sin red y sin copia: para navegaciones devolver la página principal
      if (request.mode === 'navigate') {
        const shell = await cache.match('./index.html');
        if (shell) return shell;
      }
      return new Response('Sin conexión', {
        status: 503,
        headers: { 'Content-Type': 'text/plain; charset=utf-8' },
      });
    })
  );
});
