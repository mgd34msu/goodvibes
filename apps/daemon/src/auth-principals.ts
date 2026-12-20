import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir, networkInterfaces, userInfo } from 'node:os';
import { basename, isAbsolute, relative, resolve } from 'node:path';
import {
  autonomyLevelToPermissionMode,
  AutonomyLevelSchema,
  getAutonomyLevelSpec,
  getEventDomain,
  PermissionModeSchema,
  permissionModeToAutonomyLevel,
  type AutonomyLevel,
  type EventDomain,
  type EventEnvelope,
  type GoodVibesModule,
  type PermissionMode,
  type RiskClass,
  type RpcAuthPolicy,
  type RpcMethodRegistration,
  type SessionEvent,
  type SessionRecord,
  unrefTimer,
} from '@goodvibes/contracts';
import {
  computeFleetAggregateUsage,
  type FleetCoordinator,
  type FleetProcessNode,
  type FleetReadFilterOptions,
  type ProcessCostSource,
  type ProcessCostState,
  type ProcessUsage,
} from '@goodvibes/fleet';
import type { EventSink, KernelWsHub, SessionEngine, WebSocketOutbox } from '@goodvibes/kernel';
import type { CloudflareService } from '@goodvibes/mod-cloudflare';
import type { PeerLinkStore } from '@goodvibes/mod-peer-links';
import {
  RELAY_CODE_HEADER,
  RELAY_VIA_HEADER,
  type RelayReachabilityController,
  type RemoteAccessService,
} from '@goodvibes/mod-remote-access';
import type { PolicyGate } from '@goodvibes/policy';
import { redactExportText, redactLocalText, redactValue, type ExportRedactionContext } from '@goodvibes/redaction';
import {
  assertSafeWorkspaceDir,
  assertWithinWorkspace,
  resolvePathThroughSymlinks,
} from '@goodvibes/sandbox';
import type { PreviewTunnelSession, PreviewTunnelTarget } from './preview-tunnel.ts';
import { resolveRpcAuthPolicy } from './rpc-auth-policy.ts';
import {
  isValidWildcardOriginPattern,
  SUPPLEMENTAL_DISALLOWED_WILDCARD_SUFFIXES,
} from './ws-auth-cache.ts';

export { isValidWildcardOriginPattern, SUPPLEMENTAL_DISALLOWED_WILDCARD_SUFFIXES };

export const FORBIDDEN_WORKSPACE_PREFIXES = [
  '/etc/',
  '/usr/',
  '/bin/',
  '/sbin/',
  '/proc/',
  '/sys/',
  '/dev/',
  '/boot/',
  '/root/',
  '/private/etc/',
];

export function validateWorkspacePath(rawPath: string): string {
  const resolved = resolve(rawPath.trim());
  assertSafeWorkspaceDir(resolved, 'workspace/worktree path');
  const real = resolvePathThroughSymlinks(resolved);
  for (const c of [resolved, real]) {
    if (!c || FORBIDDEN_WORKSPACE_PREFIXES.some((prefix) => c.startsWith(prefix))) {
      throw new Error(`Refused restricted workspace/worktree path: "${resolved}"`);
    }
  }
  return resolved;
}

/**
 * Bind an OAuth callback HTTP listener on BOTH IPv4 (`127.0.0.1`) and IPv6 (`::1`) loopback
 * on the same port so `http://localhost:<port>/auth/callback` works regardless of whether a
 * browser resolves `localhost` to IPv4 or IPv6. When `port === 0`, binds IPv4 first and
 * mirrors the assigned ephemeral port on `::1`.
 */
export function bindDualStackLoopbackCallbackServer(
  port: number,
  fetchHandler: (req: Request) => Response | Promise<Response>,
): {
  readonly servers: Array<{ readonly port?: number | undefined; stop: (closeActive?: boolean) => void }>;
  readonly boundPort: number;
  readonly stop: (graceful: boolean) => void;
} {
  const servers: Array<{ readonly port?: number | undefined; stop: (closeActive?: boolean) => void }> = [];
  let resolvedPort = port;
  for (const bindHost of ['127.0.0.1', '::1'] as const) {
    try {
      const srv = Bun.serve({
        hostname: bindHost,
        port: resolvedPort,
        fetch: fetchHandler,
      });
      if (resolvedPort === 0 && typeof srv.port === 'number' && srv.port > 0) {
        resolvedPort = srv.port;
      }
      servers.push(srv);
    } catch {
      // Best-effort per address family (e.g. IPv6 disabled or stack already bound)
    }
  }
  const stop = (graceful: boolean): void => {
    if (graceful) {
      const drainTimer = setTimeout(() => {
        for (const srv of servers) {
          try { srv.stop(false); } catch { /* ignore */ }
        }
        const forceTimer = setTimeout(() => {
          for (const srv of servers) {
            try { srv.stop(true); } catch { /* ignore */ }
          }
        }, 2_000);
        unrefTimer(forceTimer);
      }, 250);
      unrefTimer(drainTimer);
    } else {
      for (const srv of servers) {
        try { srv.stop(true); } catch { /* ignore */ }
      }
    }
  };
  return { servers, boundPort: resolvedPort, stop };
}

export function ownBrowserOrigins(
  boundPort: number,
  boundHost?: string,
  interfacesProvider: () => ReturnType<typeof networkInterfaces> = networkInterfaces,
): ReadonlySet<string> {
  const set = new Set<string>([
    'http://tauri.localhost',
    'https://tauri.localhost',
    'tauri://localhost',
  ]);
  const addNormalized = (raw: string): void => {
    try {
      set.add(new URL(raw).origin.toLowerCase());
    } catch {
      // ignore invalid host format
    }
  };
  const addHostOrigins = (rawHost: string): void => {
    const bare = rawHost.trim().replace(/^\[|\]$/g, '').replace(/%.*$/, '');
    if (!bare) return;
    const formatted = bare.includes(':') ? `[${bare}]` : bare;
    addNormalized(`http://${formatted}:${boundPort}`);
    addNormalized(`https://${formatted}:${boundPort}`);
  };
  addNormalized(`http://127.0.0.1:${boundPort}`);
  addNormalized(`http://localhost:${boundPort}`);
  addNormalized(`http://[::1]:${boundPort}`);
  const bareBoundHost = boundHost?.trim().replace(/^\[|\]$/g, '') ?? '';
  if (bareBoundHost === '0.0.0.0' || bareBoundHost === '::') {
    try {
      for (const addrs of Object.values(interfacesProvider())) {
        if (!addrs) continue;
        for (const iface of addrs) {
          if (!iface?.address) continue;
          addHostOrigins(iface.address);
        }
      }
    } catch {
      // ignore networkInterfaces() errors in restricted sandboxes
    }
  } else if (
    bareBoundHost
    && bareBoundHost !== '127.0.0.1'
    && bareBoundHost !== 'localhost'
    && bareBoundHost !== '::1'
  ) {
    addHostOrigins(bareBoundHost);
  }
  return set;
}

