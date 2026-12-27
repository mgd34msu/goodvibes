import { PLUGIN_PANEL_HTML_SANDBOX_CSP, SandboxedHtmlTooLargeError } from '@goodvibes/client-runtime/sandbox-html';
import { PIPES_NAME_PREFIX } from '@goodvibes/contracts/pipes';
import { pageMadeSafe } from '@goodvibes/documents/safe-pages';
import { RELAY_CODE_HEADER, STEP_UP_ASSERTION_HEADER } from '../opt-in-ports.ts';
import { requestHeld } from '@goodvibes/sandbox';
import {
  authorizePrincipalRpc,
  isRelayedHttpRequest,
  relayStepUpVerifiedStorage,
  whyNot,
} from '../auth-principals.ts';
import type { DaemonContext } from '../daemon-context.ts';
import type { PanelPage } from '../plugin-loader.ts';
import { styleSheetVersion } from '../rpc-plugin-admin.ts';
import {
  hasPreviewTunnelScope,
  previewTunnelRequiresStepUp,
  validatePreviewTunnelRequest,
} from '../preview-tunnel.ts';
import type { HttpRequestContext } from './loopback-uid.ts';
import {
  markWsDataRemoteNonLoopback,
  resolveEffectiveStepUpScope,
  shouldRequireStepUpForTransport,
  type HttpRequestHelpers,
  type HttpRouterState,
} from './shared.ts';

export { PLUGIN_PANEL_HTML_SANDBOX_CSP };

export const PREVIEW_HTTP_PATH = '/api/preview/http';

export interface PreviewRouteHandlers {
  readonly handlePreviewTunnelUpgrade: (
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ) => Promise<Response | undefined>;
  readonly handlePreviewHttpProxy: (
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ) => Promise<Response>;
  readonly handlePreviewPipes: (req: Request, httpCtx: HttpRequestContext, helpers: HttpRequestHelpers) => Promise<Response | undefined>;
  readonly handlePluginPanelHtml: (
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ) => Promise<Response>;
}

