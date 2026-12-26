import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { homedir, networkInterfaces } from 'node:os';
import { isAbsolute, relative, resolve } from 'node:path';
import {
  autonomyLevelToPermissionMode,
  AutonomyLevelSchema,
  getAutonomyLevelSpec,
  PermissionModeSchema,
  permissionModeToAutonomyLevel,
  type AutonomyLevel,
  type GoodVibesModule,
  type PermissionMode,
  type RiskClass,
  type RpcCall,
  type RpcMethodRegistration,
  unrefTimer,
} from '@goodvibes/contracts';
import {
  computeFleetAggregateUsage,
  type FleetCoordinator,
  type FleetProcessNode,
  type ProcessCostSource,
  type ProcessCostState,
  type ProcessUsage,
} from '@goodvibes/fleet';
import type { EventSink, KernelWsHub, SessionEngine, WebSocketOutbox } from '@goodvibes/kernel';
import type { CloudflareService } from '@goodvibes/mod-cloudflare';
import type { PeerLinkStore } from '@goodvibes/mod-peer-links';
import type {
  RelayReachabilityController,
  RemoteAccessService,
} from '@goodvibes/mod-remote-access';
import { RELAY_CODE_HEADER, RELAY_VIA_HEADER } from './opt-in-ports.ts';
import type { PolicyGate } from '@goodvibes/policy';
import type { ExportRedactionContext } from '@goodvibes/redaction';
import {
  assertLeadsWhereAdded,
  assertSafeNewWorkspaceDir,
  assertWithinWorkspace,
  isPathAtOrInside,
  resolvePathThroughSymlinks,
} from '@goodvibes/sandbox';
import type { PreviewTunnelSession, PreviewTunnelTarget } from './preview-tunnel.ts';
import {
  assertPrincipalCanAccessSession,
  authorizePrincipalRpc,
  buildDefaultExportRedactionContext,
  buildFleetReadFilterForPrincipal,
  folderMeant,
  getPrincipalAllowedSessionIds,
  getPrincipalRedactionContext,
  isAdminPrincipal,
  isGuestPrincipal,
  isHostAdminPrincipal,
  isOwnerPrincipal,
  isPeerPrincipal,
  isPrincipalAllowedProject,
  isPrincipalAllowedSession,
  isRestrictedDevicePrincipal,
  isSessionScopedPrincipal,
  isUserPrincipal,
  isWorkspaceScopedAdminPrincipal,
  PASSKEY_OFFER_RPC_METHODS,
  PEER_DENIED_EVENT_DOMAINS,
  cleanRpcOutputForPrincipal,
  registerPrincipalRedactionProvider,
  RESTRICTED_DEVICE_DENIED_EVENT_DOMAINS,
  sanitizeAgentRunsForPrincipal,
  sanitizeDriverStatusesForPrincipal,
  sanitizeEventEnvelopeForPrincipal,
  sanitizeGitRpcOutputForPrincipal,
  sanitizeReplyForPrincipal,
  sanitizeSessionDetailForPrincipal,
  sanitizeSessionRecordForPrincipal,
  sanitizeSnapshotForPrincipal,
  shouldStripHostPathsForPrincipal,
  snapshotForConnection,
  toPrincipalIdempotencyScope,
  toPrincipalKey,
  type AuthPrincipal,
  type FolderInUse,
  type PrincipalRevocationKind,
  type ResolvedAuthSource,
  type RpcAuthDecision,
  type RpcAuthDenialCode,
} from './principal-isolation.ts';
import { readAllowedRemoteOrigins } from './remote-origins.ts';
import {
  isValidWildcardOriginPattern,
  SUPPLEMENTAL_DISALLOWED_WILDCARD_SUFFIXES,
} from './ws-auth-cache.ts';

export {
  assertPrincipalCanAccessSession,
  authorizePrincipalRpc,
  buildDefaultExportRedactionContext,
  buildFleetReadFilterForPrincipal,
  getPrincipalAllowedSessionIds,
  getPrincipalRedactionContext,
  isAdminPrincipal,
  isGuestPrincipal,
  isHostAdminPrincipal,
  isOwnerPrincipal,
  isPeerPrincipal,
  isPrincipalAllowedProject,
  isPrincipalAllowedSession,
  isRestrictedDevicePrincipal,
  isSessionScopedPrincipal,
  isUserPrincipal,
  isWorkspaceScopedAdminPrincipal,
  isValidWildcardOriginPattern,
  PASSKEY_OFFER_RPC_METHODS,
  PEER_DENIED_EVENT_DOMAINS,
  cleanRpcOutputForPrincipal,
  registerPrincipalRedactionProvider,
  RESTRICTED_DEVICE_DENIED_EVENT_DOMAINS,
  sanitizeAgentRunsForPrincipal,
  sanitizeDriverStatusesForPrincipal,
  sanitizeEventEnvelopeForPrincipal,
  sanitizeGitRpcOutputForPrincipal,
  sanitizeReplyForPrincipal,
  sanitizeSessionDetailForPrincipal,
  sanitizeSessionRecordForPrincipal,
  sanitizeSnapshotForPrincipal,
  shouldStripHostPathsForPrincipal,
  snapshotForConnection,
  SUPPLEMENTAL_DISALLOWED_WILDCARD_SUFFIXES,
  toPrincipalIdempotencyScope,
  toPrincipalKey,
  type AuthPrincipal,
  type PrincipalRevocationKind,
  type ResolvedAuthSource,
  type RpcAuthDecision,
  type RpcAuthDenialCode,
};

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

