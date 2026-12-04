/**
 * webui-serving.ts
 *
 * Two opt-in capabilities that let a browser-hosted web UI reach the daemon:
 *
 *   1. Same-origin bundle serving (PRIMARY). When `controlPlane.webui.serve` is
 *      on, the daemon serves a configured build directory at `/` so the bundle
 *      and the API share an origin, the browser's same-origin policy is then a
 *      non-issue. This is wire-compatible with `tailscale serve`, which fronts
 *      the single daemon origin over HTTPS: bundle + API arrive same-origin.
 *      The bundle is public (served without a token); the app itself
 *      token-authenticates its API calls, so no wire data leaks from serving
 *      static files.
 *
 *   2. Cross-origin request support (SECONDARY). When `controlPlane.cors.enabled`
 *      is on, OPTIONS preflight is answered and Access-Control-Allow-* headers
 *      are emitted ONLY for origins on the explicit `controlPlane.cors.allowedOrigins`
 *      allowlist (the Vite dev server, a deliberately separate origin, etc.).
 *      There is no wildcard: the matched origin is echoed back, credentials are
 *      allowlist-gated, and `Vary: Origin` is always set so caches stay correct.
 *
 * BOTH default OFF. With both off the daemon behaves exactly as before: no bundle
 * is served and no Access-Control-Allow-Origin is ever emitted. The loopback
 * default posture is unchanged; these capabilities are explicit opt-ins, never
 * auto-enabled by network host mode.
 */

import { realpath } from 'node:fs/promises';
import { resolve, sep } from 'node:path';
import type { ConfigManager } from '../../config/manager.js';
import { readStringList } from '../helpers.js';
import { logger } from '../../utils/logger.js';

/** Resolved, per-request view of the two opt-in serving capabilities. */
export interface WebuiServingPosture {
  /** True when the daemon should serve the configured bundle directory at `/`. */
  readonly serveBundle: boolean;
  /**
   * Absolute or working-dir-relative directory whose contents are served.
   *
   * `controlPlane.webui.bundleDir` when that key names one, and
   * `web.staticAssetsDir` otherwise, see {@link resolveWebuiServingPosture} for
   * why the precedence runs that way. Empty string only when both are empty.
   */
  readonly bundleDir: string;
  /** Which config key supplied {@link bundleDir}. Empty when neither did. */
  readonly bundleDirSource: 'controlPlane.webui.bundleDir' | 'web.staticAssetsDir' | '';
  /** Cross-origin request support (OPTIONS preflight + Access-Control-Allow-*). */
  readonly cors: {
    readonly enabled: boolean;
    /** Explicit origin allowlist. Never wildcarded; empty means "refuse every origin". */
    readonly allowedOrigins: readonly string[];
  };
  /** OpenAI-compatible path prefix (reserved so bundle serving never shadows it). */
  readonly openaiPathPrefix: string;
  /**
   * Top-level path roots the daemon's own routes own. A GET at one of these is
   * never answered from the bundle directory, see {@link reservedApiPathRoots}.
   */
  readonly reservedApiPaths: readonly string[];
  /**
   * The relay the browser reaches this daemon through off the network
   * (`relay.url`, as the origins a page connects to: its ws/wss and http/https
   * forms), empty when none is set. The shell's Content-Security-Policy lets
   * the page connect only to itself and these.
   */
  readonly relayOrigins: readonly string[];
}

/**
 * The path roots the daemon serves regardless of what any method descriptor
 * says: the API tree, the login post, the inbound webhook tree and the task
 * route. Everything else is derived from the operator contract's own http
 * bindings, so a route added there is reserved without a second list to keep
 * in step.
 */
export const BASE_RESERVED_API_PATHS: readonly string[] = ['/api', '/login', '/webhook', '/task', '/mcp'];

