import { revealOrNull } from '../security/secret.js';
import type { ConfigManager } from '../config/manager.js';
import type { SecretsManager } from '../config/secrets.js';
import { readCloudflareConfig } from './config.js';
import { CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY } from './constants.js';
import { resolveSecretRef } from './cloudflare-token-resolvers.js';
import { normalizeHostname } from './utils.js';

export interface CloudflareAccessCredentials {
  readonly clientId: string;
  readonly clientSecret: string;
}

/** Parse the JSON provisioning stores for the Access service token. */
export function parseAccessCredentials(value: string | null | undefined): CloudflareAccessCredentials | null {
  if (!value) return null;
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const record = parsed as Record<string, unknown>;
    const clientId = typeof record['clientId'] === 'string' ? record['clientId'].trim() : '';
    const clientSecret = typeof record['clientSecret'] === 'string' ? record['clientSecret'].trim() : '';
    return clientId && clientSecret ? { clientId, clientSecret } : null;
  } catch {
    return null;
  }
}

/** The stored Access service token: `cloudflare.accessServiceTokenRef`, else the key provisioning writes. */
export async function resolveAccessCredentials(
  configManager: Pick<ConfigManager, 'get'>,
  secretsManager: Pick<SecretsManager, 'get' | 'getGlobalHome'> | null | undefined,
): Promise<CloudflareAccessCredentials | null> {
  const ctx = { secretsManager, readConfig: () => readCloudflareConfig(configManager) };
  const ref = configManager.get('cloudflare.accessServiceTokenRef');
  if (ref) {
    const fromRef = parseAccessCredentials((await resolveSecretRef(ctx, ref)).value);
    if (fromRef) return fromRef;
  }
  return parseAccessCredentials(revealOrNull(await secretsManager?.get(CLOUDFLARE_ACCESS_SERVICE_TOKEN_KEY), 'dispatch'));
}

const MAX_ACCESS_REDIRECT_HOPS = 5;
const ACCESS_REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
/** Public request metadata headers allowed to follow a redirect off the protected HTTPS origin; all other caller headers are stripped. */
const CROSS_ORIGIN_SAFE_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'accept-encoding',
  'accept-language',
  'cache-control',
  'content-length',
  'content-type',
  'if-modified-since',
  'if-none-match',
  'pragma',
  'range',
  'user-agent',
]);

function parseProtectedHttpsUrl(
  input: Parameters<typeof fetch>[0],
  host: string,
): URL | null {
  if (!host) return null;
  const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== host) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * A fetch that presents the Access service token to the protected daemon
 * hostname (over HTTPS only) and to nothing else. Clients that reach the daemon
 * through its Cloudflare hostname pass this as their transport's fetch (JSON
 * calls and event streams share it). Redirects are followed manually while
 * Access credentials are attached so a cross-origin or HTTP-downgrade redirect
 * can never forward `CF-Access-Client-Id` / `CF-Access-Client-Secret`.
 */
export function withCloudflareAccess(
  base: typeof fetch,
  protectedHostname: string,
  credentials: CloudflareAccessCredentials,
): typeof fetch {
  const host = normalizeHostname(protectedHostname);
  const wrapped = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const initialUrl = parseProtectedHttpsUrl(input, host);
    if (!initialUrl) return base(input, init);
    const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
    headers.set('CF-Access-Client-Id', credentials.clientId);
    headers.set('CF-Access-Client-Secret', credentials.clientSecret);
    const callerRedirect = init?.redirect ?? (input instanceof Request ? input.redirect : undefined);
    if (callerRedirect === 'manual' || callerRedirect === 'error') {
      return base(input, { ...init, headers });
    }
    const {
      body: initBody,
      headers: _ignoredHeaders,
      method: initMethod,
      redirect: _ignoredRedirect,
      signal: initSignal,
      ...restInit
    } = init ?? {};
    void _ignoredHeaders;
    void _ignoredRedirect;
    const signal = initSignal ?? (input instanceof Request ? input.signal : undefined);
    let currentUrl = initialUrl;
    let currentMethod = (initMethod ?? (input instanceof Request ? input.method : 'GET')).toUpperCase();
    let currentBody = initBody ?? (input instanceof Request ? input.body : undefined);
    let currentHeaders = headers;

    let response = await base(input, { ...init, headers: currentHeaders, redirect: 'manual' });
    for (let hop = 0; hop < MAX_ACCESS_REDIRECT_HOPS; hop += 1) {
      if (!ACCESS_REDIRECT_STATUSES.has(response.status)) return response;
      const location = response.headers.get('location');
      if (!location) return response;
      let nextUrl: URL;
      try {
        nextUrl = new URL(location, currentUrl);
      } catch {
        return response;
      }
      if (nextUrl.protocol !== 'http:' && nextUrl.protocol !== 'https:') {
        await response.body?.cancel().catch(() => undefined);
        throw new TypeError(`Cloudflare Access refused redirect to unsupported protocol: ${nextUrl.protocol}`);
      }
      await response.body?.cancel().catch(() => undefined);
      const nextHeaders = new Headers(currentHeaders);
      const downgradeToGet = (response.status === 303 && currentMethod !== 'GET' && currentMethod !== 'HEAD')
        || ((response.status === 301 || response.status === 302) && currentMethod === 'POST');
      if (downgradeToGet) {
        currentMethod = 'GET';
        currentBody = undefined;
        nextHeaders.delete('content-type');
        nextHeaders.delete('content-length');
      }
      const sameProtectedHttpsOrigin = nextUrl.protocol === 'https:'
        && nextUrl.hostname.toLowerCase() === host
        && nextUrl.origin === initialUrl.origin;
      if (!sameProtectedHttpsOrigin) {
        const safeHeaders = new Headers();
        nextHeaders.forEach((value, name) => {
          if (CROSS_ORIGIN_SAFE_HEADERS.has(name.toLowerCase())) safeHeaders.set(name, value);
        });
        return base(nextUrl.href, {
          ...restInit,
          method: currentMethod,
          headers: safeHeaders,
          redirect: callerRedirect ?? 'follow',
          ...(signal ? { signal } : {}),
          ...(currentBody !== undefined && currentBody !== null ? { body: currentBody } : {}),
        });
      }
      currentUrl = nextUrl;
      currentHeaders = nextHeaders;
      response = await base(nextUrl.href, {
        ...restInit,
        method: currentMethod,
        headers: currentHeaders,
        redirect: 'manual',
        ...(signal ? { signal } : {}),
        ...(currentBody !== undefined && currentBody !== null ? { body: currentBody } : {}),
      });
    }
    if (ACCESS_REDIRECT_STATUSES.has(response.status) && response.headers.get('location')) {
      await response.body?.cancel().catch(() => undefined);
      throw new TypeError('Cloudflare Access redirect limit exceeded');
    }
    return response;
  };
  return Object.assign(wrapped, base) as typeof fetch;
}

