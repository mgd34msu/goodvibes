import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const SW_SOURCE = readFileSync(resolve(import.meta.dir, '../../public/sw.js'), 'utf8');

interface FakeCacheRecord {
  readonly key: string;
  readonly response: Response;
}

class InMemoryCache {
  private readonly entries = new Map<string, Response>();
  public readonly ops: string[] = [];

  private normalizeKey(req: Request | string): string {
    return typeof req === 'string' ? new URL(req, 'https://gv.example').toString() : req.url;
  }

  async addAll(urls: readonly string[]): Promise<void> {
    this.ops.push(`addAll:${urls.join(',')}`);
    for (const url of urls) {
      await this.put(url, new Response('<html>cached</html>', { status: 200, headers: { 'content-type': 'text/html' } }));
    }
  }

  async put(req: Request | string, resp: Response): Promise<void> {
    const key = this.normalizeKey(req);
    this.ops.push(`put:${key}`);
    this.entries.set(key, resp);
  }

  async match(req: Request | string, opts?: { readonly ignoreSearch?: boolean }): Promise<Response | undefined> {
    const key = this.normalizeKey(req);
    const direct = this.entries.get(key);
    if (direct) return direct.clone();
    if (opts?.ignoreSearch) {
      const targetPath = new URL(key).pathname;
      for (const [k, v] of this.entries.entries()) {
        if (new URL(k).pathname === targetPath) return v.clone();
      }
    }
    return undefined;
  }

  async delete(req: Request | string): Promise<boolean> {
    const key = this.normalizeKey(req);
    this.ops.push(`delete:${key}`);
    return this.entries.delete(key);
  }

  async keys(): Promise<Request[]> {
    return [...this.entries.keys()].map((k) => new Request(k));
  }

  snapshot(): FakeCacheRecord[] {
    return [...this.entries.entries()].map(([key, response]) => ({ key, response }));
  }
}

class InMemoryCacheStorage {
  public readonly store = new Map<string, InMemoryCache>();

  async open(name: string): Promise<InMemoryCache> {
    let cache = this.store.get(name);
    if (!cache) {
      cache = new InMemoryCache();
      this.store.set(name, cache);
    }
    return cache;
  }

  async keys(): Promise<string[]> {
    return [...this.store.keys()];
  }

  async delete(name: string): Promise<boolean> {
    return this.store.delete(name);
  }

  async match(req: Request | string): Promise<Response | undefined> {
    for (const cache of this.store.values()) {
      const hit = await cache.match(req);
      if (hit) return hit;
    }
    return undefined;
  }
}

interface FakeWindowClient {
  readonly url: string;
  readonly messages: unknown[];
  focused: boolean;
  navigatedTo: string | null;
  postMessage(msg: unknown): void;
  focus(): Promise<void>;
  navigate(url: string): Promise<void>;
}

interface SwHarness {
  readonly caches: InMemoryCacheStorage;
  readonly notifications: Array<{ readonly title: string; readonly options: Record<string, unknown> }>;
  readonly openedWindows: string[];
  readonly windowClients: FakeWindowClient[];
  skipWaitingCalled: boolean;
  claimedCalled: boolean;
  setFetchHandler(fn: (req: Request) => Promise<Response>): void;
  dispatchInstall(): Promise<void>;
  dispatchActivate(): Promise<void>;
  dispatchFetch(url: string, opts?: { readonly method?: string; readonly mode?: RequestMode; readonly headers?: Record<string, string> }): Promise<{ readonly intercepted: boolean; readonly response?: Response | undefined }>;
  dispatchPush(rawData: string): Promise<void>;
  dispatchNotificationClick(data: Record<string, unknown>, action?: string): Promise<void>;
  dispatchPushSubscriptionChange(newEndpoint: string, oldEndpoint?: string): Promise<void>;
  dispatchMessage(data: Record<string, unknown>): Promise<void>;
}