/**
 * The reserved set, from the operator contract's advertised paths.
 *
 * Every method descriptor with an http binding is a promise that this daemon
 * answers that path. `/status`, `/config` and `/config/credentials` are the
 * top-level ones, and a bundle served at `/` was answering all three with the
 * app shell: an extension-less GET looks exactly like an SPA navigation, so the
 * shell came back with 200 text/html and every client's liveness probe, the web
 * surface's own admin reads and the version gate read HTML instead of JSON.
 *
 * Only the FIRST segment is taken. `/config/credentials` reserves `/config`,
 * which is the boundary a client's path actually falls inside; reserving the
 * full template instead would leave `/config` itself shadowed.
 */
export function reservedApiPathRoots(descriptorPaths: Iterable<string>): readonly string[] {
  const roots = new Set<string>(BASE_RESERVED_API_PATHS);
  for (const path of descriptorPaths) {
    if (typeof path !== 'string' || !path.startsWith('/')) continue;
    const first = path.slice(1).split('/')[0] ?? '';
    // A templated first segment (`/{id}/…`) would reserve an unbounded root.
    if (!first || first.startsWith('{')) continue;
    roots.add(`/${first}`);
  }
  return [...roots].sort();
}

/** What the posture read needs from the method catalog: the advertised paths. */
export interface WebuiServingRouteAuthority {
  list(): readonly { readonly http?: { readonly path: string } | undefined }[];
}

/**
 * Derived once per catalog. The posture is read on every request and the walk
 * is over the whole catalog, so the result is memoized against the catalog
 * object itself. A plugin registering a method later does not invalidate it:
 * plugin bindings live under `/api`, which is reserved unconditionally.
 */
const reservedPathsByAuthority = new WeakMap<WebuiServingRouteAuthority, readonly string[]>();

function reservedApiPathsFor(authority: WebuiServingRouteAuthority | undefined): readonly string[] {
  // A catalog that cannot list is not a fault: embedders and tests hand the
  // router a stand-in with only the members they use, and a posture read runs
  // on EVERY request. Falling back to the unconditional roots keeps the API
  // tree reserved and costs such a caller only the derived entries.
  if (!authority || typeof authority.list !== 'function') return BASE_RESERVED_API_PATHS;
  const memoized = reservedPathsByAuthority.get(authority);
  if (memoized) return memoized;
  const derived = reservedApiPathRoots(authority.list().map((descriptor) => descriptor.http?.path ?? ''));
  reservedPathsByAuthority.set(authority, derived);
  return derived;
}

function readConfig(configManager: ConfigManager, key: string): unknown {
  const getter = (configManager as { readonly get?: unknown }).get;
  return typeof getter === 'function' ? getter.call(configManager, key) : undefined;
}

/** A config value read as a trimmed string; empty when it is not one. */
function readTrimmedString(configManager: ConfigManager, key: string): string {
  const raw = readConfig(configManager, key);
  return typeof raw === 'string' ? raw.trim() : '';
}

/**
 * Read the current serving posture from config. Cheap; called per request.
 *
 * DIRECTORY PRECEDENCE. Two keys name a directory of static files for the
 * embedded web surface, and until this read existed only one of them did
 * anything:
 *
 *   - `controlPlane.webui.bundleDir` wins whenever it names a directory. It is
 *     the specific answer to "which built bundle does THIS daemon serve", it
 *     ships empty, and an operator who filled it in has answered that question
 *     for this machine.
 *   - `web.staticAssetsDir` supplies the directory when bundleDir is empty. It
 *     is the web surface's own assets directory, it ships with the build's
 *     conventional output path (`dist/web`), and a host that lays its bundle
 *     down where the build puts it now needs only `controlPlane.webui.serve`.
 *
 * The order is deliberately NOT the other way round: `web.staticAssetsDir` has a
 * non-empty shipped default, so letting it win would make bundleDir unreachable
 * for anyone who never touched either key, trading one dead key for another.
 * `controlPlane.webui.serve` remains the only switch; neither directory key
 * turns serving on by itself.
 */
