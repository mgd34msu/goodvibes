import { createHash, randomBytes } from 'node:crypto';
import { z } from 'zod';
import { notInManagedPolicy } from '@goodvibes/policy';
import { RELAY_CODE_HEADER, STEP_UP_ASSERTION_HEADER } from '../opt-in-ports.ts';
import {
  hasRelayedHeader,
  isAllowedWsOrigin,
  isLoopbackHostName,
  isRelayedHttpRequest,
  makeRoomForSessionEntry,
  relayStepUpVerifiedStorage,
  requestRelayedStorage,
  securityHeaders,
  signInCookieName,
  toPrincipalKey,
  type AuthPrincipal,
} from '../auth-principals.ts';
import type { DaemonContext } from '../daemon-context.ts';
import {
  canUseLocalSessionBootstrap,
  constantTimeEqualUtf8,
  isOwnPageFetch,
  LOCAL_BOOTSTRAP_HEADER,
  type HttpRequestContext,
} from './loopback-uid.ts';
import { BodyTooLargeError, NOT_ITS_ADDRESS, readBoundedRequestText, tryAgainIn, type HttpRequestHelpers, type HttpRouterState } from './shared.ts';

const PairRedeemSchema = z.object({
  code: z.string().trim().min(4).max(128),
  deviceName: z.string().trim().min(1).max(120),
  principalId: z.string().trim().min(1).max(120),
});

export interface AuthRouteHandlers {
  readonly handleWsTicket: (req: Request, httpCtx: HttpRequestContext, helpers: HttpRequestHelpers) => Promise<Response>;
  readonly handleLogout: (req: Request, helpers: HttpRequestHelpers) => Response;
  readonly handleLocalSession: (req: Request, httpCtx: HttpRequestContext, helpers: HttpRequestHelpers) => Promise<Response>;
  readonly handleBrowserSession: (req: Request, httpCtx: HttpRequestContext, helpers: HttpRequestHelpers) => Promise<Response>;
  readonly handlePairRedeem: (req: Request, helpers: HttpRequestHelpers) => Response | Promise<Response>;
}

