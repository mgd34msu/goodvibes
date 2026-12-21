import type { RiskClass } from '@goodvibes/contracts';
import type { RemoteAccessService } from '@goodvibes/mod-remote-access';
import {
  callNeedsStepUp,
  describeStepUpRefusal,
  isMutatingMethod,
  RELAY_CODE_HEADER,
} from '../opt-in-ports.ts';
import {
  FORWARDING_HEADERS,
  hasRelayedHeader,
  isAllowedWsOrigin,
  isLoopbackAddress,
  isLoopbackHostName,
  parseHostHeaderHostname,
  relayStepUpVerifiedStorage,
  requestRelayedStorage,
  toPrincipalKey,
  type AuthPrincipal,
  type RequestTransportKind,
  type SessionScopeLookup,
} from '../auth-principals.ts';
import type { DaemonContext } from '../daemon-context.ts';
import type { HttpRequestContext } from './loopback-uid.ts';

export const MAX_RPC_BODY_BYTES = 2 * 1024 * 1024;

export class BodyTooLargeError extends Error {
  readonly maxBytes: number;
  constructor(maxBytes: number, message = 'Request body exceeds limit') {
    super(message);
    this.name = 'BodyTooLargeError';
    this.maxBytes = maxBytes;
  }
}

export async function readBoundedRequestBytes(req: Request, maxBytes: number): Promise<Buffer> {
  const cl = Number.parseInt(req.headers.get('content-length') ?? '0', 10);
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw new BodyTooLargeError(maxBytes);
  }
  if (!req.body) {
    const buf = Buffer.from(await req.arrayBuffer());
    if (buf.byteLength > maxBytes) throw new BodyTooLargeError(maxBytes);
    return buf;
  }
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        try { await reader.cancel(); } catch { /* ignore */ }
        throw new BodyTooLargeError(maxBytes);
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  return Buffer.concat(chunks, total);
}

export async function readBoundedRequestText(req: Request, maxBytes: number): Promise<string> {
  return (await readBoundedRequestBytes(req, maxBytes)).toString('utf8');
}

/**
 * Verify that a paired device principal holds ALL declared `requiredScopes` (or `'admin'`)
 * before dispatching a module HTTP route with `auth: 'device'`.
 * Returns a denial message string when forbidden, or `null` when permitted.
 */
export function authorizeModuleHttpRouteDeviceScopes(
  principal: AuthPrincipal,
  route: {
    readonly method: string;
    readonly path: string;
    readonly auth: 'public' | 'owner' | 'device';
    readonly requiredScopes: readonly string[];
  },
): string | null {
  if (route.auth !== 'device') {
    return null;
  }
  if (principal.kind === 'owner') {
    return null;
  }
  if (principal.kind === 'guest') {
    return `Forbidden: guest share "${principal.shareId}" cannot access module HTTP route ${route.method} ${route.path}`;
  }
  if (principal.kind === 'user') {
    if (principal.role === 'admin' && principal.workspaceIds === undefined) return null;
    return `Forbidden: user "${principal.userId}" (role="${principal.role}") cannot access device module HTTP route ${route.method} ${route.path}`;
  }
  const required = route.requiredScopes;
  if (required.length === 0) {
    return `Forbidden: device-authenticated route ${route.method} ${route.path} declares no required scopes`;
  }
  const held = new Set(principal.scopes);
  if (held.has('admin')) {
    return null;
  }
  const missing = required.filter((scope) => !held.has(scope));
  if (missing.length > 0) {
    return `Forbidden: paired device "${principal.deviceId}" lacks required scope(s) [${missing.join(', ')}] for module HTTP route ${route.method} ${route.path}`;
  }
  return null;
}

export interface StepUpDenial {
  readonly ok: false;
  readonly code: string;
  readonly message: string;
  readonly status: number;
  readonly refusalCode?: string | undefined;
  readonly nextAction?: string | undefined;
  readonly next?: readonly string[] | undefined;
}

export interface HttpRouterState {
  readonly localSessionBootstrapToken: string;
  readonly stepUpVerifiedWsTickets: Map<string, string | undefined>;
  readonly sessionScopeLookup: SessionScopeLookup;
}

export interface OriginCheckOptions {
  readonly boundPort: number;
  readonly boundHost: string;
  readonly allowedRemoteOrigins: readonly string[];
}