/**
 * A fetch that presents the Access service token to the protected daemon
 * hostname, read from the settings on every request, so a client that turns
 * Access on, or is pointed at the daemon's Cloudflare hostname, presents it
 * with no restart. Per request: four in-memory setting reads, and a URL parse
 * only while Access is on. The token is looked up again when its settings
 * change, after a request to that host is rejected (401 or 403, so a token
 * replaced in the secret store is picked up), and while none is stored.
 */
export function createCloudflareAccessFetch(
  configManager: Pick<ConfigManager, 'get'>,
  secretsManager: Pick<SecretsManager, 'get' | 'getGlobalHome'> | null | undefined,
  base: typeof fetch = fetch,
): typeof fetch {
  type Entry = { readonly key: string; readonly credentials: Promise<CloudflareAccessCredentials | null> };
  let cached: Entry | null = null;
  const entryFor = (key: string): Entry => {
    if (cached?.key === key) return cached;
    const credentials = resolveAccessCredentials(configManager, secretsManager).catch(() => null);
    const entry = { key, credentials };
    cached = entry;
    void credentials.then((value) => {
      if (value === null && cached === entry) cached = null;
    });
    return entry;
  };
  const wrapped = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const appId = configManager.get('cloudflare.accessAppId');
    const hostname = appId ? normalizeHostname(configManager.get('cloudflare.daemonHostname')) : '';
    if (!hostname || !parseProtectedHttpsUrl(input, hostname)) return base(input, init);
    const entry = entryFor([
      hostname,
      appId,
      configManager.get('cloudflare.accessServiceTokenRef'),
      configManager.get('cloudflare.accessServiceTokenId'),
    ].join('\u0000'));
    const credentials = await entry.credentials;
    const response = await (credentials ? withCloudflareAccess(base, hostname, credentials)(input, init) : base(input, init));
    if ((response.status === 401 || response.status === 403) && cached === entry) cached = null;
    return response;
  };
  return Object.assign(wrapped, base) as typeof fetch;
}

let installedAccessFetch: { readonly base: typeof fetch; readonly wrapper: typeof fetch } | null = null;

/**
 * Makes this process's `fetch` present the Access service token to the
 * protected daemon hostname, so every client path that reaches the daemon by
 * that hostname (JSON calls, event streams, pairing, receipts) is let through
 * by Access. Requests to any other host are untouched. A terminal app calls it
 * once at start; calling it again replaces the settings it reads instead of
 * wrapping twice. Returns the undo.
 */
export function installCloudflareAccessFetch(
  configManager: Pick<ConfigManager, 'get'>,
  secretsManager: Pick<SecretsManager, 'get' | 'getGlobalHome'> | null | undefined,
): () => void {
  const base = installedAccessFetch && globalThis.fetch === installedAccessFetch.wrapper ? installedAccessFetch.base : globalThis.fetch;
  const wrapper = createCloudflareAccessFetch(configManager, secretsManager, base);
  globalThis.fetch = wrapper;
  installedAccessFetch = { base, wrapper };
  return () => {
    if (globalThis.fetch !== wrapper) return;
    globalThis.fetch = base;
    installedAccessFetch = null;
  };
}

/**
 * The fetch a client should use for `baseUrl`: Access-wrapped when that URL is
 * the protected daemon hostname and credentials are stored, else `base`.
 */
export async function cloudflareAccessFetchFor(
  baseUrl: string,
  configManager: Pick<ConfigManager, 'get'>,
  secretsManager: Pick<SecretsManager, 'get' | 'getGlobalHome'> | null | undefined,
  base: typeof fetch = fetch,
): Promise<typeof fetch> {
  const hostname = normalizeHostname(configManager.get('cloudflare.daemonHostname'));
  if (!hostname || !configManager.get('cloudflare.accessAppId')) return base;
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    return base;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname.toLowerCase() !== hostname) return base;
  const credentials = await resolveAccessCredentials(configManager, secretsManager);
  return credentials ? withCloudflareAccess(base, hostname, credentials) : base;
}