export function isAllowedWsOrigin(
  origin: string | null,
  options?: {
    readonly boundPort?: number | undefined;
    readonly boundHost?: string | undefined;
    readonly allowedRemoteOrigins?: readonly string[] | undefined;
    /** Require a non-null allowed Origin (mandatory for cookie-authenticated browser requests). */
    readonly requireOrigin?: boolean | undefined;
  },
): boolean {
  if (!origin) return !options?.requireOrigin;
  const trimmed = origin.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return false;
  // Strictly allow ONLY exact serialized `tauri://localhost` (note: WHATWG URL returns `origin === "null"` for non-special `tauri:` scheme!)
  if (trimmed.toLowerCase() === 'tauri://localhost') return true;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    // RFC 6454 serialized Origin headers never include credentials, non-empty paths, trailing slashes, queries, or fragments
    if (
      parsed.username
      || parsed.password
      || parsed.pathname !== '/'
      || parsed.search
      || parsed.hash
      || trimmed.endsWith('/')
    ) {
      return false;
    }
    const normalizedOrigin = parsed.origin.toLowerCase();
    // Strictly allow ONLY `http(s)://tauri.localhost` (never arbitrary `tauri://*` or `goodvibes://*`)
    if (
      normalizedOrigin === 'http://tauri.localhost'
      || normalizedOrigin === 'https://tauri.localhost'
    ) {
      return true;
    }
    if (options?.boundPort !== undefined && ownBrowserOrigins(options.boundPort, options.boundHost).has(normalizedOrigin)) {
      return true;
    }
    // Never trust spoofable request Host / X-Forwarded-Host headers; remote origins must be explicitly allowlisted
    const h = parsed.hostname.toLowerCase();
    for (const allowed of options?.allowedRemoteOrigins ?? []) {
      const clean = allowed.trim().toLowerCase().replace(/\/+$/, '');
      if (!clean) continue;
      if (clean === normalizedOrigin) return true;
      if (
        parsed.protocol === 'https:'
        && (parsed.port === '' || parsed.port === '443')
        && clean.includes('*')
        && isValidWildcardOriginPattern(clean)
      ) {
        const suffix = clean.startsWith('https://*.')
          ? clean.slice('https://*'.length)
          : clean.startsWith('*.')
            ? clean.slice(1)
            : '';
        // Single-label subdomain match only (`sub.example.com`, NOT `a.b.example.com`)
        if (suffix && h.endsWith(suffix) && h.length > suffix.length) {
          const subLabel = h.slice(0, h.length - suffix.length);
          if (subLabel.length > 0 && !subLabel.includes('.')) {
            return true;
          }
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

export function securityHeaders(): Record<string, string> {
  return {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'SAMEORIGIN',
    'referrer-policy': 'no-referrer',
    // W3C CSP3 host-source grammar forbids IPv6 bracket literals (`[::1]`); `'self'` already covers same-origin HTTP/WS on IPv6 loopback.
    'content-security-policy':
      "default-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob: https: http://127.0.0.1:* http://localhost:*; media-src 'self' data: blob:; connect-src 'self' https: wss: ws://127.0.0.1:* ws://localhost:* http://127.0.0.1:* http://localhost:*; frame-src 'self' http://127.0.0.1:* http://localhost:*;",
  };
}

export type AuthPrincipal =
  | {
      readonly kind: 'owner';
      readonly authSource?: ResolvedAuthSource | undefined;
      readonly sessionId?: string | undefined;
      readonly targetSurface?: string | undefined;
      readonly credentialExpiresAt?: number | undefined;
      readonly cfEmail?: string | undefined;
      readonly cfTeamDomain?: string | undefined;
      readonly cfExpectedAud?: string | undefined;
    }
  | {
      readonly kind: 'device';
      readonly deviceId: string;
      readonly scopes: readonly string[];
      readonly authSource?: ResolvedAuthSource | undefined;
      readonly peerCeiling?: PermissionMode | undefined;
      readonly sessionId?: string | undefined;
      readonly targetSurface?: string | undefined;
      readonly credentialExpiresAt?: number | undefined;
      readonly cfEmail?: string | undefined;
      readonly cfTeamDomain?: string | undefined;
      readonly cfExpectedAud?: string | undefined;
    };

export type RequestTransportKind = 'local-cli' | 'local-webui' | 'paired-channel' | 'remote-unpaired';

export const FORWARDING_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'cf-connecting-ip',
  'true-client-ip',
  'via',
] as const;

export function parseHostHeaderHostname(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    return end > 0 ? trimmed.slice(1, end) : '';
  }
  const colon = trimmed.indexOf(':');
  return colon >= 0 && trimmed.indexOf(':', colon + 1) < 0 ? trimmed.slice(0, colon) : trimmed;
}

export function isLoopbackAddress(addr: string): boolean {
  const norm = addr.trim().toLowerCase();
  return norm === '127.0.0.1' || norm === '::1' || norm === '::ffff:127.0.0.1';
}

export function isLoopbackHostName(hostname: string): boolean {
  const norm = hostname.trim().toLowerCase();
  return norm === '127.0.0.1' || norm === 'localhost' || norm === '::1' || norm === '[::1]';
}

export const requestPrincipalStorage = new AsyncLocalStorage<AuthPrincipal>();
export const requestTransportStorage = new AsyncLocalStorage<RequestTransportKind>();
export const requestRpcTransportStorage = new AsyncLocalStorage<'http' | 'ws' | 'internal'>();
export const requestRelayedStorage = new AsyncLocalStorage<boolean>();
export const relayStepUpVerifiedStorage = new AsyncLocalStorage<boolean>();
export const requestOriginStorage = new AsyncLocalStorage<string | null>();

export function hasTruthyRelayToken(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return raw.split(',').some((part) => {
    const t = part.trim().toLowerCase();
    return t === '1' || t === 'true';
  });
}

export function hasRelayedHeader(headers: Headers): boolean {
  return hasTruthyRelayToken(headers.get(RELAY_VIA_HEADER))
    || hasTruthyRelayToken(headers.get('x-goodvibes-relayed'));
}

export function isRelayedHttpRequest(headers: Headers, transport: RequestTransportKind): boolean {
  return requestRelayedStorage.getStore() === true
    || hasRelayedHeader(headers)
    || transport === 'remote-unpaired';
}

export type DeviceAuthKind = 'device' | 'peer';

export function deviceAuthKindFromToken(rawToken: string): DeviceAuthKind | undefined {
  if (rawToken.startsWith('gvdev_') || rawToken.startsWith('gv_')) return 'device';
  if (rawToken.startsWith('gvpeer_')) return 'peer';
  return undefined;
}

export type ResolvedAuthSource = 'token' | 'continuation' | 'cloudflare-jwt';

export interface ActiveLiveWsClient {
  readonly getPrincipal: () => AuthPrincipal | undefined;
  readonly revalidatePrincipal?: (() => AuthPrincipal | null) | undefined;
  readonly sendCustomEvent: (envelope: Readonly<Record<string, unknown>>) => boolean;
}

export interface WsData {
  kind?: 'rpc' | 'preview-tunnel' | undefined;
  tunnelTarget?: PreviewTunnelTarget | undefined;
  tunnelSession?: PreviewTunnelSession | undefined;
  principal?: AuthPrincipal | undefined;
  rawToken?: string | undefined;
  authSource?: ResolvedAuthSource | undefined;
  cookieId?: string | undefined;
  cookieCloser?: (() => void) | undefined;
  deviceWsEntry?: { readonly deviceId: string; readonly authKind: DeviceAuthKind; readonly close: () => void } | undefined;
  remotePowerSignalId?: string | undefined;
  liveWsClient?: ActiveLiveWsClient | undefined;
  presentedRelayCode?: string | undefined;
  relayCodeEntry?: { readonly relayCode: string; readonly close: () => void } | undefined;
  transport?: RequestTransportKind | undefined;
  isRelayed?: boolean | undefined;
  compactWire?: boolean | undefined;
  allowedOrigin?: string | undefined;
  boundPort?: number | undefined;
  outbox?: WebSocketOutbox | undefined;
  closeSocket?: ((code: number, reason: string) => void) | undefined;
  invalidateAuthCache?: (() => void) | undefined;
  refreshAuthCache?: ((principal: AuthPrincipal) => void) | undefined;
  handlers?: {
    readonly onMessage: (raw: string) => Promise<void>;
    readonly onClose: () => void;
  } | undefined;
}

export type ResolvedRequestAuth = {
  readonly principal: AuthPrincipal;
  readonly viaCookie: boolean;
  readonly rawToken: string;
  readonly authSource?: ResolvedAuthSource | undefined;
  readonly cookieId?: string | undefined;
};

export const PEER_ALLOWED_READ_METHODS = new Set([
  'shell.snapshot',
  'session.detail',
  'session.search',
  'session.export',
  'tools.list',
  'drivers.status',
  'drivers.models',
  'providers.list',
  'models.catalog',
  'fleet.list',
  'contracts.list',
  'contracts.detail',
  'autonomy.get',
]);

export const PEER_ALLOWED_WRITE_METHODS = new Set([
  'session.create',
  'session.update',
  'session.fork',
  'session.rewind',
  'session.delete',
  'turn.send',
  'turn.cancel',
  'turn.steer',
  'queue.edit',
  'queue.delete',
  'delegate.spawn',
  'contracts.run',
  'session.receiveHandoff',
]);

export const PEER_DENIED_EVENT_DOMAINS = new Set<EventDomain>(['pty', 'preview', 'settings', 'approval']);
export const RESTRICTED_DEVICE_DENIED_EVENT_DOMAINS = new Set<EventDomain>(['pty', 'preview', 'settings', 'approval']);

export function isPeerPrincipal(principal: AuthPrincipal | undefined): boolean {
  return principal?.kind === 'device' && principal.peerCeiling !== undefined;
}

export function isRestrictedDevicePrincipal(principal: AuthPrincipal | undefined): boolean {
  return Boolean(
    principal?.kind === 'device'
    && (principal.peerCeiling !== undefined || !principal.scopes.includes('admin')),
  );
}

export function isSessionScopedPrincipal(principal: AuthPrincipal | undefined): boolean {
  return Boolean(principal?.sessionId);
}

const principalRedactionProviders = new WeakMap<AuthPrincipal, () => ExportRedactionContext>();

export function buildDefaultExportRedactionContext(
  overrides?: Partial<ExportRedactionContext>,
): ExportRedactionContext {
  let currentUser: string | undefined;
  try {
    currentUser = userInfo().username;
  } catch {
    /* ignore */
  }
  const effectiveUser = overrides?.userName ?? currentUser;
  return {
    homeDirectory: overrides?.homeDirectory ?? homedir(),
    ...(effectiveUser ? { userName: effectiveUser } : {}),
    ...(overrides?.secretValues ? { secretValues: overrides.secretValues } : {}),
    ...(overrides?.profileValues ? { profileValues: overrides.profileValues } : {}),
  };
}

export interface SessionScopeLookup {
  readonly resolveFleetNodeSessionId?: ((nodeId: string) => string | undefined) | undefined;
  readonly hasFleetNode?: ((nodeId: string) => boolean) | undefined;
  readonly resolveApprovalSessionId?: ((approvalId: string) => string | undefined) | undefined;
  readonly resolveSessionCwd?: ((sessionId: string) => string | undefined) | undefined;
  readonly hasSessionCheckpoint?: ((sessionId: string, checkpointId: string, commitSha: string) => boolean) | undefined;
}

function canonicalizeFsPath(rawPath: string): string {
  const resolved = resolve(rawPath.trim());
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

export function createSessionScopeLookup(
  sink: EventSink,
  fleet?: FleetCoordinator | null,
): SessionScopeLookup {
  return {
    resolveFleetNodeSessionId: (nodeId: string): string | undefined => {
      const trimmed = nodeId.trim();
      if (!trimmed) return undefined;
      const liveNode = fleet?.listNodes(true).find((n) => n.id === trimmed)
        ?? sink.listFleetNodes().find((n) => n.id === trimmed);
      if (liveNode?.sessionId) return liveNode.sessionId;
      if (trimmed.startsWith('session:')) {
        const sid = trimmed.slice('session:'.length).trim();
        return sid || undefined;
      }
      if (trimmed.startsWith('sub_')) {
        const sid = trimmed.slice('sub_'.length).trim();
        return sid || undefined;
      }
      return undefined;
    },
    hasFleetNode: (nodeId: string): boolean => {
      const trimmed = nodeId.trim();
      if (!trimmed) return false;
      return Boolean(
        fleet?.listNodes(true).some((n) => n.id === trimmed)
        || sink.listFleetNodes().some((n) => n.id === trimmed),
      );
    },
    resolveApprovalSessionId: (approvalId: string): string | undefined => {
      const trimmed = approvalId.trim();
      if (!trimmed) return undefined;
      return sink.getApproval(trimmed)?.sessionId;
    },
    resolveSessionCwd: (sessionId: string): string | undefined => {
      const trimmed = sessionId.trim();
      if (!trimmed) return undefined;
      const sess = sink.getSession(trimmed);
      if (!sess) return undefined;
      const proj = sink.listProjects().find((p) => p.id === sess.projectId);
      return sess.worktreePath ?? proj?.path;
    },
    hasSessionCheckpoint: (sessionId: string, checkpointId: string, commitSha: string): boolean => {
      const trimmedSid = sessionId.trim();
      const trimmedId = checkpointId.trim();
      const trimmedSha = commitSha.trim().toLowerCase();
      if (!trimmedSid || !trimmedId || !trimmedSha) return false;
      return sink.listCheckpoints(trimmedSid).some(
        (cp) => cp.id === trimmedId && cp.sessionId === trimmedSid && cp.commitSha.toLowerCase() === trimmedSha,
      );
    },
  };
}

export function computeFleetAggregateForNodes(nodes: readonly FleetProcessNode[]): {
  readonly usage: ProcessUsage;
  readonly costState: ProcessCostState;
  readonly costUsd: number | null;
  readonly costSource?: ProcessCostSource | undefined;
} {
  return computeFleetAggregateUsage(nodes);
}

const SESSION_ID_PARAM_KEYS = new Set<string>([
  'sessionId',
  'parentSessionId',
  'sourceSessionId',
]);

/**
 * Recursively scan RPC params (including nested objects such as `checkpoint`, `input`,
 * `target`, `payload`) for any session identifier pointing at a foreign session.
 */
function findForeignSessionIdInParams(
  value: unknown,
  scopedSessionId: string,
  depth = 0,
  seen?: Set<object>,
): string | null {
  if (depth > 4 || !value || typeof value !== 'object') return null;
  const visited = seen ?? new Set<object>();
  if (visited.has(value)) return null;
  visited.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const mismatch = findForeignSessionIdInParams(item, scopedSessionId, depth + 1, visited);
      if (mismatch) return mismatch;
    }
    return null;
  }
  const obj = value as Record<string, unknown>;
  for (const [key, entry] of Object.entries(obj)) {
    if (SESSION_ID_PARAM_KEYS.has(key)) {
      if (typeof entry === 'string' && entry.trim() && entry.trim() !== scopedSessionId) {
        return entry.trim();
      }
    } else if (entry && typeof entry === 'object') {
      const mismatch = findForeignSessionIdInParams(entry, scopedSessionId, depth + 1, visited);
      if (mismatch) return mismatch;
    }
  }
  return null;
}

const SESSION_SCOPED_REQUIRED_SESSION_ID_METHODS = new Set<string>([
  'session.detail',
  'session.update',
  'session.delete',
  'session.rewind',
  'session.compact',
  'session.contextEdit',
  'session.export',
  'session.restoreCheckpoint',
  'session.setOverrides',
  'session.tightenCeiling',
  'turn.send',
  'turn.cancel',
  'turn.steer',
  'queue.edit',
  'queue.delete',
  'compaction.snapshots',
  'compaction.restore',
  'memory.turnInjections',
  'knowledge.turnInjections',
  'git.checkpoint.create',
]);

const SESSION_SCOPED_FILTERED_READ_METHODS = new Set<string>([
  'shell.snapshot',
  'fleet.list',
  'fleet.inspect',
  'fleet.archive',
  'fleet.status',
  'tools.list',
  'drivers.status',
  'drivers.models',
  'providers.list',
  'providers.contextWindows',
  'models.catalog',
  'daemon.health',
  'stepup.challenge.mint',
]);

const SESSION_SCOPED_FLEET_CONTROL_METHODS = new Set<string>([
  'fleet.steer',
  'fleet.stop',
  'fleet.kill',
  'fleet.pause',
  'fleet.resume',
  'fleet.interrupt',
]);

function resolveFleetNodeSessionIdWithFallback(
  nodeId: string,
  lookup?: SessionScopeLookup,
): string | undefined {
  if (lookup?.resolveFleetNodeSessionId) {
    return lookup.resolveFleetNodeSessionId(nodeId);
  }
  if (nodeId.startsWith('session:')) {
    return nodeId.slice('session:'.length).trim() || undefined;
  }
  if (nodeId.startsWith('sub_')) {
    return nodeId.slice('sub_'.length).trim() || undefined;
  }
  return undefined;
}

/**
 * Enforce single-session continuation scoping (`principal.sessionId`) on RPCs.
 * Uses fail-closed allowlist containment so host-global and cross-session RPCs (`pty.*`,
 * `preview.*`, `settings.*`, `secrets.*`, `plugins.*`, `mcp.*`, `remote.*`, `cluster.*`,
 * `cloudflare.*`, `payments.*`, `memory.*`, `knowledge.*`, `schedules.*`, `triggers.*`,
 * `watchers.*`, `channels.*`, `email.*`, `calendar.*`, `browser.*`, `ha.*`, `voice.*`,
 * `project.*`, `workspace.*`, `git.*`, etc.) cannot bypass single-session containment.
 * Returns a denial string if the call attempts to access another session or a non-session-scoped operation.
 */
export function authorizePrincipalSessionScope(
  principal: AuthPrincipal | undefined,
  method: string,
  params: unknown,
  lookup?: SessionScopeLookup,
): string | null {
  const paramsObj =
    params && typeof params === 'object' && !Array.isArray(params)
      ? (params as Record<string, unknown>)
      : undefined;

  // Enforce caller-supplied `sessionId` binding on `approval.resolve` BEFORE WebAuthn step-up
  // so a step-up challenge minted for `sessionId: 'sess-benign'` can never resolve an approval
  // belonging to another session (D4-08).
  if (method === 'approval.resolve' && paramsObj && Object.prototype.hasOwnProperty.call(paramsObj, 'sessionId') && paramsObj['sessionId'] !== undefined) {
    const requestedSid = typeof paramsObj['sessionId'] === 'string' ? paramsObj['sessionId'].trim() : '';
    if (!requestedSid) {
      return 'Forbidden: approval.resolve requires a non-empty sessionId when provided';
    }
    const approvalId = typeof paramsObj['approvalId'] === 'string' ? paramsObj['approvalId'].trim() : '';
    if (approvalId && lookup?.resolveApprovalSessionId) {
      const approvalSid = lookup.resolveApprovalSessionId(approvalId);
      if (approvalSid !== undefined && approvalSid !== requestedSid) {
        return `Forbidden: approval "${approvalId}" belongs to session "${approvalSid}", not "${requestedSid}"`;
      }
    }
  }

  const scopedSessionId = principal?.sessionId;
  if (!scopedSessionId) return null;

  // Reject any top-level or nested `sessionId` / `parentSessionId` / `sourceSessionId` mismatch
  // (e.g. `params.checkpoint?.sessionId`, `params.input?.sessionId`, `params.target?.sessionId`, `params.payload?.sessionId`).
  const foreignSid = findForeignSessionIdInParams(params, scopedSessionId);
  if (foreignSid) {
    return `Forbidden: continuation token is scoped to session "${scopedSessionId}" and cannot access session "${foreignSid}"`;
  }

  if (SESSION_SCOPED_REQUIRED_SESSION_ID_METHODS.has(method)) {
    const requestedSid = typeof paramsObj?.['sessionId'] === 'string' ? paramsObj['sessionId'].trim() : '';
    if (requestedSid !== scopedSessionId) {
      return `Forbidden: continuation token is scoped to session "${scopedSessionId}"`;
    }
    if (method === 'session.update') {
      if (
        paramsObj
        && (
          (Object.prototype.hasOwnProperty.call(paramsObj, 'worktreePath') && paramsObj['worktreePath'] !== undefined)
          || (Object.prototype.hasOwnProperty.call(paramsObj, 'cwd') && paramsObj['cwd'] !== undefined)
        )
      ) {
        return `Forbidden: continuation token scoped to session "${scopedSessionId}" cannot mutate session worktreePath or cwd`;
      }
    }
    if (method === 'git.checkpoint.create') {
      const rawCwd = typeof paramsObj?.['cwd'] === 'string' ? paramsObj['cwd'].trim() : '';
      const expectedCwd = lookup?.resolveSessionCwd?.(scopedSessionId)?.trim() ?? '';
      if (!rawCwd || !expectedCwd || canonicalizeFsPath(rawCwd) !== canonicalizeFsPath(expectedCwd)) {
        return `Forbidden: continuation token scoped to session "${scopedSessionId}" requires cwd to match the scoped session workspace`;
      }
    }
    return null;
  }

  if (method === 'git.checkpoint.restore') {
    const checkpoint =
      paramsObj?.['checkpoint']
      && typeof paramsObj['checkpoint'] === 'object'
      && !Array.isArray(paramsObj['checkpoint'])
        ? (paramsObj['checkpoint'] as Record<string, unknown>)
        : undefined;
    const checkpointSid = typeof checkpoint?.['sessionId'] === 'string' ? checkpoint['sessionId'].trim() : '';
    if (checkpointSid !== scopedSessionId) {
      return `Forbidden: continuation token is scoped to session "${scopedSessionId}" and cannot restore checkpoint for session "${checkpointSid || 'unknown'}"`;
    }
    const rawCwd = typeof paramsObj?.['cwd'] === 'string' ? paramsObj['cwd'].trim() : '';
    const expectedCwd = lookup?.resolveSessionCwd?.(scopedSessionId)?.trim() ?? '';
    if (!rawCwd || !expectedCwd || canonicalizeFsPath(rawCwd) !== canonicalizeFsPath(expectedCwd)) {
      return `Forbidden: continuation token scoped to session "${scopedSessionId}" requires cwd to match the scoped session workspace`;
    }
    const checkpointId = typeof checkpoint?.['id'] === 'string' ? checkpoint['id'].trim() : '';
    const commitSha = typeof checkpoint?.['commitSha'] === 'string' ? checkpoint['commitSha'].trim() : '';
    if (
      !checkpointId
      || !commitSha
      || lookup?.hasSessionCheckpoint?.(scopedSessionId, checkpointId, commitSha) !== true
    ) {
      return `Forbidden: continuation token scoped to session "${scopedSessionId}" cannot restore unverified checkpoint "${checkpointId || 'unknown'}"`;
    }
    return null;
  }

  if (method === 'fleet.register') {
    const requestedSid = typeof paramsObj?.['sessionId'] === 'string' ? paramsObj['sessionId'].trim() : '';
    if (requestedSid !== scopedSessionId) {
      return `Forbidden: continuation token is scoped to session "${scopedSessionId}"`;
    }
    if (paramsObj && Object.prototype.hasOwnProperty.call(paramsObj, 'id') && paramsObj['id'] !== undefined) {
      if (typeof paramsObj['id'] !== 'string') {
        return `Forbidden: continuation token is scoped to session "${scopedSessionId}" and received an invalid fleet node id`;
      }
      const trimmedId = paramsObj['id'].trim();
      if (trimmedId.length > 0) {
        const lowerId = trimmedId.toLowerCase();
        const existingSid = resolveFleetNodeSessionIdWithFallback(trimmedId, lookup);
        const alreadyExists = lookup?.hasFleetNode?.(trimmedId) === true;
        if (existingSid !== undefined && existingSid !== scopedSessionId) {
          return `Forbidden: continuation token is scoped to session "${scopedSessionId}" and cannot overwrite fleet node "${trimmedId}"`;
        }
        if (alreadyExists && existingSid !== scopedSessionId) {
          return `Forbidden: continuation token is scoped to session "${scopedSessionId}" and cannot overwrite unscoped fleet node "${trimmedId}"`;
        }
        if (trimmedId.startsWith('session:') && trimmedId.slice('session:'.length).trim() !== scopedSessionId) {
          return `Forbidden: continuation token is scoped to session "${scopedSessionId}" and cannot register fleet node "${trimmedId}"`;
        }
        if (trimmedId.startsWith('sub_') && trimmedId.slice('sub_'.length).trim() !== scopedSessionId) {
          return `Forbidden: continuation token is scoped to session "${scopedSessionId}" and cannot register fleet node "${trimmedId}"`;
        }
        if (trimmedId.startsWith('turn_') && existingSid !== scopedSessionId) {
          return `Forbidden: continuation token is scoped to session "${scopedSessionId}" and cannot register turn fleet node "${trimmedId}"`;
        }
        if (lowerId.startsWith('svc_') || lowerId.startsWith('external-harness') || lowerId.startsWith('obs_')) {
          return `Forbidden: continuation token is scoped to session "${scopedSessionId}" and cannot register host fleet node "${trimmedId}"`;
        }
      }
    }
    if (paramsObj && Object.prototype.hasOwnProperty.call(paramsObj, 'parentId') && paramsObj['parentId'] !== undefined) {
      const parentId = typeof paramsObj['parentId'] === 'string' ? paramsObj['parentId'].trim() : '';
      if (!parentId) {
        return `Forbidden: continuation token is scoped to session "${scopedSessionId}" and requires a valid parentId`;
      }
      const parentSid = resolveFleetNodeSessionIdWithFallback(parentId, lookup);
      if (!parentSid || parentSid !== scopedSessionId) {
        return `Forbidden: continuation token is scoped to session "${scopedSessionId}" and cannot attach to parent fleet node "${parentId}"`;
      }
    }
    return null;
  }

  if (SESSION_SCOPED_FLEET_CONTROL_METHODS.has(method)) {
    const nodeId = typeof paramsObj?.['nodeId'] === 'string' ? paramsObj['nodeId'].trim() : '';
    if (!nodeId) {
      return `Forbidden: continuation token is scoped to session "${scopedSessionId}" and requires a valid nodeId`;
    }
    const resolvedSid = resolveFleetNodeSessionIdWithFallback(nodeId, lookup);
    if (!resolvedSid || resolvedSid !== scopedSessionId) {
      return `Forbidden: continuation token is scoped to session "${scopedSessionId}" and cannot control fleet node "${nodeId}"`;
    }
    return null;
  }

  if (method === 'approval.resolve') {
    const approvalId = typeof paramsObj?.['approvalId'] === 'string' ? paramsObj['approvalId'].trim() : '';
    if (!approvalId) {
      return `Forbidden: continuation token is scoped to session "${scopedSessionId}" and requires a valid approvalId`;
    }
    const approvalSid = lookup?.resolveApprovalSessionId?.(approvalId);
    if (!approvalSid || approvalSid !== scopedSessionId) {
      return `Forbidden: continuation token is scoped to session "${scopedSessionId}" and cannot resolve approval "${approvalId}"`;
    }
    return null;
  }

  if (SESSION_SCOPED_FILTERED_READ_METHODS.has(method)) {
    return null;
  }

  return `Forbidden: continuation token scoped to session "${scopedSessionId}" cannot invoke "${method}"`;
}

export function sanitizeSnapshotForPrincipal(
  snap: ReturnType<EventSink['getShellSnapshot']>,
  principal: AuthPrincipal | undefined,
  redactionContext?: ExportRedactionContext | undefined,
): ReturnType<EventSink['getShellSnapshot']> {
  let out = snap;
  const isPeer = isPeerPrincipal(principal);
  const isRestricted = isRestrictedDevicePrincipal(principal);

  if (isPeer) {
    out = {
      ...out,
      previews: [],
      approvals: [],
      projects: out.projects.map((p) => ({
        ...p,
        path: `[workspace]/${basename(p.path) || p.name}`,
      })),
      sessions: out.sessions.map((s) => {
        const { worktreePath: _wt, ...rest } = s;
        return rest;
      }),
      drivers: out.drivers.map((d) => {
        const { binaryPath: _bp, ...rest } = d;
        return rest;
      }),
      fleet: out.fleet.filter(
        (f) =>
          Boolean(f.sessionId)
          && !f.isBackgroundService
          && !f.id.startsWith('obs_')
          && !f.id.startsWith('svc_'),
      ),
    };
  } else if (isRestricted) {
    // Non-admin paired devices lack `admin` scope required for `approval.resolve`
    // and must not receive pending owner approval commands/details, host previews, or observed OS/service nodes.
    out = {
      ...out,
      previews: [],
      approvals: [],
      fleet: out.fleet.filter(
        (f) => !f.isBackgroundService && !f.id.startsWith('obs_') && !f.id.startsWith('svc_'),
      ),
    };
  }

  if (principal?.sessionId) {
    const allowedSid = principal.sessionId;
    const scopedSessions = out.sessions.filter((s) => s.id === allowedSid);
    const allowedProjectIds = new Set(scopedSessions.map((s) => s.projectId));
    out = {
      ...out,
      projects: out.projects.filter((p) => allowedProjectIds.has(p.id)),
      sessions: scopedSessions,
      approvals: out.approvals.filter((a) => a.sessionId === allowedSid),
      fleet: out.fleet.filter((f) => f.sessionId === allowedSid),
      previews: [],
    };
  }

  const effectiveCtx =
    redactionContext
    ?? (principal ? principalRedactionProviders.get(principal)?.() : undefined)
    ?? buildDefaultExportRedactionContext();

  if (isRestricted) {
    return redactValue(out, 'export', effectiveCtx) as ReturnType<EventSink['getShellSnapshot']>;
  }
  return redactValue(out, 'local', { secretValues: effectiveCtx.secretValues }) as ReturnType<EventSink['getShellSnapshot']>;
}

function stripOptionalRecordKeys<T extends object>(value: T, keys: readonly string[]): T {
  const rec = value as Record<string, unknown>;
  let found = false;
  for (const key of keys) {
    if (key in rec) {
      found = true;
      break;
    }
  }
  if (!found) return value;
  const clone: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(rec)) {
    if (!keys.includes(k)) {
      clone[k] = v;
    }
  }
  return clone as T;
}