export interface HttpRequestHelpers {
  readonly url: URL;
  readonly reqOrigin: string | null;
  readonly allowedCorsOrigin: string | null;
  readonly isRelayedContext: boolean;
  readonly isHttpsRequest: boolean;
  readonly originCheckOpts: OriginCheckOptions;
  readonly withCors: (resp: Response) => Response;
  readonly resolveClientIp: () => string;
  readonly isAllowedForRequest: (authViaCookie: boolean, allowSameOriginGet?: boolean) => boolean;
  readonly classifyRequestTransport: (authRes: { readonly principal: AuthPrincipal; readonly viaCookie: boolean }) => RequestTransportKind;
  readonly evaluateHttpRouteStepUp: (input: {
    readonly principal: AuthPrincipal;
    readonly bindingMethod: string;
    readonly bindingPath: string;
    readonly assertionHeader: string | undefined;
    readonly validatedOrigin: string | null;
    readonly boundPort: number;
  }) => Promise<StepUpDenial | null>;
  readonly evaluateDaemonStepUp: (input: {
    readonly principal: AuthPrincipal;
    readonly methodName: string;
    readonly params: unknown;
    readonly bindingMethod: string;
    readonly bindingPath: string;
    readonly assertionHeader: string | undefined;
    readonly validatedOrigin: string | null;
    readonly boundPort: number;
  }) => Promise<StepUpDenial | null>;
}

/**
 * Bounded LRU sliding-window per-IP rate limiter for unauthenticated webhook routes.
 */
export function createBoundedPerIpRateLimiter(
  maxRequests: number,
  windowMs: number,
  maxTrackedIps: number,
): {
  consume(clientIp: string, nowMs: number): { readonly allowed: boolean; readonly retryAfterSec: number };
} {
  const timestampsByIp = new Map<string, number[]>();
  return {
    consume(clientIp: string, nowMs: number): { readonly allowed: boolean; readonly retryAfterSec: number } {
      const existing = timestampsByIp.get(clientIp);
      if (existing) {
        // Refresh LRU insertion order
        timestampsByIp.delete(clientIp);
      } else if (timestampsByIp.size >= maxTrackedIps) {
        for (const [k, list] of timestampsByIp.entries()) {
          if (list.every((ts) => nowMs - ts >= windowMs)) timestampsByIp.delete(k);
          if (timestampsByIp.size < maxTrackedIps) break;
        }
        if (timestampsByIp.size >= maxTrackedIps) {
          const oldestKey = timestampsByIp.keys().next().value;
          if (oldestKey !== undefined) timestampsByIp.delete(oldestKey);
        }
      }
      const recent = (existing ?? []).filter((ts) => nowMs - ts < windowMs);
      if (recent.length >= maxRequests) {
        timestampsByIp.set(clientIp, recent);
        const oldestActive = recent[0] ?? nowMs;
        const retryAfterMs = Math.max(1_000, windowMs - (nowMs - oldestActive));
        return { allowed: false, retryAfterSec: Math.ceil(retryAfterMs / 1_000) };
      }
      recent.push(nowMs);
      timestampsByIp.set(clientIp, recent);
      return { allowed: true, retryAfterSec: 0 };
    },
  };
}