export function resolveWebuiServingPosture(
  configManager: ConfigManager,
  routeAuthority?: WebuiServingRouteAuthority,
): WebuiServingPosture {
  const serveBundle = readConfig(configManager, 'controlPlane.webui.serve') === true;
  const bundleDirConfigured = readTrimmedString(configManager, 'controlPlane.webui.bundleDir');
  const staticAssetsDir = readTrimmedString(configManager, 'web.staticAssetsDir');
  const bundleDir = bundleDirConfigured || staticAssetsDir;
  const corsEnabled = readConfig(configManager, 'controlPlane.cors.enabled') === true;
  const allowedOrigins = readStringList(readConfig(configManager, 'controlPlane.cors.allowedOrigins')) ?? [];
  const openaiPrefixRaw = readConfig(configManager, 'controlPlane.openaiCompatible.pathPrefix');
  return {
    serveBundle,
    bundleDir,
    bundleDirSource: bundleDirConfigured ? 'controlPlane.webui.bundleDir' : staticAssetsDir ? 'web.staticAssetsDir' : '',
    cors: { enabled: corsEnabled, allowedOrigins },
    openaiPathPrefix: typeof openaiPrefixRaw === 'string' && openaiPrefixRaw.trim() ? openaiPrefixRaw.trim() : '/v1',
    reservedApiPaths: reservedApiPathsFor(routeAuthority),
    relayOrigins: relayOriginsOf(readTrimmedString(configManager, 'relay.url')),
  };
}

/** The relay's origins in the forms a page connects with: its socket and its https twin. Empty for no (or an unparseable) relay. */
function relayOriginsOf(relayUrl: string): readonly string[] {
  if (!relayUrl) return [];
  let parsed: URL;
  try { parsed = new URL(relayUrl); } catch { return []; }
  const secure = parsed.protocol === 'wss:' || parsed.protocol === 'https:';
  if (!secure && parsed.protocol !== 'ws:' && parsed.protocol !== 'http:') return [];
  return [`${secure ? 'wss' : 'ws'}://${parsed.host}`, `${secure ? 'https' : 'http'}://${parsed.host}`];
}

// ---------------------------------------------------------------------------
// CORS (secondary path)
// ---------------------------------------------------------------------------

/** Append a token to an existing Vary header without duplicating it. */
function appendVary(existing: string | null, token: string): string {
  if (!existing) return token;
  const parts = existing.split(',').map((p) => p.trim()).filter(Boolean);
  if (parts.some((p) => p.toLowerCase() === token.toLowerCase())) return existing;
  return [...parts, token].join(', ');
}

/** True when the origin is on the explicit allowlist (exact match, no wildcard). */
function isOriginAllowed(origin: string, allowlist: readonly string[]): boolean {
  return allowlist.includes(origin);
}

/**
 * Answer a CORS preflight (OPTIONS). Emits Access-Control-Allow-* only for an
 * allowlisted origin; a non-allowlisted origin is refused honestly (403, no
 * Access-Control-Allow-Origin) so the browser preflight fails cleanly.
 */
export function handleCorsPreflight(req: Request, posture: WebuiServingPosture): Response {
  const origin = req.headers.get('origin');
  // A preflight with no Origin is not a browser CORS preflight, answer 204 with
  // no allow-origin (nothing to grant); never emit a wildcard.
  if (origin === null) {
    return new Response(null, { status: 204, headers: { Vary: 'Origin' } });
  }
  if (!isOriginAllowed(origin, posture.cors.allowedOrigins)) {
    return Response.json(
      { error: 'ORIGIN_NOT_ALLOWED', code: 'ORIGIN_NOT_ALLOWED', message: 'Origin is not on controlPlane.cors.allowedOrigins.' },
      { status: 403, headers: { Vary: 'Origin' } },
    );
  }
  // Echo the requested headers when present, otherwise a safe default that always
  // includes Authorization so the bearer-token API flow works cross-origin.
  const requestedHeaders = req.headers.get('access-control-request-headers');
  const allowHeaders = requestedHeaders && requestedHeaders.trim()
    ? requestedHeaders
    : 'Authorization, Content-Type';
  return new Response(null, {
    status: 204,
    headers: {
      'Access-Control-Allow-Origin': origin,
      'Access-Control-Allow-Credentials': 'true',
      'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': allowHeaders,
      'Access-Control-Max-Age': '600',
      Vary: 'Origin',
    },
  });
}

