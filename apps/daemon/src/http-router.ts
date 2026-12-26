import { randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { PLUGIN_PANEL_HTML_SANDBOX_CSP } from '@goodvibes/client-runtime/sandbox-html';
import { isThisComputer, MIN_COMPATIBLE_PROTOCOL_VERSION, PROTOCOL_VERSION, RPC_PARTS_PATH } from '@goodvibes/contracts';
import { redactLocalText } from '@goodvibes/redaction';
import { resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import { BACKUP_BYTES_HEADER } from '@goodvibes/secrets';
import type { createUniversalHttpMcpHandler } from '@goodvibes/tools-core';
import {
  createSessionScopeLookup,
  isLoopbackHostName,
  parseHostHeaderHostname,
  securityHeaders,
  type WsData,
} from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import { MAX_HANDOFF_V2_BYTES } from './handoff-v2.ts';
import { createAuthRouteHandlers } from './http/auth-routes.ts';
import { createBackupRouteHandlers } from './http/backup-routes.ts';
import {
  canUseLocalSessionBootstrap,
  injectLocalBootstrapMeta,
  isLoopbackPeerSameUid,
  isOwnPageFetch,
  LOCAL_BOOTSTRAP_HEADER,
  LOCAL_BOOTSTRAP_META_NAME,
  type HttpRequestContext,
} from './http/loopback-uid.ts';
import { heldForSlowClient } from './http/held-answer.ts';
import { createPreviewRouteHandlers, PREVIEW_HTTP_PATH } from './http/preview-proxy.ts';
import { createRpcSseWsHandlers } from './http/rpc-sse-ws.ts';
import {
  createHttpRequestHelpers,
  MAX_RPC_BODY_BYTES,
  type HttpRouterState,
} from './http/shared.ts';
import { createWebhookRouteHandlers } from './http/webhooks.ts';
import { endExpiredMcpSignIns, refusalText } from './mcp-sign-ins.ts';

/** How long a connection may be silent while nobody works on an answer for it. */
const IDLE_SECONDS = 10;

export {
  isLoopbackPeerSameUid,
  LOCAL_BOOTSTRAP_HEADER,
  LOCAL_BOOTSTRAP_META_NAME,
  MAX_RPC_BODY_BYTES,
  type HttpRequestContext,
};

export interface DaemonHttpRouter {
  readonly universalHttpMcp: ReturnType<typeof createUniversalHttpMcpHandler>;
  readonly handleHttpRequest: (
    req: Request,
    httpCtx: HttpRequestContext,
  ) => Response | Promise<Response | undefined> | undefined;
  readonly createBunServer: () => ReturnType<typeof Bun.serve<WsData>>;
}

function escapeHtml(raw: string): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function constantTimeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function renderMcpOAuthCallbackHtml(input: {
  readonly status: number;
  readonly heading: string;
  readonly body: string;
}): Response {
  const safeHeading = escapeHtml(input.heading);
  const safeBody = escapeHtml(input.body);
  const html = [
    '<!DOCTYPE html>',
    '<html lang="en">',
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${safeHeading} - GoodVibes</title>`,
    '</head>',
    '<body style="font-family:system-ui,-apple-system,sans-serif;max-width:560px;margin:48px auto;padding:0 20px;line-height:1.5;color:#111;background:#fafafa;">',
    `<h1>${safeHeading}</h1>`,
    `<p>${safeBody}</p>`,
    '</body>',
    '</html>',
  ].join('');
  return new Response(html, {
    status: input.status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      ...securityHeaders(),
    },
  });
}

function classifyStaticPathError(err: unknown): 400 | 403 | 'enoent' | null {
  const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
  const msg = err instanceof Error ? err.message : String(err);
  if (code === 'ENAMETOOLONG') return 400;
  if (code === 'ELOOP' || code === 'EACCES' || code === 'EPERM' || msg.includes('Too many symlink hops')) {
    return 403;
  }
  if (code === 'ENOENT' || code === 'ENOTDIR') return 'enoent';
  return null;
}

/** The files of the web app whose names change with every build. */
const HASHED_ASSET_RE = /^assets\/.+-[A-Za-z0-9_-]{3,}\.(?:js|mjs|css|woff2|png|svg|webp|jpg|jpeg|wasm|map)$/i;

/** A file of the web app as it was before the last update, which keeps it. A page opened before that still loads its parts. */
function assetBeforeUpdate(webDistDir: string, rel: string): string | null {
  try {
    const root = realpathSync(`${resolve(webDistDir)}.previous`);
    const file = realpathSync(resolve(root, rel));
    return file.startsWith(`${root}${sep}`) && statSync(file).isFile() ? file : null;
  } catch {
    return null;
  }
}

export function createDaemonHttpRouter(daemon: DaemonContext): DaemonHttpRouter {
  const {
    version: DAEMON_VERSION,
    host,
    requestedPort,
    options,
    sink,
    registry,
    fleet,
    live,
  } = daemon;

  const state: HttpRouterState = {
    // Per-daemon-boot cryptographically random nonce injected ONLY into loopback-served WebUI HTML
    // (never persisted, never served on non-loopback/proxied/relayed requests) and required on `POST /api/local-session`.
    localSessionBootstrapToken: randomBytes(24).toString('base64url'),
    // Track single-use WS tickets minted via relayed `POST /api/ws-ticket` after WebAuthn step-up
    // succeeded, bound to the active relay rendezvous ID at mint time so browsers connecting to
    // `GET /api/preview/tunnel` with `gv-ticket.<ticket>` can satisfy step-up without custom WS headers.
    stepUpVerifiedWsTickets: new Map<string, string | undefined>(),
    sessionScopeLookup: createSessionScopeLookup(sink, fleet),
  };

  const authRoutes = createAuthRouteHandlers(daemon, state);
  const backupRoutes = createBackupRouteHandlers(daemon);
  const rpcSseWs = createRpcSseWsHandlers(daemon, state);
  const previewRoutes = createPreviewRouteHandlers(daemon, state);
  const webhookRoutes = createWebhookRouteHandlers(daemon);

  const serveWebDistStatic = (
    req: Request,
    httpCtx: HttpRequestContext,
    url: URL,
    isRelayedContext: boolean,
  ): Response | null => {
    if (!options.webDistDir || !existsSync(options.webDistDir)) {
      return null;
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      return new Response('Method Not Allowed', {
        status: 405,
        headers: {
          allow: 'GET, HEAD',
          ...securityHeaders(),
        },
      });
    }
    const rawPathMatch = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/?#]+([^?#]*)/.exec(req.url);
    const rawPathname = rawPathMatch ? rawPathMatch[1]! : url.pathname;
    let decodedRawPath: string;
    let decodedPath: string;
    try {
      decodedRawPath = decodeURIComponent(rawPathname);
      decodedPath = decodeURIComponent(url.pathname);
    } catch {
      return new Response('Bad Request', { status: 400 });
    }
    if (
      decodedRawPath.includes('\0')
      || decodedPath.includes('\0')
      || rawPathname.includes('\0')
      || url.pathname.includes('\0')
    ) {
      return new Response('Bad Request', { status: 400 });
    }
    let distRoot: string;
    try {
      distRoot = realpathSync(resolve(options.webDistDir));
    } catch (err) {
      const classified = classifyStaticPathError(err);
      if (classified === 400) return new Response('Bad Request', { status: 400 });
      if (classified === 403) return new Response('Forbidden', { status: 403 });
      return new Response('Not Found', { status: 404 });
    }
    const rawRel = decodedRawPath === '/' || decodedRawPath === '' ? 'index.html' : decodedRawPath.replace(/^\/+/, '');
    const rawCandidate = resolve(distRoot, rawRel);
    if (rawCandidate !== distRoot && !rawCandidate.startsWith(`${distRoot}${sep}`)) {
      return new Response('Forbidden', { status: 403 });
    }
    const rel = decodedPath === '/' ? 'index.html' : decodedPath.replace(/^\/+/, '');
    const candidate = resolve(distRoot, rel);
    if (candidate !== distRoot && !candidate.startsWith(`${distRoot}${sep}`)) {
      return new Response('Forbidden', { status: 403 });
    }
    let resolvedCandidate: string | null = null;
    try {
      resolvedCandidate = resolvePathThroughSymlinks(candidate);
    } catch (err) {
      const classified = classifyStaticPathError(err);
      if (classified === 400) return new Response('Bad Request', { status: 400 });
      if (classified === 403) return new Response('Forbidden', { status: 403 });
      if (classified !== 'enoent') return new Response('Bad Request', { status: 400 });
    }
    if (resolvedCandidate !== null && resolvedCandidate !== distRoot && !resolvedCandidate.startsWith(`${distRoot}${sep}`)) {
      return new Response('Forbidden', { status: 403 });
    }
    const tryServeLocalBootstrapHtml = (filePath: string): Response | null => {
      if (req.method !== 'GET') return null;
      // Never inject owner loopback auto-login metadata on explicit guest share-link navigations.
      if (url.searchParams.has('share') || url.pathname === '/share' || url.pathname.startsWith('/share/')) {
        return null;
      }
      const hostHeader = req.headers.get('host');
      const hostIsLoopback = hostHeader !== null && isLoopbackHostName(parseHostHeaderHostname(hostHeader));
      const secFetchDest = req.headers.get('sec-fetch-dest');
      const secFetchMode = req.headers.get('sec-fetch-mode');
      // A page load that the page's own service worker hands on says `navigate` with an empty destination.
      // Only the browser can send `navigate`, no script.
      const isDocNav = secFetchMode === 'navigate'
        ? secFetchDest === null || secFetchDest === 'document' || secFetchDest === 'empty'
        : secFetchMode === null && (secFetchDest === null || secFetchDest === 'document');
      // An open page asks again after a restart, to sign in without being loaded anew.
      if (!hostIsLoopback || !(isDocNav || isOwnPageFetch(req.headers)) || !canUseLocalSessionBootstrap(host, sink, req, httpCtx, isRelayedContext)) {
        return null;
      }
      const html = injectLocalBootstrapMeta(readFileSync(filePath, 'utf8'), state.localSessionBootstrapToken);
      return new Response(html, {
        headers: {
          'content-type': 'text/html; charset=utf-8',
          'content-length': String(Buffer.byteLength(html, 'utf8')),
          ...securityHeaders(),
          'cache-control': 'no-store',
        },
      });
    };
    if (existsSync(candidate)) {
      let realCandidate: string | null = null;
      let isCandidateFile = false;
      try {
        realCandidate = realpathSync(candidate);
        if (realCandidate !== distRoot && !realCandidate.startsWith(`${distRoot}${sep}`)) {
          return new Response('Forbidden', { status: 403 });
        }
        isCandidateFile = realCandidate.startsWith(`${distRoot}${sep}`) && statSync(realCandidate).isFile();
      } catch (err) {
        const classified = classifyStaticPathError(err);
        if (classified === 400) return new Response('Bad Request', { status: 400 });
        if (classified === 403) return new Response('Forbidden', { status: 403 });
        if (classified !== 'enoent') return new Response('Bad Request', { status: 400 });
      }
      if (realCandidate && isCandidateFile) {
        const isServiceWorker = rel === 'sw.js';
        const isManifest = rel === 'manifest.webmanifest';
        const isImmutableAsset = HASHED_ASSET_RE.test(rel);
        // The page that the web app shows a panel or an app page in: its scripts run, and it is kept apart from the web app.
        const isFramePage = rel === 'frame.htm';
        const noCacheShell = isServiceWorker || rel === 'index.html' || isManifest || isFramePage;
        if (rel === 'index.html') {
          const bootstrapped = tryServeLocalBootstrapHtml(realCandidate);
          if (bootstrapped) return bootstrapped;
        }
        const file = Bun.file(realCandidate);
        const contentType = isManifest
          ? 'application/manifest+json; charset=utf-8'
          : isServiceWorker
            ? 'application/javascript; charset=utf-8'
            : file.type || undefined;
        return new Response(req.method === 'HEAD' ? null : file, {
          headers: {
            ...(contentType ? { 'content-type': contentType } : {}),
            'content-length': String(file.size),
            ...securityHeaders(),
            ...(isFramePage ? { 'content-security-policy': PLUGIN_PANEL_HTML_SANDBOX_CSP } : {}),
            ...(isServiceWorker ? { 'service-worker-allowed': '/' } : {}),
            ...(noCacheShell
              ? { 'cache-control': 'no-cache' }
              : isImmutableAsset
                ? { 'cache-control': 'public, max-age=31536000, immutable' }
                : {}),
          },
        });
      }
    }
    if (HASHED_ASSET_RE.test(rel)) {
      const kept = assetBeforeUpdate(options.webDistDir, rel);
      if (!kept) return new Response('Not Found', { status: 404, headers: { ...securityHeaders() } });
      const file = Bun.file(kept);
      return new Response(req.method === 'HEAD' ? null : file, {
        headers: {
          ...(file.type ? { 'content-type': file.type } : {}),
          'content-length': String(file.size),
          ...securityHeaders(),
          'cache-control': 'public, max-age=31536000, immutable',
        },
      });
    }
    const fallback = join(distRoot, 'index.html');
    if (existsSync(fallback)) {
      let realFallback: string | null = null;
      let isFallbackFile = false;
      try {
        realFallback = realpathSync(fallback);
        if (!realFallback.startsWith(`${distRoot}${sep}`) || !statSync(realFallback).isFile()) {
          return new Response('Forbidden', { status: 403 });
        }
        isFallbackFile = true;
      } catch (err) {
        const classified = classifyStaticPathError(err);
        if (classified === 400) return new Response('Bad Request', { status: 400 });
        if (classified === 403) return new Response('Forbidden', { status: 403 });
        if (classified !== 'enoent') return new Response('Not Found', { status: 404 });
      }
      if (realFallback && isFallbackFile) {
        const bootstrapped = tryServeLocalBootstrapHtml(realFallback);
        if (bootstrapped) return bootstrapped;
        const fallbackFile = Bun.file(realFallback);
        return new Response(req.method === 'HEAD' ? null : fallbackFile, {
          headers: {
            ...(fallbackFile.type ? { 'content-type': fallbackFile.type } : {}),
            'content-length': String(fallbackFile.size),
            ...securityHeaders(),
            'cache-control': 'no-cache',
          },
        });
      }
    }
    return null;
  };

  const handleHttpRequest: DaemonHttpRouter['handleHttpRequest'] = (req, httpCtx) => {
    if (live.daemonStopped || sink.isClosed()) {
      return new Response('Service Unavailable', { status: 503 });
    }
    const helpers = createHttpRequestHelpers(daemon, req, httpCtx);
    const { url, allowedCorsOrigin, isRelayedContext, withCors } = helpers;
    const isMcpGatewayPath = url.pathname === '/mcp/up' || url.pathname.startsWith('/mcp/up/');
    if (isMcpGatewayPath) {
      return daemon.execution
        ? daemon.execution.mcpGateway.handleGatewayRequest(req, httpCtx, helpers)
        : Response.json({ ok: false, code: 'UNAVAILABLE', message: 'MCP upstream gateway unavailable' }, { status: 503 });
    }
    const isExternalProtocolPath =
      url.pathname === '/v1/chat/completions'
      || url.pathname === '/v1/runs'
      || url.pathname.startsWith('/v1/runs/')
      || url.pathname === '/a2a'
      || url.pathname === '/.well-known/agent.json';
    const isMcpPathname =
      url.pathname === '/mcp'
      || url.pathname === '/mcp/sse'
      || url.pathname === '/mcp/messages'
      || url.pathname === '/api/mcp'
      || url.pathname === '/api/mcp/sse'
      || url.pathname === '/api/mcp/messages';

    if (req.method === 'OPTIONS' && (url.pathname === '/health' || url.pathname.startsWith('/api/') || isMcpPathname || isExternalProtocolPath)) {
      if (!allowedCorsOrigin) {
        return new Response('Forbidden Origin', { status: 403 });
      }
      return new Response(null, {
        status: 204,
        headers: {
          'Access-Control-Allow-Origin': allowedCorsOrigin,
          'Access-Control-Allow-Credentials': 'true',
          'Access-Control-Allow-Methods': isMcpPathname ? 'GET, POST, DELETE, OPTIONS' : 'GET, POST, PUT, PATCH, DELETE, OPTIONS',
          'Access-Control-Allow-Headers': isMcpPathname
            ? 'Authorization, Content-Type, Accept, Last-Event-ID, Mcp-Session-Id, MCP-Protocol-Version, X-GoodVibes-Project-Id, X-GoodVibes-Workspace, X-GoodVibes-Session-Id, X-GoodVibes-Additional-Workspaces, X-GoodVibes-StepUp-Assertion, X-GoodVibes-Relay-Code'
            : 'Authorization, Content-Type, X-Idempotency-Key, Last-Event-ID, X-GoodVibes-StepUp-Assertion, X-GoodVibes-Relay-Code',
          ...(isMcpPathname ? { 'Access-Control-Expose-Headers': 'Mcp-Session-Id' } : {}),
          'Access-Control-Max-Age': '600',
          Vary: 'Origin',
        },
      });
    }
    if (url.pathname === '/.well-known/agent.json') {
      return daemon.externalProtocols
        ? daemon.externalProtocols.handleAgentCard(req, httpCtx, helpers)
        : withCors(Response.json({ ok: false, code: 'UNAVAILABLE', message: 'A2A service unavailable' }, { status: 503 }));
    }
    if (url.pathname === '/a2a') {
      return daemon.externalProtocols
        ? daemon.externalProtocols.handleA2aRpc(req, httpCtx, helpers)
        : withCors(Response.json({ ok: false, code: 'UNAVAILABLE', message: 'A2A service unavailable' }, { status: 503 }));
    }
    if (url.pathname === '/v1/chat/completions') {
      return daemon.externalProtocols
        ? daemon.externalProtocols.handleChatCompletions(req, httpCtx, helpers)
        : withCors(Response.json({ ok: false, code: 'UNAVAILABLE', message: 'OpenAI-compatible endpoint unavailable' }, { status: 503 }));
    }
    if (url.pathname === '/v1/runs' || url.pathname.startsWith('/v1/runs/')) {
      return daemon.externalProtocols
        ? daemon.externalProtocols.handleRuns(req, httpCtx, helpers)
        : withCors(Response.json({ ok: false, code: 'UNAVAILABLE', message: 'Runs endpoint unavailable' }, { status: 503 }));
    }
    if (url.pathname.startsWith('/api/mcp/apps/')) {
      return daemon.execution
        ? daemon.execution.mcpGateway.handleMcpAppsHtmlRoute(req, httpCtx, helpers)
        : withCors(Response.json({ ok: false, code: 'UNAVAILABLE', message: 'MCP Apps route unavailable' }, { status: 503 }));
    }
    if (url.pathname === '/api/mcp/oauth/callback') {
      if (req.method !== 'GET') {
        return withCors(
          new Response('Method Not Allowed', {
            status: 405,
            headers: {
              ...securityHeaders(),
              allow: 'GET, OPTIONS',
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
            },
          }),
        );
      }
      const badRelay = daemon.auth.rejectInvalidPresentedRelayCode(req.headers);
      if (badRelay) return withCors(badRelay);
      return (async (): Promise<Response> => {
        const findPendingByState = (rawState: string): { readonly key: string; readonly flow: NonNullable<ReturnType<typeof daemon.pendingMcpOAuthFlows.get>> } | null => {
          if (!rawState || rawState.length > 512) return null;
          let matchedKey: string | null = null;
          for (const key of daemon.pendingMcpOAuthFlows.keys()) {
            if (constantTimeEqualUtf8(key, rawState)) {
              matchedKey = key;
            }
          }
          if (matchedKey === null) return null;
          const flow = daemon.pendingMcpOAuthFlows.get(matchedKey);
          return flow ? { key: matchedKey, flow } : null;
        };

        endExpiredMcpSignIns(daemon.pendingMcpOAuthFlows);
        const rawError = url.searchParams.get('error')?.trim();
        const rawState = url.searchParams.get('state')?.trim() ?? '';
        if (rawError) {
          const matchedForCleanup = findPendingByState(rawState);
          const rawDesc = url.searchParams.get('error_description')?.trim();
          if (matchedForCleanup) {
            daemon.pendingMcpOAuthFlows.delete(matchedForCleanup.key);
            matchedForCleanup.flow.onEnd?.(refusalText(rawError, rawDesc));
          }
          const detail = redactLocalText(
            rawDesc ? `${rawError}: ${rawDesc}` : rawError,
            daemon.secretValuesProvider(),
          );
          return renderMcpOAuthCallbackHtml({
            status: 400,
            heading: 'MCP authorization failed',
            body: `The authorization server returned an error (${detail}). Close this tab and retry sign-in in GoodVibes.`,
          });
        }

        const rawCode = url.searchParams.get('code')?.trim() ?? '';
        const rawIss = url.searchParams.get('iss')?.trim() || undefined;
        if (!rawCode || !rawState) {
          return renderMcpOAuthCallbackHtml({
            status: 400,
            heading: 'Incomplete MCP OAuth callback',
            body: 'Missing required authorization code or state parameter. Close this tab and restart sign-in from GoodVibes.',
          });
        }

        const matched = findPendingByState(rawState);
        if (!matched) {
          return renderMcpOAuthCallbackHtml({
            status: 400,
            heading: 'Invalid or expired MCP OAuth state',
            body: 'This MCP sign-in request is unknown, already used, or expired. Close this tab and start a new sign-in from GoodVibes.',
          });
        }

        let allowHttpLoopback = false;
        try {
          const tokenUrl = new URL(matched.flow.asMetadata.token_endpoint);
          if (tokenUrl.protocol === 'http:' && isThisComputer(tokenUrl.hostname)) {
            allowHttpLoopback = true;
          }
        } catch {
          // Leave allowHttpLoopback false
        }

        const rpcRes = await registry.invoke('mcp.oauthComplete', {
          state: matched.key,
          code: rawCode,
          ...(rawIss ? { iss: rawIss } : {}),
          ...(allowHttpLoopback ? { allowHttp: true } : {}),
        });
        if (!rpcRes.ok) {
          const safeErr = redactLocalText(rpcRes.message, daemon.secretValuesProvider());
          const status = rpcRes.status >= 400 && rpcRes.status < 600 ? rpcRes.status : 502;
          return renderMcpOAuthCallbackHtml({
            status,
            heading: 'MCP authorization could not be completed',
            body: `Token exchange failed: ${safeErr}. Close this tab and retry sign-in from GoodVibes.`,
          });
        }

        const resultRec = rpcRes.result && typeof rpcRes.result === 'object'
          ? (rpcRes.result as Record<string, unknown>)
          : undefined;
        const serverId = typeof resultRec?.['serverId'] === 'string' && resultRec['serverId'].trim()
          ? resultRec['serverId'].trim()
          : matched.flow.serverId;
        return renderMcpOAuthCallbackHtml({
          status: 200,
          heading: 'MCP server authorized',
          body: `Successfully authorized MCP server "${serverId}". You can close this window and return to GoodVibes.`,
        });
      })();
    }
    if (url.pathname === '/health') {
      return withCors(Response.json({
        ok: true,
        version: DAEMON_VERSION,
        cursor: sink.getCurrentSeq(),
        protocolVersion: PROTOCOL_VERSION,
        minClientProtocolVersion: MIN_COMPATIBLE_PROTOCOL_VERSION,
      }));
    }
    if (url.pathname === '/api/ws-ticket' && req.method === 'POST') {
      return authRoutes.handleWsTicket(req, httpCtx, helpers);
    }
    if (url.pathname === '/api/logout' && req.method === 'POST') {
      return authRoutes.handleLogout(req, helpers);
    }
    if (url.pathname === '/api/local-session' && req.method === 'POST') {
      return authRoutes.handleLocalSession(req, httpCtx, helpers);
    }
    if (url.pathname === '/api/browser-session' && req.method === 'POST') {
      return authRoutes.handleBrowserSession(req, httpCtx, helpers);
    }
    if (url.pathname === '/api/pair/redeem' && req.method === 'POST') {
      return authRoutes.handlePairRedeem(req, helpers);
    }
    if (url.pathname === '/api/share/redeem') {
      return daemon.shareAndRooms
        ? daemon.shareAndRooms.handleShareRedeem(req, helpers)
        : withCors(Response.json({ ok: false, code: 'UNAVAILABLE', message: 'Share link service unavailable' }, { status: 503 }));
    }
    if (url.pathname === '/api/auth/oidc/status') {
      return daemon.oidcAuth
        ? daemon.oidcAuth.handleOidcStatus(req, helpers)
        : withCors(Response.json({ ok: true, enabled: false, configured: false, startPath: '/api/auth/oidc/start' }, { status: 200 }));
    }
    if (url.pathname === '/api/auth/oidc/start') {
      return daemon.oidcAuth
        ? daemon.oidcAuth.handleOidcStart(req, helpers)
        : withCors(Response.json({ ok: false, code: 'UNAVAILABLE', message: 'OIDC SSO service unavailable' }, { status: 503 }));
    }
    if (url.pathname === '/api/auth/oidc/callback') {
      return daemon.oidcAuth
        ? daemon.oidcAuth.handleOidcCallback(req, helpers)
        : withCors(Response.json({ ok: false, code: 'UNAVAILABLE', message: 'OIDC SSO service unavailable' }, { status: 503 }));
    }
    if (url.pathname === '/api/auth/oidc/logout') {
      return daemon.oidcAuth
        ? daemon.oidcAuth.handleOidcLogout(req, helpers)
        : withCors(Response.json({ ok: false, code: 'UNAVAILABLE', message: 'OIDC SSO service unavailable' }, { status: 503 }));
    }
    if (url.pathname === '/api/handoff/upload') {
      return daemon.handoffV2
        ? daemon.handoffV2.handleHandoffUpload(req, httpCtx, helpers)
        : withCors(Response.json({ ok: false, code: 'UNAVAILABLE', message: 'Handoff v2 service unavailable' }, { status: 503 }));
    }
    if (url.pathname === '/ws') {
      return rpcSseWs.handleWsUpgrade(req, httpCtx, helpers);
    }
    if (url.pathname === '/api/events' && req.method === 'GET') {
      return rpcSseWs.handleSseEvents(req, helpers);
    }
    if (isMcpPathname) {
      return rpcSseWs.handleMcpRequest(req, httpCtx, helpers);
    }
    if (url.pathname === '/api/rpc' && req.method === 'POST') {
      return rpcSseWs.handleRpcPost(req, httpCtx, helpers);
    }
    if (url.pathname === RPC_PARTS_PATH) {
      return rpcSseWs.handleRpcParts(req, helpers);
    }
    if (url.pathname === '/api/backup/export') {
      if (req.method !== 'POST') {
        return withCors(
          new Response('Method Not Allowed', {
            status: 405,
            headers: {
              ...securityHeaders(),
              allow: 'POST, OPTIONS',
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
            },
          }),
        );
      }
      return backupRoutes.handleBackupExport(req, httpCtx, helpers);
    }
    if (url.pathname === '/api/backup/import' || url.pathname.startsWith('/api/backup/import/')) {
      return backupRoutes.handleBackupImportRefusal(helpers);
    }
    if (url.pathname === '/api/preview/tunnel' && req.method === 'GET') {
      return previewRoutes.handlePreviewTunnelUpgrade(req, httpCtx, helpers);
    }
    if (url.pathname === PREVIEW_HTTP_PATH && req.method === 'GET') {
      return previewRoutes.handlePreviewHttpProxy(req, httpCtx, helpers);
    }
    if (url.pathname.startsWith('/api/plugins/panel-html/')) {
      if (req.method !== 'GET') {
        return withCors(
          new Response('Method Not Allowed', {
            status: 405,
            headers: {
              allow: 'GET, OPTIONS',
              'x-content-type-options': 'nosniff',
              'cache-control': 'no-store',
            },
          }),
        );
      }
      return previewRoutes.handlePluginPanelHtml(req, httpCtx, helpers);
    }
    if (url.pathname === '/api/webhooks/github' && req.method === 'POST') {
      return webhookRoutes.handleGithubWebhook(req, helpers);
    }
    const matchedModuleRoute = registry.matchHttpRoute(req.method, url.pathname);
    if (matchedModuleRoute) {
      return webhookRoutes.handleModuleHttpRoute(req, httpCtx, helpers, matchedModuleRoute);
    }
    const pluginWebhookResp = webhookRoutes.handlePluginChannelWebhook(req, helpers);
    if (pluginWebhookResp) {
      return pluginWebhookResp;
    }
    // Never swallow unknown `/api/*`, `/mcp*`, `/v1/*`, or `/a2a*` routes with SPA HTML fallback
    if (
      url.pathname.startsWith('/api/')
      || url.pathname === '/api'
      || url.pathname.startsWith('/mcp')
      || url.pathname.startsWith('/v1/')
      || url.pathname === '/v1'
      || url.pathname.startsWith('/a2a')
    ) {
      return withCors(Response.json({ ok: false, code: 'NOT_FOUND', message: `Unknown API route: ${url.pathname}` }, { status: 404 }));
    }
    const staticResp = serveWebDistStatic(req, httpCtx, url, isRelayedContext);
    if (staticResp) {
      return staticResp;
    }
    return new Response('Not Found', { status: 404 });
  };

  const createBunServer = (): ReturnType<typeof Bun.serve<WsData>> =>
    Bun.serve<WsData>({
      hostname: host,
      port: requestedPort,
      // Allow up to MAX_HANDOFF_V2_BYTES (64 MiB) for `/api/handoff/upload`; all other routes
      // enforce strict bounded stream reads at MAX_RPC_BODY_BYTES (2 MiB) or 16 KiB.
      maxRequestBodySize: MAX_HANDOFF_V2_BYTES,
      idleTimeout: IDLE_SECONDS,
      async fetch(req, srv) {
        const reqIp = srv.requestIP(req);
        // Bun counts a connection as idle while a request without a body is worked on, and while a stream is silent.
        // With a body it does so only until that has arrived.
        const hasBody = req.headers.has('transfer-encoding') || Number(req.headers.get('content-length') ?? 0) > 0;
        if (!hasBody) srv.timeout(req, 0);
        const response = await handleHttpRequest(req, {
          boundPort: srv.port ?? requestedPort,
          remoteAddress: reqIp?.address ?? '',
          remotePort: reqIp?.port,
          upgradeWs: (r, opts) => srv.upgrade(r, {
            data: opts.data,
            ...(opts.headers ? { headers: opts.headers } : {}),
          }),
        });
        if (!response) return response;
        // The limit stays with the connection, which may be kept for further requests. A backup goes as fast as the other
        // side can write it to its disk, a page of a dev server as fast as that one makes it.
        const isOfAnySize = response.headers.has(BACKUP_BYTES_HEADER) || req.url.includes(PREVIEW_HTTP_PATH);
        const mayBeSilent = isOfAnySize || response.headers.get('content-type')?.startsWith('text/event-stream');
        srv.timeout(req, mayBeSilent ? 0 : IDLE_SECONDS);
        return isOfAnySize ? heldForSlowClient(response, reqIp) : response;
      },
      websocket: rpcSseWs.createBunWebsocketHandler(),
    });

  return {
    universalHttpMcp: rpcSseWs.universalHttpMcp,
    handleHttpRequest,
    createBunServer,
  };
}