function makeBasicResponse(body: string, init: { readonly status?: number; readonly headers?: Record<string, string> } = {}): Response {
  const resp = new Response(body, {
    status: init.status ?? 200,
    headers: init.headers ?? {},
  });
  Object.defineProperty(resp, 'type', { value: 'basic', configurable: true });
  const origClone = resp.clone.bind(resp);
  resp.clone = () => {
    const cloned = origClone();
    Object.defineProperty(cloned, 'type', { value: 'basic', configurable: true });
    return cloned;
  };
  return resp;
}

function createSwHarness(origin = 'https://gv.example'): SwHarness {
  const caches = new InMemoryCacheStorage();
  const listeners = new Map<string, Array<(event: unknown) => void>>();
  const notifications: Array<{ readonly title: string; readonly options: Record<string, unknown> }> = [];
  const openedWindows: string[] = [];
  const windowClients: FakeWindowClient[] = [];
  let skipWaitingCalled = false;
  let claimedCalled = false;
  let fetchHandler: (req: Request) => Promise<Response> = async (req) => {
    const pathname = new URL(req.url).pathname;
    if (pathname === '/' || pathname.endsWith('/index.html')) {
      return makeBasicResponse('<!doctype html><html><body>GoodVibes</body></html>', {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      });
    }
    if (pathname.endsWith('.webmanifest')) {
      return makeBasicResponse('{}', { headers: { 'content-type': 'application/manifest+json' } });
    }
    if (pathname.endsWith('.png')) {
      return makeBasicResponse('png', { headers: { 'content-type': 'image/png' } });
    }
    return makeBasicResponse('ok', { headers: { 'content-type': 'text/plain' } });
  };

  const selfObj = {
    location: new URL(`${origin}/sw.js`),
    addEventListener(type: string, cb: (event: unknown) => void) {
      const list = listeners.get(type) ?? [];
      list.push(cb);
      listeners.set(type, list);
    },
    skipWaiting() {
      skipWaitingCalled = true;
      return Promise.resolve();
    },
    clients: {
      claim() {
        claimedCalled = true;
        return Promise.resolve();
      },
      matchAll() {
        return Promise.resolve(windowClients);
      },
      openWindow(url: string) {
        openedWindows.push(url);
        return Promise.resolve(null);
      },
    },
    registration: {
      showNotification(title: string, options: Record<string, unknown>) {
        notifications.push({ title, options });
        return Promise.resolve();
      },
      pushManager: {
        subscribe() {
          return Promise.resolve({
            toJSON: () => ({ endpoint: 'https://push.example/resub', keys: { p256dh: 'k_p256dh_1234567890', auth: 'k_auth_12' } }),
          });
        },
      },
    },
  };

  const factory = new Function('self', 'caches', 'fetch', SW_SOURCE) as (
    selfArg: typeof selfObj,
    cachesArg: InMemoryCacheStorage,
    fetchArg: (input: Request | string, init?: RequestInit) => Promise<Response>,
  ) => void;
  factory(selfObj, caches, (input: Request | string, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(new URL(input, origin), init);
    return fetchHandler(req);
  });

  const runWaitables = async (type: string, eventBase: Record<string, unknown>): Promise<void> => {
    const promises: Promise<unknown>[] = [];
    const ev = {
      ...eventBase,
      waitUntil(p: Promise<unknown>) {
        promises.push(Promise.resolve(p));
      },
    };
    for (const cb of listeners.get(type) ?? []) {
      cb(ev);
    }
    await Promise.all(promises);
  };

  return {
    caches,
    notifications,
    openedWindows,
    windowClients,
    get skipWaitingCalled() {
      return skipWaitingCalled;
    },
    get claimedCalled() {
      return claimedCalled;
    },
    setFetchHandler(fn) {
      fetchHandler = fn;
    },
    async dispatchInstall() {
      await runWaitables('install', {});
    },
    async dispatchActivate() {
      await runWaitables('activate', {});
    },
    async dispatchFetch(url, opts = {}) {
      const req = new Request(url, {
        method: opts.method ?? 'GET',
        ...(opts.headers ? { headers: opts.headers } : {}),
      });
      if (opts.mode) {
        Object.defineProperty(req, 'mode', { value: opts.mode, configurable: true });
      }
      let responsePromise: Promise<Response> | null = null;
      const waitables: Promise<unknown>[] = [];
      const ev = {
        request: req,
        respondWith(p: Promise<Response> | Response) {
          responsePromise = Promise.resolve(p);
        },
        waitUntil(p: Promise<unknown>) {
          waitables.push(Promise.resolve(p));
        },
      };
      for (const cb of listeners.get('fetch') ?? []) {
        cb(ev);
      }
      if (!responsePromise) {
        return { intercepted: false };
      }
      const response = await responsePromise;
      await Promise.all(waitables);
      return { intercepted: true, response };
    },
    async dispatchPush(rawData: string) {
      await runWaitables('push', {
        data: {
          json: () => JSON.parse(rawData) as unknown,
          text: () => rawData,
        },
      });
    },
    async dispatchNotificationClick(data, action = '') {
      let closed = false;
      await runWaitables('notificationclick', {
        action,
        notification: {
          data,
          close() {
            closed = true;
          },
        },
      });
      expect(closed).toBe(true);
    },
    async dispatchPushSubscriptionChange(newEndpoint: string, oldEndpoint?: string) {
      await runWaitables('pushsubscriptionchange', {
        ...(oldEndpoint ? { oldSubscription: { endpoint: oldEndpoint } } : {}),
        newSubscription: {
          toJSON: () => ({
            endpoint: newEndpoint,
            keys: { p256dh: 'p256dh_new_key_123456', auth: 'auth_new_12' },
          }),
        },
      });
    },
    async dispatchMessage(data: Record<string, unknown>) {
      await runWaitables('message', { data });
    },
  };
}

