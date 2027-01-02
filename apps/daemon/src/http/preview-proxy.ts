import { PLUGIN_PANEL_HTML_SANDBOX_CSP } from '@goodvibes/client-runtime/sandbox-html';
import { PIPES_NAME_PREFIX } from '@goodvibes/contracts/preview-pipes';
import { pageMadeSafe } from '@goodvibes/documents/safe-pages';
import { requestHeld } from '@goodvibes/sandbox';
import { RELAY_CODE_HEADER, STEP_UP_ASSERTION_HEADER } from '../opt-in-ports.ts';
import {
  authorizePrincipalRpc,
  buildDefaultExportRedactionContext,
  cleanRpcOutputForPrincipal,
  isRelayedHttpRequest,
  isRemoteAccess,
  relayStepUpVerifiedStorage,
  whyNot,
} from '../auth-principals.ts';
import type { DaemonContext } from '../daemon-context.ts';
import type { PanelPage } from '../plugin-loader.ts';
import { placeOfPanel } from '../plugin-panel-place.ts';
import { styleSheetVersion } from '../rpc-plugin-admin.ts';
import {
  hasPreviewTunnelScope,
  OWN_NAMES_OF_DEV_SERVERS,
  previewTunnelRequiresStepUp,
  validatePreviewTunnelRequest,
} from '../preview-tunnel.ts';
import type { HttpRequestContext } from './loopback-uid.ts';
import {
  markWsDataRemoteNonLoopback,
  notItsAddress,
  resolveEffectiveStepUpScope,
  shouldRequireStepUpForTransport,
  type HttpRequestHelpers,
  type HttpRouterState,
} from './shared.ts';

export { PLUGIN_PANEL_HTML_SANDBOX_CSP };

