/*
 * Yoursanctuary — PWA shell cache.
 *
 * network-first for the shell, cache-first for fonts and icons, and a hard
 * bypass for the Timeweb S3 video/audio host. Range responses (HTTP 206) are
 * never written to the cache: a partially cached frame would break the loop.
 */
const CACHE = 'sanctuary-shell-v10';

const SHELL = [
  './',
  './index.html',
  './style.css?v=10',
  './player.js?v=10',
  './mist.js?v=10',
  './audio.js?v=10',
  './app.js?v=10',
  './videos-data.js?v=10',
  './manifest.json',
  './icon-192.png',
  './icon-512.png',
  './icon-512-maskable.png',
  './apple-touch-icon.png',
  './favicon.ico',
];

const CACHE_FIRST = [
  /\/fonts\/[^/]+\.woff2$/i,
  /\/(icon-[^/]+\.png|og-preview\.png|favicon\.ico|apple-touch-icon\.png)$/i,
];

function isCacheFirst(url) {
  return CACHE_FIRST.some((pattern) => pattern.test(url.pathname));
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      await Promise.allSettled(SHELL.map((asset) => cache.add(asset)));
      await self.skipWaiting();
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const names = await caches.keys();
      await Promise.all(names.filter((name) => name !== CACHE).map((name) => caches.delete(name)));
      await self.clients.claim();
    })()
  );
});

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const cached = await cache.match(request, { ignoreSearch: true });
  if (cached) return cached;
  try {
    const response = await fetch(request);
    if (response && response.ok && response.status !== 206) {
      await cache.put(request, response.clone());
    }
    return response;
  } catch (_) {
    return cached || Response.error();
  }
}

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request, { cache: 'no-store' });
    if (response && response.ok && response.status !== 206) {
      await cache.put(request, response.clone());
    }
    return response;
  } catch (_) {
    const cached = await cache.match(request, { ignoreSearch: true });
    if (cached) return cached;
    if (request.mode === 'navigate') {
      const shell = (await cache.match('./index.html')) || (await cache.match('./'));
      if (shell) return shell;
    }
    return Response.error();
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;
  if (request.headers.has('range')) return;

  const url = new URL(request.url);
  if (url.hostname === 's3.twcstorage.ru' || url.hostname.endsWith('.twcstorage.ru')) return;
  if (url.hostname === 'cloud.umami.is' || url.hostname.endsWith('.umami.is')) return;
  if (url.origin !== self.location.origin) return;

  event.respondWith(isCacheFirst(url) ? cacheFirst(request) : networkFirst(request));
});
