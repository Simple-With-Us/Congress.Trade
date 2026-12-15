/**
 * Minimal service worker (CT-1639), served at /sw.js by ui/routes.ts.
 * Cache-first for the immutable /assets/* files, network-first for
 * navigations with the cached shell as an offline fallback, and a
 * last-known copy of the client feed for offline display.  API and
 * auth responses are never cached beyond that one feed copy.  Kept
 * out of assets.ts, which has a <8000-char source guard
 * (dashboardHtml.test.ts, issue #1040).
 */
export const SERVICE_WORKER_JS = `
const SHELL_CACHE = 'ct-shell-v1';
const DATA_CACHE = 'ct-data-v1';
const SHELL_URLS = ['/', '/site.webmanifest', '/icon-192.png', '/apple-touch-icon.png'];
self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(SHELL_CACHE).then((cache) => cache.addAll(SHELL_URLS)).then(() => self.skipWaiting())
  );
});
self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('ct-') && k !== SHELL_CACHE && k !== DATA_CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});
self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(event.request).then((hit) => hit || fetch(event.request).then((res) => {
        const copy = res.clone();
        caches.open(SHELL_CACHE).then((cache) => cache.put(event.request, copy));
        return res;
      }))
    );
    return;
  }
  if (url.pathname === '/api/client/v1/feed') {
    event.respondWith(
      fetch(event.request).then((res) => {
        const copy = res.clone();
        caches.open(DATA_CACHE).then((cache) => cache.put(event.request, copy));
        return res;
      }).catch(() => caches.match(event.request))
    );
    return;
  }
  if (event.request.mode === 'navigate') {
    event.respondWith(fetch(event.request).catch(() => caches.match('/')));
  }
});
`;

