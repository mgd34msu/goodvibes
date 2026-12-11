const CACHE_NAME = 'goodvibes-v4-shell';

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(caches.open(CACHE_NAME).then((c) => c.addAll(['/'])));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (
    url.pathname === '/api'
    || url.pathname.startsWith('/api/')
    || url.pathname === '/ws'
    || url.pathname.startsWith('/ws/')
    || url.searchParams.has('token')
    || req.headers.has('authorization')
  ) {
    return;
  }
  event.respondWith(
    fetch(req).catch(() =>
      caches.match(req).then((r) => r || (req.mode === 'navigate' ? caches.match('/') : Response.error())),
    ),
  );
});
