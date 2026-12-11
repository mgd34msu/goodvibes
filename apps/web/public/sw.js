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
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.match(req).then((cached) =>
        cached
        || fetch(req).then((resp) => {
          if (resp.ok) {
            const copy = resp.clone();
            void caches.open(CACHE_NAME).then((c) => c.put(req, copy));
          }
          return resp;
        }),
      ),
    );
    return;
  }
  event.respondWith(
    fetch(req).catch(() =>
      caches.match(req).then((r) => r || (req.mode === 'navigate' ? caches.match('/') : Response.error())),
    ),
  );
});

self.addEventListener('push', (event) => {
  const data = (() => {
    try { return event.data ? event.data.json() : {}; } catch { return { title: 'GoodVibes', body: event.data ? event.data.text() : '' }; }
  })();
  const title = typeof data.title === 'string' && data.title ? data.title : 'GoodVibes';
  const body = typeof data.body === 'string' ? data.body : '';
  event.waitUntil(
    self.registration.showNotification(title, {
      body,
      icon: '/icon-192.png',
      badge: '/icon-192.png',
      data: { route: typeof data.route === 'string' ? data.route : '#/chat' },
    }),
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawRoute = (event.notification.data && typeof event.notification.data.route === 'string') ? event.notification.data.route : '#/chat';
  const route = /^#\/[a-zA-Z0-9/_-]*$/.test(rawRoute) ? rawRoute : '#/chat';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          client.focus();
          return;
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(`/${route}`);
      return undefined;
    }),
  );
});