/**
 * Filter and sanitize a single `EventEnvelope` for live/replayed delivery over `/ws` or `/api/events`.
 * Returns `null` when the event must be dropped for `principal`.
 */
export function sanitizeEventEnvelopeForPrincipal(
  envelope: EventEnvelope,
  principal: AuthPrincipal | undefined,
  redactionContext?: ExportRedactionContext | undefined,
): EventEnvelope | null {
  const domain = getEventDomain(envelope.event);
  const isPeer = isPeerPrincipal(principal);
  const isRestricted = isRestrictedDevicePrincipal(principal);

  if (isPeer && PEER_DENIED_EVENT_DOMAINS.has(domain)) {
    return null;
  }
  if (isRestricted && RESTRICTED_DEVICE_DENIED_EVENT_DOMAINS.has(domain)) {
    return null;
  }
  if (principal?.sessionId && envelope.sessionId !== principal.sessionId) {
    return null;
  }

  if (!isPeer && !isRestricted) {
    return envelope;
  }

  let sanitizedEvent: SessionEvent = envelope.event;
  switch (sanitizedEvent.type) {
    case 'approval.requested':
    case 'approval.resolved':
    case 'pty.output':
    case 'pty.exited':
    case 'preview.updated':
    case 'settings.updated':
      return null;
    case 'fleet.upserted': {
      const node = sanitizedEvent.node;
      if (
        node.isBackgroundService
        || node.id.startsWith('obs_')
        || node.id.startsWith('svc_')
        || (isPeer && !node.sessionId)
      ) {
        return null;
      }
      const cleanedNode = stripOptionalRecordKeys(node, ['needsAttention', 'observedPid', 'binaryPath', 'worktreePath']);
      if (cleanedNode !== node) {
        sanitizedEvent = { ...sanitizedEvent, node: cleanedNode };
      }
      break;
    }
    case 'fleet.removed': {
      if (sanitizedEvent.nodeId.startsWith('obs_') || sanitizedEvent.nodeId.startsWith('svc_')) {
        return null;
      }
      break;
    }
    case 'project.upserted': {
      if (isPeer) {
        sanitizedEvent = {
          ...sanitizedEvent,
          project: {
            ...sanitizedEvent.project,
            path: `[workspace]/${basename(sanitizedEvent.project.path) || sanitizedEvent.project.name}`,
          },
        };
      }
      break;
    }
    case 'session.created':
    case 'session.updated': {
      if (isPeer) {
        const { worktreePath: _wt, ...rest } = sanitizedEvent.session;
        sanitizedEvent = {
          ...sanitizedEvent,
          session: stripOptionalRecordKeys(rest, ['binaryPath']),
        };
      } else {
        const cleanedSession = stripOptionalRecordKeys(sanitizedEvent.session, ['binaryPath']);
        if (cleanedSession !== sanitizedEvent.session) {
          sanitizedEvent = { ...sanitizedEvent, session: cleanedSession };
        }
      }
      break;
    }
    default:
      break;
  }

  const sanitizedEnvelope: EventEnvelope = sanitizedEvent === envelope.event
    ? envelope
    : { ...envelope, event: sanitizedEvent };
  const effectiveCtx =
    redactionContext
    ?? (principal ? principalRedactionProviders.get(principal)?.() : undefined)
    ?? buildDefaultExportRedactionContext();
  return redactValue(sanitizedEnvelope, 'export', effectiveCtx) as EventEnvelope;
}