export function createHttpRequestHelpers(
  daemon: DaemonContext,
  req: Request,
  httpCtx: HttpRequestContext,
): HttpRequestHelpers {
  const { host, sink, registry, live, auth } = daemon;
  const url = new URL(req.url);
  const allowedRemoteOrigins = sink.getSetting<unknown>('remote.allowedOrigins', []);
  const remoteOriginList = Array.isArray(allowedRemoteOrigins)
    ? allowedRemoteOrigins.filter((o): o is string => typeof o === 'string')
    : [];
  const trustProxy = sink.getSetting<unknown>('remote.trustProxy', false) === true;
  const isRelayedContext = requestRelayedStorage.getStore() === true;
  const isHttpsRequest =
    url.protocol === 'https:'
    || (trustProxy && !isRelayedContext && req.headers.get('x-forwarded-proto')?.trim().toLowerCase() === 'https');
  const originCheckOpts: OriginCheckOptions = {
    boundPort: httpCtx.boundPort,
    boundHost: host,
    allowedRemoteOrigins: remoteOriginList,
  };
  const reqOrigin = req.headers.get('origin')?.trim() || null;
  const allowedCorsOrigin =
    reqOrigin && isAllowedWsOrigin(reqOrigin, { ...originCheckOpts, requireOrigin: true })
      ? reqOrigin
      : null;

  const withCors = (resp: Response): Response => {
    if (!allowedCorsOrigin) return resp;
    resp.headers.set('Access-Control-Allow-Origin', allowedCorsOrigin);
    resp.headers.set('Access-Control-Allow-Credentials', 'true');
    if (resp.headers.has('mcp-session-id')) {
      resp.headers.set('Access-Control-Expose-Headers', 'Mcp-Session-Id');
    }
    resp.headers.append('Vary', 'Origin');
    return resp;
  };

  const resolveClientIp = (): string => {
    const rawIp = httpCtx.remoteAddress || 'unknown';
    // E2EE-relayed requests are dispatched internally with decrypted client headers and remoteAddress='127.0.0.1'.
    // Never trust X-Forwarded-For on relayed requests even when `remote.trustProxy === true`.
    if (isRelayedContext) {
      return rawIp;
    }
    // When behind a trusted reverse proxy, use the RIGHTMOST X-Forwarded-For entry (appended by the proxy, not spoofable by the client)
    const xffParts = trustProxy
      ? (req.headers.get('x-forwarded-for') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const forwardedFor = xffParts.length > 0 ? xffParts[xffParts.length - 1] : undefined;
    return forwardedFor || rawIp;
  };

  const isAllowedForRequest = (authViaCookie: boolean, allowSameOriginGet = false): boolean => {
    const origin = req.headers.get('origin');
    if (!authViaCookie) {
      return isAllowedWsOrigin(origin, { ...originCheckOpts, requireOrigin: false });
    }
    if (origin) {
      return isAllowedWsOrigin(origin, { ...originCheckOpts, requireOrigin: true });
    }
    if (!allowSameOriginGet) {
      return false;
    }
    // Same-origin GET EventSource may omit Origin; require safe Sec-Fetch-Site and/or allowed Referer
    const fetchSite = req.headers.get('sec-fetch-site')?.trim().toLowerCase();
    if (fetchSite && fetchSite !== 'same-origin' && fetchSite !== 'none') {
      return false;
    }
    const referer = req.headers.get('referer');
    if (referer) {
      try {
        return isAllowedWsOrigin(new URL(referer).origin, { ...originCheckOpts, requireOrigin: true });
      } catch {
        return false;
      }
    }
    return fetchSite === 'same-origin' || fetchSite === 'none';
  };

  const classifyRequestTransport = (authRes: { readonly principal: AuthPrincipal; readonly viaCookie: boolean }): RequestTransportKind => {
    const isRelayed = requestRelayedStorage.getStore() === true || hasRelayedHeader(req.headers);
    if (isRelayed) {
      if (authRes.principal.kind === 'device' || authRes.principal.kind === 'user' || authRes.principal.kind === 'guest') return 'paired-channel';
      const hasRelayCode = Boolean(req.headers.get(RELAY_CODE_HEADER)?.trim());
      if (relayStepUpVerifiedStorage.getStore() === true || hasRelayCode) {
        return 'paired-channel';
      }
      return 'remote-unpaired';
    }
    if (authRes.principal.kind === 'device' || authRes.principal.kind === 'user' || authRes.principal.kind === 'guest') return 'paired-channel';
    const rawAddr = httpCtx.remoteAddress;
    const hasForwardingHeader = FORWARDING_HEADERS.some((h) => req.headers.has(h));
    const hostHeader = req.headers.get('host');
    const isLoopbackHost = hostHeader === null ? true : isLoopbackHostName(parseHostHeaderHostname(hostHeader));
    const isDirectLoopback = isLoopbackAddress(rawAddr) && !hasForwardingHeader && isLoopbackHost;
    if (!isDirectLoopback && !isHttpsRequest) return 'remote-unpaired';
    return authRes.viaCookie || Boolean(req.headers.get('origin')) ? 'local-webui' : 'local-cli';
  };

  const evaluateHttpRouteStepUp: HttpRequestHelpers['evaluateHttpRouteStepUp'] = async (input) => {
    if (live.daemonStopped || sink.isClosed()) {
      return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
    }
    let stepUpRequired = false;
    try {
      stepUpRequired = sink.getSetting<boolean>('remote.requireStepUpForMutations', false) === true;
    } catch {
      if (live.daemonStopped || sink.isClosed()) {
        return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
      }
      stepUpRequired = true;
    }
    if (!stepUpRequired) {
      return null;
    }
    if (!isMutatingMethod(input.bindingMethod)) {
      return null;
    }
    if (!live.remoteAccessService) {
      const guidance = describeStepUpRefusal('no-credentials-registered');
      return {
        ok: false,
        code: 'STEP_UP_REQUIRED',
        refusalCode: 'no-credentials-registered',
        nextAction: guidance.nextAction,
        next: guidance.next,
        message: 'Step-up is required for relayed mutations, but mod-remote-access is disabled.',
        status: 428,
      };
    }
    const { expectedOrigins, expectedRpId } = auth.resolveStepUpWebAuthnExpectations(input.boundPort, input.validatedOrigin);
    const principalId =
      input.principal.kind === 'owner'
        ? 'owner'
        : input.principal.kind === 'device'
          ? input.principal.deviceId
          : toPrincipalKey(input.principal);
    const activeRid = live.relayReachabilityController?.rendezvousId ?? undefined;
    let decision: Awaited<ReturnType<RemoteAccessService['stepUp']['evaluateStepUp']>>;
    try {
      decision = await live.remoteAccessService.stepUp.evaluateStepUp({
        viaRelay: true,
        mutating: true,
        requireStepUp: true,
        binding: {
          method: input.bindingMethod,
          path: input.bindingPath,
          principalId,
          ...(activeRid ? { rendezvousId: activeRid } : {}),
        },
        expectedOrigin: expectedOrigins,
        expectedRpId,
        assertionHeader: input.assertionHeader,
        requireUserVerification: true,
      });
    } catch {
      if (live.daemonStopped || sink.isClosed()) {
        return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
      }
      return {
        ok: false,
        code: 'STEP_UP_REQUIRED',
        message: 'Step-up verification failed.',
        status: 428,
      };
    }
    if (live.daemonStopped || sink.isClosed()) {
      return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
    }
    if (!decision.allowed) {
      return {
        ok: false,
        code: 'STEP_UP_REQUIRED',
        message: decision.reason,
        status: 428,
        ...(decision.refusalCode ? { refusalCode: decision.refusalCode } : {}),
        ...(decision.nextAction ? { nextAction: decision.nextAction } : {}),
        ...(decision.next ? { next: decision.next } : {}),
      };
    }
    let stillRequired = false;
    try {
      if (live.daemonStopped || sink.isClosed()) {
        return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
      }
      stillRequired = sink.getSetting<boolean>('remote.requireStepUpForMutations', false) === true;
    } catch {
      if (live.daemonStopped || sink.isClosed()) {
        return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
      }
      stillRequired = true;
    }
    if (!live.remoteAccessService && stillRequired) {
      return {
        ok: false,
        code: 'STEP_UP_REQUIRED',
        refusalCode: 'no-credentials-registered',
        ...describeStepUpRefusal('no-credentials-registered'),
        message: 'Step-up is required for relayed mutations, but mod-remote-access is disabled.',
        status: 428,
      };
    }
    const postRid = live.relayReachabilityController?.rendezvousId ?? undefined;
    if (postRid !== activeRid) {
      return {
        ok: false,
        code: 'STEP_UP_REQUIRED',
        refusalCode: 'binding-mismatch',
        ...describeStepUpRefusal('binding-mismatch'),
        message: 'Daemon relay identity rotated during step-up verification; mint a fresh challenge and retry.',
        status: 428,
      };
    }
    return null;
  };

  const evaluateDaemonStepUp: HttpRequestHelpers['evaluateDaemonStepUp'] = async (input) => {
    if (live.daemonStopped || sink.isClosed()) {
      return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
    }
    let stepUpRequired = false;
    try {
      stepUpRequired = sink.getSetting<boolean>('remote.requireStepUpForMutations', false) === true;
    } catch {
      if (live.daemonStopped || sink.isClosed()) {
        return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
      }
      stepUpRequired = true;
    }
    if (!stepUpRequired) {
      return null;
    }
    // Bootstrap exemption: allow relayed callers to mint a step-up challenge without deadlock
    if (input.methodName === 'stepup.challenge.mint') {
      return null;
    }
    const meta = registry.listMethods().find((m) => m.method === input.methodName);
    if (!meta) return null; // Let registry.invoke return 404 METHOD_NOT_FOUND
    const riskClass = meta.riskClass as RiskClass;
    if (!callNeedsStepUp({ riskClass }, input.bindingMethod)) {
      return null;
    }
    // Preserve 403 FORBIDDEN precedence when the principal lacks authorization for this RPC
    const authzDenied = auth.authorizeDaemonRpc(input.principal, input.methodName, riskClass);
    if (authzDenied) {
      return { ok: false, code: 'FORBIDDEN', message: authzDenied, status: 403 };
    }
    if (!live.remoteAccessService) {
      const guidance = describeStepUpRefusal('no-credentials-registered');
      return {
        ok: false,
        code: 'STEP_UP_REQUIRED',
        refusalCode: 'no-credentials-registered',
        nextAction: guidance.nextAction,
        next: guidance.next,
        message: 'Step-up is required for relayed mutations, but mod-remote-access is disabled.',
        status: 428,
      };
    }
    const { expectedOrigins, expectedRpId } = auth.resolveStepUpWebAuthnExpectations(input.boundPort, input.validatedOrigin);
    const paramsObj = input.params && typeof input.params === 'object' && !Array.isArray(input.params)
      ? (input.params as Record<string, unknown>)
      : undefined;
    const paramSessionId = typeof paramsObj?.['sessionId'] === 'string' && paramsObj['sessionId'].trim()
      ? paramsObj['sessionId'].trim()
      : undefined;
    const principalId =
      input.principal.kind === 'owner'
        ? 'owner'
        : input.principal.kind === 'device'
          ? input.principal.deviceId
          : toPrincipalKey(input.principal);
    const activeRid = live.relayReachabilityController?.rendezvousId ?? undefined;
    let decision: Awaited<ReturnType<RemoteAccessService['stepUp']['evaluateStepUp']>>;
    try {
      decision = await live.remoteAccessService.stepUp.evaluateStepUp({
        viaRelay: true,
        methodFacts: { riskClass },
        requireStepUp: true,
        binding: {
          method: input.bindingMethod,
          path: input.bindingPath,
          principalId,
          ...(paramSessionId ? { sessionId: paramSessionId } : {}),
          ...(activeRid ? { rendezvousId: activeRid } : {}),
        },
        expectedOrigin: expectedOrigins,
        expectedRpId,
        assertionHeader: input.assertionHeader,
        requireUserVerification: true,
      });
    } catch {
      if (live.daemonStopped || sink.isClosed()) {
        return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
      }
      return {
        ok: false,
        code: 'STEP_UP_REQUIRED',
        message: 'Step-up verification failed.',
        status: 428,
      };
    }
    if (live.daemonStopped || sink.isClosed()) {
      return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
    }
    if (!decision.allowed) {
      return {
        ok: false,
        code: 'STEP_UP_REQUIRED',
        message: decision.reason,
        status: 428,
        ...(decision.refusalCode ? { refusalCode: decision.refusalCode } : {}),
        ...(decision.nextAction ? { nextAction: decision.nextAction } : {}),
        ...(decision.next ? { next: decision.next } : {}),
      };
    }
    let stillRequired = false;
    try {
      if (live.daemonStopped || sink.isClosed()) {
        return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
      }
      stillRequired = sink.getSetting<boolean>('remote.requireStepUpForMutations', false) === true;
    } catch {
      if (live.daemonStopped || sink.isClosed()) {
        return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
      }
      stillRequired = true;
    }
    if (!live.remoteAccessService && stillRequired) {
      return {
        ok: false,
        code: 'STEP_UP_REQUIRED',
        refusalCode: 'no-credentials-registered',
        ...describeStepUpRefusal('no-credentials-registered'),
        message: 'Step-up is required for relayed mutations, but mod-remote-access is disabled.',
        status: 428,
      };
    }
    const postRid = live.relayReachabilityController?.rendezvousId ?? undefined;
    if (postRid !== activeRid) {
      return {
        ok: false,
        code: 'STEP_UP_REQUIRED',
        refusalCode: 'binding-mismatch',
        ...describeStepUpRefusal('binding-mismatch'),
        message: 'Daemon relay identity rotated during step-up verification; mint a fresh challenge and retry.',
        status: 428,
      };
    }
    return null;
  };

  return {
    url,
    reqOrigin,
    allowedCorsOrigin,
    isRelayedContext,
    isHttpsRequest,
    originCheckOpts,
    withCors,
    resolveClientIp,
    isAllowedForRequest,
    classifyRequestTransport,
    evaluateHttpRouteStepUp,
    evaluateDaemonStepUp,
  };
}