export function createAuthRouteHandlers(daemon: DaemonContext, state: HttpRouterState): AuthRouteHandlers {
  const { token, clockNow, managedPolicy, sink, live, auth } = daemon;

  // Sliding-window failed-attempt rate limiter for POST /api/pair/redeem
  // (10 failures / 60s per client key, bounded to 10k tracked keys).
  // Relayed requests are isolated per relay code (`relay:<sha256(code)>`) plus a separate
  // bounded global relay ceiling so one misbehaving relayed client cannot DoS other relayed
  // clients or direct loopback clients on `127.0.0.1`.
  const pairFailTimestamps = new Map<string, number[]>();
  const MAX_PAIR_TRACKED_IPS = 10_000;
  const PAIR_FAIL_WINDOW_MS = 60_000;
  const MAX_PAIR_FAILS_PER_BUCKET = 10;
  const MAX_GLOBAL_RELAY_PAIR_FAILS = 100;
  let relayGlobalFailTimestamps: number[] = [];

  const resolvePairRateLimitBucket = (
    req: Request,
    helpers: HttpRequestHelpers,
  ): { readonly key: string; readonly isRelayed: boolean } => {
    const presentedRelayCode = req.headers.get(RELAY_CODE_HEADER)?.trim() ?? '';
    const isRelayed = helpers.isRelayedContext || hasRelayedHeader(req.headers) || presentedRelayCode.length > 0;
    if (isRelayed) {
      if (presentedRelayCode.length > 0) {
        const digest = createHash('sha256').update(presentedRelayCode, 'utf8').digest('hex');
        return { key: `relay:${digest}`, isRelayed: true };
      }
      return { key: 'relay:anonymous', isRelayed: true };
    }
    return { key: helpers.resolveClientIp(), isRelayed: false };
  };

  /** In how many seconds the next try is taken after too many that failed; nothing when it is taken now. */
  const secondsUntilNextPairing = (bucket: { readonly key: string; readonly isRelayed: boolean }, nowMs: number): number | undefined => {
    const untilFewer = (fails: readonly number[], max: number): number | undefined => {
      const mustPass = fails.at(-max);
      return mustPass === undefined ? undefined : Math.ceil((mustPass + PAIR_FAIL_WINDOW_MS - nowMs) / 1_000);
    };
    const existing = pairFailTimestamps.get(bucket.key);
    const activeFails = (existing ?? []).filter((ts) => nowMs - ts < PAIR_FAIL_WINDOW_MS);
    const ofBucket = untilFewer(activeFails, MAX_PAIR_FAILS_PER_BUCKET);
    if (ofBucket !== undefined) {
      // Keep actively rate-limited keys hot in LRU order
      pairFailTimestamps.delete(bucket.key);
      pairFailTimestamps.set(bucket.key, activeFails);
      return ofBucket;
    }
    if (!bucket.isRelayed) return undefined;
    relayGlobalFailTimestamps = relayGlobalFailTimestamps.filter((ts) => nowMs - ts < PAIR_FAIL_WINDOW_MS);
    return untilFewer(relayGlobalFailTimestamps, MAX_GLOBAL_RELAY_PAIR_FAILS);
  };

  const tooManyPairings = (seconds: number): Response => Response.json(
    { ok: false, code: 'RATE_LIMITED', message: `Too many tries to pair have failed. ${tryAgainIn(seconds)}` },
    { status: 429, headers: { 'retry-after': String(seconds) } },
  );

  const recordPairFailure = (bucket: { readonly key: string; readonly isRelayed: boolean }, nowMs: number): void => {
    const existing = pairFailTimestamps.get(bucket.key);
    if (existing) {
      // Refresh LRU insertion order on touch
      pairFailTimestamps.delete(bucket.key);
    } else if (pairFailTimestamps.size >= MAX_PAIR_TRACKED_IPS) {
      for (const [k, list] of pairFailTimestamps.entries()) {
        if (list.every((ts) => nowMs - ts >= PAIR_FAIL_WINDOW_MS)) pairFailTimestamps.delete(k);
        if (pairFailTimestamps.size < MAX_PAIR_TRACKED_IPS) break;
      }
      if (pairFailTimestamps.size >= MAX_PAIR_TRACKED_IPS) {
        const oldestKey = pairFailTimestamps.keys().next().value;
        if (oldestKey !== undefined) pairFailTimestamps.delete(oldestKey);
      }
    }
    const latestFails = (existing ?? []).filter((ts) => nowMs - ts < PAIR_FAIL_WINDOW_MS);
    latestFails.push(nowMs);
    pairFailTimestamps.set(bucket.key, latestFails);
    if (bucket.isRelayed) {
      relayGlobalFailTimestamps = relayGlobalFailTimestamps.filter((ts) => nowMs - ts < PAIR_FAIL_WINDOW_MS);
      if (relayGlobalFailTimestamps.length <= MAX_GLOBAL_RELAY_PAIR_FAILS) {
        relayGlobalFailTimestamps.push(nowMs);
      }
    }
  };

  const handleWsTicket: AuthRouteHandlers['handleWsTicket'] = async (req, httpCtx, helpers) => {
    const { url, reqOrigin, allowedCorsOrigin, withCors, isAllowedForRequest, classifyRequestTransport, evaluateHttpRouteStepUp } = helpers;
    const syncAuthRes = auth.resolveRequestAuth(req);
    const needsAsyncCfAuth = !syncAuthRes && !auth.hasExplicitBearerAuth(req.headers) && req.headers.has('cf-access-jwt-assertion');
    const authRes = needsAsyncCfAuth ? await auth.resolveRequestAuthAsync(req) : syncAuthRes;
    if (!authRes) return withCors(Response.json({ ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 }));
    if (!isAllowedForRequest(authRes.viaCookie)) {
      return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: NOT_ITS_ADDRESS }, { status: 403 }));
    }
    const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelayCode) return withCors(badRelayCode);
    const reqTransport = classifyRequestTransport(authRes);
    const reqIsRelayed = isRelayedHttpRequest(req.headers, reqTransport);
    if (req.signal.aborted) {
      return withCors(new Response('Client Closed Request', { status: 499 }));
    }
    let liveAuth = authRes;
    let stepUpVerifiedOnTicketMint = false;
    const ticketNeedsStepUp = helpers.shouldRequireStepUp(reqIsRelayed);
    if (ticketNeedsStepUp && relayStepUpVerifiedStorage.getStore() !== true) {
      const assertionHeader = req.headers.get(STEP_UP_ASSERTION_HEADER)
        ?? req.headers.get('x-goodvibes-step-up-assertion')
        ?? undefined;
      const stepUpBlock = await evaluateHttpRouteStepUp({
        principal: liveAuth.principal,
        bindingMethod: 'POST',
        bindingPath: url.pathname,
        assertionHeader,
        validatedOrigin: allowedCorsOrigin,
        boundPort: httpCtx.boundPort,
        isRelayed: reqIsRelayed,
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
      const postStepUpAuth = needsAsyncCfAuth ? await auth.resolveRequestAuthAsync(req) : auth.resolveRequestAuth(req);
      if (!auth.isSameAuthContinuity(authRes, postStepUpAuth)) {
        return withCors(Response.json({ ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 }));
      }
      const postStepUpBadRelay = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
      if (postStepUpBadRelay) return withCors(postStepUpBadRelay);
      liveAuth = postStepUpAuth;
      stepUpVerifiedOnTicketMint = helpers.shouldRequireStepUp(reqIsRelayed);
    } else if (ticketNeedsStepUp && relayStepUpVerifiedStorage.getStore() === true) {
      stepUpVerifiedOnTicketMint = true;
    }
    const nowMs = clockNow();
    const principalKey = toPrincipalKey(liveAuth.principal);
    if (!makeRoomForSessionEntry(auth.wsTickets, principalKey, auth.MAX_WS_TICKETS, auth.MAX_WS_TICKETS_PER_DEVICE, nowMs)) {
      return withCors(
        Response.json(
          { ok: false, error: 'Too many active sessions', message: 'Too many active sessions', code: 'RATE_LIMITED' },
          { status: 429, headers: { 'cache-control': 'no-store', ...securityHeaders() } },
        ),
      );
    }
    const ticket = randomBytes(24).toString('base64url');
    const rawExpiresAt = nowMs + auth.WS_TICKET_TTL_MS;
    const expiresAt = liveAuth.principal.credentialExpiresAt !== undefined
      ? Math.min(rawExpiresAt, liveAuth.principal.credentialExpiresAt)
      : rawExpiresAt;
    if (expiresAt <= nowMs) {
      return withCors(Response.json({ ok: false, code: 'UNAUTHORIZED', message: 'Credential expired' }, { status: 401 }));
    }
    auth.wsTickets.set(ticket, {
      rawToken: liveAuth.rawToken,
      principal: liveAuth.principal,
      authSource: liveAuth.authSource ?? 'token',
      origin: reqOrigin,
      expiresAt,
      principalKey,
      ...(liveAuth.cookieId ? { cookieId: liveAuth.cookieId } : {}),
    });
    if (state.stepUpVerifiedWsTickets.size > auth.MAX_WS_TICKETS) {
      for (const k of state.stepUpVerifiedWsTickets.keys()) {
        if (!auth.wsTickets.has(k)) state.stepUpVerifiedWsTickets.delete(k);
      }
    }
    if (stepUpVerifiedOnTicketMint) {
      state.stepUpVerifiedWsTickets.set(
        ticket,
        reqIsRelayed ? (live.relayReachabilityController?.rendezvousId ?? undefined) : undefined,
      );
    }
    return withCors(
      Response.json(
        { ok: true, ticket, expiresAt },
        { status: 200, headers: { 'cache-control': 'no-store', ...securityHeaders() } },
      ),
    );
  };

  const handleLogout: AuthRouteHandlers['handleLogout'] = (req, helpers) => {
    const { isCookieForHttps, withCors, isAllowedForRequest } = helpers;
    const authRes = auth.resolveRequestAuth(req);
    const cookieName = signInCookieName(req.headers);
    const cookieId = auth.readCookieValue(req, cookieName);
    if (!isAllowedForRequest(Boolean(cookieId))) {
      return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: NOT_ITS_ADDRESS }, { status: 403 }));
    }
    const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelayCode) return withCors(badRelayCode);
    const signedInWith = new Set([authRes?.rawToken]);
    for (let id = cookieId; id;) {
      const session = auth.browserSessions.get(id);
      signedInWith.add(session?.rawToken);
      auth.endBrowserSession(id);
      id = session?.before ?? null;
    }
    // A paired device ends its pairing too: only it has the token, and it forgets it now.
    for (const rawToken of signedInWith) {
      if (rawToken) live.remoteAccessService?.signOutDevice(rawToken);
    }
    // Where nothing was left to end, the sign-out is done all the same.
    const secureAttr = isCookieForHttps ? '; Secure' : '';
    return withCors(
      Response.json(
        { ok: true },
        {
          status: 200,
          headers: {
            'cache-control': 'no-store',
            'set-cookie': `${cookieName}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureAttr}`,
            ...securityHeaders(),
          },
        },
      ),
    );
  };

  const handleLocalSession: AuthRouteHandlers['handleLocalSession'] = async (req, httpCtx, helpers) => {
    const { isCookieForHttps, withCors } = helpers;
    const isRelayed = requestRelayedStorage.getStore() === true || hasRelayedHeader(req.headers);
    const hostHeader = req.headers.get('host');
    const localReqOrigin = req.headers.get('origin');
    const presentedBootstrap = req.headers.get(LOCAL_BOOTSTRAP_HEADER)?.trim() ?? '';
    const ct = (req.headers.get('content-type') ?? '').toLowerCase();
    let originMatchesSelfLoopback = false;
    if (localReqOrigin && hostHeader) {
      try {
        const parsedOrigin = new URL(localReqOrigin);
        const originPort = parsedOrigin.port || (parsedOrigin.protocol === 'https:' ? '443' : '80');
        const parsedHost = new URL(`${parsedOrigin.protocol}//${hostHeader.trim()}`);
        const hostPort = parsedHost.port || (parsedOrigin.protocol === 'https:' ? '443' : '80');
        originMatchesSelfLoopback =
          (parsedOrigin.protocol === 'http:' || parsedOrigin.protocol === 'https:')
          && isLoopbackHostName(parsedOrigin.hostname)
          && isLoopbackHostName(parsedHost.hostname)
          && parsedOrigin.hostname.toLowerCase() === parsedHost.hostname.toLowerCase()
          && originPort === String(httpCtx.boundPort)
          && hostPort === String(httpCtx.boundPort);
      } catch {
        originMatchesSelfLoopback = false;
      }
    }
    const bootstrapTokenValid =
      presentedBootstrap.length > 0
      && constantTimeEqualUtf8(presentedBootstrap, state.localSessionBootstrapToken);
    if (
      !originMatchesSelfLoopback
      || !isOwnPageFetch(req.headers)
      || !bootstrapTokenValid
      || !ct.startsWith('application/json')
      || !await canUseLocalSessionBootstrap(daemon, req, httpCtx, isRelayed)
    ) {
      return withCors(Response.json({ ok: false, code: 'FORBIDDEN', message: 'Local loopback same-origin session bootstrap refused' }, { status: 403 }));
    }
    const nowMs = clockNow();
    const principal: AuthPrincipal = { kind: 'owner' };
    const principalKey = toPrincipalKey(principal);
    if (
      !makeRoomForSessionEntry(
        auth.browserSessions,
        principalKey,
        auth.MAX_BROWSER_SESSIONS,
        auth.MAX_BROWSER_SESSIONS_PER_DEVICE,
        nowMs,
        auth.revokeCookieConnections,
      )
    ) {
      return withCors(
        Response.json(
          { ok: false, error: 'Too many active sessions', message: 'Too many active sessions', code: 'RATE_LIMITED' },
          { status: 429, headers: { 'cache-control': 'no-store', ...securityHeaders() } },
        ),
      );
    }
    const sessionCookie = randomBytes(24).toString('base64url');
    auth.browserSessions.set(sessionCookie, {
      rawToken: token,
      principal,
      authSource: 'token',
      principalKey,
      expiresAt: nowMs + auth.BROWSER_SESSION_TTL_MS,
      before: auth.replacedBrowserSession(req),
    });
    const secureAttr = isCookieForHttps ? '; Secure' : '';
    return withCors(
      Response.json(
        { ok: true, principalKind: 'owner', expiresAt: nowMs + auth.BROWSER_SESSION_TTL_MS },
        {
          status: 200,
          headers: {
            'cache-control': 'no-store',
            'set-cookie': `gv_session=${sessionCookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(auth.BROWSER_SESSION_TTL_MS / 1000)}${secureAttr}`,
            ...securityHeaders(),
          },
        },
      ),
    );
  };

  const handleBrowserSession: AuthRouteHandlers['handleBrowserSession'] = async (req, httpCtx, helpers) => {
    const { url, allowedCorsOrigin, isCookieForHttps, withCors, isAllowedForRequest, classifyRequestTransport, evaluateHttpRouteStepUp } = helpers;
    const syncAuthRes = auth.resolveRequestAuth(req);
    const needsAsyncCfAuth = !syncAuthRes && !auth.hasExplicitBearerAuth(req.headers) && req.headers.has('cf-access-jwt-assertion');
    const authRes = needsAsyncCfAuth ? await auth.resolveRequestAuthAsync(req) : syncAuthRes;
    if (!authRes) return withCors(Response.json({ ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 }));
    if (!isAllowedForRequest(authRes.viaCookie)) {
      return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: NOT_ITS_ADDRESS }, { status: 403 }));
    }
    const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelayCode) return withCors(badRelayCode);
    const reqTransport = classifyRequestTransport(authRes);
    const reqIsRelayed = isRelayedHttpRequest(req.headers, reqTransport);
    if (req.signal.aborted) {
      return withCors(new Response('Client Closed Request', { status: 499 }));
    }
    let liveAuth = authRes;
    if (helpers.shouldRequireStepUp(reqIsRelayed) && relayStepUpVerifiedStorage.getStore() !== true) {
      const assertionHeader = req.headers.get(STEP_UP_ASSERTION_HEADER)
        ?? req.headers.get('x-goodvibes-step-up-assertion')
        ?? undefined;
      const stepUpBlock = await evaluateHttpRouteStepUp({
        principal: liveAuth.principal,
        bindingMethod: 'POST',
        bindingPath: url.pathname,
        assertionHeader,
        validatedOrigin: allowedCorsOrigin,
        boundPort: httpCtx.boundPort,
        isRelayed: reqIsRelayed,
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
      const postStepUpAuth = needsAsyncCfAuth ? await auth.resolveRequestAuthAsync(req) : auth.resolveRequestAuth(req);
      if (!auth.isSameAuthContinuity(authRes, postStepUpAuth)) {
        return withCors(Response.json({ ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 }));
      }
      const postStepUpBadRelay = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
      if (postStepUpBadRelay) return withCors(postStepUpBadRelay);
      liveAuth = postStepUpAuth;
    }
    const { principal, rawToken } = liveAuth;
    const nowMs = clockNow();
    const principalKey = toPrincipalKey(principal);
    if (
      !makeRoomForSessionEntry(
        auth.browserSessions,
        principalKey,
        auth.MAX_BROWSER_SESSIONS,
        auth.MAX_BROWSER_SESSIONS_PER_DEVICE,
        nowMs,
        auth.revokeCookieConnections,
      )
    ) {
      return withCors(
        Response.json(
          { ok: false, error: 'Too many active sessions', message: 'Too many active sessions', code: 'RATE_LIMITED' },
          { status: 429, headers: { 'cache-control': 'no-store', ...securityHeaders() } },
        ),
      );
    }
    const rawCookieExpiresAt = nowMs + auth.BROWSER_SESSION_TTL_MS;
    const cookieExpiresAt = principal.credentialExpiresAt !== undefined
      ? Math.min(rawCookieExpiresAt, principal.credentialExpiresAt)
      : rawCookieExpiresAt;
    if (cookieExpiresAt <= nowMs) {
      return withCors(Response.json({ ok: false, code: 'UNAUTHORIZED', message: 'Credential expired' }, { status: 401 }));
    }
    const maxAgeSec = Math.max(1, Math.floor((cookieExpiresAt - nowMs) / 1000));
    const sessionCookie = randomBytes(24).toString('base64url');
    auth.browserSessions.set(sessionCookie, {
      rawToken,
      principal,
      authSource: liveAuth.authSource ?? 'token',
      principalKey,
      ...(principal.kind === 'device' ? { deviceId: principal.deviceId } : {}),
      expiresAt: cookieExpiresAt,
      before: auth.replacedBrowserSession(req),
    });
    const secureAttr = isCookieForHttps ? '; Secure' : '';
    return withCors(
      Response.json(
        { ok: true, principalKind: principal.kind, expiresAt: cookieExpiresAt },
        {
          status: 200,
          headers: {
            'cache-control': 'no-store',
            'set-cookie': `gv_session=${sessionCookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${secureAttr}`,
            ...securityHeaders(),
          },
        },
      ),
    );
  };

  const handlePairRedeem: AuthRouteHandlers['handlePairRedeem'] = (req, helpers) => {
    const { originCheckOpts, withCors } = helpers;
    if (managedPolicy?.limits?.allowRemoteAccess === false) {
      return withCors(Response.json({
        ok: false,
        code: 'MANAGED_POLICY_DENIED',
        message: notInManagedPolicy(managedPolicy, 'remote access'),
      }, { status: 403 }));
    }
    if (!live.remoteAccessService) {
      return withCors(Response.json({ ok: false, code: 'MODULE_DISABLED', message: 'Remote access module is not enabled' }, { status: 404 }));
    }
    if (!isAllowedWsOrigin(req.headers.get('origin'), originCheckOpts)) {
      return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: NOT_ITS_ADDRESS }, { status: 403 }));
    }
    const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelayCode) return withCors(badRelayCode);
    const ct = (req.headers.get('content-type') ?? '').toLowerCase();
    if (!ct.startsWith('application/json')) {
      return withCors(Response.json({ ok: false, code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json' }, { status: 415 }));
    }
    const rateBucket = resolvePairRateLimitBucket(req, helpers);
    const nowMs = clockNow();
    const waitSeconds = secondsUntilNextPairing(rateBucket, nowMs);
    if (waitSeconds !== undefined) return withCors(tooManyPairings(waitSeconds));
    const pairContentLength = Number.parseInt(req.headers.get('content-length') ?? '0', 10);
    if (Number.isFinite(pairContentLength) && pairContentLength > 16 * 1024) {
      recordPairFailure(rateBucket, nowMs);
      return withCors(Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Pairing payload too large' }, { status: 413, headers: { connection: 'close' } }));
    }
    if (req.signal.aborted) {
      return withCors(new Response('Client Closed Request', { status: 499 }));
    }
    return readBoundedRequestText(req, 16 * 1024).then(
      (rawText) => {
        if (req.signal.aborted) {
          return withCors(new Response('Client Closed Request', { status: 499 }));
        }
        if (live.daemonStopped) {
          return withCors(new Response('Service Unavailable', { status: 503 }));
        }
        if (!live.remoteAccessService) {
          return withCors(Response.json({ ok: false, code: 'MODULE_DISABLED', message: 'Remote access module is not enabled' }, { status: 404 }));
        }
        const postBodyBadRelay = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
        if (postBodyBadRelay) return withCors(postBodyBadRelay);
        if (Buffer.byteLength(rawText, 'utf8') > 16 * 1024) {
          recordPairFailure(rateBucket, clockNow());
          return withCors(Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Pairing payload too large' }, { status: 413, headers: { connection: 'close' } }));
        }
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawText);
        } catch {
          recordPairFailure(rateBucket, clockNow());
          return withCors(Response.json({ ok: false, code: 'INVALID_JSON', message: 'Malformed JSON body' }, { status: 400 }));
        }
        const validated = PairRedeemSchema.safeParse(parsedJson);
        if (!validated.success) {
          recordPairFailure(rateBucket, clockNow());
          return withCors(Response.json({ ok: false, code: 'INVALID_PARAMS', message: validated.error.issues.map((i) => i.message).join('; ') }, { status: 400 }));
        }
        const waitSecondsNow = secondsUntilNextPairing(rateBucket, clockNow());
        if (waitSecondsNow !== undefined) return withCors(tooManyPairings(waitSecondsNow));
        const preRedeemBadRelay = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
        if (preRedeemBadRelay) return withCors(preRedeemBadRelay);
        try {
          const redeemed = live.remoteAccessService.redeemPairingCode(validated.data);
          pairFailTimestamps.delete(rateBucket.key);
          try { daemon.syncClusterDevices(); } catch { /* ignore */ }
          return withCors(Response.json({ ok: true, ...redeemed }, { status: 200, headers: { 'cache-control': 'no-store', ...securityHeaders() } }));
        } catch (err) {
          recordPairFailure(rateBucket, clockNow());
          return withCors(Response.json({ ok: false, code: 'PAIRING_FAILED', message: err instanceof Error ? err.message : String(err) }, { status: 401 }));
        }
      },
      (err) => {
        if (err instanceof BodyTooLargeError) {
          recordPairFailure(rateBucket, clockNow());
          return withCors(Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Pairing payload too large' }, { status: 413, headers: { connection: 'close' } }));
        }
        if (req.signal.aborted) {
          return withCors(new Response('Client Closed Request', { status: 499 }));
        }
        recordPairFailure(rateBucket, clockNow());
        return withCors(Response.json({ ok: false, code: 'INVALID_BODY', message: 'Failed to read request body' }, { status: 400 }));
      },
    );
  };

  return {
    handleWsTicket,
    handleLogout,
    handleLocalSession,
    handleBrowserSession,
    handlePairRedeem,
  };
}
