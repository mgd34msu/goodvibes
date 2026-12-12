const SHELL_CACHE = 'goodvibes-v4-shell-v1';
const ASSET_CACHE = 'goodvibes-v4-assets-v1';
const ALLOWED_CACHES = new Set([SHELL_CACHE, ASSET_CACHE]);
const OWN_CACHE_PREFIXES = ['goodvibes-'];
const MAX_ASSET_ENTRIES = 300;
const SHELL_RACE_TIMEOUT_MS = 1500;
const NEVER_CACHE_PREFIXES = ['/api', '/ws', '/auth', '/health'];

function shouldNeverCache(url, req) {
  if (url.origin !== self.location.origin) return true;
  if (NEVER_CACHE_PREFIXES.some((p) => url.pathname === p || url.pathname.startsWith(`${p}/`))) return true;
  if (url.searchParams.has('token') || req.headers.has('authorization')) return true;
  return false;
}

function isResponseCacheable(resp) {
  if (!resp || !resp.ok || resp.type !== 'basic') return false;
  const cc = (resp.headers.get('cache-control') || '').toLowerCase();
  if (cc.includes('no-store') || cc.includes('private')) return false;
  return true;
}

async function trimAssetCache() {
  const cache = await caches.open(ASSET_CACHE);
  const keys = await cache.keys();
  if (keys.length <= MAX_ASSET_ENTRIES) return;
  const excess = keys.length - MAX_ASSET_ENTRIES;
  for (let i = 0; i < excess; i += 1) {
    await cache.delete(keys[i]);
  }
}

function raceNetworkShell(req) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      void caches.match(req).then((r) => r || caches.match('/')).then((cached) => {
        // Only short-circuit on timeout if we actually have a cached shell;
        // on a cold cache miss, keep waiting for the in-flight network fetch.
        if (cached && !settled) {
          settled = true;
          resolve(cached);
        }
      });
    }, SHELL_RACE_TIMEOUT_MS);

    fetch(req)
      .then((resp) => {
        if (isResponseCacheable(resp)) {
          const copy = resp.clone();
          void caches.open(SHELL_CACHE).then((c) => c.put(req, copy));
        }
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(resp);
        }
      })
      .catch((err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        void caches.match(req).then((r) => r || caches.match('/')).then((cached) => {
          if (cached) resolve(cached);
          else reject(err);
        });
      });
  });
}

self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(caches.open(SHELL_CACHE).then((c) => c.addAll(['/'])));
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((names) =>
      Promise.all(
        names
          .filter((n) => OWN_CACHE_PREFIXES.some((p) => n.startsWith(p)) && !ALLOWED_CACHES.has(n))
          .map((n) => caches.delete(n)),
      ),
    ).then(() => self.clients.claim()),
  );
});

self.addEventListener('message', (event) => {
  if (event.data && event.data.type === 'SKIP_WAITING') {
    self.skipWaiting();
  }
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (shouldNeverCache(url, req)) return;

  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      caches.open(ASSET_CACHE).then(async (cache) => {
        const cached = await cache.match(req);
        if (cached) {
          // Clone synchronously BEFORE returning `cached` so its body stream is never locked
          const lruCopy = cached.clone();
          event.waitUntil(cache.delete(req).then(() => cache.put(req, lruCopy)));
          return cached;
        }
        const resp = await fetch(req);
        if (isResponseCacheable(resp)) {
          const putCopy = resp.clone();
          event.waitUntil(cache.put(req, putCopy).then(() => trimAssetCache()));
        }
        return resp;
      }),
    );
    return;
  }

  if (req.mode === 'navigate') {
    event.respondWith(raceNetworkShell(req));
    return;
  }

  event.respondWith(
    fetch(req)
      .then((resp) => {
        if (isResponseCacheable(resp)) {
          const copy = resp.clone();
          event.waitUntil(caches.open(SHELL_CACHE).then((c) => c.put(req, copy)));
        }
        return resp;
      })
      .catch(() => caches.match(req).then((r) => r || Response.error())),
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

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    let sub = event.newSubscription || null;
    if (!sub && self.registration && self.registration.pushManager) {
      try {
        const opts = (event.oldSubscription && event.oldSubscription.options) || { userVisibleOnly: true };
        sub = await self.registration.pushManager.subscribe(opts);
      } catch {
        sub = null;
      }
    }
    const serialized = sub && typeof sub.toJSON === 'function' ? sub.toJSON() : null;
    const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const client of clients) {
      client.postMessage({ type: 'goodvibes-push-subscription-changed', subscription: serialized });
    }
  })());
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawRoute = (event.notification.data && typeof event.notification.data.route === 'string') ? event.notification.data.route : '#/chat';
  const route = /^#\/[a-zA-Z0-9/_-]*$/.test(rawRoute) ? rawRoute : '#/chat';
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          client.postMessage({ type: 'goodvibes-navigate', route });
          if (typeof client.navigate === 'function') {
            try { await client.navigate(`/${route}`); } catch { /* ignore */ }
          }
          await client.focus();
          return;
        }
      }
      if (self.clients.openWindow) return self.clients.openWindow(`/${route}`);
      return undefined;
    }),
  );
});
