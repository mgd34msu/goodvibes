/*
 * GoodVibes v4 operator shell Service Worker.
 *
 * Honesty Line:
 *   The daemon is the sole source of truth for live state. The Service Worker
 *   NEVER caches API, WS, MCP, auth, health, or dev-server module responses,
 *   nor any response marked `no-store` or `private`. Only the app shell HTML
 *   (canonical `/index.html`) and explicitly allowlisted immutable build
 *   assets (`/assets/*`, icons, manifest) are cached.
 */

const CACHE_VERSION = 'v2';
const SHELL_CACHE = `goodvibes-v4-shell-${CACHE_VERSION}`;
const ASSET_CACHE = `goodvibes-v4-assets-${CACHE_VERSION}`;
const ALLOWED_CACHES = new Set([SHELL_CACHE, ASSET_CACHE]);
const OWN_CACHE_PREFIXES = ['goodvibes-'];
const MAX_ASSET_ENTRIES = 300;
const SHELL_NETWORK_WAIT_MS = 1500;

const SHELL_URLS = ['/', '/index.html', '/manifest.webmanifest', '/icon-192.png'];

const NEVER_CACHE_PREFIXES = [
  '/api',
  '/ws',
  '/auth',
  '/health',
  '/mcp',
  '/login',
  '/logout',
  '/status',
  '/task',
  '/config',
];

function shouldNeverCache(url, req) {
  if (url.origin !== self.location.origin) return true;
  if (NEVER_CACHE_PREFIXES.some((p) => url.pathname === p || url.pathname.startsWith(`${p}/`))) {
    return true;
  }
  if (url.searchParams.has('token') || (req && req.headers && req.headers.has('authorization'))) {
    return true;
  }
  return false;
}

function isCacheableAsset(url) {
  return (
    url.pathname.startsWith('/assets/') ||
    url.pathname.startsWith('/icons/') ||
    url.pathname === '/manifest.webmanifest' ||
    url.pathname === '/icon-192.png' ||
    url.pathname === '/icon-512.png' ||
    url.pathname === '/favicon.ico'
  );
}

function mayBeCached(resp) {
  if (!resp || !resp.ok || resp.type !== 'basic') return false;
  const control = (resp.headers.get('cache-control') || '').toLowerCase();
  return !/\b(?:no-store|private)\b/.test(control);
}

function isHtmlResponse(resp) {
  if (!resp || !resp.headers) return false;
  const type = (resp.headers.get('content-type') || '').toLowerCase();
  return type.includes('text/html');
}

function offlineDocument() {
  return new Response(
    '<!doctype html><meta charset="utf-8"><title>GoodVibes — Offline</title>' +
      '<body style="font-family:system-ui,sans-serif;background:#0e1015;color:#e8edf5;' +
      'display:grid;place-items:center;height:100dvh;margin:0;text-align:center">' +
      '<div><h1 style="font-size:1.1rem">Offline</h1>' +
      '<p style="opacity:.75;max-width:34ch">The app shell has not been cached yet. ' +
      'Reconnect to your GoodVibes daemon once, then the shell will open offline.</p></div>',
    { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } },
  );
}

async function trimAssetCache(cache) {
  const keys = await cache.keys();
  const excess = keys.length - MAX_ASSET_ENTRIES;
  for (let i = 0; i < excess; i += 1) {
    await cache.delete(keys[i]);
  }
}

async function networkFirstShell(event, req) {
  const cache = await caches.open(SHELL_CACHE);
  const network = fetch(req)
    .then((resp) => {
      if (resp && resp.ok && isHtmlResponse(resp) && mayBeCached(resp)) {
        const copy = resp.clone();
        event.waitUntil(cache.put('/index.html', copy).catch(() => undefined));
      }
      return resp;
    })
    .catch(() => undefined);

  let timer;
  const waited = new Promise((resolve) => {
    timer = setTimeout(() => resolve(undefined), SHELL_NETWORK_WAIT_MS);
  });
  const first = await Promise.race([network, waited]);
  clearTimeout(timer);
  if (first && first.ok) return first;

  const cached = await cache.match('/index.html', { ignoreSearch: true });
  if (cached) return cached;

  const fresh = first !== undefined ? first : await network;
  return fresh || offlineDocument();
}

async function cacheFirstAsset(event, req) {
  const cache = await caches.open(ASSET_CACHE);
  const cached = await cache.match(req);
  if (cached) {
    // Refresh in place without deleting first (prevents concurrent miss window / quota eviction loss)
    const lruCopy = cached.clone();
    event.waitUntil(cache.put(req, lruCopy).catch(() => undefined));
    return cached;
  }
  const resp = await fetch(req);
  if (mayBeCached(resp)) {
    const putCopy = resp.clone();
    event.waitUntil(
      cache
        .put(req, putCopy)
        .then(() => trimAssetCache(cache))
        .catch(() => undefined),
    );
  }
  return resp;
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches
      .open(SHELL_CACHE)
      .then((c) => c.addAll(SHELL_URLS))
      .catch((err) => {
        console.warn('Service worker precache incomplete:', err);
      })
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((names) =>
        Promise.all(
          names
            .filter((n) => OWN_CACHE_PREFIXES.some((p) => n.startsWith(p)) && !ALLOWED_CACHES.has(n))
            .map((n) => caches.delete(n)),
        ),
      )
      .then(() => self.clients.claim()),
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

  if (req.mode === 'navigate') {
    event.respondWith(networkFirstShell(event, req));
    return;
  }

  // Strict immutable-asset allowlist: everything else (including /src/*, /@vite/*,
  // /@fs/*, and unrecognized daemon endpoints) falls through untouched to the network.
  if (isCacheableAsset(url)) {
    event.respondWith(cacheFirstAsset(event, req));
  }
});