/** The same for a folder that is worked in: it has to lead where it led when the user added it. */
export function validateWorkspaceInUse(rawPath: string): string {
  const folder = validateWorkspacePath(rawPath);
  assertLeadsWhereAdded(folder, resolvePathThroughSymlinks(folder));
  return folder;
}

/** For a folder that the user is adding or asks about. `~` is the user's home, as in a shell. */
export function validateWorkspacePath(rawPath: string): string {
  const resolved = resolve(rawPath.trim().replace(/^~(?=\/|$)/, () => homedir()));
  assertSafeNewWorkspaceDir(resolved, 'workspace/worktree path');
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
        // The page waits until the provider has answered.
        idleTimeout: 255,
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
    // The page of a plugin's panel is bound by these rules too, and its fonts are written into it.
    'content-security-policy':
      "default-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob: https: http://127.0.0.1:* http://localhost:*; media-src 'self' data: blob:; connect-src 'self' https: wss: ws://127.0.0.1:* ws://localhost:* http://127.0.0.1:* http://localhost:*; frame-src 'self' http://127.0.0.1:* http://localhost:*;",
  };
}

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

/**
 * Whether a service that listens at `host` isn't reached at 127.0.0.1 by that. It listens there as well then: the apps on this
 * computer look for it there, and passkeys work at localhost only.
 */
export function needsLocalAddress(host: string): boolean {
  return !isLoopbackHostName(host) && !['0.0.0.0', '::', '[::]'].includes(host.trim());
}

export const requestPrincipalStorage = new AsyncLocalStorage<AuthPrincipal>();
export const requestTransportStorage = new AsyncLocalStorage<RequestTransportKind>();
export const requestRpcTransportStorage = new AsyncLocalStorage<'http' | 'ws' | 'internal'>();
export const requestRelayedStorage = new AsyncLocalStorage<boolean>();
/** For a workflow step run for this call: told which session it works in, and ends it when aborted. */
export const stepCallStorage = new AsyncLocalStorage<{
  readonly onSession?: ((sessionId: string) => void) | undefined;
  readonly signal: AbortSignal;
}>();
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
  deviceWsEntry?: { readonly deviceId: string; readonly authKind: DeviceAuthKind; readonly principalKey?: string | undefined; readonly close: () => void } | undefined;
  remotePowerSignalId?: string | undefined;
  liveWsClient?: ActiveLiveWsClient | undefined;
  presentedRelayCode?: string | undefined;
  relayCodeEntry?: { readonly relayCode: string; readonly close: () => void } | undefined;
  transport?: RequestTransportKind | undefined;
  isRelayed?: boolean | undefined;
  compactWire?: boolean | undefined;
  /** The client asked for large files to be left out of messages (`files=later`). It loads them by itself. */
  loadsFilesLater?: boolean | undefined;
  /** The client keeps what comes piece by piece and doesn't want it once more (`texts=once`). */
  wantsTextsOnce?: boolean | undefined;
  allowedOrigin?: string | undefined;
  boundPort?: number | undefined;
  outbox?: WebSocketOutbox | undefined;
  closeSocket?: ((code: number, reason: string) => void) | undefined;
  invalidateAuthCache?: (() => void) | undefined;
  refreshAuthCache?: ((principal: AuthPrincipal) => void) | undefined;
  handlers?: {
    readonly onMessage: (raw: string) => Promise<void>;
    readonly onRoom: () => void;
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
  'session.tree',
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
  'contracts.attempts.list',
  'autonomy.get',
]);

export const PEER_ALLOWED_WRITE_METHODS = new Set([
  'session.create',
  'session.update',
  'session.fork',
  'session.rewind',
  'session.delete',
  'session.addFile',
  'turn.send',
  'turn.resend',
  'turn.cancel',
  'turn.steer',
  'queue.edit',
  'queue.delete',
  'delegate.spawn',
  'contracts.run',
  'session.receiveHandoff',
  'session.handoff.prepare',
  'session.handoff.files',
  'session.handoff.commit',
  'session.handoff.init',
  'session.handoff.chunk',
]);

