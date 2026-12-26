/*
 * GoodVibes v4 operator shell Service Worker.
 *
 * Honesty Line:
 *   The daemon is the sole source of truth for live state. The Service Worker
 *   NEVER caches API, WS, MCP, auth, health, or dev-server module responses,
 *   nor any response marked `no-store` or `private`. Only the app shell HTML
 *   (canonical `/index.html`), the empty page that panels are shown in
 *   (`/frame.htm`) and explicitly allowlisted immutable build assets
 *   (`/assets/*`, icons, manifest) are cached.
 */

const CACHE_VERSION = 'v3';
const SHELL_CACHE = `goodvibes-v4-shell-${CACHE_VERSION}`;
const ASSET_CACHE = `goodvibes-v4-assets-${CACHE_VERSION}`;
const ALLOWED_CACHES = new Set([SHELL_CACHE, ASSET_CACHE]);
const OWN_CACHE_PREFIXES = ['goodvibes-'];
/** The page keeps all its files here (`keep-parts.ts`), about 270 for each version. */
const MAX_ASSET_ENTRIES = 900;
const SHELL_NETWORK_WAIT_MS = 1500;
const HASHED_ASSET_RE = /^\/assets\/.+-[A-Za-z0-9_-]{3,}\.(?:js|mjs|css|woff2|png|svg|webp|jpg|jpeg|wasm|map)$/i;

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