function linkForNotification(data, action) {
  const safeData = data && typeof data === 'object' ? data : {};
  if (
    safeData.kind === 'approval' &&
    typeof safeData.approvalId === 'string' &&
    safeData.approvalId.length > 0
  ) {
    if (action === 'approve' || action === 'deny') {
      return (
        '#/work?approvalAction=' +
        encodeURIComponent(action) +
        '&approvalId=' +
        encodeURIComponent(safeData.approvalId)
      );
    }
    return '#/work?approvalId=' + encodeURIComponent(safeData.approvalId);
  }
  if (safeData.kind === 'approval') return '#/work';

  if (safeData.kind === 'needs-input' || safeData.kind === 'completion') {
    if (typeof safeData.nodeId === 'string' && safeData.nodeId.length > 0) {
      const nodePart = 'fleetNode=' + encodeURIComponent(safeData.nodeId);
      const sessionPart =
        typeof safeData.sessionId === 'string' && safeData.sessionId.length > 0
          ? '&sessionId=' + encodeURIComponent(safeData.sessionId)
          : '';
      return '#/chat?' + nodePart + sessionPart;
    }
    if (typeof safeData.sessionId === 'string' && safeData.sessionId.length > 0) {
      return '#/chat?sessionId=' + encodeURIComponent(safeData.sessionId);
    }
    return '#/chat?inspector=fleet';
  }

  if (typeof safeData.route === 'string') {
    const rawRoute = safeData.route.trim();
    if (/^#\/[a-zA-Z0-9/_-]+(?:\?[a-zA-Z0-9_=&%.-]+)?$/.test(rawRoute)) {
      return rawRoute;
    }
  }

  if (
    typeof safeData.url === 'string' &&
    safeData.url.startsWith('/') &&
    !/^[\\/]{2}|[\\\x00-\x20\x7f]/.test(safeData.url)
  ) {
    return safeData.url;
  }

  return '#/chat';
}

self.addEventListener('push', (event) => {
  let payload;
  try {
    const parsed = event.data ? event.data.json() : {};
    payload = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    payload = { title: 'GoodVibes', body: event.data ? event.data.text() : '' };
  }

  const title = typeof payload.title === 'string' && payload.title ? payload.title : 'GoodVibes';
  const body = typeof payload.body === 'string' ? payload.body : '';
  const nestedData =
    payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)
      ? payload.data
      : {};
  const data = {
    ...nestedData,
    ...(typeof payload.route === 'string' && !nestedData.route ? { route: payload.route } : {}),
  };

  const isApproval =
    data.kind === 'approval' && typeof data.approvalId === 'string' && data.approvalId.length > 0;
  const hasNode = typeof data.nodeId === 'string' && data.nodeId.length > 0;
  const hasSession = typeof data.sessionId === 'string' && data.sessionId.length > 0;
  const tag = isApproval
    ? `approval-${data.approvalId}`
    : hasNode && data.kind === 'needs-input'
      ? `needs-input-${data.nodeId}`
      : hasNode && data.kind === 'completion'
        ? `completion-${data.nodeId}`
        : hasSession && data.kind === 'completion'
          ? `completion-${data.sessionId}`
          : hasSession && data.kind === 'needs-input'
            ? `needs-input-${data.sessionId}`
            : undefined;
  const escalated = data.escalated === true && tag !== undefined;

  const options = {
    body,
    data,
    icon: '/icon-192.png',
    badge: '/icon-192.png',
    ...(tag !== undefined ? { tag } : {}),
    ...(escalated ? { renotify: true, requireInteraction: true } : {}),
    ...(isApproval
      ? {
          actions: [
            { action: 'approve', title: 'Allow' },
            { action: 'deny', title: 'Deny' },
          ],
        }
      : {}),
  };

  event.waitUntil(self.registration.showNotification(title, options));
});

async function handlePushSubscriptionChange(event) {
  let sub = event.newSubscription || null;
  if (!sub && self.registration && self.registration.pushManager) {
    try {
      const opts =
        event.oldSubscription && event.oldSubscription.options
          ? event.oldSubscription.options
          : { userVisibleOnly: true };
      sub = await self.registration.pushManager.subscribe(opts);
    } catch {
      sub = null;
    }
  }
  const serialized = sub && typeof sub.toJSON === 'function' ? sub.toJSON() : null;
  const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  for (const client of clients) {
    client.postMessage({
      type: 'goodvibes-push-subscription-changed',
      subscription: serialized,
      endpoint: serialized ? serialized.endpoint : undefined,
      keys: serialized ? serialized.keys : undefined,
    });
  }
}

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(handlePushSubscriptionChange(event));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = (event.notification && event.notification.data) || {};
  const action = typeof event.action === 'string' ? event.action : '';
  const target = linkForNotification(data, action);
  const openTarget = target.startsWith('/') ? target : `/${target}`;

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(async (clients) => {
      for (const client of clients) {
        if ('focus' in client) {
          client.postMessage({
            type: 'goodvibes-navigate',
            route: target,
            action,
            data,
          });
          await Promise.resolve(client.focus()).catch(() => undefined);
          return undefined;
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(openTarget);
      }
      return undefined;
    }),
  );
});
