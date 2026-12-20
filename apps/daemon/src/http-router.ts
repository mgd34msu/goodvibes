import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join, resolve, sep } from 'node:path';
import { z } from 'zod';
import { compactWireIds } from '@goodvibes/client-runtime';
import {
  EventDomainSchema,
  getEventDomain,
  type EventDomain,
  type EventEnvelope,
  type ModuleHttpRequest,
  type PermissionMode,
  type RiskClass,
} from '@goodvibes/contracts';
import { parseGitHubWebhookEvent } from '@goodvibes/forge-github';
import type { JudgmentPort } from '@goodvibes/judgment';
import { WebSocketOutbox } from '@goodvibes/kernel';
import type { CiCheckRun } from '@goodvibes/mod-ci-watch';
import {
  callNeedsStepUp,
  describeStepUpRefusal,
  isMutatingMethod,
  RELAY_CODE_HEADER,
  STEP_UP_ASSERTION_HEADER,
  type RemoteAccessService,
} from '@goodvibes/mod-remote-access';
import { extractOutgoingTaintSpecForTool } from '@goodvibes/policy';
import { redactLocalText } from '@goodvibes/redaction';
import { resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import { createUniversalHttpMcpHandler, PLUGIN_CHANNEL_WEBHOOK_PREFIX } from '@goodvibes/tools-core';
import {
  authorizePrincipalSessionScope,
  createSessionScopeLookup,
  FORWARDING_HEADERS,
  hasRelayedHeader,
  isAllowedWsOrigin,
  isLoopbackAddress,
  isLoopbackHostName,
  isPeerPrincipal,
  isRelayedHttpRequest,
  isRestrictedDevicePrincipal,
  isSessionScopedPrincipal,
  makeRoomForSessionEntry,
  parseHostHeaderHostname,
  PEER_DENIED_EVENT_DOMAINS,
  relayStepUpVerifiedStorage,
  requestOriginStorage,
  requestPrincipalStorage,
  requestRelayedStorage,
  requestRpcTransportStorage,
  requestTransportStorage,
  RESTRICTED_DEVICE_DENIED_EVENT_DOMAINS,
  sanitizeEventEnvelopeForPrincipal,
  sanitizeSnapshotForPrincipal,
  securityHeaders,
  toPrincipalIdempotencyScope,
  toPrincipalKey,
  type ActiveLiveWsClient,
  type ActiveSseClient,
  type AuthPrincipal,
  type DeviceAuthKind,
  type RequestTransportKind,
  type WsData,
} from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import {
  sanitizeModuleHttpRouteHeaders,
  sanitizePluginChannelWebhookHeaders,
} from './plugin-loader.ts';
import {
  createPreviewTunnelSession,
  hasPreviewTunnelScope,
  previewTunnelRequiresStepUp,
  validatePreviewTunnelRequest,
} from './preview-tunnel.ts';

export const MAX_RPC_BODY_BYTES = 2 * 1024 * 1024;
export const LOCAL_BOOTSTRAP_HEADER = 'x-goodvibes-local-bootstrap';
export const LOCAL_BOOTSTRAP_META_NAME = 'gv-local-bootstrap';

function constantTimeEqualUtf8(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function isProcLoopbackIp(hexIp: string, isV6: boolean): boolean {
  if (!isV6) {
    return hexIp.length === 8 && (hexIp.endsWith('7F') || hexIp.startsWith('7F'));
  }
  if (hexIp === '00000000000000000000000001000000' || hexIp === '00000000000000000000000000000001') {
    return true;
  }
  return (
    hexIp.length === 32
    && (hexIp.startsWith('0000000000000000FFFF0000') || hexIp.startsWith('00000000000000000000FFFF'))
    && (hexIp.endsWith('7F') || hexIp.slice(24, 26) === '7F')
  );
}

/**
 * On Linux, verify via `/proc/net/tcp` and `/proc/net/tcp6` that an incoming loopback TCP
 * connection belongs to the same OS UID as the daemon process, blocking cross-user local
 * privilege escalation and different-UID port-forwarders.
 *
 * Fails CLOSED when OS-level peer-UID verification is unavailable (non-Linux hosts where
 * `/proc/net/tcp*` does not exist), or on Linux when `remotePort` is missing, `/proc/net/tcp*`
 * is unreadable, or no matching loopback socket row is found (callers fall back to explicit
 * bearer-token login).
 */
export function isLoopbackPeerSameUid(
  remoteAddress: string,
  remotePort: number | undefined,
  boundPort: number,
  opts?: {
    readonly platform?: NodeJS.Platform | undefined;
    readonly myUid?: number | undefined;
    readonly readProcFile?: ((path: string) => string) | undefined;
  },
): boolean {
  const platform = opts?.platform ?? process.platform;
  if (platform !== 'linux') {
    return false;
  }
  const myUid = opts?.myUid ?? (typeof process.getuid === 'function' ? process.getuid() : undefined);
  if (myUid === undefined) {
    return false;
  }
  if (!remotePort || remotePort <= 0 || !boundPort || boundPort <= 0 || !isLoopbackAddress(remoteAddress)) {
    return false;
  }
  const readProc = opts?.readProcFile ?? ((path: string) => readFileSync(path, 'utf8'));
  const wantLocalPortHex = remotePort.toString(16).toUpperCase().padStart(4, '0');
  const wantRemPortHex = boundPort.toString(16).toUpperCase().padStart(4, '0');
  const tables: ReadonlyArray<{ readonly path: string; readonly isV6: boolean }> = [
    { path: '/proc/net/tcp', isV6: false },
    { path: '/proc/net/tcp6', isV6: true },
  ];
  for (const table of tables) {
    let raw: string;
    try {
      raw = readProc(table.path);
    } catch {
      continue;
    }
    const lines = raw.split('\n');
    for (let i = 1; i < lines.length; i += 1) {
      const line = lines[i]?.trim();
      if (!line) continue;
      const parts = line.split(/\s+/);
      if (parts.length < 8) continue;
      if (parts[3] === '0A' || parts[3] === '06') continue; // LISTEN or TIME_WAIT socket
      const localParts = parts[1]?.split(':');
      const remParts = parts[2]?.split(':');
      if (!localParts || localParts.length !== 2 || !remParts || remParts.length !== 2) continue;
      const localIp = localParts[0]!.toUpperCase();
      const localPort = localParts[1]!.toUpperCase();
      const remIp = remParts[0]!.toUpperCase();
      const remPort = remParts[1]!.toUpperCase();
      if (
        localPort === wantLocalPortHex
        && remPort === wantRemPortHex
        && isProcLoopbackIp(localIp, table.isV6)
        && isProcLoopbackIp(remIp, table.isV6)
      ) {
        const socketUid = Number.parseInt(parts[7]!, 10);
        if (Number.isFinite(socketUid)) {
          return socketUid === myUid;
        }
        return false;
      }
    }
  }
  return false;
}

function injectLocalBootstrapMeta(html: string, bootstrapToken: string): string {
  const metaTag = `<meta name="${LOCAL_BOOTSTRAP_META_NAME}" content="${bootstrapToken}">`;
  const closeHeadRe = /<\/head>/i;
  if (closeHeadRe.test(html)) {
    return html.replace(closeHeadRe, `${metaTag}</head>`);
  }
  const openHeadRe = /<head[^>]*>/i;
  if (openHeadRe.test(html)) {
    return html.replace(openHeadRe, (m) => `${m}${metaTag}`);
  }
  return `${metaTag}${html}`;
}

export interface HttpRequestContext {
  readonly boundPort: number;
  readonly remoteAddress: string;
  readonly remotePort?: number | undefined;
  readonly upgradeWs?: ((r: Request, opts: { readonly headers?: Record<string, string> | undefined; readonly data: WsData }) => boolean) | undefined;
}

export interface DaemonHttpRouter {
  readonly universalHttpMcp: ReturnType<typeof createUniversalHttpMcpHandler>;
  readonly handleHttpRequest: (
    req: Request,
    httpCtx: HttpRequestContext,
  ) => Response | Promise<Response | undefined> | undefined;
  readonly createBunServer: () => ReturnType<typeof Bun.serve<WsData>>;
}

const PairRedeemSchema = z.object({
  code: z.string().trim().min(4).max(128),
  deviceName: z.string().trim().min(1).max(120),
  principalId: z.string().trim().min(1).max(120),
});

export function createDaemonHttpRouter(daemon: DaemonContext): DaemonHttpRouter {
  const {
    version: DAEMON_VERSION,
    host,
    requestedPort,
    dataDir,
    token,
    options,
    clockNow,
    managedPolicy,
    secrets,
    sink,
    policy,
    tools,
    registry,
    fleet,
    pluginHost,
    exposure,
    live,
    auth,
    activePreviewTunnels,
    activeRemotePowerIds,
    githubWebhookDeduplicator,
    codeIndexSchedulers,
    hasOsContainment,
    secretValuesProvider,
    screenUntrustedContent,
    handleCiFailure,
  } = daemon;

  const sessionScopeLookup = createSessionScopeLookup(sink, fleet);

  // Universal HTTP MCP endpoint (Streamable HTTP `/mcp`, `/api/mcp` + MCP 2024-11-05 HTTP+SSE `/mcp/sse`, `/mcp/messages`)
  // Strictly owner-only: paired devices and peer links must use scoped `/api/rpc` & `/ws` subject to `peerCeiling`.
  const mcpSseClosers = new WeakMap<Request, () => void>();
  const mcpSseCleanups = new WeakMap<Request, () => void>();
  const validMcpRiskClasses = new Set<RiskClass>(['read', 'write', 'exec', 'network', 'admin']);
  const universalHttpMcp = createUniversalHttpMcpHandler({
    tools,
    workspaceRoot: process.cwd(),
    secretValuesProvider,
    exposure,
    taintLedger: policy.taintLedger,
    requireOsContainment: () => policy.requiresOsContainment(),
    isAllowedHost: auth.isAllowedMcpHost,
    isAllowedOrigin: auth.isAllowedMcpOrigin,
    get judgmentPort(): JudgmentPort | undefined {
      return live.currentJudgmentPort;
    },
    resolveOwnerKey: (req) => {
      const principal = auth.resolveRequestPrincipal(req, false);
      if (!principal || principal.kind !== 'owner') return undefined;
      return 'owner';
    },
    isRequestStillAuthorized: (req) => {
      if (req.signal.aborted) return false;
      if (live.daemonStopped) return false;
      const liveAuth = auth.resolveRequestAuth(req);
      if (!liveAuth || liveAuth.principal.kind !== 'owner') return false;
      if (!auth.isCookieSessionAlive(liveAuth.cookieId)) return false;
      if (auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false }) !== null) return false;
      return true;
    },
    isStreamAlive: (req) => {
      const closeTrackedSse = (): false => {
        mcpSseClosers.get(req)?.();
        return false;
      };
      if (req.signal.aborted || live.daemonStopped) return closeTrackedSse();
      const liveAuth = auth.resolveRequestAuth(req);
      if (!liveAuth || liveAuth.principal.kind !== 'owner') {
        return closeTrackedSse();
      }
      if (!auth.isCookieSessionAlive(liveAuth.cookieId)) {
        return closeTrackedSse();
      }
      if (auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false }) !== null) {
        return closeTrackedSse();
      }
      return true;
    },
    onStreamClose: (req) => {
      mcpSseCleanups.get(req)?.();
    },
    policyCheck: async (req) => {
      const riskClass: RiskClass = validMcpRiskClasses.has(req.riskClass as RiskClass)
        ? (req.riskClass as RiskClass)
        : 'admin';
      const argsRec = req.args && typeof req.args === 'object' && !Array.isArray(req.args)
        ? (req.args as Record<string, unknown>)
        : {};
      const cmd = typeof argsRec['command'] === 'string' ? argsRec['command'] : undefined;
      const targetPaths: string[] = [];
      for (const k of ['path', 'dir', 'cwd']) {
        const v = argsRec[k];
        if (typeof v === 'string' && v.trim()) targetPaths.push(v);
      }
      const sid = req.sessionId ?? 'daemon-http-mcp';
      const mode = sink.getSetting<PermissionMode>('permissions.mode', 'ask');
      const mcpTaintSpec = extractOutgoingTaintSpecForTool(req.toolName, argsRec);
      const mcpOwnerEmail = live.ownerProfileStore?.get()?.email?.trim();
      const dec = await policy.evaluate({
        sessionId: sid,
        workspaceRoot: process.cwd(),
        toolName: req.toolName,
        riskClass,
        summary: `HTTP MCP ${req.toolName}`,
        mode,
        goodvibesHomes: [dataDir],
        sandboxed: hasOsContainment(),
        rawInput: argsRec,
        ...(mcpTaintSpec && Object.keys(mcpTaintSpec.outgoingFields).length > 0 ? { outgoingFields: mcpTaintSpec.outgoingFields } : {}),
        ...(mcpTaintSpec && mcpTaintSpec.exactMatchFields.length > 0 ? { exactMatchFields: mcpTaintSpec.exactMatchFields } : {}),
        ...(mcpTaintSpec && mcpTaintSpec.stripQuotedFields.length > 0 ? { stripQuotedFields: mcpTaintSpec.stripQuotedFields } : {}),
        ...(mcpOwnerEmail ? { ownerAddresses: [mcpOwnerEmail] } : {}),
        ...(cmd ? { command: cmd } : {}),
        ...(targetPaths.length > 0 ? { targetPaths } : {}),
      });
      return {
        allowed: dec.action === 'allow',
        reason: dec.reason,
        ...(dec.action !== 'deny' && dec.isolateNetwork !== undefined ? { isolateNetwork: dec.isolateNetwork } : {}),
      };
    },
    onToolResult: ({ toolName, args, result, workspaceRoot: wsRoot }) => {
      if (!result.ok) return;
      if (toolName === 'write' || toolName === 'edit' || toolName === 'multi_edit' || toolName === 'undo_edit') {
        const reindexInput = toolName === 'undo_edit' && result.summary ? { path: result.summary } : args;
        codeIndexSchedulers.get(resolve(wsRoot))?.notifyToolWrite(reindexInput);
        const argPath = args && typeof args === 'object' && !Array.isArray(args)
          && typeof (args as Record<string, unknown>)['path'] === 'string'
          ? (args as Record<string, unknown>)['path'] as string
          : undefined;
        const writtenRel = toolName === 'undo_edit' ? (result.summary ?? argPath) : (argPath ?? result.summary);
        if (writtenRel) live.watchersRegistry?.noteOwnWrite(resolve(wsRoot, writtenRel));
      }
    },
  });

  // Sliding-window failed-attempt rate limiter for POST /api/pair/redeem (10 failures / 60s per client, bounded to 10k IPs)
  const pairFailTimestamps = new Map<string, number[]>();
  const MAX_PAIR_TRACKED_IPS = 10_000;
  const recordPairFailure = (clientKey: string, nowMs: number): void => {
    const existing = pairFailTimestamps.get(clientKey);
    if (existing) {
      // Refresh LRU insertion order on touch
      pairFailTimestamps.delete(clientKey);
    } else if (pairFailTimestamps.size >= MAX_PAIR_TRACKED_IPS) {
      for (const [k, list] of pairFailTimestamps.entries()) {
        if (list.every((ts) => nowMs - ts >= 60_000)) pairFailTimestamps.delete(k);
        if (pairFailTimestamps.size < MAX_PAIR_TRACKED_IPS) break;
      }
      if (pairFailTimestamps.size >= MAX_PAIR_TRACKED_IPS) {
        const oldestKey = pairFailTimestamps.keys().next().value;
        if (oldestKey !== undefined) pairFailTimestamps.delete(oldestKey);
      }
    }
    const latestFails = (existing ?? []).filter((ts) => nowMs - ts < 60_000);
    latestFails.push(nowMs);
    pairFailTimestamps.set(clientKey, latestFails);
  };

  // Bounded LRU sliding-window per-IP rate limiter for unauthenticated webhook routes (60 req / 60s, max 10k IPs)
  const WEBHOOK_RATE_LIMIT_MAX_REQUESTS = 60;
  const WEBHOOK_RATE_LIMIT_WINDOW_MS = 60_000;
  const WEBHOOK_RATE_LIMIT_MAX_IPS = 10_000;
  const createBoundedPerIpRateLimiter = (
    maxRequests: number,
    windowMs: number,
    maxTrackedIps: number,
  ) => {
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
  };
  const pluginChannelWebhookRateLimiter = createBoundedPerIpRateLimiter(
    WEBHOOK_RATE_LIMIT_MAX_REQUESTS,
    WEBHOOK_RATE_LIMIT_WINDOW_MS,
    WEBHOOK_RATE_LIMIT_MAX_IPS,
  );
  const githubWebhookRateLimiter = createBoundedPerIpRateLimiter(
    WEBHOOK_RATE_LIMIT_MAX_REQUESTS,
    WEBHOOK_RATE_LIMIT_WINDOW_MS,
    WEBHOOK_RATE_LIMIT_MAX_IPS,
  );
  const publicModuleWebhookRateLimiter = createBoundedPerIpRateLimiter(
    WEBHOOK_RATE_LIMIT_MAX_REQUESTS,
    WEBHOOK_RATE_LIMIT_WINDOW_MS,
    WEBHOOK_RATE_LIMIT_MAX_IPS,
  );

  // Per-daemon-boot cryptographically random nonce injected ONLY into loopback-served WebUI HTML
  // (never persisted, never served on non-loopback/proxied/relayed requests) and required on `POST /api/local-session`.
  const localSessionBootstrapToken = randomBytes(24).toString('base64url');
  // Track single-use WS tickets minted via relayed `POST /api/ws-ticket` after WebAuthn step-up
  // succeeded, bound to the active relay rendezvous ID at mint time so browsers connecting to
  // `GET /api/preview/tunnel` with `gv-ticket.<ticket>` can satisfy step-up without custom WS headers.
  const stepUpVerifiedWsTickets = new Map<string, string | undefined>();

  const canUseLocalSessionBootstrap = (
    req: Request,
    httpCtx: HttpRequestContext,
    isRelayed: boolean,
  ): boolean => {
    const hasForwardingHeader = FORWARDING_HEADERS.some((h) => req.headers.has(h));
    if (
      !isLoopbackHostName(host)
      || !isLoopbackAddress(httpCtx.remoteAddress)
      || hasForwardingHeader
      || isRelayed
      || hasRelayedHeader(req.headers)
    ) {
      return false;
    }
    if (sink.getSetting<boolean>('daemon.localSessionAutoLogin', true) === false) {
      return false;
    }
    return isLoopbackPeerSameUid(httpCtx.remoteAddress, httpCtx.remotePort, httpCtx.boundPort);
  };

  const handleHttpRequest = (
    req: Request,
    httpCtx: HttpRequestContext,
  ): Response | Promise<Response | undefined> | undefined => {
    if (live.daemonStopped || sink.isClosed()) {
      return new Response('Service Unavailable', { status: 503 });
    }
    const url = new URL(req.url);
    const allowedRemoteOrigins = sink.getSetting<unknown>('remote.allowedOrigins', []);
    const remoteOriginList = Array.isArray(allowedRemoteOrigins)
      ? allowedRemoteOrigins.filter((o): o is string => typeof o === 'string')
      : [];
    const trustProxy = sink.getSetting<unknown>('remote.trustProxy', false) === true;
    const isRelayedContext = requestRelayedStorage.getStore() === true;
    const isHttpsRequest = url.protocol === 'https:' || (trustProxy && !isRelayedContext && req.headers.get('x-forwarded-proto')?.trim().toLowerCase() === 'https');
    const originCheckOpts = {
      boundPort: httpCtx.boundPort,
      boundHost: host,
      allowedRemoteOrigins: remoteOriginList,
    };
    const reqOrigin = req.headers.get('origin')?.trim() || null;
    const allowedCorsOrigin = reqOrigin && isAllowedWsOrigin(reqOrigin, { ...originCheckOpts, requireOrigin: true })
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
    const isMcpPathname =
      url.pathname === '/mcp'
      || url.pathname === '/mcp/sse'
      || url.pathname === '/mcp/messages'
      || url.pathname === '/api/mcp'
      || url.pathname === '/api/mcp/sse'
      || url.pathname === '/api/mcp/messages';
    if (req.method === 'OPTIONS' && (url.pathname === '/health' || url.pathname.startsWith('/api/') || isMcpPathname)) {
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
            ? 'Authorization, Content-Type, Accept, Last-Event-ID, Mcp-Session-Id, MCP-Protocol-Version, X-GoodVibes-StepUp-Assertion, X-GoodVibes-Relay-Code'
            : 'Authorization, Content-Type, X-Idempotency-Key, Last-Event-ID, X-GoodVibes-StepUp-Assertion, X-GoodVibes-Relay-Code',
          ...(isMcpPathname ? { 'Access-Control-Expose-Headers': 'Mcp-Session-Id' } : {}),
          'Access-Control-Max-Age': '600',
          Vary: 'Origin',
        },
      });
    }
    if (url.pathname === '/health') {
      return withCors(Response.json({ ok: true, version: DAEMON_VERSION, cursor: sink.getCurrentSeq() }));
    }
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
        if (authRes.principal.kind === 'device') return 'paired-channel';
        const hasRelayCode = Boolean(req.headers.get(RELAY_CODE_HEADER)?.trim());
        if (relayStepUpVerifiedStorage.getStore() === true || hasRelayCode) {
          return 'paired-channel';
        }
        return 'remote-unpaired';
      }
      if (authRes.principal.kind === 'device') return 'paired-channel';
      const rawAddr = httpCtx.remoteAddress;
      const hasForwardingHeader = FORWARDING_HEADERS.some((h) => req.headers.has(h));
      const hostHeader = req.headers.get('host');
      const isLoopbackHost = hostHeader === null ? true : isLoopbackHostName(parseHostHeaderHostname(hostHeader));
      const isDirectLoopback = isLoopbackAddress(rawAddr) && !hasForwardingHeader && isLoopbackHost;
      if (!isDirectLoopback && !isHttpsRequest) return 'remote-unpaired';
      return authRes.viaCookie || Boolean(req.headers.get('origin')) ? 'local-webui' : 'local-cli';
    };
    const evaluateHttpRouteStepUp = async (input: {
      readonly principal: AuthPrincipal;
      readonly bindingMethod: string;
      readonly bindingPath: string;
      readonly assertionHeader: string | undefined;
      readonly validatedOrigin: string | null;
      readonly boundPort: number;
    }): Promise<{
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly status: number;
      readonly refusalCode?: string | undefined;
      readonly nextAction?: string | undefined;
      readonly next?: readonly string[] | undefined;
    } | null> => {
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
      const principalId = input.principal.kind === 'owner' ? 'owner' : input.principal.deviceId;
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
    const evaluateDaemonStepUp = async (input: {
      readonly principal: AuthPrincipal;
      readonly methodName: string;
      readonly params: unknown;
      readonly bindingMethod: string;
      readonly bindingPath: string;
      readonly assertionHeader: string | undefined;
      readonly validatedOrigin: string | null;
      readonly boundPort: number;
    }): Promise<{
      readonly ok: false;
      readonly code: string;
      readonly message: string;
      readonly status: number;
      readonly refusalCode?: string | undefined;
      readonly nextAction?: string | undefined;
      readonly next?: readonly string[] | undefined;
    } | null> => {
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
      const principalId = input.principal.kind === 'owner' ? 'owner' : input.principal.deviceId;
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
    if (url.pathname === '/api/ws-ticket' && req.method === 'POST') {
      const syncAuthRes = auth.resolveRequestAuth(req);
      const needsAsyncCfAuth = !syncAuthRes && !auth.hasExplicitBearerAuth(req.headers) && req.headers.has('cf-access-jwt-assertion');
      return (async () => {
        const authRes = needsAsyncCfAuth ? await auth.resolveRequestAuthAsync(req) : syncAuthRes;
        if (!authRes) return withCors(Response.json({ ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 }));
        if (!isAllowedForRequest(authRes.viaCookie)) {
          return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 }));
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
        if (reqIsRelayed && relayStepUpVerifiedStorage.getStore() !== true) {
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
          stepUpVerifiedOnTicketMint = sink.getSetting<boolean>('remote.requireStepUpForMutations', false) === true;
        } else if (reqIsRelayed && relayStepUpVerifiedStorage.getStore() === true) {
          stepUpVerifiedOnTicketMint = sink.getSetting<boolean>('remote.requireStepUpForMutations', false) === true;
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
        if (stepUpVerifiedWsTickets.size > auth.MAX_WS_TICKETS) {
          for (const k of stepUpVerifiedWsTickets.keys()) {
            if (!auth.wsTickets.has(k)) stepUpVerifiedWsTickets.delete(k);
          }
        }
        if (stepUpVerifiedOnTicketMint) {
          stepUpVerifiedWsTickets.set(ticket, live.relayReachabilityController?.rendezvousId ?? undefined);
        }
        return withCors(
          Response.json(
            { ok: true, ticket, expiresAt },
            { status: 200, headers: { 'cache-control': 'no-store', ...securityHeaders() } },
          ),
        );
      })();
    }
    if (url.pathname === '/api/logout' && req.method === 'POST') {
      const authRes = auth.resolveRequestAuth(req);
      const cookieId = auth.readCookieValue(req, 'gv_session');
      if (!isAllowedForRequest(Boolean(cookieId))) {
        return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 }));
      }
      const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
      if (badRelayCode) return withCors(badRelayCode);
      if (cookieId) {
        auth.browserSessions.delete(cookieId);
        auth.revokeCookieConnections(cookieId);
      }
      if (!authRes && !cookieId) {
        return withCors(Response.json({ ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 }));
      }
      const secureAttr = isHttpsRequest ? '; Secure' : '';
      return withCors(
        Response.json(
          { ok: true },
          {
            status: 200,
            headers: {
              'cache-control': 'no-store',
              'set-cookie': `gv_session=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0${secureAttr}`,
              ...securityHeaders(),
            },
          },
        ),
      );
    }
    if (url.pathname === '/api/local-session' && req.method === 'POST') {
      const isRelayed = requestRelayedStorage.getStore() === true || hasRelayedHeader(req.headers);
      const hostHeader = req.headers.get('host');
      const localReqOrigin = req.headers.get('origin');
      const secFetchSite = req.headers.get('sec-fetch-site');
      const secFetchMode = req.headers.get('sec-fetch-mode');
      const secFetchDest = req.headers.get('sec-fetch-dest');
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
        && constantTimeEqualUtf8(presentedBootstrap, localSessionBootstrapToken);
      if (
        !canUseLocalSessionBootstrap(req, httpCtx, isRelayed)
        || !originMatchesSelfLoopback
        || secFetchSite !== 'same-origin'
        || secFetchMode !== 'cors'
        || secFetchDest !== 'empty'
        || !bootstrapTokenValid
        || !ct.startsWith('application/json')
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
      });
      const secureAttr = isHttpsRequest ? '; Secure' : '';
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
    }
    if (url.pathname === '/api/browser-session' && req.method === 'POST') {
      const syncAuthRes = auth.resolveRequestAuth(req);
      const needsAsyncCfAuth = !syncAuthRes && !auth.hasExplicitBearerAuth(req.headers) && req.headers.has('cf-access-jwt-assertion');
      return (async () => {
        const authRes = needsAsyncCfAuth ? await auth.resolveRequestAuthAsync(req) : syncAuthRes;
        if (!authRes) return withCors(Response.json({ ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 }));
        if (!isAllowedForRequest(authRes.viaCookie)) {
          return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 }));
        }
        const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
        if (badRelayCode) return withCors(badRelayCode);
        const reqTransport = classifyRequestTransport(authRes);
        const reqIsRelayed = isRelayedHttpRequest(req.headers, reqTransport);
        if (req.signal.aborted) {
          return withCors(new Response('Client Closed Request', { status: 499 }));
        }
        let liveAuth = authRes;
        if (reqIsRelayed && relayStepUpVerifiedStorage.getStore() !== true) {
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
        });
        const secureAttr = isHttpsRequest ? '; Secure' : '';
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
      })();
    }
    if (url.pathname === '/api/pair/redeem' && req.method === 'POST') {
      if (managedPolicy?.limits?.allowRemoteAccess === false) {
        return withCors(Response.json({
          ok: false,
          code: 'MANAGED_POLICY_DENIED',
          message: `Managed policy (${managedPolicy.organization}) prohibits remote access pairing.`,
        }, { status: 403 }));
      }
      if (!live.remoteAccessService) {
        return withCors(Response.json({ ok: false, code: 'MODULE_DISABLED', message: 'Remote access module is not enabled' }, { status: 404 }));
      }
      if (!isAllowedWsOrigin(req.headers.get('origin'), originCheckOpts)) {
        return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 }));
      }
      const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
      if (badRelayCode) return withCors(badRelayCode);
      const ct = (req.headers.get('content-type') ?? '').toLowerCase();
      if (!ct.startsWith('application/json')) {
        return withCors(Response.json({ ok: false, code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json' }, { status: 415 }));
      }
      const clientIp = resolveClientIp();
      const nowMs = Date.now();
      const existingFails = pairFailTimestamps.get(clientIp);
      const initialFails = (existingFails ?? []).filter((ts) => nowMs - ts < 60_000);
      if (initialFails.length >= 10) {
        // Keep actively rate-limited IPs hot in LRU order
        pairFailTimestamps.delete(clientIp);
        pairFailTimestamps.set(clientIp, initialFails);
        return withCors(Response.json({ ok: false, code: 'RATE_LIMITED', message: 'Too many failed pairing attempts; retry later' }, { status: 429 }));
      }
      const pairContentLength = Number.parseInt(req.headers.get('content-length') ?? '0', 10);
      if (Number.isFinite(pairContentLength) && pairContentLength > 16 * 1024) {
        recordPairFailure(clientIp, nowMs);
        return withCors(Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Pairing payload too large' }, { status: 413 }));
      }
      if (req.signal.aborted) {
        return withCors(new Response('Client Closed Request', { status: 499 }));
      }
      return req.text().then(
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
            recordPairFailure(clientIp, Date.now());
            return withCors(Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Pairing payload too large' }, { status: 413 }));
          }
          let parsedJson: unknown;
          try {
            parsedJson = JSON.parse(rawText);
          } catch {
            recordPairFailure(clientIp, Date.now());
            return withCors(Response.json({ ok: false, code: 'INVALID_JSON', message: 'Malformed JSON body' }, { status: 400 }));
          }
          const validated = PairRedeemSchema.safeParse(parsedJson);
          if (!validated.success) {
            recordPairFailure(clientIp, Date.now());
            return withCors(Response.json({ ok: false, code: 'INVALID_PARAMS', message: validated.error.issues.map((i) => i.message).join('; ') }, { status: 400 }));
          }
          const checkNow = Date.now();
          const currentFails = (pairFailTimestamps.get(clientIp) ?? []).filter((ts) => checkNow - ts < 60_000);
          if (currentFails.length >= 10) {
            pairFailTimestamps.set(clientIp, currentFails);
            return withCors(Response.json({ ok: false, code: 'RATE_LIMITED', message: 'Too many failed pairing attempts; retry later' }, { status: 429 }));
          }
          const preRedeemBadRelay = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
          if (preRedeemBadRelay) return withCors(preRedeemBadRelay);
          try {
            const redeemed = live.remoteAccessService.redeemPairingCode(validated.data);
            pairFailTimestamps.delete(clientIp);
            try { daemon.syncClusterDevices(); } catch { /* ignore */ }
            return withCors(Response.json({ ok: true, ...redeemed }, { status: 200, headers: { 'cache-control': 'no-store', ...securityHeaders() } }));
          } catch (err) {
            recordPairFailure(clientIp, Date.now());
            return withCors(Response.json({ ok: false, code: 'PAIRING_FAILED', message: err instanceof Error ? err.message : String(err) }, { status: 401 }));
          }
        },
        () => {
          if (req.signal.aborted) {
            return withCors(new Response('Client Closed Request', { status: 499 }));
          }
          recordPairFailure(clientIp, Date.now());
          return withCors(Response.json({ ok: false, code: 'INVALID_BODY', message: 'Failed to read request body' }, { status: 400 }));
        },
      );
    }
    if (url.pathname === '/ws') {
      const syncAuthRes = auth.resolveRequestAuth(req);
      const protoHeader = req.headers.get('sec-websocket-protocol') ?? '';
      const protos = protoHeader.split(',').map((s) => s.trim()).filter(Boolean);
      const ticketProto = protos.find((p) => p.startsWith('gv-ticket.'));
      let ticketEntry: ReturnType<typeof auth.wsTickets.get>;
      if (ticketProto) {
        const ticketVal = ticketProto.slice('gv-ticket.'.length);
        ticketEntry = auth.wsTickets.get(ticketVal);
        auth.wsTickets.delete(ticketVal); // Strictly single-use even when cookie/Bearer auth is also present
        stepUpVerifiedWsTickets.delete(ticketVal);
      }
      const finishWsUpgrade = (initialAuthRes: ReturnType<typeof auth.resolveRequestAuth>): Response | undefined => {
        let authRes = initialAuthRes;
        if (!authRes && !auth.hasExplicitBearerAuth(req.headers) && ticketEntry && ticketEntry.expiresAt > clockNow() && ticketEntry.origin === reqOrigin) {
          const cookieStillValid = !ticketEntry.cookieId
            || (() => {
              const s = auth.browserSessions.get(ticketEntry.cookieId);
              return Boolean(s && clockNow() <= s.expiresAt);
            })();
          const p = cookieStillValid ? auth.revalidateStoredPrincipal(ticketEntry) : null;
          if (p) {
            authRes = {
              principal: p,
              viaCookie: Boolean(ticketEntry.cookieId),
              rawToken: ticketEntry.rawToken,
              authSource: ticketEntry.authSource,
              ...(ticketEntry.cookieId ? { cookieId: ticketEntry.cookieId } : {}),
            };
          }
        }
        if (!authRes) return new Response('Unauthorized', { status: 401 });
        if (!isAllowedForRequest(authRes.viaCookie)) {
          return new Response('Forbidden Origin', { status: 403 });
        }
        const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
        if (badRelayCode) return badRelayCode;
        const presentedRelayCode = req.headers.get(RELAY_CODE_HEADER)?.trim() || undefined;
        const negotiatedSubprotocol = protos.includes('goodvibes-v4') ? 'goodvibes-v4' : undefined;
        const compactWireParam = url.searchParams.get('compact')?.trim().toLowerCase();
        const compactWire = compactWireParam === '1' || compactWireParam === 'true';
        const wsTransport = classifyRequestTransport(authRes);
        const wsIsRelayed = isRelayedHttpRequest(req.headers, wsTransport);
        if (!httpCtx.upgradeWs) {
          return new Response('WebSocket upgrade not supported on this transport', { status: 400 });
        }
        const upgraded = httpCtx.upgradeWs(req, {
          ...(negotiatedSubprotocol ? { headers: { 'Sec-WebSocket-Protocol': negotiatedSubprotocol } } : {}),
          data: {
            principal: authRes.principal,
            rawToken: authRes.rawToken,
            ...(authRes.authSource ? { authSource: authRes.authSource } : {}),
            ...(authRes.cookieId ? { cookieId: authRes.cookieId } : {}),
            ...(presentedRelayCode ? { presentedRelayCode } : {}),
            transport: wsTransport,
            isRelayed: wsIsRelayed,
            ...(compactWire ? { compactWire: true } : {}),
            ...(allowedCorsOrigin ? { allowedOrigin: allowedCorsOrigin } : {}),
            boundPort: httpCtx.boundPort,
          },
        });
        return upgraded ? undefined : new Response('WebSocket upgrade failed', { status: 400 });
      };
      const needsAsyncCfAuth = !syncAuthRes && !ticketEntry && !auth.hasExplicitBearerAuth(req.headers) && req.headers.has('cf-access-jwt-assertion');
      if (needsAsyncCfAuth) {
        return (async () => finishWsUpgrade(await auth.resolveRequestAuthAsync(req)))();
      }
      return finishWsUpgrade(syncAuthRes);
    }
    if (url.pathname === '/api/events' && req.method === 'GET') {
      const syncAuthRes = auth.resolveRequestAuth(req);
      const needsAsyncCfAuth = !syncAuthRes && !auth.hasExplicitBearerAuth(req.headers) && req.headers.has('cf-access-jwt-assertion');
      const finishSseRequest = (authRes: ReturnType<typeof auth.resolveRequestAuth>): Response => {
        if (!authRes) return withCors(new Response('Unauthorized', { status: 401 }));
        if (!isAllowedForRequest(authRes.viaCookie, true)) {
          return withCors(new Response('Forbidden Origin', { status: 403 }));
        }
        const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
        if (badRelayCode) return withCors(badRelayCode);
        const ssePresentedRelayCode = req.headers.get(RELAY_CODE_HEADER)?.trim() || undefined;
        const principal = authRes.principal;
        const denied = auth.authorizeDaemonRpc(principal, 'shell.snapshot', 'read');
        if (denied) return withCors(new Response(denied, { status: 403 }));

        const compactWireParam = url.searchParams.get('compact')?.trim().toLowerCase();
        const compactWire = compactWireParam === '1' || compactWireParam === 'true';
        const encodeSsePayload = (payload: unknown): string =>
          JSON.stringify(compactWire ? compactWireIds(payload) : payload);

        const requestedSessionFilter = url.searchParams.get('sessionId')?.trim() || undefined;
        if (principal.sessionId && requestedSessionFilter && requestedSessionFilter !== principal.sessionId) {
          return withCors(
            Response.json(
              { ok: false, code: 'FORBIDDEN', message: `Continuation token is scoped to session "${principal.sessionId}"` },
              { status: 403 },
            ),
          );
        }
        const sessionFilter = principal.sessionId ?? requestedSessionFilter;
        const rawDomains = url.searchParams.get('domains')?.trim();
        let domainFilter: ReadonlySet<EventDomain> | undefined;
        if (rawDomains) {
          const parsedDomains: EventDomain[] = [];
          for (const part of rawDomains.split(',')) {
            const candidate = part.trim();
            if (!candidate) continue;
            const checked = EventDomainSchema.safeParse(candidate);
            if (!checked.success) {
              return withCors(
                Response.json(
                  { ok: false, code: 'INVALID_PARAMS', message: `Unknown event domain: "${candidate}"` },
                  { status: 400 },
                ),
              );
            }
            parsedDomains.push(checked.data);
          }
          if (parsedDomains.length > 0) domainFilter = new Set<EventDomain>(parsedDomains);
        }
        const isPeerSse = isPeerPrincipal(principal);
        const isRestrictedSse = isRestrictedDevicePrincipal(principal);
        if (isPeerSse && domainFilter) {
          for (const d of domainFilter) {
            if (PEER_DENIED_EVENT_DOMAINS.has(d)) {
              return withCors(
                Response.json(
                  { ok: false, code: 'FORBIDDEN', message: `Peer links cannot subscribe to restricted event domain "${d}"` },
                  { status: 403 },
                ),
              );
            }
          }
        }
        if (isRestrictedSse && domainFilter) {
          for (const d of domainFilter) {
            if (RESTRICTED_DEVICE_DENIED_EVENT_DOMAINS.has(d)) {
              return withCors(
                Response.json(
                  { ok: false, code: 'FORBIDDEN', message: `Device lacks admin scope to subscribe to restricted event domain "${d}"` },
                  { status: 403 },
                ),
              );
            }
          }
        }

        const lastEventHeader = req.headers.get('last-event-id');
        const sinceRaw = lastEventHeader?.trim() || url.searchParams.get('sinceSeq')?.trim() || '0';
        const sinceSeq = Math.max(0, Number.parseInt(sinceRaw, 10) || 0);
        const encoder = new TextEncoder();
        let cleanup = (): void => {};

        const stream = new ReadableStream<Uint8Array>({
          start(controller) {
            let closed = false;
            const enqueueText = (text: string): void => {
              if (closed) return;
              // Drop stalled SSE clients once byte-bounded ReadableStream queue fills past 4 MiB HWM
              if (controller.desiredSize !== null && controller.desiredSize <= 0) {
                cleanup();
                try { controller.close(); } catch { /* already closed */ }
                return;
              }
              try {
                controller.enqueue(encoder.encode(text));
              } catch {
                cleanup();
              }
            };
            let currentPrincipal: AuthPrincipal = principal;
            const revalidateSsePrincipal = (): AuthPrincipal | null => {
              if (closed) return null;
              if (!auth.isCookieSessionAlive(authRes.cookieId)) {
                clientHandle.close();
                return null;
              }
              const liveSsePrincipal = auth.revalidateStoredPrincipal({
                rawToken: authRes.rawToken,
                principal: currentPrincipal,
                authSource: authRes.authSource,
              });
              if (!liveSsePrincipal) {
                clientHandle.close();
                return null;
              }
              if (ssePresentedRelayCode && !auth.isPresentedRelayCodeActive(ssePresentedRelayCode)) {
                clientHandle.close();
                return null;
              }
              currentPrincipal = liveSsePrincipal;
              clientHandle.principal = liveSsePrincipal;
              return liveSsePrincipal;
            };
            const sendEvent = (env: EventEnvelope): boolean => {
              const liveSsePrincipal = revalidateSsePrincipal();
              if (!liveSsePrincipal) return false;
              if (sessionFilter && env.sessionId && env.sessionId !== sessionFilter) return false;
              if (domainFilter && !domainFilter.has(getEventDomain(env.event))) return false;
              const sanitizedEnv = sanitizeEventEnvelopeForPrincipal(env, liveSsePrincipal);
              if (!sanitizedEnv) return false;
              const idLine = sanitizedEnv.seq > 0 ? `id: ${sanitizedEnv.seq}\n` : '';
              enqueueText(`event: event\n${idLine}data: ${encodeSsePayload(sanitizedEnv)}\n\n`);
              return !closed;
            };

            const clientHandle: ActiveSseClient = {
              ...(principal.kind === 'device'
                ? { deviceId: principal.deviceId, authKind: (isPeerSse ? 'peer' : 'device') as DeviceAuthKind }
                : {}),
              ...(authRes.cookieId ? { cookieId: authRes.cookieId } : {}),
              ...(ssePresentedRelayCode ? { relayCode: ssePresentedRelayCode } : {}),
              principal: currentPrincipal,
              revalidatePrincipal: revalidateSsePrincipal,
              sendCustomEvent: (envelope: Readonly<Record<string, unknown>>): boolean => {
                if (!revalidateSsePrincipal()) return false;
                enqueueText(`event: event\ndata: ${encodeSsePayload(envelope)}\n\n`);
                return !closed;
              },
              close: () => {
                if (closed) return;
                cleanup();
                try { controller.close(); } catch { /* already closed */ }
              },
            };

            let unsubDurable = (): void => {};
            let unsubLive = (): void => {};
            let keepAlive: ReturnType<typeof setInterval> | null = null;
            const onAbort = (): void => { clientHandle.close(); };

            cleanup = (): void => {
              if (closed) return;
              closed = true;
              auth.activeSseClients.delete(clientHandle);
              unsubDurable();
              unsubLive();
              if (keepAlive) {
                clearInterval(keepAlive);
                keepAlive = null;
              }
              req.signal.removeEventListener('abort', onAbort);
            };

            if (req.signal.aborted) {
              cleanup();
              try { controller.close(); } catch { /* already closed */ }
              return;
            }

            auth.activeSseClients.add(clientHandle);
            req.signal.addEventListener('abort', onAbort, { once: true });

            if (!auth.isCookieSessionAlive(authRes.cookieId)) {
              clientHandle.close();
              return;
            }
            if (ssePresentedRelayCode) {
              if (!live.remoteAccessService) {
                clientHandle.close();
                return;
              }
              live.remoteAccessService.revokeExpiredPairingRelayCodes();
              if (!live.remoteAccessService.relayCodes.isCodeActive(ssePresentedRelayCode)) {
                clientHandle.close();
                return;
              }
            }

            if (sinceSeq <= 0) {
              const snap = sanitizeSnapshotForPrincipal(sink.getShellSnapshot(), principal);
              enqueueText(`event: snapshot\nid: ${snap.cursor}\ndata: ${encodeSsePayload(snap)}\n\n`);
            } else {
              const replay = sink.readEventsSince(sinceSeq, sessionFilter);
              if (replay.gap) {
                enqueueText(`event: gap\ndata: ${JSON.stringify({ expectedSeq: sinceSeq + 1, currentSeq: sink.getCurrentSeq() })}\n\n`);
                const snap = sanitizeSnapshotForPrincipal(sink.getShellSnapshot(), principal);
                enqueueText(`event: snapshot\nid: ${snap.cursor}\ndata: ${encodeSsePayload(snap)}\n\n`);
              } else {
                let wroteAny = false;
                for (const env of replay.events) {
                  if (closed) break;
                  if (sendEvent(env)) wroteAny = true;
                }
                if (!wroteAny && !closed) {
                  enqueueText(': connected\n\n');
                }
              }
            }

            if (closed) return;
            unsubDurable = sink.subscribe((env) => { sendEvent(env); });
            unsubLive = sink.subscribeLiveDelta((env) => { sendEvent(env); });
            keepAlive = setInterval(() => {
              if (authRes.cookieId) {
                const entry = auth.browserSessions.get(authRes.cookieId);
                if (!entry || clockNow() > entry.expiresAt || !auth.revalidateStoredPrincipal(entry)) {
                  if (entry) auth.browserSessions.delete(authRes.cookieId);
                  auth.revokeCookieConnections(authRes.cookieId);
                  clientHandle.close();
                  return;
                }
              } else if (!auth.revalidateStoredPrincipal(authRes)) {
                clientHandle.close();
                return;
              }
              if (ssePresentedRelayCode) {
                if (!live.remoteAccessService) {
                  clientHandle.close();
                  return;
                }
                live.remoteAccessService.revokeExpiredPairingRelayCodes();
                if (!live.remoteAccessService.relayCodes.isCodeActive(ssePresentedRelayCode)) {
                  clientHandle.close();
                  return;
                }
              }
              enqueueText(': keepalive\n\n');
            }, 20_000);
            (keepAlive as unknown as { unref?: () => void }).unref?.();
          },
          cancel() {
            cleanup();
          },
        }, new ByteLengthQueuingStrategy({ highWaterMark: 4 * 1024 * 1024 }));

        return withCors(
          new Response(stream, {
            status: 200,
            headers: {
              'Content-Type': 'text/event-stream; charset=utf-8',
              'Cache-Control': 'no-cache, no-transform',
              Connection: 'keep-alive',
              'X-Accel-Buffering': 'no',
              ...securityHeaders(),
            },
          }),
        );
      };
      if (needsAsyncCfAuth) {
        return (async () => finishSseRequest(await auth.resolveRequestAuthAsync(req)))();
      }
      return finishSseRequest(syncAuthRes);
    }
    if (isMcpPathname) {
      const syncAuthRes = auth.resolveRequestAuth(req);
      const needsAsyncCfAuth = !syncAuthRes && !auth.hasExplicitBearerAuth(req.headers) && req.headers.has('cf-access-jwt-assertion');
      return (async () => {
        const authRes = needsAsyncCfAuth ? await auth.resolveRequestAuthAsync(req) : syncAuthRes;
        if (!authRes) return withCors(new Response('Unauthorized', { status: 401 }));
        if (!isAllowedForRequest(authRes.viaCookie, req.method === 'GET')) {
          return withCors(new Response('Forbidden Origin', { status: 403 }));
        }
        const principal = authRes.principal;
        if (principal.kind !== 'owner') {
          return withCors(new Response('Forbidden: MCP operator endpoint requires owner authentication', { status: 403 }));
        }
        const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
        if (badRelayCode) return withCors(badRelayCode);
        const presentedRelayCode = req.headers.get(RELAY_CODE_HEADER)?.trim() || undefined;
        const reqTransport = classifyRequestTransport(authRes);
        const reqIsRelayed = isRelayedHttpRequest(req.headers, reqTransport);
        if (req.signal.aborted) {
          return withCors(new Response('Client Closed Request', { status: 499 }));
        }
        let liveAuth = authRes;
        if (reqIsRelayed && isMutatingMethod(req.method) && relayStepUpVerifiedStorage.getStore() !== true) {
          const assertionHeader = req.headers.get(STEP_UP_ASSERTION_HEADER)
            ?? req.headers.get('x-goodvibes-step-up-assertion')
            ?? undefined;
          const stepUpBlock = await evaluateHttpRouteStepUp({
            principal: liveAuth.principal,
            bindingMethod: req.method.toUpperCase(),
            bindingPath: url.pathname,
            assertionHeader,
            validatedOrigin: allowedCorsOrigin,
            boundPort: httpCtx.boundPort,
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
          if (!auth.isSameAuthContinuity(authRes, postStepUpAuth) || postStepUpAuth.principal.kind !== 'owner') {
            return withCors(new Response('Unauthorized', { status: 401 }));
          }
          const postStepUpBadRelay = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
          if (postStepUpBadRelay) return withCors(postStepUpBadRelay);
          liveAuth = postStepUpAuth;
        }
        // Bind verified async auth (including Cloudflare Access JWT with expiry/email claims) onto req.headers
        // so universalHttpMcp's sync re-validation callbacks re-check live expiry/revocation without rejecting CF JWTs.
        auth.bindResolvedAuthToHeaders(req.headers, liveAuth);
        const livePrincipal = liveAuth.principal;
        if (req.method === 'GET') {
          const streamAbort = new AbortController();
          const combinedSignal = AbortSignal.any([req.signal, streamAbort.signal]);
          const mcpReq = new Request(req, { signal: combinedSignal });
          auth.bindResolvedAuthToHeaders(mcpReq.headers, liveAuth);
          let cleaned = false;
          const cleanupMcpSse = (): void => {
            if (cleaned) return;
            cleaned = true;
            mcpSseClosers.delete(mcpReq);
            mcpSseCleanups.delete(mcpReq);
            auth.activeSseClients.delete(mcpSseClient);
            req.signal.removeEventListener('abort', cleanupMcpSse);
            streamAbort.signal.removeEventListener('abort', cleanupMcpSse);
          };
          const mcpSseClient = {
            ...(liveAuth.cookieId ? { cookieId: liveAuth.cookieId } : {}),
            ...(presentedRelayCode ? { relayCode: presentedRelayCode } : {}),
            close: () => {
              cleanupMcpSse();
              if (!streamAbort.signal.aborted) {
                streamAbort.abort();
              }
            },
          };
          mcpSseClosers.set(mcpReq, () => mcpSseClient.close());
          mcpSseCleanups.set(mcpReq, cleanupMcpSse);
          auth.activeSseClients.add(mcpSseClient);
          req.signal.addEventListener('abort', cleanupMcpSse, { once: true });
          streamAbort.signal.addEventListener('abort', cleanupMcpSse, { once: true });
          try {
            const resp = await requestPrincipalStorage.run(livePrincipal, () =>
              requestTransportStorage.run('remote-unpaired', () =>
                requestRelayedStorage.run(reqIsRelayed, () =>
                  requestOriginStorage.run(allowedCorsOrigin, () => universalHttpMcp.handle(mcpReq)),
                ),
              ),
            );
            const contentType = (resp.headers.get('content-type') ?? '').toLowerCase();
            if (!contentType.includes('text/event-stream') || req.signal.aborted || streamAbort.signal.aborted) {
              cleanupMcpSse();
            } else {
              const relayCodeRevoked = presentedRelayCode
                ? !auth.isPresentedRelayCodeActive(presentedRelayCode)
                : false;
              if (!auth.isCookieSessionAlive(liveAuth.cookieId) || relayCodeRevoked) {
                mcpSseClient.close();
              }
            }
            return withCors(resp);
          } catch (err) {
            cleanupMcpSse();
            throw err;
          }
        }
        const resp = await requestPrincipalStorage.run(livePrincipal, () =>
          requestTransportStorage.run('remote-unpaired', () =>
            requestRelayedStorage.run(reqIsRelayed, () =>
              requestOriginStorage.run(allowedCorsOrigin, () => universalHttpMcp.handle(req)),
            ),
          ),
        );
        return withCors(resp);
      })();
    }
    if (url.pathname === '/api/rpc' && req.method === 'POST') {
      const syncAuthRes = auth.resolveRequestAuth(req);
      const needsAsyncCfAuth = !syncAuthRes && !auth.hasExplicitBearerAuth(req.headers) && req.headers.has('cf-access-jwt-assertion');
      if (!syncAuthRes && !needsAsyncCfAuth) return withCors(new Response('Unauthorized', { status: 401 }));
      const headerIdempotencyKey = req.headers.get('x-idempotency-key') ?? undefined;
      if (req.signal.aborted) {
        return withCors(new Response('Client Closed Request', { status: 499 }));
      }
      return (async () => {
        const authRes = needsAsyncCfAuth ? await auth.resolveRequestAuthAsync(req) : syncAuthRes;
        if (!authRes) return withCors(new Response('Unauthorized', { status: 401 }));
        if (!isAllowedForRequest(authRes.viaCookie)) {
          return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 }));
        }
        const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
        if (badRelayCode) return withCors(badRelayCode);
        const cl = Number.parseInt(req.headers.get('content-length') ?? '0', 10);
        if (Number.isFinite(cl) && cl > MAX_RPC_BODY_BYTES) {
          return withCors(Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'RPC body exceeds limit' }, { status: 413 }));
        }
        let rawText: string;
        try {
          rawText = await req.text();
        } catch {
          if (req.signal.aborted) {
            return withCors(new Response('Client Closed Request', { status: 499 }));
          }
          return withCors(Response.json({ ok: false, code: 'INVALID_BODY', message: 'Failed to read request body' }, { status: 400 }));
        }
        if (req.signal.aborted) {
          return withCors(new Response('Client Closed Request', { status: 499 }));
        }
        if (live.daemonStopped) {
          return withCors(new Response('Service Unavailable', { status: 503 }));
        }
        const postBodyAuth = needsAsyncCfAuth ? await auth.resolveRequestAuthAsync(req) : auth.resolveRequestAuth(req);
        if (!auth.isSameAuthContinuity(authRes, postBodyAuth)) {
          return withCors(new Response('Unauthorized', { status: 401 }));
        }
        let liveAuth = postBodyAuth;
        const postBodyBadRelay = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
        if (postBodyBadRelay) return withCors(postBodyBadRelay);
        if (Buffer.byteLength(rawText, 'utf8') > MAX_RPC_BODY_BYTES) {
          return withCors(Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'RPC body exceeds limit' }, { status: 413 }));
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(rawText);
        } catch {
          return withCors(Response.json({ ok: false, code: 'INVALID_JSON', message: 'Malformed JSON body' }, { status: 400 }));
        }
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          return withCors(Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'RPC payload must be a JSON object' }, { status: 400 }));
        }
        const rec = parsed as Record<string, unknown>;
        const methodName = rec['method'];
        if (typeof methodName !== 'string' || methodName.length === 0) {
          return withCors(Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'method must be a non-empty string' }, { status: 400 }));
        }
        if (rec['idempotencyKey'] !== undefined && typeof rec['idempotencyKey'] !== 'string') {
          return withCors(Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'idempotencyKey must be a string' }, { status: 400 }));
        }
        const idempotencyKey = (rec['idempotencyKey'] as string | undefined) ?? headerIdempotencyKey;
        const rawParams = rec['params'];
        const cleanParams =
          rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams) && '_stepUpAssertion' in (rawParams as Record<string, unknown>)
            ? (() => {
                const { _stepUpAssertion: _ignored, ...rest } = rawParams as Record<string, unknown>;
                return rest;
              })()
            : rawParams;
        const legacyParamAssertion =
          rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)
          && typeof (rawParams as Record<string, unknown>)['_stepUpAssertion'] === 'string'
            ? ((rawParams as Record<string, unknown>)['_stepUpAssertion'] as string)
            : undefined;
        // Enforce single-session continuation scoping BEFORE WebAuthn step-up so out-of-scope calls
        // immediately fail closed with 403 Forbidden rather than prompting 428 Step-Up Required.
        const preStepUpScopeDenied = authorizePrincipalSessionScope(
          liveAuth.principal,
          methodName,
          cleanParams,
          sessionScopeLookup,
        );
        if (preStepUpScopeDenied) {
          return withCors(
            Response.json(
              { ok: false, code: 'FORBIDDEN', message: preStepUpScopeDenied },
              { status: 403 },
            ),
          );
        }
        let reqTransport = classifyRequestTransport(liveAuth);
        let reqIsRelayed = isRelayedHttpRequest(req.headers, reqTransport);
        if (reqIsRelayed && relayStepUpVerifiedStorage.getStore() !== true) {
          const assertionHeader = req.headers.get(STEP_UP_ASSERTION_HEADER)
            ?? req.headers.get('x-goodvibes-step-up-assertion')
            ?? (typeof rec['stepUpAssertion'] === 'string' ? rec['stepUpAssertion'] : legacyParamAssertion);
          const stepUpBlock = await evaluateDaemonStepUp({
            principal: liveAuth.principal,
            methodName,
            params: cleanParams,
            bindingMethod: 'POST',
            bindingPath: `/api/rpc/${methodName}`,
            assertionHeader,
            validatedOrigin: allowedCorsOrigin,
            boundPort: httpCtx.boundPort,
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
            return withCors(new Response('Unauthorized', { status: 401 }));
          }
          const postStepUpBadRelay = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
          if (postStepUpBadRelay) return withCors(postStepUpBadRelay);
          liveAuth = postStepUpAuth;
          reqTransport = classifyRequestTransport(liveAuth);
          reqIsRelayed = isRelayedHttpRequest(req.headers, reqTransport);
        }
        const livePrincipal = liveAuth.principal;
        const sessionScopeDenied = authorizePrincipalSessionScope(
          livePrincipal,
          methodName,
          cleanParams,
          sessionScopeLookup,
        );
        if (sessionScopeDenied) {
          return withCors(
            Response.json(
              { ok: false, code: 'FORBIDDEN', message: sessionScopeDenied },
              { status: 403 },
            ),
          );
        }
        const res = await requestPrincipalStorage.run(livePrincipal, () =>
          requestTransportStorage.run(reqTransport, () =>
            requestRpcTransportStorage.run('http', () =>
              requestRelayedStorage.run(reqIsRelayed, () =>
                requestOriginStorage.run(allowedCorsOrigin, () =>
                  registry.invoke(
                    methodName,
                    cleanParams,
                    idempotencyKey,
                    (method, riskClass) => auth.authorizeDaemonRpc(livePrincipal, method, riskClass),
                    toPrincipalIdempotencyScope(livePrincipal),
                  ),
                ),
              ),
            ),
          ),
        );
        return withCors(Response.json(res, { status: res.ok ? 200 : res.status }));
      })();
    }
    if (url.pathname === '/api/preview/tunnel' && req.method === 'GET') {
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
        if (stepUpVerifiedWsTickets.has(ticketVal)) {
          ticketWasStepUpVerified = true;
          ticketStepUpRid = stepUpVerifiedWsTickets.get(ticketVal);
          stepUpVerifiedWsTickets.delete(ticketVal);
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
        const activeRid = live.relayReachabilityController?.rendezvousId ?? undefined;
        const stepUpAlreadyVerified =
          relayStepUpVerifiedStorage.getStore() === true
          || (usedTicketAuth && ticketWasStepUpVerified && ticketStepUpRid === activeRid);
        let requireStepUpForMutations = false;
        try {
          requireStepUpForMutations = sink.getSetting<boolean>('remote.requireStepUpForMutations', false) === true;
        } catch {
          if (live.daemonStopped || sink.isClosed()) {
            return withCors(new Response('Service Unavailable', { status: 503 }));
          }
          requireStepUpForMutations = true;
        }
        let liveAuth = authRes;
        if (
          previewTunnelRequiresStepUp({
            isRelayed: wsIsRelayed,
            requireStepUpForMutations,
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
        const upgraded = httpCtx.upgradeWs(req, {
          ...(negotiatedSubprotocol ? { headers: { 'Sec-WebSocket-Protocol': negotiatedSubprotocol } } : {}),
          data: {
            kind: 'preview-tunnel',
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
          },
        });
        return upgraded ? undefined : new Response('WebSocket upgrade failed', { status: 400 });
      };
      if (needsAsyncCfAuth) {
        return (async () => finishPreviewUpgrade(await auth.resolveRequestAuthAsync(req)))();
      }
      return finishPreviewUpgrade(syncAuthRes);
    }
    if (url.pathname === '/api/preview/http' && req.method === 'GET') {
      const MAX_PREVIEW_HTTP_BODY_BYTES = 16 * 1024 * 1024;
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
      return (async () => {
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
        const targetUrl = `http://${targetHost}:${validation.target.port}${trimmedPath}`;
        const timeoutAc = new AbortController();
        const timeoutTimer = setTimeout(() => timeoutAc.abort(), 15_000);
        (timeoutTimer as unknown as { unref?: () => void }).unref?.();
        const fetchSignal = AbortSignal.any([req.signal, timeoutAc.signal]);
        try {
          const upstream = await fetch(targetUrl, {
            method: 'GET',
            redirect: 'manual',
            signal: fetchSignal,
            headers: {
              accept: req.headers.get('accept') ?? '*/*',
            },
          });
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
          if (!upstream.body) {
            return withPreviewSandbox(new Response(null, { status: upstream.status, headers: outHeaders }));
          }
          const reader = upstream.body.getReader();
          const chunks: Uint8Array[] = [];
          let totalBytes = 0;
          try {
            while (true) {
              const { done, value } = await reader.read();
              if (done) break;
              if (!value || value.byteLength === 0) continue;
              totalBytes += value.byteLength;
              if (totalBytes > MAX_PREVIEW_HTTP_BODY_BYTES) {
                await reader.cancel().catch(() => {});
                return withPreviewSandbox(
                  Response.json(
                    { ok: false, code: 'PREVIEW_RESPONSE_TOO_LARGE', message: 'Preview response exceeded 16 MiB limit' },
                    { status: 502 },
                  ),
                );
              }
              chunks.push(value);
            }
          } finally {
            try { reader.releaseLock(); } catch { /* ignore */ }
          }
          const bodyBytes = new Uint8Array(totalBytes);
          let offset = 0;
          for (const chunk of chunks) {
            bodyBytes.set(chunk, offset);
            offset += chunk.byteLength;
          }
          return withPreviewSandbox(new Response(bodyBytes, { status: upstream.status, headers: outHeaders }));
        } catch (err) {
          if (req.signal.aborted) {
            return withPreviewSandbox(new Response('Client Closed Request', { status: 499 }));
          }
          return withPreviewSandbox(
            Response.json(
              { ok: false, code: 'PREVIEW_UPSTREAM_ERROR', message: err instanceof Error ? err.message : 'Preview upstream request failed' },
              { status: 502 },
            ),
          );
        } finally {
          clearTimeout(timeoutTimer);
        }
      })();
    }
    if (url.pathname === '/api/webhooks/github' && req.method === 'POST') {
      const rateCheck = githubWebhookRateLimiter.consume(resolveClientIp(), clockNow());
      if (!rateCheck.allowed) {
        return withCors(
          Response.json(
            { ok: false, code: 'RATE_LIMITED', message: 'Too many GitHub webhook requests; retry later' },
            {
              status: 429,
              headers: {
                'Retry-After': String(rateCheck.retryAfterSec),
                'cache-control': 'no-store',
                ...securityHeaders(),
              },
            },
          ),
        );
      }
      const cl = Number.parseInt(req.headers.get('content-length') ?? '0', 10);
      if (Number.isFinite(cl) && cl > MAX_RPC_BODY_BYTES) {
        return withCors(
          Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Webhook body exceeds limit' }, { status: 413 }),
        );
      }
      return (async () => {
        const webhookSecret =
          (await secrets.resolveRefAsync('GITHUB_WEBHOOK_SECRET'))
          ?? (await secrets.resolveRefAsync('github.webhookSecret'));
        if (!webhookSecret) {
          return withCors(
            Response.json(
              { ok: false, code: 'WEBHOOK_UNCONFIGURED', message: 'GitHub webhook secret is not configured' },
              { status: 503 },
            ),
          );
        }
        let rawText: string;
        try {
          rawText = await req.text();
        } catch {
          return withCors(Response.json({ ok: false, code: 'INVALID_BODY', message: 'Failed to read webhook body' }, { status: 400 }));
        }
        if (live.daemonStopped || sink.isClosed()) {
          return withCors(new Response('Service Unavailable', { status: 503 }));
        }
        if (Buffer.byteLength(rawText, 'utf8') > MAX_RPC_BODY_BYTES) {
          return withCors(
            Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Webhook body exceeds limit' }, { status: 413 }),
          );
        }
        let event;
        try {
          event = parseGitHubWebhookEvent(req.headers, rawText, { secret: webhookSecret });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const isSigErr = /signature/i.test(msg);
          return withCors(
            Response.json(
              { ok: false, code: isSigErr ? 'INVALID_SIGNATURE' : 'INVALID_WEBHOOK', message: msg },
              { status: isSigErr ? 401 : 400 },
            ),
          );
        }
        if (!githubWebhookDeduplicator.record(event.deliveryId)) {
          return withCors(
            Response.json({ ok: true, duplicate: true, event: event.event, deliveryId: event.deliveryId }, { status: 200 }),
          );
        }
        let matchedCount = 0;
        let newlyFailingCount = 0;
        let quarantinedExcerpt = false;
        const repo = event.repository;
        if (
          live.ciWatchService
          && repo
          && (event.event === 'check_run' || event.event === 'check_suite' || event.event === 'workflow_run' || event.event === 'status')
        ) {
          const payload = event.payload;
          let ref: string | undefined;
          let prNumber: number | undefined = event.number;
          const checks: CiCheckRun[] = [];
          if (event.event === 'check_run' && payload['check_run'] && typeof payload['check_run'] === 'object') {
            const cr = payload['check_run'] as Record<string, unknown>;
            const cs = cr['check_suite'] && typeof cr['check_suite'] === 'object'
              ? (cr['check_suite'] as Record<string, unknown>)
              : undefined;
            ref = (typeof cs?.['head_branch'] === 'string' && cs['head_branch'])
              || (typeof cr['head_sha'] === 'string' && cr['head_sha'])
              || undefined;
            const prs = Array.isArray(cr['pull_requests']) ? cr['pull_requests'] : [];
            const firstPr = prs[0] && typeof prs[0] === 'object' ? (prs[0] as Record<string, unknown>) : undefined;
            if (prNumber === undefined && typeof firstPr?.['number'] === 'number') {
              prNumber = firstPr['number'];
            }
            const outObj = cr['output'] && typeof cr['output'] === 'object'
              ? (cr['output'] as Record<string, unknown>)
              : undefined;
            const rawExcerpt = typeof outObj?.['summary'] === 'string'
              ? outObj['summary']
              : typeof outObj?.['text'] === 'string'
                ? outObj['text']
                : undefined;
            let screenedExcerpt: string | undefined;
            if (rawExcerpt) {
              const screened = await screenUntrustedContent(`github-webhook:${repo.fullName}`, rawExcerpt);
              if (screened.held) {
                quarantinedExcerpt = true;
                screenedExcerpt = undefined;
              } else {
                screenedExcerpt = screened.text;
              }
            }
            const rawCheckName = typeof cr['name'] === 'string' && cr['name'].trim() ? cr['name'].trim() : 'check_run';
            const screenedName = await screenUntrustedContent(`github-webhook-name:${repo.fullName}`, rawCheckName);
            if (screenedName.held) {
              quarantinedExcerpt = true;
            }
            checks.push({
              name: screenedName.held ? 'check_run' : screenedName.text,
              status: typeof cr['status'] === 'string' ? cr['status'] : 'completed',
              conclusion: typeof cr['conclusion'] === 'string' ? cr['conclusion'] : null,
              ...(typeof cr['details_url'] === 'string' ? { detailsUrl: cr['details_url'] } : {}),
              ...(screenedExcerpt ? { jobLogExcerpt: screenedExcerpt } : {}),
            });
          } else if (event.event === 'workflow_run' && payload['workflow_run'] && typeof payload['workflow_run'] === 'object') {
            const wr = payload['workflow_run'] as Record<string, unknown>;
            ref = (typeof wr['head_branch'] === 'string' && wr['head_branch'])
              || (typeof wr['head_sha'] === 'string' && wr['head_sha'])
              || undefined;
            const rawWorkflowName = typeof wr['name'] === 'string' && wr['name'].trim() ? wr['name'].trim() : 'workflow_run';
            const screenedWfName = await screenUntrustedContent(`github-webhook-name:${repo.fullName}`, rawWorkflowName);
            if (screenedWfName.held) {
              quarantinedExcerpt = true;
            }
            checks.push({
              name: screenedWfName.held ? 'workflow_run' : screenedWfName.text,
              status: typeof wr['status'] === 'string' ? wr['status'] : 'completed',
              conclusion: typeof wr['conclusion'] === 'string' ? wr['conclusion'] : null,
              ...(typeof wr['html_url'] === 'string' ? { detailsUrl: wr['html_url'] } : {}),
            });
          } else if (event.event === 'check_suite' && payload['check_suite'] && typeof payload['check_suite'] === 'object') {
            const cs = payload['check_suite'] as Record<string, unknown>;
            ref = (typeof cs['head_branch'] === 'string' && cs['head_branch'])
              || (typeof cs['head_sha'] === 'string' && cs['head_sha'])
              || undefined;
            checks.push({
              name: 'check_suite',
              status: typeof cs['status'] === 'string' ? cs['status'] : 'completed',
              conclusion: typeof cs['conclusion'] === 'string' ? cs['conclusion'] : null,
            });
          } else if (event.event === 'status') {
            const branches = Array.isArray(payload['branches']) ? payload['branches'] : [];
            const firstBranch = branches[0] && typeof branches[0] === 'object' ? (branches[0] as Record<string, unknown>) : undefined;
            ref = (typeof firstBranch?.['name'] === 'string' && firstBranch['name'])
              || (typeof payload['sha'] === 'string' && payload['sha'])
              || undefined;
            const state = typeof payload['state'] === 'string' ? payload['state'] : 'pending';
            const rawStatusCtx = typeof payload['context'] === 'string' && payload['context'].trim() ? payload['context'].trim() : 'status';
            const screenedStatusCtx = await screenUntrustedContent(`github-webhook-name:${repo.fullName}`, rawStatusCtx);
            if (screenedStatusCtx.held) {
              quarantinedExcerpt = true;
            }
            checks.push({
              name: screenedStatusCtx.held ? 'status' : screenedStatusCtx.text,
              status: state === 'pending' ? 'in_progress' : 'completed',
              conclusion: state === 'pending' ? null : state === 'success' ? 'success' : 'failure',
              ...(typeof payload['target_url'] === 'string' ? { detailsUrl: payload['target_url'] } : {}),
            });
          }
          if (ref && checks.length > 0) {
            const isCompleteCheckSuite =
              event.event === 'check_suite'
              && (
                (typeof payload['action'] === 'string' && payload['action'] === 'completed')
                || checks.every((c) => c.status === 'completed')
              );
            const ingested = live.ciWatchService.ingestWebhookCheckEvent({
              forge: 'github',
              owner: repo.owner,
              repo: repo.name,
              ref,
              ...(prNumber !== undefined ? { prNumber } : {}),
              ...(isCompleteCheckSuite ? { complete: true } : {}),
              checks,
            });
            matchedCount = ingested.matched.length;
            newlyFailingCount = ingested.newlyFailing.length;
            // Fail closed: never launch an autonomous model repair turn with a held/quarantined webhook excerpt
            if (!quarantinedExcerpt) {
              for (const failingTarget of ingested.newlyFailing) {
                handleCiFailure(failingTarget, ingested.checks);
              }
            }
          }
        }
        return withCors(
          Response.json(
            {
              ok: true,
              event: event.event,
              deliveryId: event.deliveryId,
              matchedWatches: matchedCount,
              newlyFailing: newlyFailingCount,
              ...(quarantinedExcerpt ? { quarantined: true } : {}),
            },
            { status: 200 },
          ),
        );
      })();
    }
    const matchedModuleRoute = registry.matchHttpRoute(req.method, url.pathname);
    if (matchedModuleRoute) {
      if (matchedModuleRoute.auth === 'public') {
        const rateCheck = publicModuleWebhookRateLimiter.consume(resolveClientIp(), clockNow());
        if (!rateCheck.allowed) {
          return withCors(
            Response.json(
              { ok: false, code: 'RATE_LIMITED', message: 'Too many public webhook requests; retry later' },
              {
                status: 429,
                headers: {
                  'Retry-After': String(rateCheck.retryAfterSec),
                  'cache-control': 'no-store',
                  ...securityHeaders(),
                },
              },
            ),
          );
        }
      }
      return (async () => {
        let routePrincipal: AuthPrincipal | undefined;
        let routeTransport: RequestTransportKind = 'remote-unpaired';
        let routeIsRelayed = false;
        let routeAuthRes: ReturnType<typeof auth.resolveRequestAuth> = null;
        let needsAsyncRouteCf = false;
        if (matchedModuleRoute.auth !== 'public') {
          const syncRouteAuth = auth.resolveRequestAuth(req);
          needsAsyncRouteCf = !syncRouteAuth && !auth.hasExplicitBearerAuth(req.headers) && req.headers.has('cf-access-jwt-assertion');
          routeAuthRes = needsAsyncRouteCf ? await auth.resolveRequestAuthAsync(req) : syncRouteAuth;
          if (!routeAuthRes) return withCors(new Response('Unauthorized', { status: 401 }));
          if (!isAllowedForRequest(routeAuthRes.viaCookie, req.method === 'GET')) {
            return withCors(new Response('Forbidden Origin', { status: 403 }));
          }
          const badRelayCode = auth.rejectInvalidPresentedRelayCode(req.headers);
          if (badRelayCode) return withCors(badRelayCode);
          if (matchedModuleRoute.auth === 'owner' && routeAuthRes.principal.kind !== 'owner') {
            return withCors(
              Response.json(
                { ok: false, code: 'FORBIDDEN', message: `Route ${matchedModuleRoute.method} ${matchedModuleRoute.path} requires owner authentication` },
                { status: 403 },
              ),
            );
          }
          if (isSessionScopedPrincipal(routeAuthRes.principal)) {
            return withCors(
              Response.json(
                {
                  ok: false,
                  code: 'FORBIDDEN',
                  message: `Forbidden: continuation token scoped to session "${routeAuthRes.principal.sessionId}" cannot access module HTTP route ${matchedModuleRoute.method} ${matchedModuleRoute.path}`,
                },
                { status: 403 },
              ),
            );
          }
          if (isPeerPrincipal(routeAuthRes.principal)) {
            return withCors(
              Response.json(
                {
                  ok: false,
                  code: 'FORBIDDEN',
                  message: `Forbidden: peer link "${routeAuthRes.principal.kind === 'device' ? routeAuthRes.principal.deviceId : 'peer'}" cannot access module HTTP route ${matchedModuleRoute.method} ${matchedModuleRoute.path}`,
                },
                { status: 403 },
              ),
            );
          }
          routePrincipal = routeAuthRes.principal;
          routeTransport = classifyRequestTransport(routeAuthRes);
          routeIsRelayed = isRelayedHttpRequest(req.headers, routeTransport);
        }
        if (req.signal.aborted) {
          return withCors(new Response('Client Closed Request', { status: 499 }));
        }
        if (routeAuthRes && routeIsRelayed && isMutatingMethod(req.method) && relayStepUpVerifiedStorage.getStore() !== true) {
          const assertionHeader = req.headers.get(STEP_UP_ASSERTION_HEADER)
            ?? req.headers.get('x-goodvibes-step-up-assertion')
            ?? undefined;
          const stepUpBlock = await evaluateHttpRouteStepUp({
            principal: routeAuthRes.principal,
            bindingMethod: req.method.toUpperCase(),
            bindingPath: url.pathname,
            assertionHeader,
            validatedOrigin: allowedCorsOrigin,
            boundPort: httpCtx.boundPort,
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
          const postStepUpAuth = needsAsyncRouteCf ? await auth.resolveRequestAuthAsync(req) : auth.resolveRequestAuth(req);
          if (!auth.isSameAuthContinuity(routeAuthRes, postStepUpAuth)) {
            return withCors(new Response('Unauthorized', { status: 401 }));
          }
          if (matchedModuleRoute.auth === 'owner' && postStepUpAuth.principal.kind !== 'owner') {
            return withCors(
              Response.json(
                { ok: false, code: 'FORBIDDEN', message: `Route ${matchedModuleRoute.method} ${matchedModuleRoute.path} requires owner authentication` },
                { status: 403 },
              ),
            );
          }
          const postStepUpBadRelay = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
          if (postStepUpBadRelay) return withCors(postStepUpBadRelay);
          routeAuthRes = postStepUpAuth;
          routePrincipal = postStepUpAuth.principal;
          routeTransport = classifyRequestTransport(postStepUpAuth);
          routeIsRelayed = isRelayedHttpRequest(req.headers, routeTransport);
        }
        const query: Record<string, string> = {};
        for (const [k, v] of url.searchParams.entries()) query[k] = v;
        const rawHeaders: Record<string, string> = {};
        req.headers.forEach((v, k) => { rawHeaders[k] = v; });
        const headersObj = sanitizeModuleHttpRouteHeaders(rawHeaders, {
          stripAuthorization: matchedModuleRoute.auth !== 'public',
        });
        let rawBody: string | undefined;
        let parsedBody: unknown;
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          const cl = Number.parseInt(req.headers.get('content-length') ?? '0', 10);
          if (Number.isFinite(cl) && cl > MAX_RPC_BODY_BYTES) {
            return withCors(Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds limit' }, { status: 413 }));
          }
          try {
            rawBody = await req.text();
          } catch {
            if (req.signal.aborted) {
              return withCors(new Response('Client Closed Request', { status: 499 }));
            }
            return withCors(
              Response.json(
                { ok: false, code: 'INVALID_BODY', message: 'Failed to read request body' },
                { status: 400, headers: securityHeaders() },
              ),
            );
          }
          if (req.signal.aborted) {
            return withCors(new Response('Client Closed Request', { status: 499 }));
          }
          if (live.daemonStopped || sink.isClosed()) {
            return withCors(new Response('Service Unavailable', { status: 503 }));
          }
          if (routeAuthRes) {
            const postBodyAuth = needsAsyncRouteCf ? await auth.resolveRequestAuthAsync(req) : auth.resolveRequestAuth(req);
            if (!auth.isSameAuthContinuity(routeAuthRes, postBodyAuth)) {
              return withCors(new Response('Unauthorized', { status: 401 }));
            }
            if (matchedModuleRoute.auth === 'owner' && postBodyAuth.principal.kind !== 'owner') {
              return withCors(
                Response.json(
                  { ok: false, code: 'FORBIDDEN', message: `Route ${matchedModuleRoute.method} ${matchedModuleRoute.path} requires owner authentication` },
                  { status: 403 },
                ),
              );
            }
            if (isSessionScopedPrincipal(postBodyAuth.principal)) {
              return withCors(
                Response.json(
                  {
                    ok: false,
                    code: 'FORBIDDEN',
                    message: `Forbidden: continuation token scoped to session "${postBodyAuth.principal.sessionId}" cannot access module HTTP route ${matchedModuleRoute.method} ${matchedModuleRoute.path}`,
                  },
                  { status: 403 },
                ),
              );
            }
            if (isPeerPrincipal(postBodyAuth.principal)) {
              return withCors(
                Response.json(
                  {
                    ok: false,
                    code: 'FORBIDDEN',
                    message: `Forbidden: peer link "${postBodyAuth.principal.kind === 'device' ? postBodyAuth.principal.deviceId : 'peer'}" cannot access module HTTP route ${matchedModuleRoute.method} ${matchedModuleRoute.path}`,
                  },
                  { status: 403 },
                ),
              );
            }
            const postBodyBadRelay = auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
            if (postBodyBadRelay) return withCors(postBodyBadRelay);
            routeAuthRes = postBodyAuth;
            routePrincipal = postBodyAuth.principal;
            routeTransport = classifyRequestTransport(postBodyAuth);
            routeIsRelayed = isRelayedHttpRequest(req.headers, routeTransport);
          }
          if (Buffer.byteLength(rawBody, 'utf8') > MAX_RPC_BODY_BYTES) {
            return withCors(Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds limit' }, { status: 413 }));
          }
          const ct = (req.headers.get('content-type') ?? '').toLowerCase();
          if (ct.includes('application/json') && rawBody.trim().length > 0) {
            try {
              parsedBody = JSON.parse(rawBody);
            } catch {
              return withCors(Response.json({ ok: false, code: 'INVALID_JSON', message: 'Malformed JSON body' }, { status: 400 }));
            }
          } else {
            parsedBody = rawBody;
          }
        }
        const modReq: ModuleHttpRequest = {
          method: matchedModuleRoute.method,
          path: url.pathname,
          query,
          params: matchedModuleRoute.params,
          headers: headersObj,
          ...(rawBody !== undefined ? { rawBody, body: parsedBody } : {}),
          ...(routePrincipal
            ? { principal: routePrincipal.kind === 'owner' ? 'owner' : `device:${routePrincipal.deviceId}` }
            : {}),
        };
        const execRoute = async () => matchedModuleRoute.handler(modReq);
        let modRes: Awaited<ReturnType<typeof execRoute>>;
        try {
          modRes = routePrincipal
            ? await requestPrincipalStorage.run(routePrincipal, () =>
                requestTransportStorage.run(routeTransport, () =>
                  requestRpcTransportStorage.run('http', () =>
                    requestRelayedStorage.run(routeIsRelayed, () =>
                      requestOriginStorage.run(allowedCorsOrigin, execRoute),
                    ),
                  ),
                ),
              )
            : await execRoute();
        } catch (err) {
          return withCors(
            Response.json(
              {
                ok: false,
                code: 'MODULE_ROUTE_ERROR',
                message: err instanceof Error ? err.message : 'Module HTTP route handler failed',
              },
              { status: 500, headers: securityHeaders() },
            ),
          );
        }
        const respHeaders = new Headers({ ...securityHeaders(), ...(modRes.headers ?? {}) });
        if (modRes.body === undefined || modRes.body === null) {
          return withCors(new Response(null, { status: modRes.status, headers: respHeaders }));
        }
        if (typeof modRes.body === 'string') {
          if (!respHeaders.has('content-type')) respHeaders.set('content-type', 'text/plain; charset=utf-8');
          return withCors(new Response(modRes.body, { status: modRes.status, headers: respHeaders }));
        }
        if (!respHeaders.has('content-type')) respHeaders.set('content-type', 'application/json; charset=utf-8');
        return withCors(new Response(JSON.stringify(modRes.body), { status: modRes.status, headers: respHeaders }));
      })();
    }
    if (url.pathname.startsWith(PLUGIN_CHANNEL_WEBHOOK_PREFIX)) {
      const rateCheck = pluginChannelWebhookRateLimiter.consume(resolveClientIp(), clockNow());
      if (!rateCheck.allowed) {
        return withCors(
          Response.json(
            { ok: false, code: 'RATE_LIMITED', message: 'Too many plugin channel webhook requests; retry later' },
            {
              status: 429,
              headers: {
                'Retry-After': String(rateCheck.retryAfterSec),
                'cache-control': 'no-store',
                ...securityHeaders(),
              },
            },
          ),
        );
      }
    }
    const matchedPluginChannel = url.pathname.startsWith(PLUGIN_CHANNEL_WEBHOOK_PREFIX)
      ? pluginHost.findChannelByWebhookPath(url.pathname)
      : undefined;
    if (matchedPluginChannel && (req.method === 'POST' || req.method === 'GET' || req.method === 'PUT')) {
      return (async () => {
        if (req.signal.aborted) {
          return withCors(new Response('Client Closed Request', { status: 499 }));
        }
        if (live.daemonStopped || sink.isClosed()) {
          return withCors(new Response('Service Unavailable', { status: 503 }));
        }
        const rawHeaders: Record<string, string> = {};
        req.headers.forEach((v, k) => { rawHeaders[k] = v; });
        const headersObj = sanitizePluginChannelWebhookHeaders(rawHeaders, secretValuesProvider());
        let rawBody = '';
        if (req.method !== 'GET') {
          const cl = Number.parseInt(req.headers.get('content-length') ?? '0', 10);
          if (Number.isFinite(cl) && cl > MAX_RPC_BODY_BYTES) {
            return withCors(Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Webhook body exceeds limit' }, { status: 413 }));
          }
          try {
            rawBody = await req.text();
          } catch {
            return withCors(Response.json({ ok: false, code: 'INVALID_BODY', message: 'Failed to read webhook body' }, { status: 400 }));
          }
          if (Buffer.byteLength(rawBody, 'utf8') > MAX_RPC_BODY_BYTES) {
            return withCors(Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'Webhook body exceeds limit' }, { status: 413 }));
          }
        }
        try {
          const invoked = await pluginHost.invokeChannelWebhook(matchedPluginChannel.webhookPath, rawBody, headersObj);
          // Route any inbound message(s) returned by the plugin channel through the screened `handleChannelInbound` pipeline
          const extractInboundMessages = (raw: unknown): Array<{ readonly sender: string; readonly content: string; readonly sessionId?: string | undefined }> => {
            const parseOne = (item: unknown): { readonly sender: string; readonly content: string; readonly sessionId?: string | undefined } | null => {
              if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
              const rec = item as Record<string, unknown>;
              const rawContent = typeof rec['content'] === 'string'
                ? rec['content']
                : typeof rec['text'] === 'string'
                  ? rec['text']
                  : typeof rec['body'] === 'string'
                    ? rec['body']
                    : undefined;
              if (!rawContent || !rawContent.trim()) return null;
              const rawSender = typeof rec['sender'] === 'string' && rec['sender'].trim()
                ? rec['sender'].trim()
                : typeof rec['from'] === 'string' && rec['from'].trim()
                  ? rec['from'].trim()
                  : `${invoked.surface}-user`;
              const sid = typeof rec['sessionId'] === 'string' && rec['sessionId'].trim()
                ? rec['sessionId'].trim()
                : undefined;
              return { sender: rawSender, content: rawContent, ...(sid ? { sessionId: sid } : {}) };
            };
            const list: Array<{ readonly sender: string; readonly content: string; readonly sessionId?: string | undefined }> = [];
            if (!raw || typeof raw !== 'object') return list;
            if (Array.isArray(raw)) {
              for (const item of raw) {
                const parsed = parseOne(item);
                if (parsed) list.push(parsed);
              }
              return list;
            }
            const rec = raw as Record<string, unknown>;
            const container = rec['inbound'] ?? rec['messages'] ?? rec['message'];
            if (Array.isArray(container)) {
              for (const item of container) {
                const parsed = parseOne(item);
                if (parsed) list.push(parsed);
              }
              return list;
            }
            if (container && typeof container === 'object') {
              const parsed = parseOne(container);
              if (parsed) list.push(parsed);
              return list;
            }
            const direct = parseOne(rec);
            if (direct) list.push(direct);
            return list;
          };
          const inboundItems = extractInboundMessages(invoked.result);
          let routedInbound = 0;
          for (const msg of inboundItems) {
            await daemon.handleChannelInbound({
              channelId: `plugin:${invoked.pluginId}:${invoked.id}`,
              sender: msg.sender,
              content: msg.content,
              ...(msg.sessionId ? { sessionId: msg.sessionId } : {}),
            });
            routedInbound += 1;
          }
          return withCors(
            Response.json(
              {
                ok: true,
                pluginId: invoked.pluginId,
                channelId: invoked.id,
                surface: invoked.surface,
                routedInbound,
                result: invoked.result,
              },
              { status: 200, headers: securityHeaders() },
            ),
          );
        } catch (err) {
          const safeMsg = redactLocalText(err instanceof Error ? err.message : String(err), secretValuesProvider());
          return withCors(
            Response.json(
              { ok: false, code: 'PLUGIN_CHANNEL_ERROR', message: safeMsg },
              { status: 500, headers: securityHeaders() },
            ),
          );
        }
      })();
    }
    // Never swallow unknown `/api/*` or `/mcp*` routes with SPA HTML fallback
    if (url.pathname.startsWith('/api/') || url.pathname === '/api' || url.pathname.startsWith('/mcp')) {
      return withCors(Response.json({ ok: false, code: 'NOT_FOUND', message: `Unknown API route: ${url.pathname}` }, { status: 404 }));
    }
    // Serve built WebUI static assets if configured (strict realpath containment)
    if (options.webDistDir && existsSync(options.webDistDir)) {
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
      const classifyStaticPathError = (err: unknown): 400 | 403 | 'enoent' | null => {
        const code = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
        const msg = err instanceof Error ? err.message : String(err);
        if (code === 'ENAMETOOLONG') return 400;
        if (code === 'ELOOP' || code === 'EACCES' || code === 'EPERM' || msg.includes('Too many symlink hops')) {
          return 403;
        }
        if (code === 'ENOENT' || code === 'ENOTDIR') return 'enoent';
        return null;
      };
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
          const noCacheShell = rel === 'sw.js' || rel === 'index.html';
          if (rel === 'index.html' && req.method === 'GET') {
            const hostHeader = req.headers.get('host');
            const hostIsLoopback = hostHeader !== null && isLoopbackHostName(parseHostHeaderHostname(hostHeader));
            const secFetchDest = req.headers.get('sec-fetch-dest');
            const secFetchMode = req.headers.get('sec-fetch-mode');
            const isDocNav =
              (secFetchDest === null || secFetchDest === 'document')
              && (secFetchMode === null || secFetchMode === 'navigate');
            if (hostIsLoopback && isDocNav && canUseLocalSessionBootstrap(req, httpCtx, isRelayedContext)) {
              const html = injectLocalBootstrapMeta(readFileSync(realCandidate, 'utf8'), localSessionBootstrapToken);
              return new Response(html, {
                headers: {
                  'content-type': 'text/html; charset=utf-8',
                  'content-length': String(Buffer.byteLength(html, 'utf8')),
                  ...securityHeaders(),
                  'cache-control': 'no-store',
                },
              });
            }
          }
          const file = Bun.file(realCandidate);
          return new Response(req.method === 'HEAD' ? null : file, {
            headers: {
              ...(file.type ? { 'content-type': file.type } : {}),
              'content-length': String(file.size),
              ...securityHeaders(),
              ...(noCacheShell ? { 'cache-control': 'no-cache' } : {}),
            },
          });
        }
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
          if (req.method === 'GET') {
            const hostHeader = req.headers.get('host');
            const hostIsLoopback = hostHeader !== null && isLoopbackHostName(parseHostHeaderHostname(hostHeader));
            const secFetchDest = req.headers.get('sec-fetch-dest');
            const secFetchMode = req.headers.get('sec-fetch-mode');
            const isDocNav =
              (secFetchDest === null || secFetchDest === 'document')
              && (secFetchMode === null || secFetchMode === 'navigate');
            if (hostIsLoopback && isDocNav && canUseLocalSessionBootstrap(req, httpCtx, isRelayedContext)) {
              const html = injectLocalBootstrapMeta(readFileSync(realFallback, 'utf8'), localSessionBootstrapToken);
              return new Response(html, {
                headers: {
                  'content-type': 'text/html; charset=utf-8',
                  'content-length': String(Buffer.byteLength(html, 'utf8')),
                  ...securityHeaders(),
                  'cache-control': 'no-store',
                },
              });
            }
          }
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
    }
    return new Response('Not Found', { status: 404 });
  };

  const createBunServer = (): ReturnType<typeof Bun.serve<WsData>> =>
    Bun.serve<WsData>({
      hostname: host,
      port: requestedPort,
      maxRequestBodySize: MAX_RPC_BODY_BYTES,
      fetch(req, srv) {
        const reqIp = srv.requestIP(req);
        return handleHttpRequest(req, {
          boundPort: srv.port ?? requestedPort,
          remoteAddress: reqIp?.address ?? '',
          remotePort: reqIp?.port,
          upgradeWs: (r, opts) => srv.upgrade(r, {
            data: opts.data,
            ...(opts.headers ? { headers: opts.headers } : {}),
          }),
        });
      },
      websocket: {
        maxPayloadLength: 32 * 1024 * 1024,
        open(ws) {
          if (live.daemonStopped) {
            try { ws.close(1001, 'Daemon shutting down'); } catch { /* already closed */ }
            return;
          }
          const principal = ws.data.principal;
          if (!principal) {
            try { ws.close(4001, 'Unauthorized'); } catch { /* already closed */ }
            return;
          }
          const closeSocket = (code: number, reason: string): void => {
            try { ws.close(code, reason); } catch { /* already closed */ }
          };
          const detachAndClose = (code: number, reason: string): void => {
            if (ws.data.tunnelSession) {
              const ts = ws.data.tunnelSession;
              ws.data.tunnelSession = undefined;
              activePreviewTunnels.delete(ts);
              ts.close(code, reason);
            }
            const handlers = ws.data.handlers;
            ws.data.handlers = undefined;
            handlers?.onClose();
            if (ws.data.deviceWsEntry) {
              auth.activeDeviceWsEntries.delete(ws.data.deviceWsEntry);
              const remoteSignalId = ws.data.remotePowerSignalId ?? `ws_${ws.data.deviceWsEntry.deviceId}`;
              ws.data.remotePowerSignalId = undefined;
              if (activeRemotePowerIds.has(remoteSignalId)) {
                activeRemotePowerIds.delete(remoteSignalId);
                if (live.powerManager) {
                  void live.powerManager.setWorkSignal({
                    signal: 'activeRemoteSessions',
                    action: 'decrement',
                    id: remoteSignalId,
                  }).catch(() => {});
                }
              }
              ws.data.deviceWsEntry = undefined;
            }
            if (ws.data.relayCodeEntry) {
              auth.activeRelayCodeWsEntries.delete(ws.data.relayCodeEntry);
              ws.data.relayCodeEntry = undefined;
            }
            if (ws.data.cookieId && ws.data.cookieCloser) {
              const set = auth.activeCookieWsClosers.get(ws.data.cookieId);
              if (set) {
                set.delete(ws.data.cookieCloser);
                if (set.size === 0) auth.activeCookieWsClosers.delete(ws.data.cookieId);
              }
              ws.data.cookieCloser = undefined;
            }
            if (ws.data.liveWsClient) {
              auth.activeLiveWsClients.delete(ws.data.liveWsClient);
              ws.data.liveWsClient = undefined;
            }
            if (ws.data.outbox) {
              const existingOutbox = ws.data.outbox;
              ws.data.outbox = undefined;
              auth.activeWsOutboxes.delete(existingOutbox);
              existingOutbox.close();
            }
            closeSocket(code, reason);
          };
          ws.data.closeSocket = detachAndClose;
          if (!auth.isCookieSessionAlive(ws.data.cookieId)) {
            detachAndClose(4001, 'Session expired or logged out');
            return;
          }
          if (ws.data.presentedRelayCode) {
            if (!live.remoteAccessService) {
              detachAndClose(4001, 'Relay code revoked');
              return;
            }
            live.remoteAccessService.revokeExpiredPairingRelayCodes();
            if (!live.remoteAccessService.relayCodes.isCodeActive(ws.data.presentedRelayCode)) {
              detachAndClose(4001, 'Relay code revoked');
              return;
            }
            const relayCodeEntry = {
              relayCode: ws.data.presentedRelayCode,
              close: () => detachAndClose(4001, 'Relay code revoked'),
            };
            ws.data.relayCodeEntry = relayCodeEntry;
            auth.activeRelayCodeWsEntries.add(relayCodeEntry);
          }
          if (ws.data.kind === 'preview-tunnel') {
            const target = ws.data.tunnelTarget;
            if (!target) {
              detachAndClose(4000, 'Missing preview tunnel target');
              return;
            }
            if (!hasPreviewTunnelScope(principal)) {
              detachAndClose(4003, 'Preview tunnel scope revoked');
              return;
            }
            if (ws.data.cookieId) {
              let set = auth.activeCookieWsClosers.get(ws.data.cookieId);
              if (!set) {
                set = new Set<() => void>();
                auth.activeCookieWsClosers.set(ws.data.cookieId, set);
              }
              const cookieCloser = (): void => detachAndClose(4001, 'Session logged out');
              ws.data.cookieCloser = cookieCloser;
              set.add(cookieCloser);
            }
            const peerTunnelWs = isPeerPrincipal(principal);
            if (principal.kind === 'device') {
              const deviceWsEntry = {
                deviceId: principal.deviceId,
                authKind: (peerTunnelWs ? 'peer' : 'device') as DeviceAuthKind,
                close: () => detachAndClose(4003, 'Device revoked'),
              };
              ws.data.deviceWsEntry = deviceWsEntry;
              auth.activeDeviceWsEntries.add(deviceWsEntry);
            }
            const tunnel = createPreviewTunnelSession({
              ws: {
                send: (data) => {
                  if (live.daemonStopped || sink.isClosed()) {
                    detachAndClose(1001, 'Daemon shutting down');
                    return 0;
                  }
                  if (!auth.isCookieSessionAlive(ws.data.cookieId)) {
                    detachAndClose(4001, 'Session expired or logged out');
                    return 0;
                  }
                  if (ws.data.presentedRelayCode && !auth.isPresentedRelayCodeActive(ws.data.presentedRelayCode)) {
                    detachAndClose(4001, 'Relay code revoked');
                    return 0;
                  }
                  const liveTunnelNow = auth.revalidateStoredPrincipal({
                    rawToken: ws.data.rawToken,
                    principal: ws.data.principal,
                    authSource: ws.data.authSource,
                  });
                  if (!liveTunnelNow) {
                    detachAndClose(4001, 'Unauthorized');
                    return 0;
                  }
                  ws.data.principal = liveTunnelNow;
                  if (!hasPreviewTunnelScope(liveTunnelNow)) {
                    detachAndClose(4003, 'Preview tunnel scope revoked');
                    return 0;
                  }
                  return ws.send(data);
                },
                close: (code, reason) => closeSocket(code ?? 1000, reason ?? 'Tunnel closed'),
                getBufferedAmount: () => {
                  const candidate = (ws as unknown as { getBufferedAmount?: () => number }).getBufferedAmount;
                  return typeof candidate === 'function' ? candidate.call(ws) : 0;
                },
              },
              target,
              onTeardown: () => {
                activePreviewTunnels.delete(tunnel);
                if (ws.data.tunnelSession === tunnel) {
                  ws.data.tunnelSession = undefined;
                }
              },
            });
            ws.data.tunnelSession = tunnel;
            activePreviewTunnels.add(tunnel);
            return;
          }
          const outbox = new WebSocketOutbox({
            send: (chunk) => ws.send(chunk),
            close: (code, reason) => {
              detachAndClose(code ?? 1008, reason ?? 'WebSocket outbox closed');
            },
            getBufferedAmount: () => {
              const candidate = (ws as unknown as { getBufferedAmount?: () => number }).getBufferedAmount;
              return typeof candidate === 'function' ? candidate.call(ws) : 0;
            },
            get readyState() {
              return ws.readyState;
            },
          }, undefined, (count) => {
            for (let i = 0; i < count; i += 1) {
              auth.incrementWsEventsDropped();
            }
          });
          ws.data.outbox = outbox;
          auth.activeWsOutboxes.add(outbox);
          const revalidateWsPrincipal = (): AuthPrincipal | null => {
            if (!auth.isCookieSessionAlive(ws.data.cookieId)) {
              detachAndClose(4001, 'Session expired or logged out');
              return null;
            }
            const liveCustomNow = auth.revalidateStoredPrincipal({
              rawToken: ws.data.rawToken,
              principal: ws.data.principal,
              authSource: ws.data.authSource,
            });
            if (!liveCustomNow) {
              detachAndClose(4001, 'Unauthorized');
              return null;
            }
            ws.data.principal = liveCustomNow;
            if (ws.data.presentedRelayCode && !auth.isPresentedRelayCodeActive(ws.data.presentedRelayCode)) {
              detachAndClose(4001, 'Relay code revoked');
              return null;
            }
            return liveCustomNow;
          };
          const liveWsClient: ActiveLiveWsClient = {
            getPrincipal: () => ws.data.principal,
            revalidatePrincipal: revalidateWsPrincipal,
            sendCustomEvent: (envelope: Readonly<Record<string, unknown>>): boolean => {
              if (!revalidateWsPrincipal()) return false;
              const frame = { kind: 'event', envelope };
              const payload = ws.data.compactWire === true ? compactWireIds(frame) : frame;
              outbox.send(JSON.stringify(payload));
              return true;
            },
          };
          ws.data.liveWsClient = liveWsClient;
          auth.activeLiveWsClients.add(liveWsClient);
          if (ws.data.cookieId) {
            let set = auth.activeCookieWsClosers.get(ws.data.cookieId);
            if (!set) {
              set = new Set<() => void>();
              auth.activeCookieWsClosers.set(ws.data.cookieId, set);
            }
            const cookieCloser = (): void => detachAndClose(4001, 'Session logged out');
            ws.data.cookieCloser = cookieCloser;
            set.add(cookieCloser);
          }
          const peerWs = isPeerPrincipal(principal);
          if (principal.kind === 'device') {
            const deviceWsEntry = {
              deviceId: principal.deviceId,
              authKind: (peerWs ? 'peer' : 'device') as DeviceAuthKind,
              close: () => detachAndClose(4003, 'Device revoked'),
            };
            ws.data.deviceWsEntry = deviceWsEntry;
            auth.activeDeviceWsEntries.add(deviceWsEntry);
            const remoteSignalId = `ws_${principal.deviceId}_${randomUUID().slice(0, 8)}`;
            ws.data.remotePowerSignalId = remoteSignalId;
            const remoteReason = `Remote device session: ${principal.deviceId}`;
            activeRemotePowerIds.set(remoteSignalId, remoteReason);
            if (live.powerManager) {
              void live.powerManager.setWorkSignal({
                signal: 'activeRemoteSessions',
                action: 'increment',
                id: remoteSignalId,
                reason: remoteReason,
              }).catch(() => {});
            }
          }
          const checkWsSessionAndRelayAlive = (): { readonly code: string; readonly message: string; readonly status: number } | null => {
            if (live.daemonStopped || sink.isClosed()) {
              detachAndClose(1001, 'Daemon shutting down');
              return { code: 'SERVICE_UNAVAILABLE', message: 'Daemon shutting down', status: 503 };
            }
            if (!auth.isCookieSessionAlive(ws.data.cookieId)) {
              detachAndClose(4001, 'Session expired or logged out');
              return { code: 'UNAUTHORIZED', message: 'Session expired or logged out', status: 401 };
            }
            if (ws.data.presentedRelayCode) {
              if (!live.remoteAccessService) {
                detachAndClose(4001, 'Relay code revoked');
                return { code: 'RELAY_CODE_REVOKED', message: 'Presented relay code is missing, unknown, or revoked.', status: 401 };
              }
              live.remoteAccessService.revokeExpiredPairingRelayCodes();
              if (!live.remoteAccessService.relayCodes.isCodeActive(ws.data.presentedRelayCode)) {
                detachAndClose(4001, 'Relay code revoked');
                return { code: 'RELAY_CODE_REVOKED', message: 'Presented relay code is missing, unknown, or revoked.', status: 401 };
              }
            }
            const liveNow = auth.revalidateStoredPrincipal({
              rawToken: ws.data.rawToken,
              principal: ws.data.principal,
              authSource: ws.data.authSource,
            });
            if (!liveNow) {
              detachAndClose(4001, 'Unauthorized');
              return { code: 'UNAUTHORIZED', message: 'Unauthorized', status: 401 };
            }
            ws.data.principal = liveNow;
            return null;
          };
          ws.data.handlers = live.hub!.attach({
            send: (frame) => {
              if (!auth.isCookieSessionAlive(ws.data.cookieId)) {
                detachAndClose(4001, 'Session expired or logged out');
                return false;
              }
              const liveWsNow = auth.revalidateStoredPrincipal({
                rawToken: ws.data.rawToken,
                principal: ws.data.principal,
                authSource: ws.data.authSource,
              });
              if (!liveWsNow) {
                detachAndClose(4001, 'Unauthorized');
                return false;
              }
              ws.data.principal = liveWsNow;
              if (ws.data.presentedRelayCode && !auth.isPresentedRelayCodeActive(ws.data.presentedRelayCode)) {
                detachAndClose(4001, 'Relay code revoked');
                return false;
              }
              let outFrame: unknown = frame;
              const liveWsPrincipal = ws.data.principal;
              if (
                isPeerPrincipal(liveWsPrincipal)
                || isRestrictedDevicePrincipal(liveWsPrincipal)
                || isSessionScopedPrincipal(liveWsPrincipal)
              ) {
                if (frame.kind === 'event') {
                  const sanitizedEnv = sanitizeEventEnvelopeForPrincipal(frame.envelope, liveWsPrincipal);
                  if (!sanitizedEnv) {
                    return true;
                  }
                  outFrame = sanitizedEnv === frame.envelope
                    ? frame
                    : { ...frame, envelope: sanitizedEnv };
                } else if (frame.kind === 'snapshot') {
                  outFrame = {
                    ...frame,
                    snapshot: sanitizeSnapshotForPrincipal(frame.snapshot, liveWsPrincipal),
                  };
                }
              }
              const payload = ws.data.compactWire === true ? compactWireIds(outFrame) : outFrame;
              outbox.send(JSON.stringify(payload));
              return true;
            },
            ...(!peerWs && !isRestrictedDevicePrincipal(principal) && !isSessionScopedPrincipal(principal) && ws.data.compactWire !== true
              ? {
                  sendRaw: (serialized: string) => {
                    if (!auth.isCookieSessionAlive(ws.data.cookieId)) {
                      detachAndClose(4001, 'Session expired or logged out');
                      return false;
                    }
                    const liveRawNow = auth.revalidateStoredPrincipal({
                      rawToken: ws.data.rawToken,
                      principal: ws.data.principal,
                      authSource: ws.data.authSource,
                    });
                    if (!liveRawNow) {
                      detachAndClose(4001, 'Unauthorized');
                      return false;
                    }
                    ws.data.principal = liveRawNow;
                    if (
                      isPeerPrincipal(liveRawNow)
                      || isRestrictedDevicePrincipal(liveRawNow)
                      || isSessionScopedPrincipal(liveRawNow)
                    ) {
                      detachAndClose(4001, 'Principal scope narrowed');
                      return false;
                    }
                    if (ws.data.presentedRelayCode && !auth.isPresentedRelayCodeActive(ws.data.presentedRelayCode)) {
                      detachAndClose(4001, 'Relay code revoked');
                      return false;
                    }
                    outbox.send(serialized);
                    return true;
                  },
                }
              : {}),
            close: () => {
              detachAndClose(4003, 'Device revoked');
            },
            ...(principal.kind === 'device' ? { deviceId: principal.deviceId } : {}),
            ...(principal.sessionId ? { sessionId: principal.sessionId } : {}),
            getPrincipalScope: () => toPrincipalIdempotencyScope(ws.data.principal),
            authorize: (method, riskClass) => {
              const livePrincipal = ws.data.principal;
              if (!livePrincipal) return 'Unauthorized';
              return auth.authorizeDaemonRpc(livePrincipal, method, riskClass);
            },
            authorizeSubscribe: (domains) => {
              const livePrincipal = ws.data.principal;
              if (!livePrincipal) return 'Unauthorized';
              if (isPeerPrincipal(livePrincipal) && domains?.some((d) => PEER_DENIED_EVENT_DOMAINS.has(d))) {
                return 'Peer links cannot subscribe to restricted event domains';
              }
              if (
                isRestrictedDevicePrincipal(livePrincipal)
                && domains?.some((d) => RESTRICTED_DEVICE_DENIED_EVENT_DOMAINS.has(d))
              ) {
                return 'Device lacks admin scope to subscribe to restricted event domains';
              }
              return null;
            },
            beforeRpc: async (frame, rawAssembled) => {
              const preCheckFailure = checkWsSessionAndRelayAlive();
              if (preCheckFailure) {
                return preCheckFailure;
              }
              const scopedDeny = authorizePrincipalSessionScope(
                ws.data.principal,
                frame.method,
                frame.params,
                sessionScopeLookup,
              );
              if (scopedDeny) {
                return { code: 'FORBIDDEN', message: scopedDeny, status: 403 };
              }
              if (ws.data.isRelayed !== true) {
                return null;
              }
              let stepUpRequired = false;
              try {
                if (live.daemonStopped || sink.isClosed()) {
                  detachAndClose(1001, 'Daemon shutting down');
                  return { code: 'SERVICE_UNAVAILABLE', message: 'Daemon shutting down', status: 503 };
                }
                stepUpRequired = sink.getSetting<boolean>('remote.requireStepUpForMutations', false) === true;
              } catch {
                if (live.daemonStopped || sink.isClosed()) {
                  detachAndClose(1001, 'Daemon shutting down');
                  return { code: 'SERVICE_UNAVAILABLE', message: 'Daemon shutting down', status: 503 };
                }
                stepUpRequired = true;
              }
              if (!stepUpRequired) {
                return null;
              }
              const livePrincipal = ws.data.principal;
              if (!livePrincipal) {
                return { code: 'UNAUTHORIZED', message: 'Unauthorized', status: 401 };
              }
              const methodName = frame.method;
              if (methodName === 'stepup.challenge.mint') {
                return null;
              }
              const meta = registry.listMethods().find((m) => m.method === methodName);
              const riskClass = meta?.riskClass as RiskClass | undefined;
              if (!meta || !riskClass || !callNeedsStepUp({ riskClass }, 'WS')) {
                return null;
              }
              const authzDenied = auth.authorizeDaemonRpc(livePrincipal, methodName, riskClass);
              if (authzDenied) {
                return { code: 'FORBIDDEN', message: authzDenied, status: 403 };
              }
              if (!live.remoteAccessService) {
                const guidance = describeStepUpRefusal('no-credentials-registered');
                return {
                  code: 'STEP_UP_REQUIRED',
                  refusalCode: 'no-credentials-registered',
                  nextAction: guidance.nextAction,
                  next: guidance.next,
                  message: 'Step-up is required for relayed mutations, but mod-remote-access is disabled.',
                  status: 428,
                };
              }
              const paramsObj = frame.params && typeof frame.params === 'object' && !Array.isArray(frame.params)
                ? (frame.params as Record<string, unknown>)
                : undefined;
              const assertionHeader = frame.stepUpAssertion
                ?? (typeof rawAssembled['stepUpAssertion'] === 'string'
                  ? rawAssembled['stepUpAssertion']
                  : (typeof paramsObj?.['_stepUpAssertion'] === 'string' ? paramsObj['_stepUpAssertion'] : undefined));
              const wsBoundPort = ws.data.boundPort ?? daemon.getBoundPort();
              const { expectedOrigins, expectedRpId } = auth.resolveStepUpWebAuthnExpectations(wsBoundPort, ws.data.allowedOrigin);
              const paramSessionId = typeof paramsObj?.['sessionId'] === 'string' && paramsObj['sessionId'].trim()
                ? paramsObj['sessionId'].trim()
                : undefined;
              const principalId = livePrincipal.kind === 'owner' ? 'owner' : livePrincipal.deviceId;
              const activeRid = live.relayReachabilityController?.rendezvousId ?? undefined;
              let decision: Awaited<ReturnType<RemoteAccessService['stepUp']['evaluateStepUp']>>;
              try {
                decision = await live.remoteAccessService.stepUp.evaluateStepUp({
                  viaRelay: true,
                  methodFacts: { riskClass },
                  requireStepUp: true,
                  binding: {
                    method: 'WS',
                    path: methodName,
                    principalId,
                    ...(paramSessionId ? { sessionId: paramSessionId } : {}),
                    ...(activeRid ? { rendezvousId: activeRid } : {}),
                  },
                  expectedOrigin: [...expectedOrigins],
                  expectedRpId,
                  assertionHeader,
                  requireUserVerification: true,
                });
              } catch {
                if (live.daemonStopped || sink.isClosed()) {
                  detachAndClose(1001, 'Daemon shutting down');
                  return { code: 'SERVICE_UNAVAILABLE', message: 'Daemon shutting down', status: 503 };
                }
                return { code: 'STEP_UP_REQUIRED', message: 'Step-up verification failed.', status: 428 };
              }
              const postCheckFailure = checkWsSessionAndRelayAlive();
              if (postCheckFailure) {
                return postCheckFailure;
              }
              if (!decision.allowed) {
                return {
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
                  detachAndClose(1001, 'Daemon shutting down');
                  return { code: 'SERVICE_UNAVAILABLE', message: 'Daemon shutting down', status: 503 };
                }
                stillRequired = sink.getSetting<boolean>('remote.requireStepUpForMutations', false) === true;
              } catch {
                if (live.daemonStopped || sink.isClosed()) {
                  detachAndClose(1001, 'Daemon shutting down');
                  return { code: 'SERVICE_UNAVAILABLE', message: 'Daemon shutting down', status: 503 };
                }
                stillRequired = true;
              }
              if (!live.remoteAccessService && stillRequired) {
                return {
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
                  code: 'STEP_UP_REQUIRED',
                  refusalCode: 'binding-mismatch',
                  ...describeStepUpRefusal('binding-mismatch'),
                  message: 'Daemon relay identity rotated during step-up verification; mint a fresh challenge and retry.',
                  status: 428,
                };
              }
              return null;
            },
            runRpc: (fn) => {
              const livePrincipal = ws.data.principal;
              if (!livePrincipal) {
                return fn();
              }
              const liveTransport: RequestTransportKind = livePrincipal.kind === 'device'
                ? 'paired-channel'
                : ws.data.isRelayed === true
                  ? (ws.data.transport === 'paired-channel' ? 'paired-channel' : 'remote-unpaired')
                  : (ws.data.transport ?? 'remote-unpaired');
              return requestPrincipalStorage.run(livePrincipal, () =>
                requestTransportStorage.run(liveTransport, () =>
                  requestRpcTransportStorage.run('ws', () =>
                    requestRelayedStorage.run(ws.data.isRelayed === true, () =>
                      requestOriginStorage.run(ws.data.allowedOrigin ?? null, fn),
                    ),
                  ),
                ),
              );
            },
          });
        },
        message(ws, message) {
          const closeNow = (code: number, reason: string): void => {
            if (ws.data.closeSocket) {
              ws.data.closeSocket(code, reason);
            } else {
              try { ws.close(code, reason); } catch { /* already closed */ }
            }
          };
          if (live.daemonStopped) {
            closeNow(1001, 'Daemon shutting down');
            return;
          }
          // Re-validate cookie session & live token principal on EVERY incoming WS message so
          // logout, device revocation, expiry, and live permissions.mode peer-ceiling tightening take effect immediately!
          if (!auth.isCookieSessionAlive(ws.data.cookieId)) {
            closeNow(4001, 'Session expired or logged out');
            return;
          }
          if (ws.data.presentedRelayCode) {
            if (!live.remoteAccessService) {
              closeNow(4001, 'Relay code revoked');
              return;
            }
            live.remoteAccessService.revokeExpiredPairingRelayCodes();
            if (!live.remoteAccessService.relayCodes.isCodeActive(ws.data.presentedRelayCode)) {
              closeNow(4001, 'Relay code revoked');
              return;
            }
          }
          const livePrincipal = auth.revalidateStoredPrincipal({
            rawToken: ws.data.rawToken,
            principal: ws.data.principal,
            authSource: ws.data.authSource,
          });
          if (!livePrincipal) {
            closeNow(4001, 'Unauthorized');
            return;
          }
          ws.data.principal = livePrincipal;
          if (ws.data.kind === 'preview-tunnel') {
            if (!hasPreviewTunnelScope(livePrincipal)) {
              closeNow(4003, 'Preview tunnel scope revoked');
              return;
            }
            ws.data.tunnelSession?.onWsMessage(message);
            return;
          }
          const transport: RequestTransportKind = livePrincipal.kind === 'device'
            ? 'paired-channel'
            : ws.data.isRelayed === true
              ? (ws.data.transport === 'paired-channel' ? 'paired-channel' : 'remote-unpaired')
              : (ws.data.transport ?? 'remote-unpaired');
          const raw = typeof message === 'string' ? message : Buffer.from(message).toString('utf8');
          void requestPrincipalStorage.run(livePrincipal, () =>
            requestTransportStorage.run(transport, () =>
              requestRpcTransportStorage.run('ws', () =>
                requestRelayedStorage.run(ws.data.isRelayed === true, () =>
                  requestOriginStorage.run(ws.data.allowedOrigin ?? null, () =>
                    ws.data.handlers?.onMessage(raw) ?? Promise.resolve(),
                  ),
                ),
              ),
            ),
          );
        },
        drain(ws) {
          if (ws.data.kind === 'preview-tunnel') {
            ws.data.tunnelSession?.onWsDrain();
            return;
          }
          ws.data.outbox?.notifyDrain();
        },
        close(ws) {
          if (ws.data.tunnelSession) {
            const ts = ws.data.tunnelSession;
            ws.data.tunnelSession = undefined;
            activePreviewTunnels.delete(ts);
            ts.close(1000, 'WebSocket closed');
          }
          ws.data.handlers?.onClose();
          ws.data.handlers = undefined;
          if (ws.data.deviceWsEntry) {
            auth.activeDeviceWsEntries.delete(ws.data.deviceWsEntry);
            const remoteSignalId = ws.data.remotePowerSignalId ?? `ws_${ws.data.deviceWsEntry.deviceId}`;
            ws.data.remotePowerSignalId = undefined;
            if (activeRemotePowerIds.has(remoteSignalId)) {
              activeRemotePowerIds.delete(remoteSignalId);
              if (live.powerManager) {
                void live.powerManager.setWorkSignal({
                  signal: 'activeRemoteSessions',
                  action: 'decrement',
                  id: remoteSignalId,
                }).catch(() => {});
              }
            }
            ws.data.deviceWsEntry = undefined;
          }
          if (ws.data.relayCodeEntry) {
            auth.activeRelayCodeWsEntries.delete(ws.data.relayCodeEntry);
            ws.data.relayCodeEntry = undefined;
          }
          if (ws.data.cookieId) {
            const set = auth.activeCookieWsClosers.get(ws.data.cookieId);
            if (set) {
              if (ws.data.cookieCloser) {
                set.delete(ws.data.cookieCloser);
                ws.data.cookieCloser = undefined;
              }
              if (set.size === 0) auth.activeCookieWsClosers.delete(ws.data.cookieId);
            }
          }
          if (ws.data.liveWsClient) {
            auth.activeLiveWsClients.delete(ws.data.liveWsClient);
            ws.data.liveWsClient = undefined;
          }
          if (ws.data.outbox) {
            auth.activeWsOutboxes.delete(ws.data.outbox);
            ws.data.outbox.close();
            ws.data.outbox = undefined;
          }
        },
      },
    });

  return {
    universalHttpMcp,
    handleHttpRequest,
    createBunServer,
  };
}