function getScopeBasePath() {
  try {
    const rawScope =
      self.registration && typeof self.registration.scope === 'string' && self.registration.scope
        ? self.registration.scope
        : self.location.href;
    const scopeUrl = new URL(rawScope, self.location.origin);
    let path = scopeUrl.pathname || '/';
    if (!path.endsWith('/')) {
      const lastSlash = path.lastIndexOf('/');
      path = lastSlash >= 0 ? path.slice(0, lastSlash + 1) : '/';
    }
    return path === '/' ? '' : path.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

function stripScopeBasePath(pathname) {
  const base = getScopeBasePath();
  if (!base) return pathname;
  if (pathname === base) return '/';
  if (pathname.startsWith(`${base}/`)) return pathname.slice(base.length);
  return null;
}

function getShellCacheKey() {
  const base = getScopeBasePath();
  return `${base}/index.html`;
}

function isLoopbackHostName(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function isLoopbackOrigin() {
  try {
    return isLoopbackHostName(self.location && self.location.hostname);
  } catch {
    return false;
  }
}

/** The page that plugin panels, app pages and relayed previews are shown in (`PageFrame.tsx`). */
function getFramePageUrl() {
  return `${getScopeBasePath()}/frame.htm`;
}

function getShellUrls() {
  const base = getScopeBasePath();
  const urls = [
    getFramePageUrl(),
    `${base}/manifest.webmanifest`,
    `${base}/icon-192.png`,
  ];
  // Never precache HTML shells on loopback origins: the daemon injects a per-boot
  // `<meta name="gv-local-bootstrap">` nonce ONLY into live top-level navigation responses.
  if (!isLoopbackOrigin()) {
    urls.unshift(`${base}/`, `${base}/index.html`);
  }
  return urls;
}

function isHtmlShellUrl(path) {
  const base = getScopeBasePath();
  return path === `${base}/` || path === `${base}/index.html`;
}

function matchesNeverCachePrefix(pathname) {
  return NEVER_CACHE_PREFIXES.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

function shouldNeverCache(url, req) {
  if (url.origin !== self.location.origin) return true;
  if (matchesNeverCachePrefix(url.pathname)) {
    return true;
  }
  const relPath = stripScopeBasePath(url.pathname);
  if (relPath !== null && matchesNeverCachePrefix(relPath)) {
    return true;
  }
  if (url.searchParams.has('token') || (req && req.headers && req.headers.has('authorization'))) {
    return true;
  }
  return false;
}

function isCacheableAsset(url) {
  const relPath = stripScopeBasePath(url.pathname);
  if (relPath === null) return false;
  return (
    relPath.startsWith('/assets/') ||
    relPath.startsWith('/icons/') ||
    relPath === '/manifest.webmanifest' ||
    relPath === '/icon-192.png' ||
    relPath === '/icon-512.png' ||
    relPath === '/favicon.ico'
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

/**
 * In the place of the page, which is asked for again until it is there, or of what is shown in a frame of it. A `refresh`
 * would only jump to the part of the address behind its `#`.
 */
function offlineDocument(isPage = true) {
  return new Response(
    `<!doctype html><meta charset="utf-8">${isPage ? '<script>setTimeout(()=>location.reload(),3000)</script>' : ''}<title>GoodVibes — Offline</title>` +
      '<body style="font-family:system-ui,sans-serif;background:#0e1015;color:#e8edf5;' +
      'display:grid;place-items:center;height:100dvh;margin:0;text-align:center">' +
      '<div><h1 style="font-size:1.1rem">Offline</h1>' +
      `<p style="opacity:.75;max-width:34ch">GoodVibes can't be reached.${isPage ? ' This page opens by itself as soon as it can.' : ''}</p></div>`,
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

function isNavigationRedirect(resp) {
  return Boolean(resp && (resp.type === 'opaqueredirect' || (resp.status >= 300 && resp.status < 400)));
}

function isAuthGateResponse(resp) {
  return Boolean(resp && (resp.status === 401 || resp.status === 403 || resp.status === 407));
}

/**
 * The page finds its files next to itself, so it opens only at its own address. As the service does, this sends the
 * browser there from any other one, with the token of a link behind the `#`.
 */
function getPageUrl(url) {
  const [, first, token] = (stripScopeBasePath(url.pathname) || '').split('/');
  const link = first === 'share' && token ? `#/share/${token}` : '';
  return new URL(`${getScopeBasePath()}/${url.search}${link}`, self.location.origin).toString();
}

function networkFirstShell(req, url) {
  // On loopback origins, always fetch live HTML from the local daemon so every top-level
  // navigation receives a fresh per-boot `<meta name="gv-local-bootstrap">` nonce (never
  // serving a stale or nonce-less cached HTML shell across daemon restarts).
  if (isLoopbackOrigin()) {
    const response = fetch(req)
      .then((resp) => resp || offlineDocument())
      .catch(() => offlineDocument());
    return { response, background: Promise.resolve(undefined) };
  }

  const shellKey = getShellCacheKey();
  const cachePromise = caches.open(SHELL_CACHE);

  let resolveCacheCopy;
  const cacheCopyPromise = new Promise((resolve) => {
    resolveCacheCopy = resolve;
  });

  const networkPromise = fetch(req)
    .then((resp) => {
      if (resp && resp.ok && !isNavigationRedirect(resp) && isHtmlResponse(resp) && mayBeCached(resp)) {
        resolveCacheCopy(resp.clone());
      } else {
        resolveCacheCopy(undefined);
      }
      return resp;
    })
    .catch(() => {
      resolveCacheCopy(undefined);
      return undefined;
    });

  const background = Promise.all([cachePromise, cacheCopyPromise])
    .then(([cache, copy]) => {
      if (copy) {
        return cache.put(shellKey, copy).catch(() => undefined);
      }
      return undefined;
    })
    .catch(() => undefined);

  const response = (async () => {
    let timer;
    const waited = new Promise((resolve) => {
      timer = setTimeout(() => resolve(undefined), SHELL_NETWORK_WAIT_MS);
    });
    const first = await Promise.race([networkPromise, waited]);
    clearTimeout(timer);
    // Pass through 2xx responses, navigation redirects (SSO/OIDC 3xx), and auth-gate challenges
    // (401/403/407) directly to the browser without falling back to a stale cached shell.
    if (first && (first.ok || isNavigationRedirect(first) || isAuthGateResponse(first))) return first;

    const cache = await cachePromise;
    const cached = await cache.match(shellKey, { ignoreSearch: true });
    if (cached) return isHtmlShellUrl(url.pathname) ? cached : Response.redirect(getPageUrl(url), 302);

    const fresh = first !== undefined ? first : await networkPromise;
    return fresh || offlineDocument();
  })();

  return { response, background };
}

/**
 * The page comes from the cache, so that a panel opens without a direct connection too. A frame that asks here has no
 * `sandbox` attribute yet (one that has it is never answered by a service worker), so what the attribute would do is
 * sent along: no access to the app's origin, only scripts, and forms where they are asked for.
 */
function framePage(url) {
  const pageUrl = getFramePageUrl();
  const fresh = fetch(pageUrl, { cache: 'no-cache', redirect: 'manual' }).catch(() => undefined);
  const cachePromise = caches.open(SHELL_CACHE);
  const background = Promise.all([cachePromise, fresh])
    .then(([cache, resp]) => (mayBeCached(resp) && isHtmlResponse(resp) ? cache.put(pageUrl, resp.clone()) : undefined))
    .catch(() => undefined);
  const response = (async () => {
    const page = (await (await cachePromise).match(pageUrl)) || (await background.then(() => fresh));
    if (!page || !page.ok) return page || offlineDocument(false);
    const headers = new Headers(page.headers);
    headers.append(
      'content-security-policy',
      url.searchParams.has('forms') ? 'sandbox allow-scripts allow-forms' : 'sandbox allow-scripts',
    );
    return new Response(page.body, { status: page.status, headers });
  })();
  return { response, background };
}

function isHashedImmutableAsset(url) {
  const relPath = stripScopeBasePath(url.pathname);
  return relPath !== null && HASHED_ASSET_RE.test(relPath);
}

function hasValidAssetMime(url, resp) {
  if (!resp || !resp.ok) return false;
  // Never cache or serve an SPA HTML fallback page under a JS/CSS/font/image asset URL across upgrades
  if (isHtmlResponse(resp)) return false;
  const relPath = (stripScopeBasePath(url.pathname) || '').toLowerCase();
  const contentType = (resp.headers.get('content-type') || '').toLowerCase();
  if ((relPath.endsWith('.js') || relPath.endsWith('.mjs')) && contentType) {
    if (!contentType.includes('javascript') && !contentType.includes('ecmascript')) {
      return false;
    }
  }
  if (relPath.endsWith('.css') && contentType && !contentType.includes('text/css')) {
    return false;
  }
  return true;
}

function isAssetResponseValidForRequest(url, resp) {
  return mayBeCached(resp) && hasValidAssetMime(url, resp);
}

function cacheFirstAsset(req) {
  const url = new URL(req.url);
  const immutable = isHashedImmutableAsset(url);
  let resolveBackground;
  const background = new Promise((resolve) => {
    resolveBackground = resolve;
  });

  const response = (async () => {
    try {
      const cache = await caches.open(ASSET_CACHE);
      // The page asks anew for a file that has arrived broken
      const cached = req.cache === 'reload' ? undefined : await cache.match(req);
      if (cached) {
        if (!hasValidAssetMime(url, cached)) {
          await cache.delete(req).catch(() => undefined);
        } else if (immutable) {
          // Immutable content-hashed chunks (e.g. lazy JS/CSS/woff2): serve from cache and touch LRU
          const lruCopy = cached.clone();
          resolveBackground(cache.put(req, lruCopy).catch(() => undefined));
          return cached;
        } else {
          // Unhashed static assets (manifest, icons): serve cached while revalidating in background
          resolveBackground(
            fetch(req)
              .then((fresh) => {
                if (isAssetResponseValidForRequest(url, fresh)) {
                  return cache.put(req, fresh.clone()).then(() => trimAssetCache(cache));
                }
                return undefined;
              })
              .catch(() => undefined),
          );
          return cached;
        }
      }
      const resp = await fetch(req);
      if (isAssetResponseValidForRequest(url, resp)) {
        const putCopy = resp.clone();
        resolveBackground(
          cache
            .put(req, putCopy)
            .then(() => trimAssetCache(cache))
            .catch(() => undefined),
        );
      } else {
        resolveBackground(undefined);
      }
      return resp;
    } catch (err) {
      resolveBackground(undefined);
      throw err;
    }
  })();

  return { response, background };
}

async function precacheShellSafely() {
  const cache = await caches.open(SHELL_CACHE);
  const urls = getShellUrls();
  await Promise.all(
    urls.map(async (shellPath) => {
      try {
        const absUrl = new URL(shellPath, self.location.origin).toString();
        const req = new Request(absUrl, { redirect: 'manual' });
        const resp = await fetch(req);
        if (!resp || isNavigationRedirect(resp) || !mayBeCached(resp)) {
          return;
        }
        if (isHtmlShellUrl(shellPath) && !isHtmlResponse(resp)) {
          return;
        }
        await cache.put(shellPath, resp);
      } catch {
        // Individual shell resource precache failure never blocks install
      }
    }),
  );
}

self.addEventListener('install', (event) => {
  event.waitUntil(
    precacheShellSafely()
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
      .then(async () => {
        if (isLoopbackOrigin()) {
          const base = getScopeBasePath();
          const shellCache = await caches.open(SHELL_CACHE);
          await Promise.all([
            shellCache.delete(`${base}/`, { ignoreSearch: true }).catch(() => false),
            shellCache.delete(`${base}/index.html`, { ignoreSearch: true }).catch(() => false),
          ]);
        }
      })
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
    const { response, background } = url.pathname === getFramePageUrl() ? framePage(url) : networkFirstShell(req, url);
    event.respondWith(response);
    event.waitUntil(background);
    return;
  }

  // Strict immutable-asset allowlist: everything else (including /src/*, /@vite/*,
  // /@fs/*, and unrecognized daemon endpoints) falls through untouched to the network.
  if (isCacheableAsset(url)) {
    const { response, background } = cacheFirstAsset(req);
    event.respondWith(response);
    event.waitUntil(background);
  }
});

const ALLOWED_HASH_ROUTE_RE =
  /^#\/(?:chat|work|library|personal|places|phone|settings|session\/[a-zA-Z0-9._-]+)(?:\?[a-zA-Z0-9_=&%.-]+)?$/;

function getExpectedScopePrefix() {
  try {
    const rawScope =
      self.registration && typeof self.registration.scope === 'string' && self.registration.scope
        ? self.registration.scope
        : new URL(`${getScopeBasePath()}/`, self.location.origin).toString();
    const scopeUrl = new URL(rawScope, self.location.origin);
    const path = scopeUrl.pathname.endsWith('/') ? scopeUrl.pathname : `${scopeUrl.pathname}/`;
    return `${scopeUrl.origin}${path}`;
  } catch {
    return `${self.location.origin}/`;
  }
}

function isClientInScope(client) {
  if (!client || typeof client.url !== 'string' || !client.url) return false;
  const scopePrefix = getExpectedScopePrefix();
  const scopeNoSlash = scopePrefix.endsWith('/') ? scopePrefix.slice(0, -1) : scopePrefix;
  return (
    client.url.startsWith(scopePrefix) ||
    client.url === scopeNoSlash ||
    client.url.startsWith(`${scopeNoSlash}?`) ||
    client.url.startsWith(`${scopeNoSlash}#`)
  );
}

async function getScopedWindowClients() {
  if (!self.clients || typeof self.clients.matchAll !== 'function') return [];
  const all = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  return all.filter(isClientInScope);
}

const RESERVED_HASH_QUERY_PARAMS = new Set(['approvalaction', 'originatingpush', 'hostscope']);

function sanitizeSafeHashRoute(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!ALLOWED_HASH_ROUTE_RE.test(trimmed)) return null;
  const qIdx = trimmed.indexOf('?');
  if (qIdx === -1) return trimmed;
  const pathPart = trimmed.slice(0, qIdx);
  const rawQuery = trimmed.slice(qIdx + 1);
  const filtered = new URLSearchParams();
  for (const [key, value] of new URLSearchParams(rawQuery).entries()) {
    if (RESERVED_HASH_QUERY_PARAMS.has(key.toLowerCase())) continue;
    filtered.append(key, value);
  }
  const cleanQuery = filtered.toString();
  return cleanQuery ? `${pathPart}?${cleanQuery}` : pathPart;
}

function linkForNotification(data, action) {
  const safeData = data && typeof data === 'object' ? data : {};
  if (
    safeData.kind === 'approval' &&
    typeof safeData.approvalId === 'string' &&
    safeData.approvalId.length > 0
  ) {
    if (action === 'deny') return '#/work?approvalAction=deny&approvalId=' + encodeURIComponent(safeData.approvalId);
    return '#/work?approvalId=' + encodeURIComponent(safeData.approvalId);
  }
  if (safeData.kind === 'approval') return '#/work';

  if (safeData.kind === 'needs-input' || safeData.kind === 'completion' || safeData.kind === 'failure') {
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
    const safeRoute = sanitizeSafeHashRoute(safeData.route);
    if (safeRoute) return safeRoute;
  }

  // Strictly confine `data.url` to this Service Worker's own registration scope
  // with NO query parameters (blocking `/?ws=` / `/?token=` injection) and only
  // allowlisted `#/...` hash destinations (blocking `#pair=` and sibling apps).
  if (
    typeof safeData.url === 'string' &&
    safeData.url.startsWith('/') &&
    !/^[\\/]{2}|[\\\x00-\x20\x7f]/.test(safeData.url)
  ) {
    try {
      const parsed = new URL(safeData.url, self.location.origin);
      if (parsed.origin === self.location.origin && !parsed.search) {
        const relPath = stripScopeBasePath(parsed.pathname);
        if (relPath === '/' || relPath === '/index.html') {
          if (!parsed.hash) return '#/chat';
          const safeHash = sanitizeSafeHashRoute(parsed.hash);
          if (safeHash) return safeHash;
        }
      }
    } catch {
      // Fall back to safe default route below
    }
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
        : hasNode && data.kind === 'failure'
          ? `failure-${data.nodeId}`
          : hasSession && data.kind === 'completion'
            ? `completion-${data.sessionId}`
            : hasSession && data.kind === 'failure'
              ? `failure-${data.sessionId}`
              : hasSession && data.kind === 'needs-input'
                ? `needs-input-${data.sessionId}`
                : undefined;
  // One that comes twice, because no answer reached GoodVibes the first time, stands there once.
  const shownTag = tag ?? (typeof payload.id === 'string' && payload.id ? payload.id : undefined);
  const escalated = data.escalated === true && tag !== undefined;

  const basePath = getScopeBasePath();
  const iconUrl = `${basePath}/icon-192.png`;
  const pushHostScope =
    typeof data.hostScope === 'string' && data.hostScope.trim()
      ? data.hostScope.trim()
      : typeof data.daemonOrigin === 'string' && data.daemonOrigin.trim()
        ? data.daemonOrigin.trim()
        : typeof payload.hostScope === 'string' && payload.hostScope.trim()
          ? payload.hostScope.trim()
          : undefined;
  const scopedData = {
    ...data,
    ...(pushHostScope ? { hostScope: pushHostScope } : {}),
  };

  const options = {
    body,
    data: scopedData,
    icon: iconUrl,
    badge: iconUrl,
    ...(shownTag !== undefined ? { tag: shownTag } : {}),
    ...(escalated ? { renotify: true, requireInteraction: true } : {}),
    ...(isApproval
      ? {
          actions: [
            { action: 'look', title: 'Look at It' },
            { action: 'deny', title: 'Deny' },
          ],
        }
      : {}),
  };

  const isPhoneCommand =
    data.kind === 'phone.command' ||
    data.event === 'phone.command' ||
    data.type === 'phone.command' ||
    data.kind === 'node.dispatch' ||
    data.event === 'node.dispatch' ||
    payload.kind === 'phone.command' ||
    payload.type === 'phone.command' ||
    typeof data.commandId === 'string';

  const broadcastPhoneCommand = async () => {
    if (!isPhoneCommand) return;
    try {
      const windowClients = await getScopedWindowClients();
      // Strictly send a wakeup-only signal (NEVER forward untrusted push command
      // payload fields like `commandId`, `command`, `args`, or `deviceId`). The
      // WebUI pulls daemon-authorized commands exclusively via `phone.pendingCommands`.
      const msg = {
        type: 'goodvibes:phone-command',
        kind: 'phone.command',
        event: 'phone.command',
        originatingPush: true,
        swScope: `${basePath}/`,
        ...(pushHostScope ? { hostScope: pushHostScope } : {}),
      };
      for (const client of windowClients) {
        if (typeof client.postMessage === 'function') {
          client.postMessage(msg);
        }
      }
    } catch {
      // Best-effort client wakeup; notification still shows below
    }
  };

  event.waitUntil(
    Promise.all([
      self.registration.showNotification(title, options),
      broadcastPhoneCommand(),
    ]),
  );
});

const PUSH_META_DB_NAME = 'goodvibes-push-meta-v1';
const PUSH_META_STORE_NAME = 'meta';
const PUSH_META_KEY = 'current';
let cachedPushMeta = null;

function sanitizePushMeta(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const deviceId = typeof raw.deviceId === 'string' ? raw.deviceId.trim() : '';
  if (!deviceId || deviceId.length > 256) return null;
  const hostScope = typeof raw.hostScope === 'string' && raw.hostScope.trim()
    ? raw.hostScope.trim()
    : self.location.origin;
  if (hostScope !== self.location.origin) return null;
  const endpoint = typeof raw.endpoint === 'string' && raw.endpoint.trim()
    ? raw.endpoint.trim()
    : undefined;
  return {
    deviceId,
    hostScope,
    ...(endpoint ? { endpoint } : {}),
  };
}

function openPushMetaDb() {
  if (typeof self.indexedDB === 'undefined' || !self.indexedDB || typeof self.indexedDB.open !== 'function') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = self.indexedDB.open(PUSH_META_DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(PUSH_META_STORE_NAME)) {
          db.createObjectStore(PUSH_META_STORE_NAME);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function writePushMeta(meta) {
  const sanitized = sanitizePushMeta(meta);
  cachedPushMeta = sanitized;
  const db = await openPushMetaDb();
  if (!db) return;
  await new Promise((resolve) => {
    try {
      const tx = db.transaction(PUSH_META_STORE_NAME, 'readwrite');
      const store = tx.objectStore(PUSH_META_STORE_NAME);
      if (sanitized) store.put(sanitized, PUSH_META_KEY);
      else store.delete(PUSH_META_KEY);
      tx.oncomplete = () => {
        try { db.close(); } catch { /* ignore */ }
        resolve();
      };
      tx.onerror = () => {
        try { db.close(); } catch { /* ignore */ }
        resolve();
      };
      tx.onabort = () => {
        try { db.close(); } catch { /* ignore */ }
        resolve();
      };
    } catch {
      try { db.close(); } catch { /* ignore */ }
      resolve();
    }
  });
}

async function readPushMeta() {
  if (cachedPushMeta) return cachedPushMeta;
  const db = await openPushMetaDb();
  if (!db) return null;
  const loaded = await new Promise((resolve) => {
    try {
      const tx = db.transaction(PUSH_META_STORE_NAME, 'readonly');
      const req = tx.objectStore(PUSH_META_STORE_NAME).get(PUSH_META_KEY);
      req.onsuccess = () => resolve(req.result || null);
      req.onerror = () => resolve(null);
      tx.oncomplete = () => { try { db.close(); } catch { /* ignore */ } };
      tx.onerror = () => { try { db.close(); } catch { /* ignore */ } };
    } catch {
      try { db.close(); } catch { /* ignore */ }
      resolve(null);
    }
  });
  const sanitized = sanitizePushMeta(loaded);
  cachedPushMeta = sanitized;
  return sanitized;
}

self.addEventListener('message', (event) => {
  const data = event && event.data;
  if (!data || typeof data !== 'object') return;
  if (data.type === 'goodvibes-push-meta-sync') {
    const work = writePushMeta({
      deviceId: data.deviceId,
      endpoint: data.endpoint,
      hostScope: data.hostScope,
    });
    if (typeof event.waitUntil === 'function') event.waitUntil(work);
    else void work;
  } else if (data.type === 'goodvibes-push-meta-clear') {
    const work = writePushMeta(null);
    if (typeof event.waitUntil === 'function') event.waitUntil(work);
    else void work;
  }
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
  const basePath = getScopeBasePath();
  const clients = await getScopedWindowClients();
  for (const client of clients) {
    if (typeof client.postMessage === 'function') {
      client.postMessage({
        type: 'goodvibes-push-subscription-changed',
        subscription: serialized,
        endpoint: serialized ? serialized.endpoint : undefined,
        keys: serialized ? serialized.keys : undefined,
        swScope: `${basePath}/`,
      });
    }
  }
  // When no in-scope window is open, re-register the rotated push subscription directly against
  // the same-origin daemon via `POST /api/rpc` using the browser's HttpOnly `gv_session` cookie
  // (never persisting or transmitting raw bearer tokens from IndexedDB/Cache).
  if (clients.length === 0 && serialized && typeof serialized.endpoint === 'string' && serialized.endpoint) {
    const meta = await readPushMeta();
    if (!meta || !meta.deviceId || meta.hostScope !== self.location.origin) {
      return;
    }
    const rpcUrl = `${self.location.origin}${basePath}/api/rpc`;
    const p256dh = serialized.keys && typeof serialized.keys.p256dh === 'string' && serialized.keys.p256dh.length >= 16
      ? serialized.keys.p256dh
      : undefined;
    const auth = serialized.keys && typeof serialized.keys.auth === 'string' && serialized.keys.auth.length >= 8
      ? serialized.keys.auth
      : undefined;
    try {
      const resp = await fetch(rpcUrl, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          method: 'remote.registerPush',
          params: {
            deviceId: meta.deviceId,
            endpoint: serialized.endpoint,
            ...(p256dh ? { p256dh } : {}),
            ...(auth ? { auth } : {}),
          },
        }),
      });
      if (resp && resp.ok) {
        const oldEndpoint =
          (event.oldSubscription && typeof event.oldSubscription.endpoint === 'string' && event.oldSubscription.endpoint)
          || meta.endpoint;
        if (oldEndpoint && oldEndpoint !== serialized.endpoint) {
          await fetch(rpcUrl, {
            method: 'POST',
            credentials: 'include',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              method: 'remote.unregisterPush',
              params: {
                deviceId: meta.deviceId,
                endpoint: oldEndpoint,
              },
            }),
          }).catch(() => undefined);
        }
        await writePushMeta({
          deviceId: meta.deviceId,
          hostScope: meta.hostScope,
          endpoint: serialized.endpoint,
        });
      }
    } catch {
      // Offline or unauthenticated; app open will reconcile via `reconcilePushSubscriptionOnOpen`.
    }
  }
}

self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil(handlePushSubscriptionChange(event));
});

/**
 * The window that shows the chat, otherwise the last used one on that computer, otherwise the last used one, which says so.
 * What each shows is in the name of a lock it holds (src/lib/shown-here.ts).
 */
async function windowFor(clients, sessionId, hostScope) {
  const locks = self.navigator && self.navigator.locks;
  const { held } = locks ? await locks.query().catch(() => ({ held: [] })) : { held: [] };
  const shownIn = new Map(held
    .filter(({ name }) => name.startsWith('gv_window:'))
    .map(({ name, clientId }) => [clientId, JSON.parse(name.slice('gv_window:'.length))]));
  // A push without it is from the computer this browser gets its pushes from
  const scope = hostScope || ((await readPushMeta()) || {}).hostScope;
  return clients.find(({ id }) => sessionId && shownIn.has(id) && shownIn.get(id).sessionId === sessionId)
    || clients.find(({ id }) => scope && shownIn.has(id) && shownIn.get(id).scope === scope)
    || clients[0];
}

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const data = (event.notification && event.notification.data) || {};
  const action = typeof event.action === 'string' ? event.action : '';
  const target = linkForNotification(data, action);
  const basePath = getScopeBasePath();
  const hostScope =
    typeof data.hostScope === 'string' && data.hostScope.trim()
      ? data.hostScope.trim()
      : typeof data.daemonOrigin === 'string' && data.daemonOrigin.trim()
        ? data.daemonOrigin.trim()
        : undefined;
  const isApprovalNotification = Boolean(
    data && data.kind === 'approval' && typeof data.approvalId === 'string' && data.approvalId.length > 0,
  );
  // One a window has shown by itself for another computer than the pushes come from
  const originatingPush = data.fromPage !== true;
  let coldTarget = target;
  if (isApprovalNotification) {
    const sep = coldTarget.includes('?') ? '&' : '?';
    const extras = originatingPush ? ['originatingPush=1'] : [];
    if (hostScope) {
      extras.push('hostScope=' + encodeURIComponent(hostScope));
    }
    if (extras.length > 0) coldTarget = `${coldTarget}${sep}${extras.join('&')}`;
  }
  const openTarget = `${basePath}/${coldTarget}`;

  event.waitUntil(
    getScopedWindowClients().then(async (clients) => {
      const client = await windowFor(clients.filter((one) => 'focus' in one), data.sessionId, hostScope);
      if (client) {
        client.postMessage({
          type: 'goodvibes-navigate',
          route: target,
          action,
          data,
          originatingPush,
          swScope: `${basePath}/`,
          ...(hostScope ? { hostScope } : {}),
        });
        await Promise.resolve(client.focus()).catch(() => undefined);
        return undefined;
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(openTarget);
      }
      return undefined;
    }),
  );
});