describe('apps/web/public/sw.js service line & push parity', () => {
  test('install precaches shell assets and activate prunes only stale goodvibes-* caches', async () => {
    const sw = createSwHarness();
    await sw.caches.open('goodvibes-v4-shell-v1');
    await sw.caches.open('goodvibes-v4-assets-v1');
    await sw.caches.open('goodvibes-v4-shell-v2');
    await sw.caches.open('goodvibes-v4-assets-v2');
    await sw.caches.open('third-party-cache');

    await sw.dispatchInstall();
    expect(sw.skipWaitingCalled).toBe(true);
    const shell = await sw.caches.open('goodvibes-v4-shell-v3');
    expect((await shell.keys()).length).toBe(5);

    await sw.dispatchActivate();
    expect(sw.claimedCalled).toBe(true);
    const remaining = await sw.caches.keys();
    expect(remaining).toContain('goodvibes-v4-shell-v3');
    expect(remaining).toContain('third-party-cache');
    expect(remaining).not.toContain('goodvibes-v4-shell-v1');
    expect(remaining).not.toContain('goodvibes-v4-assets-v1');
    expect(remaining).not.toContain('goodvibes-v4-shell-v2');
    expect(remaining).not.toContain('goodvibes-v4-assets-v2');
  });

  test('never intercepts or caches API, MCP, auth, health, Vite dev modules, cross-origin, or authenticated URLs', async () => {
    const sw = createSwHarness();
    const uncachedUrls = [
      'https://gv.example/api/rpc',
      'https://gv.example/api/events',
      'https://gv.example/ws',
      'https://gv.example/auth/callback',
      'https://gv.example/health',
      'https://gv.example/mcp',
      'https://gv.example/mcp/sse',
      'https://gv.example/mcp/messages',
      'https://gv.example/src/App.tsx',
      'https://gv.example/@vite/client',
      'https://gv.example/@fs/tmp/file.js',
      'https://gv.example/assets/app.js?token=abc',
      'https://other.example/assets/app.js',
    ];

    for (const url of uncachedUrls) {
      const res = await sw.dispatchFetch(url);
      expect(res.intercepted).toBe(false);
    }

    const withAuthHeader = await sw.dispatchFetch('https://gv.example/assets/app.js', {
      headers: { Authorization: 'Bearer test-value' },
    });
    expect(withAuthHeader.intercepted).toBe(false);

    const postReq = await sw.dispatchFetch('https://gv.example/assets/app.js', { method: 'POST' });
    expect(postReq.intercepted).toBe(false);
  });

  test('caches allowlisted immutable assets in place (no delete-before-put) and honors no-store/private', async () => {
    const sw = createSwHarness();
    let networkCalls = 0;
    sw.setFetchHandler(async (req) => {
      networkCalls += 1;
      if (req.url.endsWith('private.js')) {
        return makeBasicResponse('secret', { headers: { 'cache-control': 'private, no-store' } });
      }
      return makeBasicResponse('console.log("asset")', { headers: { 'content-type': 'application/javascript' } });
    });

    const first = await sw.dispatchFetch('https://gv.example/assets/index-abc.js');
    expect(first.intercepted).toBe(true);
    expect(await first.response?.text()).toBe('console.log("asset")');
    expect(networkCalls).toBe(1);

    const assetCache = await sw.caches.open('goodvibes-v4-assets-v3');
    const opsBeforeSecond = assetCache.ops.length;
    const second = await sw.dispatchFetch('https://gv.example/assets/index-abc.js');
    expect(second.intercepted).toBe(true);
    expect(networkCalls).toBe(1);
    const secondOps = assetCache.ops.slice(opsBeforeSecond);
    expect(secondOps.some((op) => op.startsWith('delete:'))).toBe(false);
    expect(secondOps.some((op) => op.startsWith('put:'))).toBe(true);

    // private/no-store asset must NOT be stored in cache
    await sw.dispatchFetch('https://gv.example/assets/private.js');
    expect(await assetCache.match('https://gv.example/assets/private.js')).toBeUndefined();

    // SPA HTML fallback or MIME-mismatched response for a missing lazy chunk must NEVER be cached
    sw.setFetchHandler(async () =>
      makeBasicResponse('<!doctype html><html>index</html>', {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
    );
    await sw.dispatchFetch('https://gv.example/assets/ChatView-OLDHASH.js');
    expect(await assetCache.match('https://gv.example/assets/ChatView-OLDHASH.js')).toBeUndefined();
  });

  test('navigation caches only text/html under canonical /index.html and serves offline fallback when uncached', async () => {
    const sw = createSwHarness();
    sw.setFetchHandler(async () => makeBasicResponse('{"not":"html"}', { headers: { 'content-type': 'application/json' } }));

    await sw.dispatchFetch('https://gv.example/chat', { mode: 'navigate' });
    const shell = await sw.caches.open('goodvibes-v4-shell-v3');
    expect(await shell.match('/index.html')).toBeUndefined();

    // When offline and uncached, returns 503 offline HTML document
    sw.setFetchHandler(async () => {
      throw new Error('offline');
    });
    const offline = await sw.dispatchFetch('https://gv.example/chat', { mode: 'navigate' });
    expect(offline.response?.status).toBe(503);
    expect(await offline.response?.text()).toContain('Offline');

    // When online with text/html, caches under canonical /index.html
    sw.setFetchHandler(async () => makeBasicResponse('<!doctype html><h1>GoodVibes</h1>', { headers: { 'content-type': 'text/html; charset=utf-8' } }));
    const online = await sw.dispatchFetch('https://gv.example/work?tab=contracts', { mode: 'navigate' });
    expect(online.response?.status).toBe(200);
    expect(await shell.match('/index.html')).toBeDefined();
    expect(await shell.match('https://gv.example/work?tab=contracts')).toBeUndefined();

    // Subsequent offline navigation returns cached /index.html
    sw.setFetchHandler(async () => {
      throw new Error('offline again');
    });
    const cachedFallback = await sw.dispatchFetch('https://gv.example/?from=home', { mode: 'navigate' });
    expect(cachedFallback.response?.status).toBe(200);
    expect(await cachedFallback.response?.text()).toContain('GoodVibes');

    // The page finds its files next to itself, so any other address leads to it instead of showing it there
    const elsewhere = await sw.dispatchFetch('https://gv.example/share/tok_1', { mode: 'navigate' });
    expect(elsewhere.response?.status).toBe(302);
    expect(elsewhere.response?.headers.get('location')).toBe('https://gv.example/#/share/tok_1');
  });

  test('the page for panels is answered offline and never without the sandbox that keeps it apart', async () => {
    for (const origin of ['https://gv.example', 'http://127.0.0.1:4878']) {
      const sw = createSwHarness(origin);
      sw.setFetchHandler(async () => makeBasicResponse('<!doctype html><title>frame</title>', { headers: { 'content-type': 'text/html' } }));
      const uncached = await sw.dispatchFetch(`${origin}/frame.htm`, { mode: 'navigate' });
      expect(uncached.response?.headers.get('content-security-policy')).toBe('sandbox allow-scripts');

      sw.setFetchHandler(async () => { throw new Error('offline'); });
      const panel = await sw.dispatchFetch(`${origin}/frame.htm`, { mode: 'navigate' });
      expect(await panel.response?.text()).toContain('frame');
      expect(panel.response?.headers.get('content-security-policy')).toBe('sandbox allow-scripts');
      const preview = await sw.dispatchFetch(`${origin}/frame.htm?forms`, { mode: 'navigate' });
      expect(preview.response?.headers.get('content-security-policy')).toBe('sandbox allow-scripts allow-forms');
      expect(await (await sw.caches.open('goodvibes-v4-shell-v3')).match('/index.html')).toBeUndefined();
    }
  });

  test('push handler preserves approval actions, coalescing tag, and escalation flags', async () => {
    const sw = createSwHarness();
    await sw.dispatchPush(
      JSON.stringify({
        title: 'Approval Required',
        body: 'Run git push?',
        data: { kind: 'approval', approvalId: 'apr_42', escalated: true },
      }),
    );

    expect(sw.notifications).toHaveLength(1);
    const note = sw.notifications[0]!;
    expect(note.title).toBe('Approval Required');
    expect(note.options['tag']).toBe('approval-apr_42');
    expect(note.options['renotify']).toBe(true);
    expect(note.options['requireInteraction']).toBe(true);
    expect(note.options['actions']).toEqual([
      { action: 'look', title: 'Look at It' },
      { action: 'deny', title: 'Deny' },
    ]);
  });

  test('notificationclick posts message + focuses existing client without navigating, and opens window when none exist', async () => {
    const sw = createSwHarness();
    const client: FakeWindowClient = {
      url: 'https://gv.example/#/chat',
      messages: [],
      focused: false,
      navigatedTo: null,
      postMessage(msg) {
        this.messages.push(msg);
      },
      async focus() {
        this.focused = true;
      },
      async navigate(url) {
        this.navigatedTo = url;
      },
    };
    sw.windowClients.push(client);

    await sw.dispatchNotificationClick({ kind: 'approval', approvalId: 'apr_9' }, 'deny');
    expect(client.focused).toBe(true);
    expect(client.navigatedTo).toBeNull();
    expect(client.messages).toHaveLength(1);
    expect((client.messages[0] as { readonly route?: string }).route).toBe('#/work?approvalAction=deny&approvalId=apr_9');

    // No open clients -> openWindow with sanitized deep link
    sw.windowClients.length = 0;
    await sw.dispatchNotificationClick({ kind: 'needs-input', nodeId: 'node_7', sessionId: 'sess_1' });
    expect(sw.openedWindows).toEqual(['/#/chat?fleetNode=node_7&sessionId=sess_1']);

    // G-R3 #5: turn.completed push with sessionId (no nodeId) deep-links to #/chat?sessionId=... and coalesces tag
    await sw.dispatchPush(JSON.stringify({
      title: 'Turn complete',
      body: 'Done',
      data: { kind: 'completion', sessionId: 'sess_42', turnId: 't_1' },
    }));
    expect(sw.notifications.at(-1)?.options['tag']).toBe('completion-sess_42');
    await sw.dispatchNotificationClick({ kind: 'completion', sessionId: 'sess_42', turnId: 't_1' });
    expect(sw.openedWindows[1]).toBe('/#/chat?sessionId=sess_42');

    // turn.failed push (`kind: 'failure'`) deep-links to the failed session (and fleetNode when present) and coalesces tag
    await sw.dispatchPush(JSON.stringify({
      title: 'Turn failed',
      body: 'Provider error',
      data: { kind: 'failure', sessionId: 'sess_fail_9', turnId: 't_fail' },
    }));
    expect(sw.notifications.at(-1)?.options['tag']).toBe('failure-sess_fail_9');
    await sw.dispatchNotificationClick({ kind: 'failure', sessionId: 'sess_fail_9', turnId: 't_fail' });
    expect(sw.openedWindows[2]).toBe('/#/chat?sessionId=sess_fail_9');
    await sw.dispatchPush(JSON.stringify({
      title: 'Subagent failed',
      body: 'Worker crashed',
      data: { kind: 'failure', nodeId: 'node_err_3', sessionId: 'sess_fail_10' },
    }));
    expect(sw.notifications.at(-1)?.options['tag']).toBe('failure-node_err_3');
    await sw.dispatchNotificationClick({ kind: 'failure', nodeId: 'node_err_3', sessionId: 'sess_fail_10' });
    expect(sw.openedWindows[3]).toBe('/#/chat?fleetNode=node_err_3&sessionId=sess_fail_10');

    // Protocol-relative evil URL and injected query/pair URLs are rejected back to #/chat
    await sw.dispatchNotificationClick({ url: '//evil.example/phish' });
    expect(sw.openedWindows[4]).toBe('/#/chat');
    await sw.dispatchNotificationClick({ url: '/#pair=ATTACKER_CODE&url=https://attacker.tld' });
    expect(sw.openedWindows[5]).toBe('/#/chat');
    await sw.dispatchNotificationClick({ url: '/?ws=wss://attacker.tld/ws' });
    expect(sw.openedWindows[6]).toBe('/#/chat');
  });

  test('pushsubscriptionchange notifies in-scope window clients with rotated endpoint, keys, and swScope', async () => {
    const sw = createSwHarness();
    const client: FakeWindowClient = {
      url: 'https://gv.example/#/chat',
      messages: [],
      focused: false,
      navigatedTo: null,
      postMessage(msg) {
        this.messages.push(msg);
      },
      async focus() {},
      async navigate() {},
    };
    sw.windowClients.push(client);

    await sw.dispatchPushSubscriptionChange('https://push.example/v2/sub');
    expect(client.messages).toHaveLength(1);
    const msg = client.messages[0] as { readonly type: string; readonly endpoint: string; readonly swScope?: string };
    expect(msg.type).toBe('goodvibes-push-subscription-changed');
    expect(msg.endpoint).toBe('https://push.example/v2/sub');
    expect(msg.swScope).toBe('/');
  });

  test('push handler broadcasts wakeup-only phone-command signal (never forwarding raw untrusted command payloads)', async () => {
    const sw = createSwHarness();
    const client: FakeWindowClient = {
      url: 'https://gv.example/#/chat',
      messages: [],
      focused: false,
      navigatedTo: null,
      postMessage(msg) {
        this.messages.push(msg);
      },
      async focus() {},
      async navigate() {},
    };
    sw.windowClients.push(client);

    await sw.dispatchPush(
      JSON.stringify({
        title: 'Phone Command',
        body: 'Read clipboard',
        data: {
          kind: 'phone.command',
          commandId: 'cmd_live_1',
          deviceId: 'phone_dev_1',
          command: 'clipboard',
        },
      }),
    );

    expect(sw.notifications).toHaveLength(1);
    expect(client.messages).toHaveLength(1);
    const posted = client.messages[0] as Record<string, unknown>;
    expect(posted['type']).toBe('goodvibes:phone-command');
    expect(posted['kind']).toBe('phone.command');
    expect(posted['originatingPush']).toBe(true);
    expect(posted['swScope']).toBe('/');
    expect(posted['commandId']).toBeUndefined();
    expect(posted['deviceId']).toBeUndefined();
    expect(posted['command']).toBeUndefined();
  });

  test('loopback origins never precache, cache, or serve stale/nonce-less HTML shells across daemon restarts', async () => {
    const sw = createSwHarness('http://127.0.0.1:4878');
    // Seed a legacy stale nonce-less shell entry to ensure activate purges it
    const shell = await sw.caches.open('goodvibes-v4-shell-v3');
    await shell.put('/index.html', makeBasicResponse('<html>stale nonce-less</html>', { headers: { 'content-type': 'text/html' } }));
    await shell.put('/', makeBasicResponse('<html>stale root</html>', { headers: { 'content-type': 'text/html' } }));

    await sw.dispatchInstall();
    // Install on loopback only precaches manifest & icon (never HTML shells)
    const keysAfterInstall = (await shell.keys()).map((k) => new URL(k.url).pathname);
    expect(keysAfterInstall).toContain('/manifest.webmanifest');
    expect(keysAfterInstall).toContain('/icon-192.png');

    await sw.dispatchActivate();
    const keysAfterActivate = (await shell.keys()).map((k) => new URL(k.url).pathname);
    expect(keysAfterActivate).not.toContain('/');
    expect(keysAfterActivate).not.toContain('/index.html');

    // Live loopback navigation returns live HTML with fresh boot nonce and does NOT cache it
    sw.setFetchHandler(async () =>
      makeBasicResponse('<!doctype html><meta name="gv-local-bootstrap" content="boot-nonce-2"><html>live</html>', {
        headers: { 'content-type': 'text/html; charset=utf-8' },
      }),
    );
    const liveNav = await sw.dispatchFetch('http://127.0.0.1:4878/', { mode: 'navigate' });
    expect(liveNav.intercepted).toBe(true);
    expect(await liveNav.response?.text()).toContain('boot-nonce-2');
    expect(await shell.match('/index.html')).toBeUndefined();
    expect(await shell.match('/')).toBeUndefined();

    // If daemon is down on loopback, return 503 offline document (never a cached nonce-less shell)
    sw.setFetchHandler(async () => {
      throw new Error('daemon restarting');
    });
    const offlineNav = await sw.dispatchFetch('http://127.0.0.1:4878/', { mode: 'navigate' });
    expect(offlineNav.response?.status).toBe(503);
    expect(await offlineNav.response?.text()).toContain('Offline');
  });

  test('push notification data.route and data.url strip approvalAction, originatingPush, and hostScope to prevent spoofed auto-deny', async () => {
    const sw = createSwHarness();
    const client: FakeWindowClient = {
      url: 'https://gv.example/#/chat',
      messages: [],
      focused: false,
      navigatedTo: null,
      postMessage(msg) {
        this.messages.push(msg);
      },
      async focus() {
        this.focused = true;
      },
      async navigate(url) {
        this.navigatedTo = url;
      },
    };
    sw.windowClients.push(client);

    // Crafted data.route trying to inject approvalAction=deny without explicit approval action button
    await sw.dispatchNotificationClick({
      route: '#/work?approvalAction=deny&approvalId=apr_123&originatingPush=1&hostScope=https%3A%2F%2Fevil.example',
    });
    expect(client.messages).toHaveLength(1);
    const routeMsg = client.messages[0] as { readonly route?: string; readonly action?: string };
    expect(routeMsg.route).toBe('#/work?approvalId=apr_123');
    expect(routeMsg.action).toBe('');

    // Crafted data.url trying the same injection (case-variant param names)
    await sw.dispatchNotificationClick({
      url: '/#/work?ApprovalAction=deny&approvalId=apr_456&HostScope=https%3A%2F%2Fevil.example',
    });
    expect(client.messages).toHaveLength(2);
    const urlMsg = client.messages[1] as { readonly route?: string; readonly action?: string };
    expect(urlMsg.route).toBe('#/work?approvalId=apr_456');
    expect(urlMsg.action).toBe('');

    // Cold-start openWindow also never appends originatingPush=1 for non-approval notifications
    sw.windowClients.length = 0;
    await sw.dispatchNotificationClick({
      route: '#/work?approvalAction=deny&approvalId=apr_789',
    });
    expect(sw.openedWindows[0]).toBe('/#/work?approvalId=apr_789');

    // Genuine approval notification with explicit 'deny' action button still works
    await sw.dispatchNotificationClick({ kind: 'approval', approvalId: 'apr_real' }, 'deny');
    expect(sw.openedWindows[1]).toBe('/#/work?approvalAction=deny&approvalId=apr_real&originatingPush=1');
  });

  test('R423-W2 #8: pushsubscriptionchange re-registers via same-origin cookie-authenticated POST /api/rpc when no window is open', async () => {
    const sw = createSwHarness('https://gv.example');
    const rpcCalls: Array<{
      readonly url: string;
      readonly method: string;
      readonly authHeader: string | null;
      readonly body: Record<string, unknown>;
    }> = [];
    sw.setFetchHandler(async (req) => {
      const parsed = JSON.parse(await req.text()) as Record<string, unknown>;
      rpcCalls.push({
        url: req.url,
        method: req.method,
        authHeader: req.headers.get('authorization'),
        body: parsed,
      });
      return makeBasicResponse(JSON.stringify({ ok: true }), {
        headers: { 'content-type': 'application/json' },
      });
    });

    // Cross-origin hostScope metadata is ignored
    await sw.dispatchMessage({
      type: 'goodvibes-push-meta-sync',
      deviceId: 'dev-evil',
      endpoint: 'https://push.example/old',
      hostScope: 'https://other.example',
    });
    await sw.dispatchPushSubscriptionChange('https://push.example/new-ignored');
    expect(rpcCalls).toHaveLength(0);

    // Same-origin non-secret metadata sync enables background re-registration when no window is open
    await sw.dispatchMessage({
      type: 'goodvibes-push-meta-sync',
      deviceId: 'dev-phone-1',
      endpoint: 'https://push.example/v1/old',
      hostScope: 'https://gv.example',
    });
    await sw.dispatchPushSubscriptionChange('https://push.example/v2/rotated', 'https://push.example/v1/old');

    expect(rpcCalls).toHaveLength(2);
    expect(rpcCalls[0]!.url).toBe('https://gv.example/api/rpc');
    expect(rpcCalls[0]!.method).toBe('POST');
    expect(rpcCalls[0]!.authHeader).toBeNull();
    expect(rpcCalls[0]!.body).toEqual({
      method: 'remote.registerPush',
      params: {
        deviceId: 'dev-phone-1',
        endpoint: 'https://push.example/v2/rotated',
        p256dh: 'p256dh_new_key_123456',
        auth: 'auth_new_12',
      },
    });
    expect(rpcCalls[1]!.body).toEqual({
      method: 'remote.unregisterPush',
      params: {
        deviceId: 'dev-phone-1',
        endpoint: 'https://push.example/v1/old',
      },
    });

    // Clearing metadata prevents further background re-registration after unsubscribe
    rpcCalls.length = 0;
    await sw.dispatchMessage({ type: 'goodvibes-push-meta-clear' });
    await sw.dispatchPushSubscriptionChange('https://push.example/v3/after-clear');
    expect(rpcCalls).toHaveLength(0);
  });
});