/**
 * Build a principal-scoped Fleet read filter used consistently across `fleet.list`,
 * `fleet.inspect`, `fleet.archive`, and `fleet.status`.
 */
export function buildFleetReadFilterForPrincipal(
  principal: AuthPrincipal | undefined,
  redactionContext?: ExportRedactionContext | undefined,
): FleetReadFilterOptions {
  const isPeer = isPeerPrincipal(principal);
  const isRestricted = isRestrictedDevicePrincipal(principal);
  const effectiveCtx =
    redactionContext
    ?? (principal ? principalRedactionProviders.get(principal)?.() : undefined)
    ?? buildDefaultExportRedactionContext();
  return {
    isPeer,
    hideHostProcesses: isRestricted,
    hideApprovalDetails: isRestricted,
    principalKey: principal ? toPrincipalKey(principal) : 'owner',
    ...(principal?.sessionId ? { sessionId: principal.sessionId } : {}),
    redactText: isRestricted
      ? (text: string) => redactExportText(text, effectiveCtx)
      : (text: string) => redactLocalText(text, effectiveCtx.secretValues),
  };
}

/**
 * Sanitize and redact a `SessionRecord` according to caller principal boundaries:
 * strips host `worktreePath` for peer links, applies export-tier redaction for restricted
 * devices, and local secret redaction for owners.
 */
export function sanitizeSessionRecordForPrincipal(
  session: SessionRecord,
  principal: AuthPrincipal | undefined,
  redactionContext?: ExportRedactionContext | undefined,
): SessionRecord {
  const isPeer = isPeerPrincipal(principal);
  const isRestricted = isRestrictedDevicePrincipal(principal);
  const stripped: SessionRecord = isPeer
    ? (() => {
        const { worktreePath: _wt, ...rest } = session;
        return rest;
      })()
    : session;
  const effectiveCtx =
    redactionContext
    ?? (principal ? principalRedactionProviders.get(principal)?.() : undefined)
    ?? buildDefaultExportRedactionContext();
  if (isRestricted) {
    return redactValue(stripped, 'export', effectiveCtx) as SessionRecord;
  }
  return redactValue(stripped, 'local', { secretValues: effectiveCtx.secretValues }) as SessionRecord;
}

/**
 * Sanitize and redact a `SessionDetail` payload according to caller principal boundaries.
 */
export function sanitizeSessionDetailForPrincipal(
  detail: NonNullable<ReturnType<EventSink['getSessionDetail']>>,
  principal: AuthPrincipal | undefined,
  redactionContext?: ExportRedactionContext | undefined,
): NonNullable<ReturnType<EventSink['getSessionDetail']>> {
  const isPeer = isPeerPrincipal(principal);
  const isRestricted = isRestrictedDevicePrincipal(principal);
  const out = isPeer
    ? {
        ...detail,
        session: (() => {
          const { worktreePath: _wt, ...rest } = detail.session;
          return rest;
        })(),
      }
    : detail;
  const effectiveCtx =
    redactionContext
    ?? (principal ? principalRedactionProviders.get(principal)?.() : undefined)
    ?? buildDefaultExportRedactionContext();
  if (isRestricted) {
    return redactValue(out, 'export', effectiveCtx) as NonNullable<ReturnType<EventSink['getSessionDetail']>>;
  }
  return redactValue(out, 'local', { secretValues: effectiveCtx.secretValues }) as NonNullable<ReturnType<EventSink['getSessionDetail']>>;
}

export const SESSION_CEILING_SETTING_PREFIX = 'session.ceiling.';
export const LOCAL_EMBEDDINGS_KEY_BINDING_SETTING = 'local.embeddings.apiKeyBinding';
export const LOCAL_EMBEDDINGS_REPLICATED_SETTING = 'local.embeddings.fromCluster';

export interface SessionCeilingRecord {
  readonly permissionCeiling?: PermissionMode | undefined;
  readonly autonomyCeiling?: AutonomyLevel | undefined;
}

const PERMISSION_MODE_RANK: Readonly<Record<PermissionMode, number>> = {
  plan: 0,
  ask: 1,
  'jev-decides': 2,
  'just-vibes': 3,
  yolo: 4,
};

export function intersectPermissionModes(a: PermissionMode, b: PermissionMode): PermissionMode {
  return PERMISSION_MODE_RANK[a] <= PERMISSION_MODE_RANK[b] ? a : b;
}

export function intersectAutonomyLevels(a: AutonomyLevel, b: AutonomyLevel): AutonomyLevel {
  return getAutonomyLevelSpec(a).index <= getAutonomyLevelSpec(b).index ? a : b;
}

export function readSessionCeiling(sink: EventSink, sessionId: string): SessionCeilingRecord | undefined {
  if (sink.isClosed()) return undefined;
  const raw = sink.getSetting<unknown>(`${SESSION_CEILING_SETTING_PREFIX}${sessionId}`, null);
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const rec = raw as Record<string, unknown>;
  const perm = PermissionModeSchema.safeParse(rec['permissionCeiling']);
  const auto = AutonomyLevelSchema.safeParse(rec['autonomyCeiling']);
  if (!perm.success && !auto.success) return undefined;
  return {
    ...(perm.success ? { permissionCeiling: perm.data } : {}),
    ...(auto.success ? { autonomyCeiling: auto.data } : {}),
  };
}

export function writeSessionCeiling(
  sink: EventSink,
  sessionId: string,
  ceiling: SessionCeilingRecord | undefined,
): void {
  if (sink.isClosed()) return;
  const key = `${SESSION_CEILING_SETTING_PREFIX}${sessionId}`;
  if (!ceiling || (ceiling.permissionCeiling === undefined && ceiling.autonomyCeiling === undefined)) {
    sink.deleteSetting(key);
    return;
  }
  sink.setSetting(key, {
    ...(ceiling.permissionCeiling !== undefined ? { permissionCeiling: ceiling.permissionCeiling } : {}),
    ...(ceiling.autonomyCeiling !== undefined ? { autonomyCeiling: ceiling.autonomyCeiling } : {}),
  });
}

export function deleteSessionCeiling(sink: EventSink, sessionId: string): void {
  if (sink.isClosed()) return;
  sink.deleteSetting(`${SESSION_CEILING_SETTING_PREFIX}${sessionId}`);
}

/**
 * Re-clamp a ceiling-bound (or peer/non-owner) session's materialized `session.overrides.<id>`
 * against the live global `permissions.mode` / `autonomy.level` so non-admin and peer ceilings
 * act as dynamic upper bounds rather than pinning permissive modes across global lockdown.
 * Returns `true` if `session.overrides.<id>` changed.
 */
export function reclampSessionCeilingForLiveGlobal(
  sink: EventSink,
  engine: SessionEngine,
  policy: PolicyGate,
  sessionId: string,
  isPeerExposed = false,
  options?: { readonly allowRestoreToCeiling?: boolean | undefined },
): boolean {
  if (sink.isClosed()) return false;
  const existing = engine.getSessionOverrides(sessionId);
  const ceiling = readSessionCeiling(sink, sessionId);
  const isNonOwner = isPeerExposed || existing?.turnInputParty?.party === 'other';
  if (!ceiling && !isNonOwner) {
    return false;
  }
  const hostMode = policy.clampPermissionMode(
    sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
  );
  const hostAutonomy = policy.clampAutonomyLevel(sink.getAutonomyLevel());
  const allowRestoreToCeiling = options?.allowRestoreToCeiling === true;

  let nextPerm: PermissionMode | undefined;
  let nextAutonomy: AutonomyLevel | undefined;

  if (ceiling) {
    if (ceiling.permissionCeiling !== undefined) {
      nextPerm = intersectPermissionModes(hostMode, ceiling.permissionCeiling);
      if (!allowRestoreToCeiling && existing?.permissionMode !== undefined) {
        nextPerm = intersectPermissionModes(nextPerm, existing.permissionMode);
      }
    } else if (existing?.permissionMode !== undefined) {
      nextPerm = intersectPermissionModes(hostMode, existing.permissionMode);
    }
    if (ceiling.autonomyCeiling !== undefined) {
      nextAutonomy = intersectAutonomyLevels(hostAutonomy, ceiling.autonomyCeiling);
      if (!allowRestoreToCeiling && existing?.autonomyLevel !== undefined) {
        nextAutonomy = intersectAutonomyLevels(nextAutonomy, existing.autonomyLevel);
      }
    } else if (nextPerm !== undefined) {
      nextAutonomy = intersectAutonomyLevels(hostAutonomy, permissionModeToAutonomyLevel(nextPerm));
      if (!allowRestoreToCeiling && existing?.autonomyLevel !== undefined) {
        nextAutonomy = intersectAutonomyLevels(nextAutonomy, existing.autonomyLevel);
      }
    } else if (existing?.autonomyLevel !== undefined) {
      nextAutonomy = intersectAutonomyLevels(hostAutonomy, existing.autonomyLevel);
    }
    if (
      nextPerm !== undefined
      && nextAutonomy !== undefined
      && autonomyLevelToPermissionMode(nextAutonomy) !== nextPerm
    ) {
      const modeAutonomy = permissionModeToAutonomyLevel(nextPerm);
      if (getAutonomyLevelSpec(modeAutonomy).index < getAutonomyLevelSpec(nextAutonomy).index) {
        nextAutonomy = modeAutonomy;
      }
    }
  } else {
    // Legacy peer/non-owner session without explicit `session.ceiling.<id>` row:
    // clamp any materialized permissive override strictly downward to live host mode/autonomy.
    if (existing?.permissionMode !== undefined) {
      nextPerm = intersectPermissionModes(hostMode, existing.permissionMode);
    }
    if (existing?.autonomyLevel !== undefined) {
      nextAutonomy = intersectAutonomyLevels(hostAutonomy, existing.autonomyLevel);
    }
    if (
      nextPerm !== undefined
      && nextAutonomy !== undefined
      && autonomyLevelToPermissionMode(nextAutonomy) !== nextPerm
    ) {
      const modeAutonomy = permissionModeToAutonomyLevel(nextPerm);
      if (getAutonomyLevelSpec(modeAutonomy).index < getAutonomyLevelSpec(nextAutonomy).index) {
        nextAutonomy = modeAutonomy;
      }
    }
  }

  if (nextPerm === existing?.permissionMode && nextAutonomy === existing?.autonomyLevel) {
    return false;
  }

  const updated = {
    ...(existing ?? {}),
    ...(nextPerm !== undefined ? { permissionMode: nextPerm } : {}),
    ...(nextAutonomy !== undefined ? { autonomyLevel: nextAutonomy } : {}),
  };
  engine.setSessionOverrides(sessionId, updated);
  return true;
}

/**
 * Re-clamp all live sessions that have a dynamic ceiling or peer/non-owner bound
 * against the live global `permissions.mode` / `autonomy.level`.
 * Returns the set of session IDs whose effective overrides changed.
 */
export function reclampAllSessionCeilingsForLiveGlobal(
  sink: EventSink,
  engine: SessionEngine,
  policy: PolicyGate,
  isPeerExposedFn?: (sessionId: string) => boolean,
): Set<string> {
  const changed = new Set<string>();
  if (sink.isClosed()) return changed;
  for (const s of sink.listSessions()) {
    if (s.status === 'closed') continue;
    if (
      reclampSessionCeilingForLiveGlobal(
        sink,
        engine,
        policy,
        s.id,
        isPeerExposedFn?.(s.id) ?? false,
        { allowRestoreToCeiling: true },
      )
    ) {
      changed.add(s.id);
    }
  }
  return changed;
}

export const ADMIN_ONLY_RPC_METHODS = new Set([
  'git.checkpoint.restore',
  'session.restoreCheckpoint',
  'session.handoff',
  'phone.dispatch',
  'git.worktree.create',
  'git.worktree.remove',
  'browser.launch',
  'browser.shutdown',
  'browser.evaluate',
  'remote.verifyDeviceToken',
  'plugins.status',
  'plugins.list',
  'plugins.reload',
  'plugins.unload',
  'plugins.invokeCommand',
  'plugins.sendChannelMessage',
  'plugins.respondPrompt',
  'outbox.listUnknown',
  'outbox.resolveUnknown',
  'daemon.outbox.deadLetters',
  'daemon.outbox.requeue',
  'onepassword.listItems',
  'onepassword.verifyRef',
  'mcp.repin',
  'mcp.oauthStart',
  'mcp.oauthComplete',
]);

export const ADMIN_ONLY_RPC_PREFIXES = [
  'cluster.',
  'cloudflare.',
  'peers.',
  'onepassword.',
] as const;