export function createPreviewRouteHandlers(daemon: DaemonContext, state: HttpRouterState): PreviewRouteHandlers {
  const { clockNow, managedPolicy, sink, live, auth, previewPipes } = daemon;

  const handlePreviewTunnelUpgrade: PreviewRouteHandlers['handlePreviewTunnelUpgrade'] = (req, httpCtx, helpers) => {
    const { url, reqOrigin, allowedCorsOrigin, withCors, isAllowedForRequest, classifyRequestTransport, evaluateHttpRouteStepUp } = helpers;
    const syncAuthRes = auth.resolveRequestAuth(req);
    const protoHeader = req.headers.get('sec-websocket-protocol') ?? '';
    const protos = protoHeader.split(',').map((s) => s.trim()).filter(Boolean);
    const ticketProto = protos.find((p) => p.startsWith('gv-ticket.'));
    let ticketEntry: ReturnType<typeof auth.wsTickets.get>;
    let ticketWasStepUpVerified = false;
    let ticketStepUpRid: string | undefined;
    if (ticketProto) {
      const ticketVal = ticketProto.slice('gv-ticket.'.length);
      ticketEntry = auth.wsTickets.get(ticketVal);
      auth.wsTickets.delete(ticketVal);
      if (state.stepUpVerifiedWsTickets.has(ticketVal)) {
        ticketWasStepUpVerified = true;
        ticketStepUpRid = state.stepUpVerifiedWsTickets.get(ticketVal);
        state.stepUpVerifiedWsTickets.delete(ticketVal);
      }
    }
    const needsAsyncCfAuth = !syncAuthRes && !ticketEntry && !auth.hasExplicitBearerAuth(req.headers) && req.headers.has('cf-access-jwt-assertion');
    const finishPreviewUpgrade = async (initialAuthRes: ReturnType<typeof auth.resolveRequestAuth>): Promise<Response | undefined> => {
      let authRes = initialAuthRes;
      let usedTicketAuth = false;
      if (!authRes && !auth.hasExplicitBearerAuth(req.headers) && ticketEntry && ticketEntry.expiresAt > clockNow() && ticketEntry.origin === reqOrigin) {
        const cookieStillValid = !ticketEntry.cookieId
          || (() => {
            const s = auth.browserSessions.get(ticketEntry.cookieId);
            return Boolean(s && clockNow() <= s.expiresAt);
          })();
        const p = cookieStillValid ? auth.revalidateStoredPrincipal(ticketEntry) : null;
        if (p) {
          usedTicketAuth = true;
          authRes = {
            principal: p,
            viaCookie: Boolean(ticketEntry.cookieId),
            rawToken: ticketEntry.rawToken,
            authSource: ticketEntry.authSource,
            ...(ticketEntry.cookieId ? { cookieId: ticketEntry.cookieId } : {}),
          };
        }
      }
      if (!authRes) return withCors(new Response('Unauthorized', { status: 401 }));
      if (!isAllowedForRequest(authRes.viaCookie, true)) {
        return withCors(new Response('Forbidden Origin', { status: 403 }));
      }
      const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
      if (badRelayCode) return withCors(badRelayCode);
      const presentedRelayCode = req.headers.get(RELAY_CODE_HEADER)?.trim() || undefined;
      const wsTransport = classifyRequestTransport(authRes);
      const wsIsRelayed = isRelayedHttpRequest(req.headers, wsTransport);
      const validation = validatePreviewTunnelRequest({
        principal: authRes.principal,
        rawPort: url.searchParams.get('port'),
        rawHost: url.searchParams.get('host'),
        servedPort: httpCtx.boundPort,
        managedPolicy,
        isRelayed: wsIsRelayed,
      });
      if (!validation.ok) {
        return withCors(
          Response.json(
            { ok: false, code: validation.code, message: validation.message },
            { status: validation.status },
          ),
        );
      }
      const activeRid = wsIsRelayed ? (live.relayReachabilityController?.rendezvousId ?? undefined) : undefined;
      const stepUpAlreadyVerified =
        relayStepUpVerifiedStorage.getStore() === true
        || (usedTicketAuth && ticketWasStepUpVerified && ticketStepUpRid === activeRid);
      let stepUpRequiredForTunnel = false;
      try {
        stepUpRequiredForTunnel = shouldRequireStepUpForTransport(resolveEffectiveStepUpScope(sink), {
          isRelayed: wsIsRelayed,
          isRemoteNonLoopback: helpers.isRemoteNonLoopback,
        });
      } catch {
        if (live.daemonStopped || sink.isClosed()) {
          return withCors(new Response('Service Unavailable', { status: 503 }));
        }
        stepUpRequiredForTunnel = wsIsRelayed || helpers.isRemoteNonLoopback;
      }
      let liveAuth = authRes;
      if (
        previewTunnelRequiresStepUp({
          isRelayed: stepUpRequiredForTunnel,
          requireStepUpForMutations: stepUpRequiredForTunnel,
          stepUpAlreadyVerified,
        })
      ) {
        if (req.signal.aborted) {
          return withCors(new Response('Client Closed Request', { status: 499 }));
        }
        const assertionHeader = req.headers.get(STEP_UP_ASSERTION_HEADER)
          ?? req.headers.get('x-goodvibes-step-up-assertion')
          ?? undefined;
        const stepUpBlock = await evaluateHttpRouteStepUp({
          principal: liveAuth.principal,
          bindingMethod: 'WS',
          bindingPath: url.pathname,
          assertionHeader,
          validatedOrigin: allowedCorsOrigin,
          boundPort: httpCtx.boundPort,
          isRelayed: wsIsRelayed,
        });
        if (req.signal.aborted) {
          return withCors(new Response('Client Closed Request', { status: 499 }));
        }
        if (live.daemonStopped || sink.isClosed()) {
          return withCors(new Response('Service Unavailable', { status: 503 }));
        }
        if (stepUpBlock) {
          return withCors(Response.json(stepUpBlock, { status: stepUpBlock.status }));
        }
        if (usedTicketAuth && ticketEntry) {
          const postCookieValid = !ticketEntry.cookieId
            || (() => {
              const s = auth.browserSessions.get(ticketEntry.cookieId);
              return Boolean(s && clockNow() <= s.expiresAt);
            })();
          const postPrincipal = postCookieValid && ticketEntry.expiresAt > clockNow()
            ? auth.revalidateStoredPrincipal(ticketEntry)
            : null;
          if (!postPrincipal) {
            return withCors(new Response('Unauthorized', { status: 401 }));
          }
          liveAuth = {
            ...liveAuth,
            principal: postPrincipal,
          };
        } else {
          const postStepUpAuth = needsAsyncCfAuth ? await auth.resolveRequestAuthAsync(req) : auth.resolveRequestAuth(req);
          if (!auth.isSameAuthContinuity(authRes, postStepUpAuth)) {
            return withCors(new Response('Unauthorized', { status: 401 }));
          }
          liveAuth = postStepUpAuth;
        }
        const postStepUpBadRelay = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
        if (postStepUpBadRelay) return withCors(postStepUpBadRelay);
        const postValidation = validatePreviewTunnelRequest({
          principal: liveAuth.principal,
          rawPort: url.searchParams.get('port'),
          rawHost: url.searchParams.get('host'),
          servedPort: httpCtx.boundPort,
          managedPolicy,
          isRelayed: wsIsRelayed,
        });
        if (!postValidation.ok) {
          return withCors(
            Response.json(
              { ok: false, code: postValidation.code, message: postValidation.message },
              { status: postValidation.status },
            ),
          );
        }
      }
      if (!httpCtx.upgradeWs) {
        return withCors(new Response('WebSocket upgrade not supported on this transport', { status: 400 }));
      }
      const negotiatedSubprotocol = protos.includes('goodvibes-v4') ? 'goodvibes-v4' : undefined;
      const tunnelWsData = {
        kind: 'preview-tunnel' as const,
        tunnelTarget: validation.target,
        principal: liveAuth.principal,
        rawToken: liveAuth.rawToken,
        ...(liveAuth.authSource ? { authSource: liveAuth.authSource } : {}),
        ...(liveAuth.cookieId ? { cookieId: liveAuth.cookieId } : {}),
        ...(presentedRelayCode ? { presentedRelayCode } : {}),
        transport: wsTransport,
        isRelayed: wsIsRelayed,
        ...(allowedCorsOrigin ? { allowedOrigin: allowedCorsOrigin } : {}),
        boundPort: httpCtx.boundPort,
      };
      if (helpers.isRemoteNonLoopback) {
        markWsDataRemoteNonLoopback(tunnelWsData);
      }
      const upgraded = httpCtx.upgradeWs(req, {
        ...(negotiatedSubprotocol ? { headers: { 'Sec-WebSocket-Protocol': negotiatedSubprotocol } } : {}),
        data: tunnelWsData,
      });
      return upgraded ? undefined : new Response('WebSocket upgrade failed', { status: 400 });
    };
    if (needsAsyncCfAuth) {
      return (async () => finishPreviewUpgrade(await auth.resolveRequestAuthAsync(req)))();
    }
    return finishPreviewUpgrade(syncAuthRes);
  };

  const handlePreviewHttpProxy: PreviewRouteHandlers['handlePreviewHttpProxy'] = async (req, httpCtx, helpers) => {
    const { url, withCors, isAllowedForRequest, classifyRequestTransport } = helpers;
    // Enforce opaque-origin sandboxing server-side (WITHOUT `allow-same-origin`) so proxied localhost
    // HTML opened directly in a top-level browser tab can NEVER access daemon `gv_session` cookies, `/api/rpc`, or `/ws`.
    const PREVIEW_HTTP_SANDBOX_CSP = 'sandbox allow-scripts allow-forms';
    const withPreviewSandbox = (resp: Response): Response => {
      const out = withCors(resp);
      out.headers.set('Content-Security-Policy', PREVIEW_HTTP_SANDBOX_CSP);
      out.headers.set('X-Content-Type-Options', 'nosniff');
      return out;
    };
    const syncAuthRes = auth.resolveRequestAuth(req);
    const needsAsyncCfAuth = !syncAuthRes && !auth.hasExplicitBearerAuth(req.headers) && req.headers.has('cf-access-jwt-assertion');
    const authRes = needsAsyncCfAuth ? await auth.resolveRequestAuthAsync(req) : syncAuthRes;
    if (!authRes) return withPreviewSandbox(new Response('Unauthorized', { status: 401 }));
    if (!isAllowedForRequest(authRes.viaCookie, true)) {
      return withPreviewSandbox(new Response('Forbidden Origin', { status: 403 }));
    }
    const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelayCode) return withPreviewSandbox(badRelayCode);
    const reqTransport = classifyRequestTransport(authRes);
    const reqIsRelayed = isRelayedHttpRequest(req.headers, reqTransport);
    const validation = validatePreviewTunnelRequest({
      principal: authRes.principal,
      rawPort: url.searchParams.get('port'),
      rawHost: url.searchParams.get('host'),
      servedPort: httpCtx.boundPort,
      managedPolicy,
      isRelayed: reqIsRelayed,
    });
    if (!validation.ok) {
      return withPreviewSandbox(
        Response.json(
          { ok: false, code: validation.code, message: validation.message },
          { status: validation.status },
        ),
      );
    }
    const rawPath = url.searchParams.get('path') ?? '/';
    const trimmedPath = rawPath.trim() || '/';
    if (
      !trimmedPath.startsWith('/')
      || trimmedPath.startsWith('//')
      || /[\r\n\0]/.test(trimmedPath)
    ) {
      return withPreviewSandbox(
        Response.json(
          { ok: false, code: 'INVALID_PREVIEW_PATH', message: 'Preview path must start with "/" and cannot be scheme-relative' },
          { status: 400 },
        ),
      );
    }
    const targetHost = validation.target.host.includes(':')
      ? `[${validation.target.host}]`
      : validation.target.host;
    const targetUrl = new URL(`http://${targetHost}:${validation.target.port}${trimmedPath}`);
    try {
      // A dev server that builds first may be silent for minutes. The connection breaks when it ends, and the signal
      // when the page is closed.
      const upstream = await requestHeld(targetUrl, { headers: { accept: req.headers.get('accept') ?? '*/*' }, signal: req.signal });
      if (req.signal.aborted || live.daemonStopped || sink.isClosed()) {
        void upstream.body?.cancel().catch(() => {});
        return withPreviewSandbox(new Response(req.signal.aborted ? 'Client Closed Request' : 'Service Unavailable', { status: req.signal.aborted ? 499 : 503 }));
      }
      const outHeaders = new Headers({
        'content-security-policy': PREVIEW_HTTP_SANDBOX_CSP,
        'x-content-type-options': 'nosniff',
        'referrer-policy': 'no-referrer',
        'x-frame-options': 'SAMEORIGIN',
      });
      for (const h of ['content-type', 'cache-control', 'etag', 'last-modified', 'content-language'] as const) {
        const v = upstream.headers.get(h);
        if (v) outHeaders.set(h, v);
      }
      // Preserve relative or same-loopback-port redirect Location only (never bounce clients to external origins)
      const loc = upstream.headers.get('location');
      if (loc && upstream.status >= 300 && upstream.status < 400) {
        if (loc.startsWith('/') && !loc.startsWith('//')) {
          const rewritten = `/api/preview/http?port=${validation.target.port}&host=${encodeURIComponent(validation.target.host)}&path=${encodeURIComponent(loc)}`;
          outHeaders.set('location', rewritten);
        } else {
          try {
            const parsedLoc = new URL(loc);
            const locHost = parsedLoc.hostname.replace(/^\[|\]$/g, '');
            const locPort = parsedLoc.port || (parsedLoc.protocol === 'https:' ? '443' : '80');
            if (
              parsedLoc.protocol === 'http:'
              && (locHost === '127.0.0.1' || locHost === '::1' || locHost === 'localhost')
              && Number.parseInt(locPort, 10) === validation.target.port
            ) {
              const nextPath = `${parsedLoc.pathname || '/'}${parsedLoc.search}`;
              const rewritten = `/api/preview/http?port=${validation.target.port}&host=${encodeURIComponent(validation.target.host)}&path=${encodeURIComponent(nextPath)}`;
              outHeaders.set('location', rewritten);
            }
          } catch {
            // Ignore unparseable redirect location
          }
        }
      }
      return withPreviewSandbox(new Response(upstream.body, { status: upstream.status, headers: outHeaders }));
    } catch (err) {
      if (req.signal.aborted) {
        return withPreviewSandbox(new Response('Client Closed Request', { status: 499 }));
      }
      const place = `${targetHost}:${validation.target.port}`;
      const isRefused = err instanceof Error && 'code' in err && err.code === 'ECONNREFUSED';
      const why = err instanceof Error ? err.message : String(err);
      const message = isRefused ? `Nothing answers at ${place}. Is the dev server running?` : `No page came from the dev server. ${why}`;
      // A browser that opens the page itself shows the answer as it is.
      if (req.headers.get('accept')?.includes('text/html')) return withPreviewSandbox(new Response(message, { status: 502 }));
      return withPreviewSandbox(Response.json({ ok: false, code: 'PREVIEW_UPSTREAM_ERROR', message }, { status: 502 }));
    }
  };

  const handlePreviewPipes: PreviewRouteHandlers['handlePreviewPipes'] = async (req, httpCtx, { url, withCors, isAllowedForRequest, classifyRequestTransport }) => {
    if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
      const name = req.headers.get('sec-websocket-protocol')?.split(',').map((one) => one.trim()).find((one) => one.startsWith(PIPES_NAME_PREFIX));
      const previewSocket = previewPipes.socketOf(name?.slice(PIPES_NAME_PREFIX.length) ?? '');
      if (!name || !previewSocket) return withCors(new Response('Unauthorized', { status: 401 }));
      const isUpgraded = httpCtx.upgradeWs?.(req, { headers: { 'Sec-WebSocket-Protocol': name }, data: { previewSocket } });
      return isUpgraded ? undefined : withCors(new Response('WebSocket upgrade not supported on this transport', { status: 400 }));
    }
    const authRes = await auth.resolveRequestAuthAsync(req);
    if (!authRes) return withCors(new Response('Unauthorized', { status: 401 }));
    if (!isAllowedForRequest(authRes.viaCookie, req.method === 'GET')) {
      return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 }));
    }
    const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
    if (badRelayCode) return withCors(badRelayCode);
    if (!hasPreviewTunnelScope(authRes.principal)) return withCors(Response.json({ ok: false, code: 'FORBIDDEN', message: whyNot(authRes.principal) }, { status: 403 }));
    const login = {
      ...authRes,
      relayCode: req.headers.get(RELAY_CODE_HEADER)?.trim() || undefined,
      isRelayed: isRelayedHttpRequest(req.headers, classifyRequestTransport(authRes)),
    };
    const id = url.searchParams.get('line');
    if (id === null && req.method === 'POST') return withCors(Response.json({ ok: true, name: previewPipes.nameFor(login) }, { headers: { 'cache-control': 'no-store' } }));
    if (id === null) return withCors(Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'It isn’t said which line this is for.' }, { status: 400 }));
    if (req.method === 'GET') return withCors(previewPipes.begin(id, login, req.signal));
    if (req.method === 'POST') return withCors(await previewPipes.hear(id, login, req));
    return withCors(new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET, POST, OPTIONS' } }));
  };

  const handlePluginPanelHtml: PreviewRouteHandlers['handlePluginPanelHtml'] = async (req, _httpCtx, helpers) => {
    const { url, withCors, isAllowedForRequest } = helpers;
    const withPanelHtmlSandbox = (resp: Response): Response => {
      const out = withCors(resp);
      out.headers.set('Content-Security-Policy', PLUGIN_PANEL_HTML_SANDBOX_CSP);
      out.headers.set('X-Content-Type-Options', 'nosniff');
      out.headers.set('Cache-Control', 'no-store');
      out.headers.set('Referrer-Policy', 'no-referrer');
      return out;
    };

    const syncAuthRes = auth.resolveRequestAuth(req);
    const needsAsyncCfAuth =
      !syncAuthRes
      && !auth.hasExplicitBearerAuth(req.headers)
      && req.headers.has('cf-access-jwt-assertion');
    const authRes = needsAsyncCfAuth ? await auth.resolveRequestAuthAsync(req) : syncAuthRes;
    if (!authRes) {
      return withPanelHtmlSandbox(new Response('Unauthorized', { status: 401 }));
    }
    if (!isAllowedForRequest(authRes.viaCookie, true)) {
      return withPanelHtmlSandbox(new Response('Forbidden Origin', { status: 403 }));
    }
    const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelayCode) {
      return withPanelHtmlSandbox(badRelayCode);
    }

    const decision = authorizePrincipalRpc(authRes.principal, 'plugins.renderPanel');
    if (!decision.ok) {
      return withPanelHtmlSandbox(Response.json({ ok: false, code: 'FORBIDDEN', message: decision.message }, { status: 403 }));
    }

    const prefix = '/api/plugins/panel-html/';
    const remainder = url.pathname.startsWith(prefix) ? url.pathname.slice(prefix.length) : '';
    const rawParts = remainder.split('/');
    if (rawParts.length !== 2 || !rawParts[0] || !rawParts[1]) {
      return withPanelHtmlSandbox(
        Response.json(
          { ok: false, code: 'INVALID_PANEL_ROUTE', message: 'Expected /api/plugins/panel-html/:pluginId/:panelId' },
          { status: 400 },
        ),
      );
    }
    let pluginId: string;
    let panelId: string;
    try {
      pluginId = decodeURIComponent(rawParts[0]).trim();
      panelId = decodeURIComponent(rawParts[1]).trim();
    } catch {
      return withPanelHtmlSandbox(
        Response.json(
          { ok: false, code: 'INVALID_PANEL_ROUTE', message: 'Invalid URI encoding in plugin panel HTML route.' },
          { status: 400 },
        ),
      );
    }
    if (
      !pluginId
      || !panelId
      || /[\s:/\x00-\x1f\x7f]/.test(pluginId)
      || /[\s:/\x00-\x1f\x7f]/.test(panelId)
    ) {
      return withPanelHtmlSandbox(
        Response.json(
          { ok: false, code: 'INVALID_PANEL_ID', message: 'Invalid pluginId or panelId.' },
          { status: 400 },
        ),
      );
    }

    const part = url.searchParams.get('part');
    if (part === 'style-sheet') {
      const styleSheet = daemon.pluginHost.panelStyleSheet(pluginId);
      if (styleSheet === undefined) {
        return withPanelHtmlSandbox(
          Response.json(
            { ok: false, code: 'NOT_FOUND', message: `The plugin "${pluginId}" has no style sheet in use.` },
            { status: 404 },
          ),
        );
      }
      const answer = withPanelHtmlSandbox(new Response(styleSheet, { headers: { 'content-type': 'text/css; charset=utf-8' } }));
      if (url.searchParams.get('version') === styleSheetVersion(styleSheet)) {
        answer.headers.set('Cache-Control', 'private, max-age=31536000, immutable');
      }
      return answer;
    }

    let page: PanelPage | null | undefined;
    try {
      page = await daemon.pluginHost.panelPage(pluginId, panelId);
    } catch (err) {
      return withPanelHtmlSandbox(
        Response.json(
          { ok: false, code: 'PANEL_RENDER_ERROR', message: err instanceof Error ? err.message : String(err) },
          { status: 500 },
        ),
      );
    }

    if (!page) {
      const why = page === null ? 'not found' : 'does not provide uiHtml';
      return withPanelHtmlSandbox(
        Response.json(
          { ok: false, code: 'NOT_FOUND', message: `Plugin panel "${pluginId}:${panelId}" ${why}.` },
          { status: 404 },
        ),
      );
    }

    let hardenedHtml: string;
    try {
      hardenedHtml = await pageMadeSafe(
        { from: 'plugin', html: page.html, styleSheet: part === 'page' ? undefined : page.styleSheet }, req.signal,
      );
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const isTooLarge = err instanceof SandboxedHtmlTooLargeError;
      return withPanelHtmlSandbox(
        Response.json(
          isTooLarge
            ? { ok: false, code: 'PAYLOAD_TOO_LARGE', message: `${message} The plugin's style sheet does not count towards that.` }
            : { ok: false, code: 'HTML_HARDENING_FAILED', message },
          { status: isTooLarge ? 413 : 422 },
        ),
      );
    }
    return withPanelHtmlSandbox(
      new Response(hardenedHtml, {
        status: 200,
        headers: {
          'content-type': 'text/html; charset=utf-8',
        },
      }),
    );
  };

  return {
    handlePreviewTunnelUpgrade,
    handlePreviewHttpProxy,
    handlePreviewPipes,
    handlePluginPanelHtml,
  };
}