/**
 * Decorate an actual (non-preflight) response with CORS headers when the request
 * carries an allowlisted Origin. `Vary: Origin` is always added while CORS is
 * enabled so caches never serve an allow-origin to the wrong origin. A
 * non-allowlisted origin gets Vary but NO Access-Control-Allow-Origin, the
 * browser then blocks the read honestly.
 */
export function applyCorsHeaders(req: Request, response: Response, posture: WebuiServingPosture): Response {
  const origin = req.headers.get('origin');
  if (origin === null) return response;
  const headers = new Headers(response.headers);
  headers.set('Vary', appendVary(headers.get('Vary'), 'Origin'));
  if (isOriginAllowed(origin, posture.cors.allowedOrigins)) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Credentials', 'true');
    headers.set('Access-Control-Expose-Headers', 'x-goodvibes-decision-policy');
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

// ---------------------------------------------------------------------------
// Static bundle serving (primary path)
// ---------------------------------------------------------------------------

/** Extension → content type for the common web-bundle asset kinds. */
const CONTENT_TYPES: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  json: 'application/json; charset=utf-8',
  map: 'application/json; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  ico: 'image/x-icon',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  wasm: 'application/wasm',
  txt: 'text/plain; charset=utf-8',
  webmanifest: 'application/manifest+json',
};