export function withKeyedLock<T>(
  locks: Map<string, Promise<void>>,
  key: string,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = locks.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolveLock) => {
    release = resolveLock;
  });
  const tail = prev.then(() => current);
  locks.set(key, tail);
  return prev.then(fn).finally(() => {
    release();
    if (locks.get(key) === tail) {
      locks.delete(key);
    }
  });
}

export const PASSKEY_OFFER_RPC_METHODS = new Set([
  'stepup.registration.begin',
  'stepup.registration.complete',
]);

export type RpcAuthDenialCode =
  | 'FORBIDDEN_UNCLASSIFIED_RPC' | 'FORBIDDEN_OWNER_ONLY' | 'FORBIDDEN_ADMIN_REQUIRED'
  | 'FORBIDDEN_PEER_DENIED' | 'FORBIDDEN_SESSION_SCOPED' | 'FORBIDDEN_MISSING_SCOPE';

export type RpcAuthDecision =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: RpcAuthDenialCode; readonly message: string };

const denyRpcAuth = (code: RpcAuthDenialCode, message: string): RpcAuthDecision => ({ ok: false, code, message });

export function authorizePrincipalRpc(
  principal: AuthPrincipal,
  method: string,
  reg?: { readonly authPolicy?: RpcAuthPolicy | undefined },
  hasPasskeyRegOffer?: (deviceId: string) => boolean,
): RpcAuthDecision {
  const policy = resolveRpcAuthPolicy(method, reg);
  if (principal.kind === 'owner') {
    if (principal.sessionId) {
      if (!policy) return denyRpcAuth('FORBIDDEN_UNCLASSIFIED_RPC', `Unclassified RPC "${method}" denied (no authPolicy registered)`);
      if ((policy.sessionScoped ?? 'forbidden') === 'forbidden') return denyRpcAuth('FORBIDDEN_SESSION_SCOPED', `Continuation token scoped to session "${principal.sessionId}" cannot invoke "${method}"`);
    }
    return { ok: true };
  }
  if (!policy) return denyRpcAuth('FORBIDDEN_UNCLASSIFIED_RPC', `Unclassified RPC "${method}" denied for device "${principal.deviceId}" (no authPolicy registered)`);
  if (principal.sessionId && (policy.sessionScoped ?? 'forbidden') === 'forbidden') return denyRpcAuth('FORBIDDEN_SESSION_SCOPED', `Continuation token scoped to session "${principal.sessionId}" cannot invoke "${method}"`);
  if (policy.access === 'owner-only') return denyRpcAuth('FORBIDDEN_OWNER_ONLY', `Paired device "${principal.deviceId}" cannot invoke owner-only RPC "${method}"`);
  if (principal.peerCeiling !== undefined && policy.peerAllowed !== true) return denyRpcAuth('FORBIDDEN_PEER_DENIED', `Peer link "${principal.deviceId}" is not permitted to invoke "${method}"`);
  const scopes = new Set(principal.scopes);
  if (scopes.has('admin')) return { ok: true };
  if (PASSKEY_OFFER_RPC_METHODS.has(method) && principal.peerCeiling === undefined && hasPasskeyRegOffer?.(principal.deviceId) === true) return { ok: true };
  if (policy.access === 'admin') return denyRpcAuth('FORBIDDEN_ADMIN_REQUIRED', `Paired device "${principal.deviceId}" lacks "admin" scope required for "${method}"`);
  const requiredScopes = policy.requiredScopes ?? [];
  if (requiredScopes.length === 0) return denyRpcAuth('FORBIDDEN_MISSING_SCOPE', `Paired device "${principal.deviceId}" denied "${method}" (empty requiredScopes policy)`);
  for (const required of requiredScopes) {
    if (!scopes.has(required) && !(scopes.has('*') && (required === 'session:read' || required === 'session:write'))) {
      return denyRpcAuth('FORBIDDEN_MISSING_SCOPE', `Paired device "${principal.deviceId}" lacks "${required}" scope required for "${method}"`);
    }
  }
  return { ok: true };
}

export const toPrincipalKey = (principal: AuthPrincipal): string =>
  principal.kind === 'owner' ? 'owner' : `device:${principal.deviceId}`;

/**
 * Partition RPC idempotency caches by both principal identity AND single-session scope so
 * unscoped parent-device responses can never leak to single-session `gvcont_` tokens (or across sessions).
 */
export const toPrincipalIdempotencyScope = (principal: AuthPrincipal | undefined): string => {
  const base = principal?.kind === 'device' ? `device:${principal.deviceId}` : 'owner';
  return principal?.sessionId ? `${base}:session:${principal.sessionId}` : base;
};

export function makeRoomForSessionEntry<V extends { readonly expiresAt: number; readonly principalKey: string }>(
  map: Map<string, V>,
  principalKey: string,
  maxTotal: number,
  maxPerDevice: number,
  nowMs: number,
  onEvict?: (key: string) => void,
): boolean {
  const removeKey = (key: string): void => {
    map.delete(key);
    onEvict?.(key);
  };
  for (const [k, v] of [...map.entries()]) {
    if (v.expiresAt <= nowMs) {
      removeKey(k);
    }
  }
  const isOwner = principalKey === 'owner';
  if (!isOwner) {
    const ownKeys: string[] = [];
    for (const [k, v] of map.entries()) {
      if (v.principalKey === principalKey) ownKeys.push(k);
    }
    let ownCount = ownKeys.length;
    let idx = 0;
    while (ownCount >= maxPerDevice && idx < ownKeys.length) {
      const oldestOwn = ownKeys[idx]!;
      idx += 1;
      if (map.has(oldestOwn)) {
        removeKey(oldestOwn);
        ownCount -= 1;
      }
    }
  }
  while (map.size >= maxTotal) {
    if (isOwner) {
      let victimKey: string | undefined;
      for (const [k, v] of map.entries()) {
        if (v.principalKey !== 'owner') {
          victimKey = k;
          break;
        }
      }
      if (victimKey === undefined) {
        victimKey = map.keys().next().value;
      }
      if (victimKey === undefined) break;
      removeKey(victimKey);
    } else {
      let ownOldestKey: string | undefined;
      for (const [k, v] of map.entries()) {
        if (v.principalKey === principalKey) {
          ownOldestKey = k;
          break;
        }
      }
      if (ownOldestKey === undefined) {
        return false;
      }
      removeKey(ownOldestKey);
    }
  }
  return true;
}

export interface ActiveSseClient {
  readonly deviceId?: string | undefined;
  readonly authKind?: DeviceAuthKind | undefined;
  readonly cookieId?: string | undefined;
  readonly relayCode?: string | undefined;
  principal?: AuthPrincipal | undefined;
  readonly revalidatePrincipal?: (() => AuthPrincipal | null) | undefined;
  readonly sendCustomEvent?: ((envelope: Readonly<Record<string, unknown>>) => boolean) | undefined;
  readonly close: () => void;
}

export interface ActiveDeviceWsEntry {
  readonly deviceId: string;
  readonly authKind: DeviceAuthKind;
  readonly close: () => void;
}

export interface ActiveRelayCodeWsEntry {
  readonly relayCode: string;
  readonly close: () => void;
}

export interface WsTicketEntry {
  readonly rawToken: string;
  readonly principal: AuthPrincipal;
  readonly authSource: ResolvedAuthSource;
  readonly origin: string | null;
  readonly expiresAt: number;
  readonly principalKey: string;
  readonly cookieId?: string | undefined;
}

export interface BrowserSessionEntry {
  readonly rawToken: string;
  readonly principal: AuthPrincipal;
  readonly authSource: ResolvedAuthSource;
  readonly principalKey: string;
  readonly deviceId?: string | undefined;
  readonly expiresAt: number;
}

export interface DaemonAuthDeps {
  readonly host: string;
  readonly requestedPort: number;
  readonly token: string;
  readonly clockNow: () => number;
  readonly browserSessionTtlMs: number;
  readonly sink: EventSink;
  readonly policy: PolicyGate;
  readonly getHub: () => KernelWsHub | null;
  readonly getRemoteAccessService: () => RemoteAccessService | null;
  readonly getCloudflareService?: (() => CloudflareService | null) | undefined;
  readonly getPeerLinksStore: () => PeerLinkStore | null;
  readonly getRelayReachabilityController: () => RelayReachabilityController | null;
  readonly getBoundPort: () => number;
  readonly isDaemonStopped: () => boolean;
  readonly getRedactionContext?: (() => ExportRedactionContext) | undefined;
}

export interface DaemonAuthManager {
  readonly activeSseClients: Set<ActiveSseClient>;
  readonly activeLiveWsClients: Set<ActiveLiveWsClient>;
  readonly activeDeviceWsEntries: Set<ActiveDeviceWsEntry>;
  readonly activeRelayCodeWsEntries: Set<ActiveRelayCodeWsEntry>;
  readonly activeCookieWsClosers: Map<string, Set<() => void>>;
  readonly activeWsOutboxes: Set<WebSocketOutbox>;
  readonly wsTickets: Map<string, WsTicketEntry>;
  readonly MAX_WS_TICKETS: number;
  readonly MAX_WS_TICKETS_PER_DEVICE: number;
  readonly WS_TICKET_TTL_MS: number;
  readonly browserSessions: Map<string, BrowserSessionEntry>;
  readonly MAX_BROWSER_SESSIONS: number;
  readonly MAX_BROWSER_SESSIONS_PER_DEVICE: number;
  readonly BROWSER_SESSION_TTL_MS: number;
  getWsEventsDropped(): number;
  incrementWsEventsDropped(): void;
  getAuthCacheGeneration(): number;
  invalidateAuthCache(): void;
  authorizeDaemonRpc(principal: AuthPrincipal, method: string, riskClass: RiskClass): string | null;
  severRevokedRelayPipes(reason?: string): number;
  disconnectSseDevice(deviceId?: string, authKind?: DeviceAuthKind): void;
  disconnectWsDevice(deviceId?: string, authKind?: DeviceAuthKind): void;
  revokeCookieConnections(cookieId: string): void;
  isCookieSessionAlive(cookieId: string | undefined): boolean;
  revokeBrowserSessions(deviceId?: string, authKind?: DeviceAuthKind): void;
  resolveTokenPrincipal(candidate: string | null): AuthPrincipal | null;
  revalidateStoredPrincipal(entry: {
    readonly rawToken?: string | undefined;
    readonly principal?: AuthPrincipal | undefined;
    readonly authSource?: ResolvedAuthSource | undefined;
  }): AuthPrincipal | null;
  broadcastCustomEvent(
    event: Readonly<Record<string, unknown>>,
    opts?: {
      readonly targetDeviceId?: string | undefined;
      readonly allowPeer?: boolean | undefined;
      readonly adminOnly?: boolean | undefined;
    },
  ): number;
  sweepExpiredBrowserSessions(): void;
  readCookieValueFromHeaders(headers: Headers, name: string): string | null;
  readCookieValue(req: Request, name: string): string | null;
  hasExplicitBearerAuth(headers: Headers): boolean;
  bindResolvedAuthToHeaders(headers: Headers, resolved: ResolvedRequestAuth): void;
  resolveAuthFromHeaders(headers: Headers): ResolvedRequestAuth | null;
  resolveAuthFromHeadersAsync(headers: Headers): Promise<ResolvedRequestAuth | null>;
  isSameAuthContinuity(initial: ResolvedRequestAuth, rechecked: ResolvedRequestAuth | null): rechecked is ResolvedRequestAuth;
  resolveRequestAuth(req: Request): ResolvedRequestAuth | null;
  resolveRequestAuthAsync(req: Request): Promise<ResolvedRequestAuth | null>;
  resolveRequestPrincipal(req: Request, _allowQueryToken?: boolean): AuthPrincipal | null;
  isPresentedRelayCodeActive(code: string | undefined): boolean;
  rejectInvalidPresentedRelayCode(
    headers: Headers,
    opts?: { readonly recordLastSeen?: boolean | undefined },
  ): Response | null;
  readAllowedRemoteOrigins(): string[];
  extractValidatedHostHeaderHostname(hostHeader: string | null): string | null;
  isAllowedMcpHost(hostHeader: string | null): boolean;
  isAllowedMcpOrigin(originHeader: string | null): boolean;
  resolveStepUpWebAuthnExpectations(
    boundPort: number,
    validatedOrigin: string | null | undefined,
  ): { readonly expectedOrigins: readonly string[]; readonly expectedRpId: string };
}

