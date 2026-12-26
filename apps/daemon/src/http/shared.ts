import { fileSizeText, type RiskClass } from '@goodvibes/contracts';
import type { RemoteAccessService } from '@goodvibes/mod-remote-access';
import { roomForGrowing } from '@goodvibes/sandbox';
import {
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
  type AuthPrincipal,
  type RequestTransportKind,
  type SessionScopeLookup,
} from '../auth-principals.ts';
import type { DaemonContext } from '../daemon-context.ts';
import { needsPasskey, passkeyHolder } from '../passkey-gate.ts';
import { readAllowedRemoteOrigins } from '../remote-origins.ts';
import type { HttpRequestContext } from './loopback-uid.ts';

export { MAX_RPC_BODY_BYTES } from '@goodvibes/contracts';

/** What a service may send in one webhook: GitHub up to 25 MB, WhatsApp up to 3 MB. */
export const MAX_WEBHOOK_BODY_BYTES = 25 * 1024 * 1024;

export class BodyTooLargeError extends Error {
  readonly maxBytes: number;
  constructor(maxBytes: number, message = 'Request body exceeds limit') {
    super(message);
    this.name = 'BodyTooLargeError';
    this.maxBytes = maxBytes;
  }
}

/** `check` refuses with an error how many bytes were announced or have come. */
async function readRequestBytes(req: Request, check: (bytes: number) => void): Promise<Buffer> {
  const cl = Number.parseInt(req.headers.get('content-length') ?? '0', 10);
  if (Number.isFinite(cl)) check(cl);
  if (!req.body) {
    const buf = Buffer.from(await req.arrayBuffer());
    check(buf.byteLength);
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
      try {
        check(total);
      } catch (err) {
        await reader.cancel().catch(() => {});
        throw err;
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { /* ignore */ }
  }
  return Buffer.concat(chunks, total);
}

export const readBoundedRequestBytes = (req: Request, maxBytes: number): Promise<Buffer> =>
  readRequestBytes(req, (bytes) => {
    if (bytes > maxBytes) throw new BodyTooLargeError(maxBytes);
  });

export async function readBoundedRequestText(req: Request, maxBytes: number): Promise<string> {
  return (await readBoundedRequestBytes(req, maxBytes)).toString('utf8');
}

/** Reads a body of any size that there is memory for. */
export async function readRequestText(req: Request): Promise<string> {
  const hasRoom = roomForGrowing();
  const body = await readRequestBytes(req, (bytes) => {
    if (!hasRoom(bytes)) throw new BodyTooLargeError(bytes, `This request has ${fileSizeText(bytes)} or more, too much for the memory that is free.`);
  });
  return body.toString('utf8');
}

/** What a slow reader of a stream has not taken yet. The reply is written on meanwhile, and none of it is lost. */
export class UnreadPieces {
  private pieces: Uint8Array[] = [];
  private next = 0;
  private bytes = 0;
  private readonly hasRoom = roomForGrowing();

  get isEmpty(): boolean {
    return this.next === this.pieces.length;
  }

  /** `false` when there is no memory left for what waits. */
  add(piece: Uint8Array): boolean {
    this.pieces.push(piece);
    this.bytes += piece.byteLength;
    return this.hasRoom(this.bytes);
  }

  take(): Uint8Array | undefined {
    const piece = this.pieces[this.next];
    if (piece === undefined) return undefined;
    this.next += 1;
    this.bytes -= piece.byteLength;
    if (this.next * 2 > this.pieces.length) {
      this.pieces = this.pieces.slice(this.next);
      this.next = 0;
    }
    return piece;
  }

  clear(): void {
    this.pieces = [];
    this.next = 0;
    this.bytes = 0;
  }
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

export type StepUpScope = 'off' | 'relay' | 'all-remote';

/**
 * Resolve the effective 3-way passkey step-up scope (`off` | `relay` | `all-remote`).
 * - If `remote.stepUpScope` is explicitly configured to one of the 3 valid values, it wins
 *   (including `'off'`, even if legacy `remote.requireStepUpForMutations` was previously `true`).
 * - Backward compatibility: if `remote.stepUpScope` is unset and `remote.requireStepUpForMutations === true`,
 *   treats the effective scope as `'relay'`; otherwise defaults to `'off'`.
 */
export function resolveEffectiveStepUpScope(sink: {
  getSetting<T>(key: string, fallback: T): T;
}): StepUpScope {
  const rawScope = sink.getSetting<unknown>('remote.stepUpScope', undefined);
  if (rawScope === 'off' || rawScope === 'relay' || rawScope === 'all-remote') {
    return rawScope;
  }
  const legacyRequire = sink.getSetting<unknown>('remote.requireStepUpForMutations', false);
  return legacyRequire === true ? 'relay' : 'off';
}

export function shouldRequireStepUpForTransport(
  scope: StepUpScope,
  transport: { readonly isRelayed: boolean; readonly isRemoteNonLoopback: boolean },
): boolean {
  if (scope === 'off') return false;
  if (scope === 'relay') return transport.isRelayed;
  return transport.isRelayed || transport.isRemoteNonLoopback;
}

const remoteNonLoopbackWsData = new WeakSet<object>();

export function markWsDataRemoteNonLoopback(wsData: object): void {
  remoteNonLoopbackWsData.add(wsData);
}

export function isWsDataRemoteNonLoopback(wsData: {
  readonly isRelayed?: boolean | undefined;
  readonly transport?: RequestTransportKind | undefined;
  readonly allowedOrigin?: string | undefined;
}): boolean {
  if (wsData.isRelayed === true) return true;
  if (remoteNonLoopbackWsData.has(wsData)) return true;
  if (wsData.transport === 'remote-unpaired') return true;
  if (wsData.allowedOrigin) {
    try {
      const hostName = new URL(wsData.allowedOrigin).hostname;
      if (hostName && !isLoopbackHostName(hostName) && hostName !== 'tauri.localhost') {
        return true;
      }
    } catch {
      // ignore unparseable origin
    }
  }
  return false;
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
  readonly isRemoteNonLoopback: boolean;
  readonly isHttpsRequest: boolean;
  readonly originCheckOpts: OriginCheckOptions;
  readonly withCors: (resp: Response) => Response;
  readonly resolveClientIp: () => string;
  readonly isAllowedForRequest: (authViaCookie: boolean, allowSameOriginGet?: boolean) => boolean;
  readonly classifyRequestTransport: (authRes: { readonly principal: AuthPrincipal; readonly viaCookie: boolean }) => RequestTransportKind;
  readonly shouldRequireStepUp: (isRelayed: boolean) => boolean;
  readonly evaluateHttpRouteStepUp: (input: {
    readonly principal: AuthPrincipal;
    readonly bindingMethod: string;
    readonly bindingPath: string;
    readonly assertionHeader: string | undefined;
    readonly validatedOrigin: string | null;
    readonly boundPort: number;
    readonly isRelayed?: boolean | undefined;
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
    readonly isRelayed?: boolean | undefined;
  }) => Promise<StepUpDenial | null>;
}

/** For whoever has tried too often, beside the `retry-after` header that programs read. */
export function tryAgainIn(seconds: number): string {
  return `Try again in ${seconds} ${seconds === 1 ? 'second' : 'seconds'}.`;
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
  const remoteOriginList = readAllowedRemoteOrigins(sink);
  const trustProxy = sink.getSetting<unknown>('remote.trustProxy', false) === true;
  const isRelayedContext = requestRelayedStorage.getStore() === true;
  const hasRemoteProxyHeader =
    FORWARDING_HEADERS.some((h) => req.headers.has(h))
    || req.headers.has('cf-connecting-ip')
    || req.headers.has('cf-access-jwt-assertion')
    || req.headers.has('cf-ray')
    || req.headers.has('tailscale-user-login');
  const reqHostHeader = req.headers.get('host');
  const reqIsLoopbackHost = reqHostHeader === null ? true : isLoopbackHostName(parseHostHeaderHostname(reqHostHeader));
  const isDirectLoopback =
    !isRelayedContext
    && !hasRelayedHeader(req.headers)
    && isLoopbackAddress(httpCtx.remoteAddress)
    && !hasRemoteProxyHeader
    && reqIsLoopbackHost;
  const isRemoteNonLoopback = !isDirectLoopback;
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

  const shouldRequireStepUp = (isRelayed: boolean): boolean => {
    let scope: StepUpScope = 'off';
    try {
      scope = resolveEffectiveStepUpScope(sink);
    } catch {
      if (live.daemonStopped || sink.isClosed()) {
        return false;
      }
      scope = 'all-remote';
    }
    return shouldRequireStepUpForTransport(scope, { isRelayed, isRemoteNonLoopback });
  };

  const evaluateHttpRouteStepUp: HttpRequestHelpers['evaluateHttpRouteStepUp'] = async (input) => {
    if (live.daemonStopped || sink.isClosed()) {
      return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
    }
    const effectiveIsRelayed = input.isRelayed ?? (isRelayedContext || hasRelayedHeader(req.headers));
    let scope: StepUpScope = 'off';
    try {
      scope = resolveEffectiveStepUpScope(sink);
    } catch {
      if (live.daemonStopped || sink.isClosed()) {
        return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
      }
      scope = 'all-remote';
    }
    if (!shouldRequireStepUpForTransport(scope, { isRelayed: effectiveIsRelayed, isRemoteNonLoopback })) {
      return null;
    }
    if (!isMutatingMethod(input.bindingMethod)) {
      return null;
    }
    const transportLabel = effectiveIsRelayed ? 'relayed mutations' : 'remote mutations';
    if (!live.remoteAccessService) {
      const guidance = describeStepUpRefusal('no-credentials-registered');
      return {
        ok: false,
        code: 'STEP_UP_REQUIRED',
        refusalCode: 'no-credentials-registered',
        nextAction: guidance.nextAction,
        next: guidance.next,
        message: `Step-up is required for ${transportLabel}, but mod-remote-access is disabled.`,
        status: 428,
      };
    }
    const { expectedOrigins, expectedRpId } = auth.resolveStepUpWebAuthnExpectations(input.boundPort, input.validatedOrigin);
    const principalId = passkeyHolder(input.principal);
    const activeRid = effectiveIsRelayed ? (live.relayReachabilityController?.rendezvousId ?? undefined) : undefined;
    let decision: Awaited<ReturnType<RemoteAccessService['stepUp']['evaluateStepUp']>>;
    try {
      decision = await live.remoteAccessService.stepUp.evaluateStepUp({
        viaRelay: effectiveIsRelayed,
        remoteTransport: !effectiveIsRelayed && isRemoteNonLoopback,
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
      stillRequired = shouldRequireStepUpForTransport(resolveEffectiveStepUpScope(sink), {
        isRelayed: effectiveIsRelayed,
        isRemoteNonLoopback,
      });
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
        message: `Step-up is required for ${transportLabel}, but mod-remote-access is disabled.`,
        status: 428,
      };
    }
    if (effectiveIsRelayed) {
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
    }
    return null;
  };

  const evaluateDaemonStepUp: HttpRequestHelpers['evaluateDaemonStepUp'] = async (input) => {
    if (live.daemonStopped || sink.isClosed()) {
      return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
    }
    const effectiveIsRelayed = input.isRelayed ?? (isRelayedContext || hasRelayedHeader(req.headers));
    let scope: StepUpScope = 'off';
    try {
      scope = resolveEffectiveStepUpScope(sink);
    } catch {
      if (live.daemonStopped || sink.isClosed()) {
        return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
      }
      scope = 'all-remote';
    }
    if (!shouldRequireStepUpForTransport(scope, { isRelayed: effectiveIsRelayed, isRemoteNonLoopback })) {
      return null;
    }
    // Bootstrap exemption: allow remote callers to mint a step-up challenge without deadlock
    if (input.methodName === 'stepup.challenge.mint') {
      return null;
    }
    const meta = registry.listMethods().find((m) => m.method === input.methodName);
    if (!meta) return null; // Let registry.invoke return 404 METHOD_NOT_FOUND
    const riskClass = meta.riskClass as RiskClass;
    const principalId = passkeyHolder(input.principal);
    if (!needsPasskey({ method: input.methodName, riskClass, params: input.params, holder: principalId }, live)) {
      return null;
    }
    // Preserve 403 FORBIDDEN precedence when the principal lacks authorization for this RPC
    const authzDenied = auth.authorizeDaemonRpc(input.principal, input.methodName, riskClass);
    if (authzDenied) {
      return { ok: false, code: 'FORBIDDEN', message: authzDenied, status: 403 };
    }
    const transportLabel = effectiveIsRelayed ? 'relayed mutations' : 'remote mutations';
    if (!live.remoteAccessService) {
      const guidance = describeStepUpRefusal('no-credentials-registered');
      return {
        ok: false,
        code: 'STEP_UP_REQUIRED',
        refusalCode: 'no-credentials-registered',
        nextAction: guidance.nextAction,
        next: guidance.next,
        message: `Step-up is required for ${transportLabel}, but mod-remote-access is disabled.`,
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
    const activeRid = effectiveIsRelayed ? (live.relayReachabilityController?.rendezvousId ?? undefined) : undefined;
    let decision: Awaited<ReturnType<RemoteAccessService['stepUp']['evaluateStepUp']>>;
    try {
      decision = await live.remoteAccessService.stepUp.evaluateStepUp({
        viaRelay: effectiveIsRelayed,
        remoteTransport: !effectiveIsRelayed && isRemoteNonLoopback,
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
      stillRequired = shouldRequireStepUpForTransport(resolveEffectiveStepUpScope(sink), {
        isRelayed: effectiveIsRelayed,
        isRemoteNonLoopback,
      });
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
        message: `Step-up is required for ${transportLabel}, but mod-remote-access is disabled.`,
        status: 428,
      };
    }
    if (effectiveIsRelayed) {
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
    }
    return null;
  };

  return {
    url,
    reqOrigin,
    allowedCorsOrigin,
    isRelayedContext,
    isRemoteNonLoopback,
    isHttpsRequest,
    originCheckOpts,
    withCors,
    resolveClientIp,
    isAllowedForRequest,
    classifyRequestTransport,
    shouldRequireStepUp,
    evaluateHttpRouteStepUp,
    evaluateDaemonStepUp,
  };
}