function extensionOf(pathname: string): string {
  const base = pathname.slice(pathname.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  return dot > 0 ? base.slice(dot + 1).toLowerCase() : '';
}

function contentTypeFor(pathname: string): string {
  return CONTENT_TYPES[extensionOf(pathname)] ?? 'application/octet-stream';
}

/** True when a path belongs to the daemon API/route surface and must never be
 *  served as a static file (API routes keep precedence). Boundary-aware so a SPA
 *  route like `/tasks` is not mistaken for the daemon's `/task` route. */
function isReservedApiPath(pathname: string, posture: WebuiServingPosture): boolean {
  const reserved = [...posture.reservedApiPaths, posture.openaiPathPrefix];
  return reserved.some((base) => pathname === base || pathname.startsWith(`${base}/`));
}

/** True when the request looks like an SPA navigation (HTML document) rather than
 *  a fetch for a concrete asset, used to decide whether the index.html fallback
 *  applies. A missing concrete asset must 404, not return the HTML shell. */
function isNavigationRequest(req: Request, pathname: string): boolean {
  if (extensionOf(pathname) === '') return true;
  return (req.headers.get('accept') ?? '').includes('text/html');
}

function cacheControlFor(pathname: string, isShell: boolean): string {
  if (isShell || extensionOf(pathname) === 'html') return 'no-cache';
  if (pathname.includes('/assets/')) return 'public, max-age=31536000, immutable';
  return 'public, max-age=3600';
}

/**
 * The served shell's Content-Security-Policy, built from what the bundle
 * needs: its own scripts, styles, fonts and workers; WebAssembly compiled from
 * its own bytes (the wake-word and noise models), and blob: modules (the mic's
 * audio worklet, the model runtime's workers); its own, data: and blob:
 * images only, so an image URL in model or tool text is never fetched; and
 * connections only to this daemon and the configured relay. No plugin
 * content, no framing by another page, no form posted elsewhere. A script an
 * attacker manages to put into the page cannot send the stored credential
 * anywhere else.
 */
function webuiShellPolicy(posture: WebuiServingPosture): string {
  return [
    "default-src 'self'",
    "script-src 'self' 'wasm-unsafe-eval' blob:",
    "worker-src 'self' blob:",
    "style-src 'self'",
    "img-src 'self' data: blob:",
    "media-src 'self' blob:",
    "font-src 'self' data:",
    `connect-src 'self'${posture.relayOrigins.map((origin) => ` ${origin}`).join('')}`,
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join('; ');
}

async function fileResponse(
  req: Request,
  file: ReturnType<typeof Bun.file>,
  pathname: string,
  isShell: boolean,
  posture: WebuiServingPosture,
): Promise<Response> {
  const headers: Record<string, string> = {
    'Content-Type': contentTypeFor(pathname),
    'Cache-Control': cacheControlFor(pathname, isShell),
    // Every served page carries the shell's policy (webuiShellPolicy).
    ...(isShell || extensionOf(pathname) === 'html' ? { 'Content-Security-Policy': webuiShellPolicy(posture) } : {}),
  };
  if (req.method === 'HEAD') {
    const size = await file.size;
    return new Response(null, { status: 200, headers: { ...headers, 'Content-Length': String(size) } });
  }
  return new Response(file, { status: 200, headers });
}

/**
 * Serve a file from the configured bundle directory, with SPA fallback to
 * index.html for navigation routes. Returns null when serving is disabled, the
 * request is not a GET/HEAD, or the path is a reserved API route, in every
 * "null" case the caller continues with normal daemon routing, so behavior is
 * unchanged when the capability is off. Path traversal outside the bundle
 * directory is refused with 403.
 */
export async function serveWebuiBundle(req: Request, posture: WebuiServingPosture): Promise<Response | null> {
  if (!posture.serveBundle || !posture.bundleDir) return null;
  if (req.method !== 'GET' && req.method !== 'HEAD') return null;

  const url = new URL(req.url);
  let pathname: string;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return new Response('Bad Request', { status: 400 });
  }
  if (pathname.includes('\0')) return new Response('Bad Request', { status: 400 });
  if (isReservedApiPath(pathname, posture)) return null;

  const root = await realpath(posture.bundleDir).catch(() => null);
  if (!root) return isNavigationRequest(req, pathname) ? bundleMissingResponse(posture) : new Response('Not Found', { status: 404 });
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const resolved = resolve(root, relative);
  // Reject anything that escapes the bundle root (path traversal).
  if (resolved !== root && !resolved.startsWith(root + sep)) {
    return new Response('Forbidden', { status: 403 });
  }

  const serveFile = async (path: string, isShell: boolean): Promise<Response | null> => {
    const canonical = await realpath(path).catch(() => null);
    if (!canonical) return null;
    if (canonical !== root && !canonical.startsWith(root + sep)) return new Response('Forbidden', { status: 403 });
    const file = Bun.file(canonical);
    if (!await file.exists()) return null;
    return fileResponse(req, file, path, isShell, posture);
  };
  const response = await serveFile(resolved, resolved === resolve(root, 'index.html'));
  if (response) return response;
  if (isNavigationRequest(req, pathname)) {
    const shell = await serveFile(resolve(root, 'index.html'), true);
    if (shell) return shell;
    // A directory without the app shell is a bundle that is not there; say so instead of a bare 404.
    if (!await Bun.file(resolve(root, 'index.html')).exists()) return bundleMissingResponse(posture);
  }
  return new Response('Not Found', { status: 404 });
}

/**
 * The answer to a page load while serving is on but the bundle directory holds
 * no app shell: which setting supplied the directory and the next step. The
 * response is unauthenticated and may reach the network, so it names the key,
 * never the path; the path goes to the daemon log.
 */
function bundleMissingResponse(posture: WebuiServingPosture): Response {
  logger.warn('DaemonServer: the web UI is set to be served but its bundle directory holds no index.html', {
    bundleDir: posture.bundleDir,
    source: posture.bundleDirSource,
  });
  return new Response(
    `This daemon is set to serve the web UI (controlPlane.webui.serve), but the bundle directory from ${posture.bundleDirSource || 'its settings'} holds no index.html.`
    + ' On the daemon\'s machine run goodvibes-daemon webui status, or goodvibes-daemon webui enable --bundle-dir <built bundle>.\n',
    { status: 503, headers: { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' } },
  );
}