export function createDaemonAuthManager(deps: DaemonAuthDeps): DaemonAuthManager {
  const tokenBuf = Buffer.from(deps.token, 'utf8');
  const activeSseClients = new Set<ActiveSseClient>();
  const activeLiveWsClients = new Set<ActiveLiveWsClient>();
  const activeDeviceWsEntries = new Set<ActiveDeviceWsEntry>();
  const activeRelayCodeWsEntries = new Set<ActiveRelayCodeWsEntry>();
  const activeCookieWsClosers = new Map<string, Set<() => void>>();
  const activeWsOutboxes = new Set<WebSocketOutbox>();
  const wsTickets = new Map<string, WsTicketEntry>();
  const MAX_WS_TICKETS = 512;
  const MAX_WS_TICKETS_PER_DEVICE = 32;
  const WS_TICKET_TTL_MS = 15_000;
  // HttpOnly browser session cookies bound to the live underlying credential so revocation,
  // module disablement, and live peer-ceiling changes take effect immediately on EVERY request.
  const browserSessions = new Map<string, BrowserSessionEntry>();
  const MAX_BROWSER_SESSIONS = 256;
  const MAX_BROWSER_SESSIONS_PER_DEVICE = 16;
  const BROWSER_SESSION_TTL_MS = deps.browserSessionTtlMs;
  let wsEventsDropped = 0;
  let authCacheGeneration = 0;
  const invalidateAuthCache = (): void => { authCacheGeneration += 1; };
  // Single-use `gvcont_` continuation tokens & pre-authenticated relay headers bound once per Headers instance
  const redeemedContinuationsByHeaders = new WeakMap<Headers, ResolvedRequestAuth>();
  const boundResolvedAuthByHeaders = new WeakMap<Headers, ResolvedRequestAuth>();

  const bindResolvedAuthToHeaders = (headers: Headers, resolved: ResolvedRequestAuth): void => {
    boundResolvedAuthByHeaders.set(headers, resolved);
    if (resolved.authSource === 'continuation') {
      redeemedContinuationsByHeaders.set(headers, resolved);
    }
  };

  const authorizeDaemonRpc = (principal: AuthPrincipal, method: string, _riskClass: RiskClass): string | null => {
    const decision = authorizePrincipalRpc(
      principal,
      method,
      undefined,
      (deviceId) => deps.getRemoteAccessService()?.stepUp.hasValidRegistrationOffer(deviceId) === true,
    );
    return decision.ok ? null : decision.message;
  };

  const severRevokedRelayPipes = (reason = 'revoked'): number => {
    invalidateAuthCache();
    const svc = deps.getRemoteAccessService();
    if (svc) {
      svc.revokeExpiredPairingRelayCodes();
    }
    let closed = 0;
    const relayReachabilityController = deps.getRelayReachabilityController();
    if (relayReachabilityController) {
      closed += relayReachabilityController.closeConnectionsPresenting(
        (presentedCode) => !presentedCode || !svc || !svc.relayCodes.isCodeActive(presentedCode),
        reason,
        { includeUnpresented: !svc },
      );
    }
    for (const entry of [...activeRelayCodeWsEntries]) {
      if (!svc || !svc.relayCodes.isCodeActive(entry.relayCode)) {
        activeRelayCodeWsEntries.delete(entry);
        try { entry.close(); } catch { /* already closed */ }
        closed += 1;
      }
    }
    for (const client of [...activeSseClients]) {
      if (client.relayCode && (!svc || !svc.relayCodes.isCodeActive(client.relayCode))) {
        activeSseClients.delete(client);
        try { client.close(); } catch { /* already closed */ }
        closed += 1;
      }
    }
    return closed;
  };

  const disconnectSseDevice = (deviceId?: string, authKind?: DeviceAuthKind): void => {
    for (const client of [...activeSseClients]) {
      if (!client.deviceId) continue;
      if (authKind !== undefined && client.authKind !== authKind) continue;
      if (deviceId === undefined || client.deviceId === deviceId) {
        activeSseClients.delete(client);
        try { client.close(); } catch { /* already closed */ }
      }
    }
  };

  const disconnectWsDevice = (deviceId?: string, authKind?: DeviceAuthKind): void => {
    invalidateAuthCache();
    for (const entry of [...activeDeviceWsEntries]) {
      if (authKind !== undefined && entry.authKind !== authKind) continue;
      if (deviceId === undefined || entry.deviceId === deviceId) {
        activeDeviceWsEntries.delete(entry);
        try { entry.close(); } catch { /* already closed */ }
      }
    }
    if (authKind === undefined) {
      deps.getHub()?.disconnectDevice(deviceId);
    }
  };

  const revokeCookieConnections = (cookieId: string): void => {
    invalidateAuthCache();
    for (const [ticketKey, ticketVal] of [...wsTickets.entries()]) {
      if (ticketVal.cookieId === cookieId) {
        wsTickets.delete(ticketKey);
      }
    }
    for (const client of [...activeSseClients]) {
      if (client.cookieId === cookieId) {
        activeSseClients.delete(client);
        try { client.close(); } catch { /* already closed */ }
      }
    }
    const wsSet = activeCookieWsClosers.get(cookieId);
    if (wsSet) {
      activeCookieWsClosers.delete(cookieId);
      for (const closeFn of [...wsSet]) {
        try { closeFn(); } catch { /* already closed */ }
      }
    }
  };

  const isCookieSessionAlive = (cookieId: string | undefined): boolean => {
    if (!cookieId) return true;
    const entry = browserSessions.get(cookieId);
    if (!entry || deps.clockNow() > entry.expiresAt) {
      if (entry) browserSessions.delete(cookieId);
      revokeCookieConnections(cookieId);
      return false;
    }
    return true;
  };

  const authKindForStoredEntry = (entry: {
    readonly rawToken: string;
    readonly authSource?: ResolvedAuthSource | undefined;
    readonly principal?: AuthPrincipal | undefined;
  }): DeviceAuthKind | undefined => {
    const byToken = deviceAuthKindFromToken(entry.rawToken);
    if (byToken) return byToken;
    if (entry.principal?.kind === 'device') {
      return isPeerPrincipal(entry.principal) ? 'peer' : 'device';
    }
    if (entry.authSource === 'continuation' || entry.authSource === 'cloudflare-jwt') return 'device';
    return undefined;
  };

  const revokeBrowserSessions = (deviceId?: string, authKind?: DeviceAuthKind): void => {
    invalidateAuthCache();
    for (const [cookieId, entry] of [...browserSessions.entries()]) {
      if (!entry.deviceId) continue;
      if (authKind !== undefined && authKindForStoredEntry(entry) !== authKind) continue;
      if (deviceId === undefined || entry.deviceId === deviceId) {
        browserSessions.delete(cookieId);
        revokeCookieConnections(cookieId);
      }
    }
    const targetKey = deviceId === undefined ? undefined : `device:${deviceId}`;
    for (const [ticketKey, ticketVal] of [...wsTickets.entries()]) {
      if (ticketVal.principalKey === 'owner') continue;
      if (authKind !== undefined && authKindForStoredEntry(ticketVal) !== authKind) continue;
      if (targetKey === undefined || ticketVal.principalKey === targetKey) {
        wsTickets.delete(ticketKey);
      }
    }
  };

  const attachRedactionProvider = <T extends AuthPrincipal>(principal: T): T => {
    if (deps.getRedactionContext) {
      principalRedactionProviders.set(principal, deps.getRedactionContext);
    }
    return principal;
  };

  const resolveTokenPrincipal = (candidate: string | null): AuthPrincipal | null => {
    if (!candidate) return null;
    const candBuf = Buffer.from(candidate, 'utf8');
    if (candBuf.length === tokenBuf.length && timingSafeEqual(candBuf, tokenBuf)) {
      return attachRedactionProvider({ kind: 'owner', authSource: 'token' });
    }
    const remoteAccessService = deps.getRemoteAccessService();
    if (remoteAccessService && candidate.startsWith('gvdev_')) {
      const verified = remoteAccessService.verifyAnyDeviceToken(candidate);
      if (verified.valid && verified.deviceId) {
        return attachRedactionProvider({ kind: 'device', deviceId: verified.deviceId, scopes: verified.scopes ?? [], authSource: 'token' });
      }
    }
    if (remoteAccessService && candidate.startsWith('gv_')) {
      const verified = remoteAccessService.companionTokens.verify(candidate);
      if (verified.valid && verified.record) {
        return attachRedactionProvider({
          kind: 'device',
          deviceId: `companion:${verified.record.id}`,
          scopes: ['session:read', 'session:write'],
          authSource: 'token',
        });
      }
    }
    const peerLinksStore = deps.getPeerLinksStore();
    if (peerLinksStore && candidate.startsWith('gvpeer_')) {
      const hostCeiling = PermissionModeSchema.safeParse(deps.sink.getSetting<unknown>('permissions.mode', 'jev-decides'));
      const clampedHostCeiling = deps.policy.clampPermissionMode(hostCeiling.success ? hostCeiling.data : 'ask');
      const verified = peerLinksStore.verifyAnyToken(candidate, clampedHostCeiling);
      if (verified.valid && verified.linkId && verified.effectiveCeiling) {
        const scopes = verified.effectiveCeiling === 'plan'
          ? ['session:read']
          : ['session:read', 'session:write'];
        return attachRedactionProvider({ kind: 'device', deviceId: verified.linkId, scopes, peerCeiling: verified.effectiveCeiling, authSource: 'token' });
      }
    }
    return null;
  };

  const readActiveCloudflareAccessConfig = (): {
    readonly teamDomain: string;
    readonly expectedAud: string;
    readonly ownerEmails: readonly string[];
  } | null => {
    const cfSvc = deps.getCloudflareService?.();
    if (!cfSvc) return null;
    const cfCfg = cfSvc.manager.state.readConfig();
    const settingTeamDomain = deps.sink.getSetting<unknown>('cloudflare.accessTeamDomain', null);
    const settingAud = deps.sink.getSetting<unknown>('cloudflare.accessAppAud', null);
    const teamDomain = (typeof settingTeamDomain === 'string' && settingTeamDomain.trim())
      || cfCfg.accessTeamDomain.trim();
    const expectedAud = (typeof settingAud === 'string' && settingAud.trim())
      || cfCfg.accessAppAud.trim();
    if (!teamDomain || !expectedAud) return null;
    const rawOwnerEmails = deps.sink.getSetting<unknown>('cloudflare.accessOwnerEmails', []);
    const ownerEmails = Array.isArray(rawOwnerEmails)
      ? rawOwnerEmails
          .filter((e): e is string => typeof e === 'string')
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean)
      : [];
    return { teamDomain, expectedAud, ownerEmails };
  };

  const revalidateStoredPrincipal = (entry: {
    readonly rawToken?: string | undefined;
    readonly principal?: AuthPrincipal | undefined;
    readonly authSource?: ResolvedAuthSource | undefined;
  }): AuthPrincipal | null => {
    const nowMs = deps.clockNow();
    const inferredSource: ResolvedAuthSource =
      entry.authSource
      ?? (entry.rawToken?.startsWith('gvcont_') ? 'continuation' : 'token');
    if (inferredSource === 'cloudflare-jwt') {
      const principal = entry.principal;
      if (!principal) return null;
      const cfConfig = readActiveCloudflareAccessConfig();
      if (!cfConfig) return null;
      if (principal.credentialExpiresAt === undefined || nowMs >= principal.credentialExpiresAt) {
        return null;
      }
      if (principal.cfTeamDomain !== undefined && principal.cfTeamDomain !== cfConfig.teamDomain) {
        return null;
      }
      if (principal.cfExpectedAud !== undefined && principal.cfExpectedAud !== cfConfig.expectedAud) {
        return null;
      }
      if (principal.kind === 'owner') {
        if (!principal.cfEmail || !cfConfig.ownerEmails.includes(principal.cfEmail)) {
          return null;
        }
      }
      return principal;
    }
    if (inferredSource === 'continuation') {
      const remoteAccessService = deps.getRemoteAccessService();
      if (!remoteAccessService || !entry.principal) return null;
      if (entry.principal.credentialExpiresAt !== undefined && nowMs >= entry.principal.credentialExpiresAt) {
        return null;
      }
      if (
        entry.principal.kind === 'device'
        && entry.principal.deviceId !== 'local-owner'
        && !remoteAccessService.isDeviceActive(entry.principal.deviceId)
      ) {
        return null;
      }
      return attachRedactionProvider(
        entry.principal.authSource === 'continuation'
          ? entry.principal
          : { ...entry.principal, authSource: 'continuation' },
      );
    }
    if (entry.rawToken) {
      return resolveTokenPrincipal(entry.rawToken);
    }
    return entry.principal ? attachRedactionProvider(entry.principal) : null;
  };

  const broadcastCustomEvent = (
    event: Readonly<Record<string, unknown>>,
    opts?: {
      readonly targetDeviceId?: string | undefined;
      readonly allowPeer?: boolean | undefined;
      readonly adminOnly?: boolean | undefined;
    },
  ): number => {
    const envelope: Readonly<Record<string, unknown>> = {
      seq: 0,
      eventId: `live_${randomUUID().slice(0, 12)}`,
      ts: deps.clockNow(),
      event,
    };
    const matchesRecipient = (principal: AuthPrincipal | undefined): boolean => {
      if (!principal) return false;
      if (isSessionScopedPrincipal(principal)) return false;
      if (!opts?.allowPeer && isPeerPrincipal(principal)) return false;
      if (opts?.adminOnly) {
        const isAdmin = principal.kind === 'owner' || (principal.kind === 'device' && principal.scopes.includes('admin'));
        if (!isAdmin) return false;
      }
      if (opts?.targetDeviceId) {
        if (principal.kind === 'owner') return true;
        return principal.kind === 'device' && principal.deviceId === opts.targetDeviceId;
      }
      return true;
    };
    let delivered = 0;
    for (const wsClient of [...activeLiveWsClients]) {
      try {
        const livePrincipal = wsClient.revalidatePrincipal
          ? wsClient.revalidatePrincipal() ?? undefined
          : wsClient.getPrincipal();
        if (!matchesRecipient(livePrincipal)) continue;
        if (wsClient.sendCustomEvent(envelope)) delivered += 1;
      } catch {
        // Ignore broken client delivery
      }
    }
    for (const sseClient of [...activeSseClients]) {
      if (!sseClient.sendCustomEvent) continue;
      try {
        const livePrincipal = sseClient.revalidatePrincipal
          ? sseClient.revalidatePrincipal() ?? undefined
          : sseClient.principal;
        if (!matchesRecipient(livePrincipal)) continue;
        if (sseClient.sendCustomEvent(envelope)) delivered += 1;
      } catch {
        // Ignore broken SSE client delivery
      }
    }
    return delivered;
  };

  const sweepExpiredBrowserSessions = (): void => {
    if (deps.isDaemonStopped()) return;
    const now = deps.clockNow();
    for (const [cookieId, entry] of [...browserSessions.entries()]) {
      if (now > entry.expiresAt || !revalidateStoredPrincipal(entry)) {
        browserSessions.delete(cookieId);
        revokeCookieConnections(cookieId);
      }
    }
    for (const [ticketKey, ticketVal] of [...wsTickets.entries()]) {
      if (now > ticketVal.expiresAt) {
        wsTickets.delete(ticketKey);
      }
    }
    const remoteAccessService = deps.getRemoteAccessService();
    if (remoteAccessService) {
      const revokedPairingCodes = remoteAccessService.revokeExpiredPairingRelayCodes();
      const relayReachabilityController = deps.getRelayReachabilityController();
      const hasTrackedRelayStreams = activeRelayCodeWsEntries.size > 0
        || [...activeSseClients].some((c) => Boolean(c.relayCode))
        || Boolean(relayReachabilityController && relayReachabilityController.activePipes > 0);
      if (revokedPairingCodes > 0 || hasTrackedRelayStreams) {
        severRevokedRelayPipes('pairing-expired');
      }
    }
  };

  const readCookieValueFromHeaders = (headers: Headers, name: string): string | null => {
    const raw = headers.get('cookie');
    if (!raw) return null;
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx === -1) continue;
      if (part.slice(0, idx).trim() === name) {
        return part.slice(idx + 1).trim();
      }
    }
    return null;
  };

  const readCookieValue = (req: Request, name: string): string | null =>
    readCookieValueFromHeaders(req.headers, name);

  const hasExplicitBearerAuth = (headers: Headers): boolean => {
    const auth = headers.get('authorization');
    return auth !== null && /^bearer(?:\s+|$)/i.test(auth.trim());
  };

  const resolveAuthFromHeaders = (headers: Headers): ResolvedRequestAuth | null => {
    const bound = boundResolvedAuthByHeaders.get(headers);
    if (bound) {
      if (bound.cookieId && !isCookieSessionAlive(bound.cookieId)) {
        boundResolvedAuthByHeaders.delete(headers);
        return null;
      }
      const liveBoundPrincipal = revalidateStoredPrincipal(bound);
      if (!liveBoundPrincipal) {
        boundResolvedAuthByHeaders.delete(headers);
        return null;
      }
      return { ...bound, principal: liveBoundPrincipal };
    }
    const auth = headers.get('authorization');
    if (auth !== null) {
      const trimmedAuth = auth.trim();
      if (/^bearer(?:\s+|$)/i.test(trimmedAuth)) {
        // Explicit Bearer header MUST fail closed — NEVER fall through to Cookie: gv_session
        if (!/^bearer\s+/i.test(trimmedAuth)) return null;
        const rawToken = trimmedAuth.replace(/^bearer\s+/i, '');
        if (rawToken.startsWith('gvcont_')) {
          const cached = redeemedContinuationsByHeaders.get(headers);
          if (cached && cached.rawToken === rawToken) {
            const liveCached = revalidateStoredPrincipal(cached);
            if (!liveCached) return null;
            return { ...cached, principal: liveCached };
          }
          const remoteAccessService = deps.getRemoteAccessService();
          if (!remoteAccessService) return null;
          try {
            const redeemed = remoteAccessService.continuations.redeem(rawToken);
            const principal: AuthPrincipal = attachRedactionProvider({
              kind: 'device',
              deviceId: redeemed.deviceId,
              scopes: redeemed.scopes,
              authSource: 'continuation',
              ...(redeemed.sessionId !== undefined ? { sessionId: redeemed.sessionId } : {}),
              ...(redeemed.targetSurface !== undefined ? { targetSurface: redeemed.targetSurface } : {}),
              credentialExpiresAt: redeemed.expiresAt,
            });
            const resolved: ResolvedRequestAuth = { principal, viaCookie: false, rawToken, authSource: 'continuation' };
            redeemedContinuationsByHeaders.set(headers, resolved);
            return resolved;
          } catch {
            return null;
          }
        }
        const p = resolveTokenPrincipal(rawToken);
        return p ? { principal: p, viaCookie: false, rawToken, authSource: 'token' } : null;
      }
    }
    const cookieId = readCookieValueFromHeaders(headers, 'gv_session');
    if (cookieId) {
      const entry = browserSessions.get(cookieId);
      if (entry) {
        if (deps.clockNow() > entry.expiresAt) {
          browserSessions.delete(cookieId);
          revokeCookieConnections(cookieId);
          return null;
        }
        // Re-validate the underlying credential LIVE so revoked devices & disabled modules lose access immediately
        const livePrincipal = revalidateStoredPrincipal(entry);
        if (!livePrincipal) {
          browserSessions.delete(cookieId);
          revokeCookieConnections(cookieId);
          return null;
        }
        return {
          principal: livePrincipal,
          viaCookie: true,
          rawToken: entry.rawToken,
          authSource: entry.authSource,
          cookieId,
        };
      }
    }
    return null;
  };

  const resolveAuthFromHeadersAsync = async (headers: Headers): Promise<ResolvedRequestAuth | null> => {
    const syncRes = resolveAuthFromHeaders(headers);
    if (syncRes) return syncRes;
    // If an explicit Bearer header was supplied and failed, fail closed without falling back to Cf-Access-Jwt-Assertion
    if (hasExplicitBearerAuth(headers)) return null;
    const cfJwt = headers.get('cf-access-jwt-assertion')?.trim();
    if (!cfJwt) return null;
    const cfSvc = deps.getCloudflareService?.();
    if (!cfSvc) return null;
    const cfConfig = readActiveCloudflareAccessConfig();
    if (!cfConfig) return null;
    try {
      const verified = await cfSvc.manager.jwtVerifier.verifyJwt(cfJwt, {
        teamDomain: cfConfig.teamDomain,
        expectedAud: cfConfig.expectedAud,
      });
      const email = verified.identity.email?.trim().toLowerCase() ?? '';
      const expiresAtMs = verified.identity.exp * 1000;
      if (deps.clockNow() >= expiresAtMs) {
        return null;
      }
      const isOwnerEmail = Boolean(email && cfConfig.ownerEmails.includes(email));
      const principal: AuthPrincipal = attachRedactionProvider(
        isOwnerEmail
          ? {
              kind: 'owner',
              authSource: 'cloudflare-jwt',
              credentialExpiresAt: expiresAtMs,
              cfEmail: email,
              cfTeamDomain: cfConfig.teamDomain,
              cfExpectedAud: cfConfig.expectedAud,
            }
          : {
              kind: 'device',
              deviceId: `cf:${email || verified.identity.sub}`,
              scopes: ['session:read', 'session:write'],
              authSource: 'cloudflare-jwt',
              credentialExpiresAt: expiresAtMs,
              ...(email ? { cfEmail: email } : {}),
              cfTeamDomain: cfConfig.teamDomain,
              cfExpectedAud: cfConfig.expectedAud,
            },
      );
      return { principal, viaCookie: false, rawToken: cfJwt, authSource: 'cloudflare-jwt' };
    } catch {
      return null;
    }
  };

  const isSameAuthContinuity = (
    initial: ResolvedRequestAuth,
    rechecked: ResolvedRequestAuth | null,
  ): rechecked is ResolvedRequestAuth =>
    Boolean(
      rechecked
      && toPrincipalKey(rechecked.principal) === toPrincipalKey(initial.principal)
      && rechecked.viaCookie === initial.viaCookie,
    );

  const resolveRequestAuth = (req: Request): ResolvedRequestAuth | null =>
    resolveAuthFromHeaders(req.headers);

  const resolveRequestAuthAsync = (req: Request): Promise<ResolvedRequestAuth | null> =>
    resolveAuthFromHeadersAsync(req.headers);

  const resolveRequestPrincipal = (req: Request, _allowQueryToken = false): AuthPrincipal | null =>
    resolveRequestAuth(req)?.principal ?? null;

  const isPresentedRelayCodeActive = (code: string | undefined): boolean => {
    if (!code) return true;
    const remoteAccessService = deps.getRemoteAccessService();
    if (!remoteAccessService) return false;
    remoteAccessService.revokeExpiredPairingRelayCodes();
    return remoteAccessService.relayCodes.isCodeActive(code);
  };

  const rejectInvalidPresentedRelayCode = (
    headers: Headers,
    opts?: { readonly recordLastSeen?: boolean | undefined },
  ): Response | null => {
    if (!headers.has(RELAY_CODE_HEADER)) return null;
    const code = headers.get(RELAY_CODE_HEADER)?.trim() ?? '';
    const remoteAccessService = deps.getRemoteAccessService();
    if (!remoteAccessService || !code) {
      return Response.json(
        { ok: false, code: 'RELAY_CODE_REVOKED', message: 'Presented relay code is missing, unknown, or revoked.' },
        { status: 401 },
      );
    }
    const shouldRecordLastSeen = (opts?.recordLastSeen ?? true) && relayStepUpVerifiedStorage.getStore() !== true;
    if (shouldRecordLastSeen) {
      remoteAccessService.revokeExpiredPairingRelayCodes();
      if (!remoteAccessService.relayCodes.verify(code).valid) {
        return Response.json(
          { ok: false, code: 'RELAY_CODE_REVOKED', message: 'Presented relay code is missing, unknown, or revoked.' },
          { status: 401 },
        );
      }
      return null;
    }
    // Always enforce live revocation/expiry even inside relayStepUpVerifiedStorage or on re-checks (read-only)
    if (!isPresentedRelayCodeActive(code)) {
      return Response.json(
        { ok: false, code: 'RELAY_CODE_REVOKED', message: 'Presented relay code is missing, unknown, or revoked.' },
        { status: 401 },
      );
    }
    return null;
  };

  const readAllowedRemoteOrigins = (): string[] => {
    const raw = deps.sink.getSetting<unknown>('remote.allowedOrigins', []);
    return Array.isArray(raw) ? raw.filter((o): o is string => typeof o === 'string') : [];
  };

  const extractValidatedHostHeaderHostname = (hostHeader: string | null): string | null => {
    if (!hostHeader) return null;
    const trimmed = hostHeader.trim().toLowerCase();
    if (!trimmed || /[\s@/\\?#]/.test(trimmed)) return null;
    if (trimmed.startsWith('[')) {
      const close = trimmed.indexOf(']');
      if (close <= 1) return null;
      const ipv6 = trimmed.slice(1, close);
      const rest = trimmed.slice(close + 1);
      if (rest.length > 0) {
        if (!/^:\d{1,5}$/.test(rest)) return null;
        const port = Number.parseInt(rest.slice(1), 10);
        if (port < 1 || port > 65535) return null;
      }
      return ipv6;
    }
    const firstColon = trimmed.indexOf(':');
    if (firstColon === -1) return trimmed;
    if (trimmed.indexOf(':', firstColon + 1) !== -1) return null;
    const portStr = trimmed.slice(firstColon + 1);
    if (!/^\d{1,5}$/.test(portStr)) return null;
    const port = Number.parseInt(portStr, 10);
    if (port < 1 || port > 65535) return null;
    return trimmed.slice(0, firstColon) || null;
  };

  const isAllowedMcpHost = (hostHeader: string | null): boolean => {
    const hostname = extractValidatedHostHeaderHostname(hostHeader);
    if (!hostname) return false;
    if (isLoopbackHostName(hostname)) return true;
    const bareBoundHost = deps.host.trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (bareBoundHost && bareBoundHost !== '0.0.0.0' && bareBoundHost !== '::' && hostname === bareBoundHost) {
      return true;
    }
    const boundPort = deps.getBoundPort();
    for (const ownOrigin of ownBrowserOrigins(boundPort, deps.host)) {
      try {
        const ownHost = new URL(ownOrigin).hostname.toLowerCase().replace(/^\[|\]$/g, '');
        if (ownHost && hostname === ownHost) return true;
      } catch {
        // ignore non-http own origin
      }
    }
    for (const allowed of readAllowedRemoteOrigins()) {
      const clean = allowed.trim().toLowerCase().replace(/\/+$/, '');
      if (!clean) continue;
      if (clean.includes('*') && isValidWildcardOriginPattern(clean)) {
        const suffix = clean.startsWith('https://*.')
          ? clean.slice('https://*'.length)
          : clean.startsWith('*.')
            ? clean.slice(1)
            : '';
        if (suffix && hostname.endsWith(suffix) && hostname.length > suffix.length) {
          const subLabel = hostname.slice(0, hostname.length - suffix.length);
          if (subLabel.length > 0 && !subLabel.includes('.')) {
            return true;
          }
        }
        continue;
      }
      try {
        const parsed = new URL(clean);
        if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
        const allowedHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
        if (allowedHost && hostname === allowedHost) return true;
      } catch {
        // ignore malformed origin entry
      }
    }
    return false;
  };

  const isAllowedMcpOrigin = (originHeader: string | null): boolean => {
    const boundPort = deps.getBoundPort();
    return isAllowedWsOrigin(originHeader, {
      boundPort,
      boundHost: deps.host,
      allowedRemoteOrigins: readAllowedRemoteOrigins(),
      requireOrigin: false,
    });
  };

  const resolveStepUpWebAuthnExpectations = (
    boundPort: number,
    validatedOrigin: string | null | undefined,
  ): { readonly expectedOrigins: readonly string[]; readonly expectedRpId: string } => {
    const configuredAllowedOrigins = deps.sink.getSetting<unknown>('remote.allowedOrigins', []);
    const exactAllowedOrigins = Array.isArray(configuredAllowedOrigins)
      ? configuredAllowedOrigins
          .filter((o): o is string => typeof o === 'string')
          .map((o) => o.trim().replace(/\/+$/, ''))
          .filter((o) => o.length > 0 && !o.includes('*'))
      : [];
    const expectedOrigins = new Set<string>();
    for (const own of ownBrowserOrigins(boundPort, deps.host)) {
      expectedOrigins.add(own);
    }
    for (const exact of exactAllowedOrigins) {
      expectedOrigins.add(exact);
    }
    if (validatedOrigin) {
      expectedOrigins.add(validatedOrigin);
    }
    const bareBoundHost = deps.host.trim().replace(/^\[|\]$/g, '');
    const boundIsLoopbackOrWildcard = isLoopbackHostName(bareBoundHost) || bareBoundHost === '0.0.0.0' || bareBoundHost === '::';
    if (boundIsLoopbackOrWildcard) {
      const portSuffix = boundPort > 0 ? `:${boundPort}` : '';
      expectedOrigins.add(`http://localhost${portSuffix}`);
      expectedOrigins.add(`http://127.0.0.1${portSuffix}`);
      expectedOrigins.add(`http://[::1]${portSuffix}`);
      expectedOrigins.add('http://localhost');
      expectedOrigins.add('https://localhost');
    }
    const configuredRpId = deps.sink.getSetting<string | null>('remote.stepUpRpId', null);
    let expectedRpId = typeof configuredRpId === 'string' ? configuredRpId.trim() : '';
    if (!expectedRpId && validatedOrigin) {
      try {
        const parsedOrigin = new URL(validatedOrigin);
        if (parsedOrigin.hostname) {
          const cleanHost = parsedOrigin.hostname.replace(/^\[|\]$/g, '');
          expectedRpId = isLoopbackHostName(parsedOrigin.hostname) ? 'localhost' : cleanHost;
        }
      } catch { /* ignore */ }
    }
    if (!expectedRpId) {
      expectedRpId = boundIsLoopbackOrWildcard ? 'localhost' : bareBoundHost;
    }
    return { expectedOrigins: [...expectedOrigins], expectedRpId };
  };

  return {
    activeSseClients,
    activeLiveWsClients,
    activeDeviceWsEntries,
    activeRelayCodeWsEntries,
    activeCookieWsClosers,
    activeWsOutboxes,
    wsTickets,
    MAX_WS_TICKETS,
    MAX_WS_TICKETS_PER_DEVICE,
    WS_TICKET_TTL_MS,
    browserSessions,
    MAX_BROWSER_SESSIONS,
    MAX_BROWSER_SESSIONS_PER_DEVICE,
    BROWSER_SESSION_TTL_MS,
    getWsEventsDropped: () => wsEventsDropped,
    incrementWsEventsDropped: () => { wsEventsDropped += 1; },
    getAuthCacheGeneration: () => authCacheGeneration,
    invalidateAuthCache,
    authorizeDaemonRpc,
    severRevokedRelayPipes,
    disconnectSseDevice,
    disconnectWsDevice,
    revokeCookieConnections,
    isCookieSessionAlive,
    revokeBrowserSessions,
    resolveTokenPrincipal,
    revalidateStoredPrincipal,
    broadcastCustomEvent,
    sweepExpiredBrowserSessions,
    readCookieValueFromHeaders,
    readCookieValue,
    hasExplicitBearerAuth,
    bindResolvedAuthToHeaders,
    resolveAuthFromHeaders,
    resolveAuthFromHeadersAsync,
    isSameAuthContinuity,
    resolveRequestAuth,
    resolveRequestAuthAsync,
    resolveRequestPrincipal,
    isPresentedRelayCodeActive,
    rejectInvalidPresentedRelayCode,
    readAllowedRemoteOrigins,
    extractValidatedHostHeaderHostname,
    isAllowedMcpHost,
    isAllowedMcpOrigin,
    resolveStepUpWebAuthnExpectations,
  };
}

const WORKSPACE_ROOT_PARAM_KEYS = ['cwd', 'workspaceRoot', 'repoRoot', 'worktreePath', 'projectPath', 'root', 'dir', 'directory'] as const;
const SUBPATH_STRING_PARAM_KEYS = ['filePath', 'targetPath', 'outputPath', 'sourcePath', 'inputPath'] as const;
const SUBPATH_ARRAY_PARAM_KEYS = ['paths', 'touchedPaths'] as const;

/**
 * RPC parameters whose names overlap with filesystem containment keys (`projectPath`, `path`)
 * but represent non-filesystem values (remote GitLab namespace slugs, HTTP/RPC paths, or replicated config keys).
 */
const NON_FILESYSTEM_PARAM_EXCLUSIONS: ReadonlyArray<{
  readonly match: (method: string) => boolean;
  readonly keys: ReadonlySet<string>;
}> = [
  {
    match: (method) => method.startsWith('gitlab.'),
    keys: new Set(['projectPath']),
  },
  {
    match: (method) =>
      method === 'tailscale.serveEnable'
      || method === 'stepup.challenge.mint'
      || method === 'cluster.config.set'
      || method === 'cluster.config.get',
    keys: new Set(['path']),
  },
];

function isNonFilesystemParam(method: string, key: string): boolean {
  return NON_FILESYSTEM_PARAM_EXCLUSIONS.some((rule) => rule.keys.has(key) && rule.match(method));
}

export interface WorkspaceContainmentTools {
  assertContainedInRegisteredProject(rawPath: string, label?: string): string;
  assertNonAdminSubpathContained(
    method: string,
    fieldLabel: string,
    rawTarget: string,
    baseWorkspaceRoot: string | undefined,
  ): string;
  wrapModuleWithWorkspaceContainment(
    mod: GoodVibesModule,
    shouldGuard: (method: string) => boolean,
  ): GoodVibesModule;
}

export function createWorkspaceContainmentTools(sink: EventSink): WorkspaceContainmentTools {
  const assertContainedInRegisteredProject = (rawPath: string, label = 'workspace'): string => {
    const root = validateWorkspacePath(rawPath);
    const caller = requestPrincipalStorage.getStore();
    if (caller?.kind === 'device' && !caller.scopes.includes('admin')) {
      for (const proj of sink.listProjects()) {
        try {
          return assertWithinWorkspace(proj.path, root);
        } catch {
          // Try next registered project
        }
      }
      throw new Error(`Forbidden: ${label} path must be contained within a registered project workspace`);
    }
    return root;
  };

  const assertNonAdminSubpathContained = (
    method: string,
    fieldLabel: string,
    rawTarget: string,
    baseWorkspaceRoot: string | undefined,
  ): string => {
    if (rawTarget.includes('\0')) {
      throw new Error(`Forbidden: ${method} ${fieldLabel} contains invalid NUL byte`);
    }
    const trimmed = rawTarget.trim();
    if (method.startsWith('git.') && (trimmed.startsWith(':') || trimmed.startsWith('-'))) {
      throw new Error(`Forbidden: ${method} ${fieldLabel} git pathspec magic or flag is not permitted for non-admin devices`);
    }
    let canonicalTarget: string;
    if (baseWorkspaceRoot !== undefined) {
      let canonicalAbs: string;
      try {
        canonicalAbs = assertWithinWorkspace(baseWorkspaceRoot, rawTarget);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Forbidden: ${method} ${fieldLabel} path must stay within workspace root: ${msg}`);
      }
      if (isAbsolute(rawTarget)) {
        canonicalTarget = canonicalAbs;
      } else {
        let canonicalBase = baseWorkspaceRoot;
        try {
          canonicalBase = realpathSync(baseWorkspaceRoot);
        } catch {
          // baseWorkspaceRoot is already canonicalized by assertContainedInRegisteredProject
        }
        const rel = relative(canonicalBase, canonicalAbs);
        if (rel === '') {
          canonicalTarget = '.';
        } else if (!isAbsolute(rel) && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\')) {
          canonicalTarget = rel;
        } else {
          canonicalTarget = canonicalAbs;
        }
      }
    } else {
      canonicalTarget = assertContainedInRegisteredProject(rawTarget, `${method} ${fieldLabel}`);
    }
    if (method.startsWith('git.') && (canonicalTarget.startsWith(':') || canonicalTarget.startsWith('-'))) {
      throw new Error(`Forbidden: ${method} ${fieldLabel} git pathspec magic or flag is not permitted for non-admin devices`);
    }
    return canonicalTarget;
  };

  const wrapModuleWithWorkspaceContainment = (
    mod: GoodVibesModule,
    shouldGuard: (method: string) => boolean,
  ): GoodVibesModule => ({
    manifest: mod.manifest,
    ...(mod.dispose ? { dispose: () => mod.dispose!() } : {}),
    setup: (ctx) =>
      mod.setup({
        ...ctx,
        registerRpc: <TInput, TOutput>(reg: RpcMethodRegistration<TInput, TOutput>) => {
          if (!shouldGuard(reg.method)) {
            ctx.registerRpc(reg);
            return;
          }
          ctx.registerRpc({
            ...reg,
            handler: async (input: TInput): Promise<TOutput> => {
              if (input && typeof input === 'object' && !Array.isArray(input)) {
                const rec = { ...(input as Record<string, unknown>) };
                let changed = false;
                let baseWorkspaceRoot: string | undefined;
                for (const key of WORKSPACE_ROOT_PARAM_KEYS) {
                  if (isNonFilesystemParam(reg.method, key)) continue;
                  const val = rec[key];
                  if (typeof val === 'string') {
                    const contained = assertContainedInRegisteredProject(val, `${reg.method} ${key}`);
                    rec[key] = contained;
                    changed = true;
                    if (baseWorkspaceRoot === undefined) baseWorkspaceRoot = contained;
                  }
                }
                const caller = requestPrincipalStorage.getStore();
                const isNonAdminDevice = caller?.kind === 'device' && !caller.scopes.includes('admin');
                if (isNonAdminDevice) {
                  if (typeof rec['rootDir'] === 'string') {
                    const contained = assertContainedInRegisteredProject(rec['rootDir'], `${reg.method} rootDir`);
                    rec['rootDir'] = contained;
                    changed = true;
                    if (baseWorkspaceRoot === undefined) baseWorkspaceRoot = contained;
                  }
                  if (Array.isArray(rec['roots'])) {
                    const checkedRoots: unknown[] = [];
                    let rootsChanged = false;
                    for (let i = 0; i < rec['roots'].length; i += 1) {
                      const item: unknown = rec['roots'][i];
                      if (item && typeof item === 'object' && !Array.isArray(item)) {
                        const itemRec = item as Record<string, unknown>;
                        if (typeof itemRec['dir'] === 'string') {
                          const containedDir = assertContainedInRegisteredProject(itemRec['dir'], `${reg.method} roots[${i}].dir`);
                          checkedRoots.push({ ...itemRec, dir: containedDir });
                          rootsChanged = true;
                          continue;
                        }
                      }
                      checkedRoots.push(item);
                    }
                    if (rootsChanged) {
                      rec['roots'] = checkedRoots;
                      changed = true;
                    }
                  }
                  for (const key of SUBPATH_STRING_PARAM_KEYS) {
                    const val = rec[key];
                    if (typeof val === 'string') {
                      const canonicalVal = assertNonAdminSubpathContained(reg.method, key, val, baseWorkspaceRoot);
                      if (canonicalVal !== val) {
                        rec[key] = canonicalVal;
                        changed = true;
                      }
                    }
                  }
                  if (
                    typeof rec['path'] === 'string'
                    && (baseWorkspaceRoot !== undefined || !isNonFilesystemParam(reg.method, 'path'))
                  ) {
                    const canonicalPath = assertNonAdminSubpathContained(reg.method, 'path', rec['path'], baseWorkspaceRoot);
                    if (canonicalPath !== rec['path']) {
                      rec['path'] = canonicalPath;
                      changed = true;
                    }
                  }
                  for (const key of SUBPATH_ARRAY_PARAM_KEYS) {
                    const val = rec[key];
                    if (Array.isArray(val)) {
                      const checkedArr: unknown[] = [];
                      let arrChanged = false;
                      for (let i = 0; i < val.length; i += 1) {
                        const entry: unknown = val[i];
                        if (typeof entry === 'string') {
                          const canonicalEntry = assertNonAdminSubpathContained(reg.method, `${key}[${i}]`, entry, baseWorkspaceRoot);
                          checkedArr.push(canonicalEntry);
                          if (canonicalEntry !== entry) arrChanged = true;
                          continue;
                        }
                        checkedArr.push(entry);
                      }
                      if (arrChanged) {
                        rec[key] = checkedArr;
                        changed = true;
                      }
                    }
                  }
                }
                return reg.handler((changed ? rec : input) as TInput);
              }
              return reg.handler(input);
            },
          });
        },
      }),
  });

  return {
    assertContainedInRegisteredProject,
    assertNonAdminSubpathContained,
    wrapModuleWithWorkspaceContainment,
  };
}