export interface PreviewRouteHandlers {
  readonly handlePreviewTunnelUpgrade: (
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ) => Promise<Response | undefined>;
  readonly handlePreviewPage: (req: Request, httpCtx: HttpRequestContext, helpers: HttpRequestHelpers) => Promise<Response>;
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
      const wsIsRelayed = isRelayedHttpRequest(req.headers);
      const validation = validatePreviewTunnelRequest({
        principal: authRes.principal,
        rawPort: url.searchParams.get('port'),
        rawHost: url.searchParams.get('host'),
        servedPort: httpCtx.boundPort,
        managedPolicy,
        isRemoteAccess: isRemoteAccess(wsIsRelayed, wsTransport),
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
          isRemoteAccess: isRemoteAccess(wsIsRelayed, wsTransport),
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

  /**
   * It comes from the address of GoodVibes itself, so its answer keeps it apart from there wherever it is opened: it has no
   * origin and brings no cookies.
   */
  const handlePreviewPage: PreviewRouteHandlers['handlePreviewPage'] = async (req, httpCtx, { url, withCors, isAllowedForRequest, classifyRequestTransport }) => {
    const apart = (answer: Response): Response => {
      const out = withCors(answer);
      out.headers.set('content-security-policy', 'sandbox allow-scripts allow-forms');
      out.headers.set('x-content-type-options', 'nosniff');
      out.headers.set('x-frame-options', 'SAMEORIGIN');
      out.headers.set('referrer-policy', 'no-referrer');
      return out;
    };
    const authRes = await auth.resolveRequestAuthAsync(req);
    if (!authRes) return apart(new Response('Unauthorized', { status: 401 }));
    // A browser shows it as it is.
    const refuse = (status: number, code: string, message: string): Response => apart(
      req.headers.get('accept')?.includes('text/html') ? new Response(message, { status }) : Response.json({ ok: false, code, message }, { status }),
    );
    if (!isAllowedForRequest(authRes.viaCookie, true)) return refuse(403, 'FORBIDDEN_ORIGIN', notItsAddress(live));
    const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelayCode) return apart(badRelayCode);
    const validation = validatePreviewTunnelRequest({
      principal: authRes.principal,
      rawPort: url.searchParams.get('port'),
      rawHost: url.searchParams.get('host'),
      servedPort: httpCtx.boundPort,
      managedPolicy,
      isRemoteAccess: isRemoteAccess(isRelayedHttpRequest(req.headers), classifyRequestTransport(authRes)),
    });
    if (!validation.ok) return refuse(validation.status, validation.code, validation.message);
    const { host, port } = validation.target;
    const path = url.searchParams.get('path')?.trim() || '/';
    if (!/^\/(?!\/)[^\r\n\0]*$/.test(path)) return refuse(400, 'INVALID_PREVIEW_PATH', 'The path of the page has to start with one "/".');
    // A dev server at `localhost` can listen at either.
    const places = host === '::1' ? ['[::1]'] : [host, '[::1]'];
    for (const [nth, place] of places.entries()) {
      const asked = new URL(`http://${place}:${port}${path}`);
      try {
        // A dev server that builds first may be silent for minutes. The connection breaks when it ends, and the signal
        // when the page is closed.
        const { status, headers, body } = await requestHeld(asked, { headers: { accept: req.headers.get('accept') ?? '*/*' }, signal: req.signal });
        const out = new Headers();
        for (const name of ['content-type', 'cache-control', 'etag', 'last-modified', 'content-language']) {
          const value = headers.get(name);
          if (value !== null) out.set(name, value);
        }
        // Only on to another page of the same dev server, never away from it. A path of a proxy in front stays.
        const location = [301, 302, 303, 307, 308].includes(status) ? headers.get('location') : null;
        const next = location === null ? null : URL.parse(location, asked.href);
        if (next?.protocol === 'http:' && Number(next.port || 80) === port && OWN_NAMES_OF_DEV_SERVERS.has(next.hostname)) {
          out.set('location', `?${new URLSearchParams({ port: String(port), host, path: next.pathname + next.search }).toString()}`);
        } else if (location !== null) {
          await body?.cancel();
          return refuse(502, 'PREVIEW_LEADS_AWAY', `The page leads on to ${next?.host || 'another address'}, which can't be shown here.`);
        }
        return apart(new Response(body, { status, headers: out }));
      } catch (err) {
        if (req.signal.aborted) return apart(new Response('Client Closed Request', { status: 499 }));
        const isNobodyThere = err instanceof Error && 'code' in err && err.code === 'ECONNREFUSED';
        if (isNobodyThere && nth < places.length - 1) continue;
        return refuse(502, 'PREVIEW_UPSTREAM_ERROR', isNobodyThere
          ? `Nothing answers at port ${port}. Is the dev server running?`
          : `No page came from the dev server. ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    return refuse(502, 'PREVIEW_UPSTREAM_ERROR', 'No page came from the dev server.');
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
      return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: notItsAddress(live) }, { status: 403 }));
    }
    const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
    if (badRelayCode) return withCors(badRelayCode);
    if (!hasPreviewTunnelScope(authRes.principal)) return withCors(Response.json({ ok: false, code: 'FORBIDDEN', message: whyNot(authRes.principal) }, { status: 403 }));
    const isRelayed = isRelayedHttpRequest(req.headers);
    const login = {
      ...authRes,
      relayCode: req.headers.get(RELAY_CODE_HEADER)?.trim() || undefined,
      isRelayed,
      isRemoteAccess: isRemoteAccess(isRelayed, classifyRequestTransport(authRes)),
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

    const textFor = (text: string): Promise<string> => cleanRpcOutputForPrincipal(text, authRes.principal, buildDefaultExportRedactionContext({
      profileValues: daemon.live.ownerProfileStore?.exportMaskValues() ?? [],
    }));

    let page: PanelPage | null | undefined;
    try {
      const { workspaceRoot } = placeOfPanel(daemon, {
        sessionId: url.searchParams.get('session') ?? undefined,
        projectId: url.searchParams.get('project') ?? undefined,
      }, authRes.principal);
      page = await daemon.pluginHost.panelPage(pluginId, panelId, workspaceRoot);
    } catch (err) {
      return withPanelHtmlSandbox(
        Response.json(
          { ok: false, code: 'PANEL_RENDER_ERROR', message: await textFor(err instanceof Error ? err.message : String(err)) },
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
        { from: 'plugin', html: await textFor(page.html), styleSheet: part === 'page' ? undefined : page.styleSheet }, req.signal,
      );
    } catch (err) {
      return withPanelHtmlSandbox(
        Response.json({ ok: false, code: 'HTML_HARDENING_FAILED', message: err instanceof Error ? err.message : String(err) }, { status: 422 }),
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
    handlePreviewPage,
    handlePreviewPipes,
    handlePluginPanelHtml,
  };
}