export interface SessionScopeLookup {
  readonly resolveFleetNodeSessionId?: ((nodeId: string) => string | undefined) | undefined;
  readonly hasFleetNode?: ((nodeId: string) => boolean) | undefined;
  readonly resolveApprovalSessionId?: ((approvalId: string) => string | undefined) | undefined;
  readonly resolveSessionCwd?: ((sessionId: string) => string | undefined) | undefined;
  readonly resolveSessionProjectId?: ((sessionId: string) => string | undefined) | undefined;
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
    resolveSessionProjectId: (sessionId: string): string | undefined => {
      const trimmed = sessionId.trim();
      if (!trimmed) return undefined;
      return sink.getSession(trimmed)?.projectId;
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
  'session.addFile',
  'session.agentRuns',
  'session.attachedPdf',
  'session.attachedPicture',
  'session.note',
  'session.signal',
  'session.tree',
  'session.branch.switch',
  'session.branch.summarize',
  'mcp.apps.ofCall',
  'mcp.apps.updateModelContext',
  'session.detail',
  'session.file',
  'session.reply',
  'session.update',
  'session.delete',
  'session.rewind',
  'session.commands',
  'session.compact',
  'session.contextEdit',
  'session.contextUse',
  'session.export',
  'session.restoreCheckpoint',
  'session.setOverrides',
  'session.tightenCeiling',
  'session.toolOutputs',
  'turn.send',
  'turn.resend',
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
  // Everyone asks only after calls of their own
  'calls.follow',
  'calls.stop',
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
function collectSessionIdsInParams(
  value: unknown,
  out: Set<string>,
  depth = 0,
  seen?: Set<object>,
): void {
  if (depth > 4 || !value || typeof value !== 'object') return;
  const visited = seen ?? new Set<object>();
  if (visited.has(value)) return;
  visited.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      collectSessionIdsInParams(item, out, depth + 1, visited);
    }
    return;
  }
  const obj = value as Record<string, unknown>;
  for (const [key, entry] of Object.entries(obj)) {
    if (SESSION_ID_PARAM_KEYS.has(key)) {
      if (typeof entry === 'string' && entry.trim()) {
        out.add(entry.trim());
      }
    } else if (entry && typeof entry === 'object') {
      collectSessionIdsInParams(entry, out, depth + 1, visited);
    }
  }
}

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
  // belonging to another session.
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

  if (principal?.kind === 'user' && principal.workspaceIds !== undefined) {
    const allowedWorkspaces = principal.workspaceIds;
    const isSessionInAllowedWorkspace = (sid: string | undefined): boolean => {
      if (!sid) return false;
      if (!lookup?.resolveSessionProjectId) return false;
      const projId = lookup.resolveSessionProjectId(sid);
      return projId !== undefined && allowedWorkspaces.includes(projId);
    };
    if (method === 'fleet.register') {
      const requestedSid = typeof paramsObj?.['sessionId'] === 'string' ? paramsObj['sessionId'].trim() : '';
      if (!requestedSid) {
        return `Forbidden: user "${principal.userId}" must bind registered fleet nodes to an allowed session`;
      }
      if (!isSessionInAllowedWorkspace(requestedSid)) {
        return `Forbidden: user "${principal.userId}" cannot register fleet nodes for session "${requestedSid}" outside allowed workspaces`;
      }
      if (paramsObj && Object.prototype.hasOwnProperty.call(paramsObj, 'id') && paramsObj['id'] !== undefined) {
        if (typeof paramsObj['id'] !== 'string') {
          return `Forbidden: user "${principal.userId}" received an invalid fleet node id`;
        }
        const trimmedId = paramsObj['id'].trim();
        if (trimmedId.length > 0) {
          const lowerId = trimmedId.toLowerCase();
          if (lowerId.startsWith('svc_') || lowerId.startsWith('external-harness') || lowerId.startsWith('obs_')) {
            return `Forbidden: user "${principal.userId}" cannot register host fleet node "${trimmedId}"`;
          }
          const existingSid = resolveFleetNodeSessionIdWithFallback(trimmedId, lookup);
          const alreadyExists = lookup?.hasFleetNode?.(trimmedId) === true;
          if (alreadyExists) {
            if (!existingSid) {
              return `Forbidden: user "${principal.userId}" cannot overwrite unscoped fleet node "${trimmedId}"`;
            }
            if (!isSessionInAllowedWorkspace(existingSid)) {
              return `Forbidden: user "${principal.userId}" cannot overwrite fleet node "${trimmedId}" outside allowed workspaces`;
            }
          }
          if (existingSid !== undefined && !isSessionInAllowedWorkspace(existingSid)) {
            return `Forbidden: user "${principal.userId}" cannot register fleet node "${trimmedId}" outside allowed workspaces`;
          }
          if (trimmedId.startsWith('session:')) {
            const idSid = trimmedId.slice('session:'.length).trim();
            if (!idSid || !isSessionInAllowedWorkspace(idSid)) {
              return `Forbidden: user "${principal.userId}" cannot register engine session fleet node "${trimmedId}"`;
            }
          }
          if (trimmedId.startsWith('sub_')) {
            const idSid = trimmedId.slice('sub_'.length).trim();
            if (!idSid || !isSessionInAllowedWorkspace(idSid)) {
              return `Forbidden: user "${principal.userId}" cannot register delegated fleet node "${trimmedId}"`;
            }
          }
          if (trimmedId.startsWith('turn_')) {
            if (!existingSid || !isSessionInAllowedWorkspace(existingSid)) {
              return `Forbidden: user "${principal.userId}" cannot register turn fleet node "${trimmedId}"`;
            }
          }
        }
      }
      if (paramsObj && Object.prototype.hasOwnProperty.call(paramsObj, 'parentId') && paramsObj['parentId'] !== undefined) {
        const parentId = typeof paramsObj['parentId'] === 'string' ? paramsObj['parentId'].trim() : '';
        if (!parentId) {
          return `Forbidden: user "${principal.userId}" requires a valid parentId`;
        }
        const parentSid = resolveFleetNodeSessionIdWithFallback(parentId, lookup);
        if (!parentSid || !isSessionInAllowedWorkspace(parentSid)) {
          return `Forbidden: user "${principal.userId}" cannot attach to parent fleet node "${parentId}" outside allowed workspaces`;
        }
      }
    }
    if (paramsObj) {
      const requestedProjectId = typeof paramsObj['projectId'] === 'string' ? paramsObj['projectId'].trim() : '';
      if (requestedProjectId && !allowedWorkspaces.includes(requestedProjectId)) {
        return `Forbidden: user "${principal.userId}" cannot access workspace "${requestedProjectId}"`;
      }
      if (lookup?.resolveSessionProjectId) {
        const candidateSids = new Set<string>();
        collectSessionIdsInParams(params, candidateSids);
        const rawNodeId = typeof paramsObj['nodeId'] === 'string' ? paramsObj['nodeId'].trim() : '';
        if (rawNodeId) {
          const nodeSid = resolveFleetNodeSessionIdWithFallback(rawNodeId, lookup);
          if (nodeSid) candidateSids.add(nodeSid);
        }
        const rawApprovalId = typeof paramsObj['approvalId'] === 'string' ? paramsObj['approvalId'].trim() : '';
        if (rawApprovalId && lookup.resolveApprovalSessionId) {
          const appSid = lookup.resolveApprovalSessionId(rawApprovalId);
          if (appSid) candidateSids.add(appSid);
        }
        for (const sid of candidateSids) {
          const sessProjId = lookup.resolveSessionProjectId(sid);
          if (sessProjId !== undefined && !allowedWorkspaces.includes(sessProjId)) {
            return `Forbidden: user "${principal.userId}" cannot access session "${sid}" outside allowed workspaces`;
          }
        }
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

  if (principal?.kind === 'guest') {
    if (
      method === 'rooms.get'
      || method === 'rooms.list'
      || method === 'rooms.postMessage'
      || method === 'rooms.join'
      || method === 'rooms.leave'
    ) {
      const requestedRoomId = typeof paramsObj?.['roomId'] === 'string' ? paramsObj['roomId'].trim() : '';
      if (method === 'rooms.list') return null;
      if (!principal.roomId || requestedRoomId !== principal.roomId) {
        return `Forbidden: guest share "${principal.shareId}" is not authorized for room "${requestedRoomId || 'unknown'}"`;
      }
      return null;
    }
  }

  if (SESSION_SCOPED_FILTERED_READ_METHODS.has(method)) {
    return null;
  }

  return `Forbidden: continuation token scoped to session "${scopedSessionId}" cannot invoke "${method}"`;
}

export const SESSION_CEILING_SETTING_PREFIX = 'session.ceiling.';
export const LOCAL_EMBEDDINGS_KEY_BINDING_SETTING = 'local.embeddings.apiKeyBinding';
export const LOCAL_EMBEDDINGS_REPLICATED_SETTING = 'local.embeddings.fromCluster';

export interface SessionCeilingRecord {
  readonly permissionCeiling?: PermissionMode | undefined;
  readonly autonomyCeiling?: AutonomyLevel | undefined;
}

export interface SessionLimit {
  readonly permissionMode?: PermissionMode | undefined;
  readonly autonomyLevel?: AutonomyLevel | undefined;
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
 * The level picked for the machine link a session arrives over: the most it may run at here.
 * A link set to `jev-decides` covers both Medium and High.
 */
export function linkSessionLimit(
  peerLinks: Pick<PeerLinkStore, 'getLinkById'> | null | undefined,
  caller: AuthPrincipal | undefined,
): SessionLimit {
  if (caller?.kind !== 'device' || caller.peerCeiling === undefined) return {};
  const mode = peerLinks?.getLinkById(caller.deviceId)?.modeCeiling ?? caller.peerCeiling;
  return mode === 'yolo' ? {} : { permissionMode: mode, autonomyLevel: permissionModeToAutonomyLevel(mode, 'autonomous') };
}

/**
 * Re-clamp a ceiling-bound (or channel) session's materialized `session.overrides.<id>`
 * against the live global `permissions.mode` / `autonomy.level` so its ceiling
 * acts as a dynamic upper bound rather than pinning permissive modes across global lockdown.
 * Returns `true` if `session.overrides.<id>` changed.
 */
export function reclampSessionCeilingForLiveGlobal(
  sink: EventSink,
  engine: SessionEngine,
  policy: PolicyGate,
  sessionId: string,
  options?: { readonly allowRestoreToCeiling?: boolean | undefined },
): boolean {
  if (sink.isClosed()) return false;
  const existing = engine.getSessionOverrides(sessionId);
  const ceiling = readSessionCeiling(sink, sessionId);
  if (!ceiling && existing?.turnInputParty?.party !== 'other') {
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
    // Legacy channel session without explicit `session.ceiling.<id>` row:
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
 * Re-clamp all live sessions that have a dynamic ceiling or were written by a channel
 * against the live global `permissions.mode` / `autonomy.level`.
 * Returns the set of session IDs whose effective overrides changed.
 */
export function reclampAllSessionCeilingsForLiveGlobal(
  sink: EventSink,
  engine: SessionEngine,
  policy: PolicyGate,
): Set<string> {
  const changed = new Set<string>();
  if (sink.isClosed()) return changed;
  for (const s of sink.listSessions()) {
    if (s.status === 'closed') continue;
    if (reclampSessionCeilingForLiveGlobal(sink, engine, policy, s.id, { allowRestoreToCeiling: true })) {
      changed.add(s.id);
    }
  }
  return changed;
}

export const ADMIN_ONLY_RPC_METHODS = new Set([
  'git.checkpoint.restore',
  'session.restoreCheckpoint',
  'session.handoff',
  'session.handoff.save',
  'session.handoff.piece',
  'phone.dispatch',
  'git.worktree.create',
  'git.worktree.inspect',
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
  'mcp.servers.signIn',
  'mcp.servers.signOut',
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
  readonly principalKey?: string | undefined;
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
  readonly principalKey?: string | undefined;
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
  /** The cookie the browser had until it was given this one. It ends with this one when the browser signs out. */
  readonly before?: string | undefined;
}

/** The sign-in a share link gives a browser. It stands beside the browser's own, which it leaves alone. */
export const SHARE_COOKIE = 'gv_share';

/** The cookie a request is signed in with. A page that was opened with a share link says so with each of its requests. */
export function signInCookieName(headers: Headers): string {
  const isSharePage = headers.get('x-gv-share') === '1'
    || (headers.get('sec-websocket-protocol') ?? '').split(',').some((name) => name.trim() === 'gv-share');
  return isSharePage ? SHARE_COOKIE : 'gv_session';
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
  readonly isShareLinkActive?: ((shareId: string) => boolean) | undefined;
  /** Called when devices are signed out or removed. `isGone` says of a `passkeyHolder` whether it is one of them. */
  readonly onSignedOut?: ((isGone: (holder: string) => boolean) => void) | undefined;
  /** The browsers that share links let in. They stay in when the service is started again. */
  readonly shareSignIns?: {
    readonly restore: (cookie: string) => BrowserSessionEntry | null;
    readonly forget: (cookie: string) => void;
  } | undefined;
  readonly isUserPrincipalActive?: ((
    userId: string,
    epoch?: number,
    opts?: { readonly authSource?: 'oidc' | 'cloudflare-jwt' | undefined; readonly issuer?: string | undefined },
  ) => boolean) | undefined;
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
  getAuthCacheGeneration(): number;
  invalidateAuthCache(): void;
  authorizeDaemonRpc(principal: AuthPrincipal, method: string, riskClass: RiskClass): string | null;
  severRevokedRelayPipes(reason?: string): number;
  disconnectSseDevice(deviceId?: string, authKind?: DeviceAuthKind): void;
  disconnectWsDevice(deviceId?: string, authKind?: DeviceAuthKind): void;
  revokePrincipalSessions(principalKey: string): void;
  revokeCookieConnections(cookieId: string): void;
  endBrowserSession(cookieId: string): void;
  endRefusedSession(cookieId: string, entry: Pick<BrowserSessionEntry, 'rawToken'>): void;
  replacedBrowserSession(req: Request): string | undefined;
  isCookieSessionAlive(cookieId: string | undefined): boolean;
  revokeBrowserSessions(deviceId?: string, authKind?: DeviceAuthKind): void;
  resolveTokenPrincipal(candidate: string | null): AuthPrincipal | null;
  revalidateStoredPrincipal(entry: {
    readonly rawToken?: string | undefined;
    readonly principal?: AuthPrincipal | undefined;
    readonly authSource?: ResolvedAuthSource | undefined;
  }): AuthPrincipal | null;
  /** `event` may be made for each connection. */
  broadcastCustomEvent(
    event: Readonly<Record<string, unknown>> | ((principal: AuthPrincipal) => Readonly<Record<string, unknown>>),
    opts?: {
      readonly targetDeviceId?: string | undefined;
      readonly targetPrincipalKey?: string | undefined;
      readonly allowPeer?: boolean | undefined;
      readonly allowGuest?: boolean | undefined;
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
  /** Whether what a client signs in with, and isn't accepted, belongs to a device that was removed. */
  isOfRemovedDevice(presented: { readonly token?: string | undefined; readonly relayCode?: string | undefined }): boolean;
  isFromRemovedDevice(headers: Headers): boolean;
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

  /** Of browsers whose device was removed while GoodVibes runs. Nothing else tells it of a cookie: its session is gone. */
  const cookiesOfRemoved = new Set<string>();
  /** Whether what a client signs in with, and isn't accepted, belongs to a device that was removed. */
  const isOfRemovedDevice = (presented: { readonly token?: string | undefined; readonly relayCode?: string | undefined }): boolean =>
    deps.getRemoteAccessService()?.isOfRemovedDevice(presented) === true;
  const isFromRemovedDevice = (headers: Headers): boolean => {
    const token = /^bearer\s+(.+)$/i.exec(headers.get('authorization')?.trim() ?? '')?.[1];
    const cookieId = token ? undefined : readCookieValueFromHeaders(headers, signInCookieName(headers));
    return (cookieId ? cookiesOfRemoved.has(cookieId) : false)
      || isOfRemovedDevice({ token, relayCode: headers.get(RELAY_CODE_HEADER) ?? undefined });
  };
  /** Signs out a browser whose key isn't accepted any more. */
  const endRefusedSession = (cookieId: string, { rawToken }: Pick<BrowserSessionEntry, 'rawToken'>): void => {
    if (isOfRemovedDevice({ token: rawToken })) cookiesOfRemoved.add(cookieId);
    browserSessions.delete(cookieId);
    revokeCookieConnections(cookieId);
  };

  /** Signs the browser with this cookie out. */
  const endBrowserSession = (cookieId: string): void => {
    const entry = browserSessions.get(cookieId);
    browserSessions.delete(cookieId);
    deps.shareSignIns?.forget(cookieId);
    revokeCookieConnections(cookieId);
    if (entry) deps.onSignedOut?.((holder) => holder === (entry.deviceId ?? entry.principalKey));
  };

  /** For the cookie a browser is given now: the one it has. Other tabs may still be connected with that, so it isn't ended yet. */
  const replacedBrowserSession = (req: Request): string | undefined => {
    const cookieId = readCookieValue(req, 'gv_session');
    return cookieId && browserSessions.has(cookieId) ? cookieId : undefined;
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

  const revokePrincipalSessions = (principalKey: string): void => {
    invalidateAuthCache();
    deps.onSignedOut?.((holder) => holder === principalKey || `device:${holder}` === principalKey);
    for (const [cookieId, entry] of [...browserSessions.entries()]) {
      if (entry.principalKey === principalKey) {
        browserSessions.delete(cookieId);
        revokeCookieConnections(cookieId);
      }
    }
    for (const [ticketKey, ticketVal] of [...wsTickets.entries()]) {
      if (ticketVal.principalKey === principalKey) {
        wsTickets.delete(ticketKey);
      }
    }
    for (const client of [...activeSseClients]) {
      const clientKey = client.principalKey ?? (client.principal ? toPrincipalKey(client.principal) : undefined);
      if (clientKey === principalKey) {
        activeSseClients.delete(client);
        try { client.close(); } catch { /* already closed */ }
      }
    }
    for (const entry of [...activeDeviceWsEntries]) {
      const entryKey = entry.principalKey ?? `device:${entry.deviceId}`;
      if (entryKey === principalKey) {
        activeDeviceWsEntries.delete(entry);
        try { entry.close(); } catch { /* already closed */ }
      }
    }
  };

  const revokeBrowserSessions = (deviceId?: string, authKind?: DeviceAuthKind): void => {
    invalidateAuthCache();
    // Linked machines open no files
    if (authKind !== 'peer') deps.onSignedOut?.((holder) => (deviceId === undefined ? holder !== 'owner' : holder === deviceId));
    for (const [cookieId, entry] of [...browserSessions.entries()]) {
      if (!entry.deviceId) continue;
      if (authKind !== undefined && authKindForStoredEntry(entry) !== authKind) continue;
      if (deviceId === undefined || entry.deviceId === deviceId) endRefusedSession(cookieId, entry);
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
      registerPrincipalRedactionProvider(principal, deps.getRedactionContext);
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
          scopes: ['session:read', 'session:write', 'admin'],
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
      ?? (entry.principal?.kind === 'guest'
        ? 'share-link'
        : entry.principal?.kind === 'user'
          ? entry.principal.authSource
          : entry.rawToken?.startsWith('gvcont_')
            ? 'continuation'
            : 'token');
    if (inferredSource === 'share-link' || entry.principal?.kind === 'guest') {
      const principal = entry.principal;
      if (!principal || principal.kind !== 'guest') return null;
      const exp = principal.credentialExpiresAt ?? principal.expiresAt;
      if (exp !== undefined && nowMs >= exp) return null;
      if (deps.isShareLinkActive && !deps.isShareLinkActive(principal.shareId)) {
        return null;
      }
      return attachRedactionProvider(principal);
    }
    if (inferredSource === 'oidc' || (entry.principal?.kind === 'user' && entry.principal.authSource === 'oidc')) {
      const principal = entry.principal;
      if (!principal || principal.kind !== 'user') return null;
      if (principal.credentialExpiresAt !== undefined && nowMs >= principal.credentialExpiresAt) {
        return null;
      }
      if (
        deps.isUserPrincipalActive
        && !deps.isUserPrincipalActive(principal.userId, principal.epoch, {
          authSource: 'oidc',
          ...(principal.issuer ? { issuer: principal.issuer } : {}),
        })
      ) {
        return null;
      }
      return attachRedactionProvider(principal);
    }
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
      } else if (
        principal.kind === 'user'
        && deps.isUserPrincipalActive
        && !deps.isUserPrincipalActive(principal.userId, principal.epoch, { authSource: 'cloudflare-jwt' })
      ) {
        return null;
      }
      return attachRedactionProvider(principal);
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
      if (entry.principal.kind !== 'owner' && entry.principal.kind !== 'device') {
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
    event: Readonly<Record<string, unknown>> | ((principal: AuthPrincipal) => Readonly<Record<string, unknown>>),
    opts?: {
      readonly targetDeviceId?: string | undefined;
      readonly targetPrincipalKey?: string | undefined;
      readonly allowPeer?: boolean | undefined;
      readonly allowGuest?: boolean | undefined;
      readonly adminOnly?: boolean | undefined;
    },
  ): number => {
    const same = { seq: 0, eventId: `live_${randomUUID().slice(0, 12)}`, ts: deps.clockNow() };
    const envelopeFor = (principal: AuthPrincipal): Readonly<Record<string, unknown>> =>
      ({ ...same, event: typeof event === 'function' ? event(principal) : event });
    const matchesRecipient = (principal: AuthPrincipal | undefined): principal is AuthPrincipal => {
      if (!principal) return false;
      if (!opts?.allowGuest && principal.kind === 'guest') return false;
      if (principal.kind !== 'guest' && isSessionScopedPrincipal(principal)) return false;
      if (!opts?.allowPeer && isPeerPrincipal(principal)) return false;
      if (opts?.adminOnly) {
        if (!isAdminPrincipal(principal)) return false;
      }
      if (opts?.targetPrincipalKey) {
        if (principal.kind === 'owner') return true;
        return toPrincipalKey(principal) === opts.targetPrincipalKey;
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
        if (wsClient.sendCustomEvent(envelopeFor(livePrincipal))) delivered += 1;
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
        if (sseClient.sendCustomEvent(envelopeFor(livePrincipal))) delivered += 1;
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
      if (now > entry.expiresAt || !revalidateStoredPrincipal(entry)) endRefusedSession(cookieId, entry);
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
    const cookieName = signInCookieName(headers);
    const cookieId = readCookieValueFromHeaders(headers, cookieName);
    if (cookieId) {
      const known = browserSessions.get(cookieId);
      const entry = known ?? (cookieName === SHARE_COOKIE ? deps.shareSignIns?.restore(cookieId) : undefined);
      if (entry) {
        if (!known) browserSessions.set(cookieId, entry);
        if (deps.clockNow() > entry.expiresAt) {
          browserSessions.delete(cookieId);
          revokeCookieConnections(cookieId);
          return null;
        }
        // Re-validate the underlying credential LIVE so revoked devices & disabled modules lose access immediately
        const livePrincipal = revalidateStoredPrincipal(entry);
        if (!livePrincipal) {
          endRefusedSession(cookieId, entry);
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
      const cfUserId = email || verified.identity.sub;
      if (!isOwnerEmail && deps.isUserPrincipalActive && !deps.isUserPrincipalActive(cfUserId, undefined, { authSource: 'cloudflare-jwt' })) {
        return null;
      }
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
              kind: 'user',
              userId: cfUserId,
              ...(email ? { email } : {}),
              role: 'editor',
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

  const equalStringSets = (
    a: readonly string[] | undefined,
    b: readonly string[] | undefined,
  ): boolean => {
    if (a === undefined && b === undefined) return true;
    if (a === undefined || b === undefined) return false;
    const setA = new Set(a);
    const setB = new Set(b);
    if (setA.size !== setB.size) return false;
    for (const v of setA) {
      if (!setB.has(v)) return false;
    }
    return true;
  };

  const isSameAuthContinuity = (
    initial: ResolvedRequestAuth,
    rechecked: ResolvedRequestAuth | null,
  ): rechecked is ResolvedRequestAuth => {
    if (!rechecked) return false;
    if (rechecked.viaCookie !== initial.viaCookie) return false;
    if (rechecked.cookieId !== initial.cookieId) return false;
    if (rechecked.authSource !== initial.authSource) return false;
    const a = initial.principal;
    const b = rechecked.principal;
    if (a.kind !== b.kind) return false;
    if (toPrincipalKey(a) !== toPrincipalKey(b)) return false;
    if (a.sessionId !== b.sessionId) return false;
    if (a.authSource !== b.authSource) return false;
    if (a.kind === 'user' && b.kind === 'user') {
      return a.role === b.role && equalStringSets(a.workspaceIds, b.workspaceIds);
    }
    if (a.kind === 'guest' && b.kind === 'guest') {
      return a.role === b.role && a.roomId === b.roomId && a.workspaceId === b.workspaceId;
    }
    if (a.kind === 'device' && b.kind === 'device') {
      return a.peerCeiling === b.peerCeiling && equalStringSets(a.scopes, b.scopes);
    }
    return true;
  };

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

  const readAllowedOrigins = (): string[] => readAllowedRemoteOrigins(deps.sink);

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
    for (const allowed of readAllowedOrigins()) {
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
      allowedRemoteOrigins: readAllowedOrigins(),
      requireOrigin: false,
    });
  };

  const resolveStepUpWebAuthnExpectations = (
    boundPort: number,
    validatedOrigin: string | null | undefined,
  ): { readonly expectedOrigins: readonly string[]; readonly expectedRpId: string } => {
    const exactAllowedOrigins = readAllowedOrigins()
      .map((o) => o.trim().replace(/\/+$/, ''))
      .filter((o) => o.length > 0 && !o.includes('*'));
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
    getAuthCacheGeneration: () => authCacheGeneration,
    invalidateAuthCache,
    authorizeDaemonRpc,
    severRevokedRelayPipes,
    disconnectSseDevice,
    disconnectWsDevice,
    revokePrincipalSessions,
    revokeCookieConnections,
    endBrowserSession,
    endRefusedSession,
    replacedBrowserSession,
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
    isOfRemovedDevice,
    isFromRemovedDevice,
    readAllowedRemoteOrigins: readAllowedOrigins,
    extractValidatedHostHeaderHostname,
    isAllowedMcpHost,
    isAllowedMcpOrigin,
    resolveStepUpWebAuthnExpectations,
  };
}

const WORKSPACE_ROOT_PARAM_KEYS = ['cwd', 'workspaceRoot', 'repoRoot', 'worktreePath', 'projectPath', 'root', 'dir', 'directory'] as const;
const SUBPATH_STRING_PARAM_KEYS = ['filePath', 'oldPath', 'targetPath', 'outputPath', 'sourcePath', 'inputPath'] as const;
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
  const worktreesOfChats = (caller: AuthPrincipal): FolderInUse[] =>
    sink.db.query<{ id: string; projectId: string; path: string }, []>(
      'SELECT id, project_id AS projectId, worktree_path AS path FROM sessions WHERE worktree_path IS NOT NULL',
    ).all().filter((chat) => isPrincipalAllowedSession(caller, chat));

  /** Where a folder is that lies in one of these, or undefined. It may be given as it was shown to the caller. */
  const findInside = (caller: AuthPrincipal, given: string, folders: readonly FolderInUse[]): string | undefined => {
    const root = validateWorkspaceInUse(folderMeant(caller, given, folders) ?? given);
    for (const { path } of folders) {
      try {
        return assertWithinWorkspace(path, root);
      } catch {
        // It may lie in the next one
      }
    }
    return undefined;
  };

  const assertContainedInRegisteredProject = (rawPath: string, label = 'workspace'): string => {
    const caller = requestPrincipalStorage.getStore();
    if (caller && (isRestrictedDevicePrincipal(caller) || (caller.kind === 'user' && caller.workspaceIds !== undefined))) {
      const inside = findInside(caller, rawPath, sink.listProjects().filter(({ id }) => isPrincipalAllowedProject(caller, id)))
        ?? findInside(caller, rawPath, worktreesOfChats(caller));
      if (inside === undefined) throw new Error(`Forbidden: ${label} path must be contained within a registered project workspace`);
      return inside;
    }
    return validateWorkspaceInUse(rawPath);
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
    if (method.startsWith('git.') && baseWorkspaceRoot !== undefined && !isAbsolute(rawTarget)) {
      // For Git this is the name of a file, whatever it is: `:x` and `-x` too, and a link by its own name.
      if (!isPathAtOrInside(resolve(baseWorkspaceRoot, rawTarget), resolve(baseWorkspaceRoot))) {
        throw new Error(`Forbidden: ${method} ${fieldLabel} path must stay within workspace root`);
      }
      return rawTarget;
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
            handler: async (input: TInput, call?: RpcCall): Promise<TOutput> => {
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
                const isNonAdminDevice = isRestrictedDevicePrincipal(caller) || (caller?.kind === 'user' && caller.workspaceIds !== undefined);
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
                return reg.handler((changed ? rec : input) as TInput, call);
              }
              return reg.handler(input, call);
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
