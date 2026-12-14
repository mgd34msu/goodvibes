import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs';
import { homedir, networkInterfaces, userInfo } from 'node:os';
import { basename, join, relative, resolve, sep } from 'node:path';
import { z } from 'zod';
import {
  ApprovalScopeSchema,
  AttachmentRecordSchema,
  AUTONOMY_LEVEL_SPECS,
  AutonomyLevelSchema,
  autonomyLevelToPermissionMode,
  defineModule,
  DriverIdSchema,
  EventDomainSchema,
  getAutonomyLevelSpec,
  getEventDomain,
  parseAutonomyLevel,
  PermissionModeSchema,
  permissionModeToAutonomyLevel,
  ReasoningEffortSchema,
  type AutonomyLevel,
  type DriverId,
  type EventDomain,
  type EventEnvelope,
  type GoodVibesModule,
  type MessageRecord,
  type ModuleManifest,
  type PermissionMode,
  type ReasoningEffort,
  type RiskClass,
  type RpcMethodRegistration,
  type SessionEvent,
  type ToolActivitySummary,
} from '@goodvibes/contracts';
import { AcpAgentDriver } from '@goodvibes/driver-acp';
import { AntigravityAgentDriver, ANTIGRAVITY_TESTING_NOTE } from '@goodvibes/driver-antigravity';
import { ClaudeCodeAgentDriver } from '@goodvibes/driver-claude-code';
import { CodexAgentDriver } from '@goodvibes/driver-codex';
import {
  assertProviderDriverCompatible,
  detectUnverifiableCommand,
  DriverRegistry,
  HarnessProviderService,
  type AgentDriver,
  type DriverMcpServerSpec,
  type DriverSession,
  type DriverTurnUsage,
} from '@goodvibes/driver-core';
import { MuseAgentDriver } from '@goodvibes/driver-muse';
import {
  BUILTIN_PROVIDERS,
  compactConversationHistory,
  createOpenAiCodexPkceFlow,
  estimateConversationTokens,
  exchangeOpenAiCodexAuthCode,
  NativeAgentDriver,
  parseOpenAiCodexCallbackInput,
  pollCopilotDeviceAuth,
  pollDeviceCodeOAuth,
  startCopilotDeviceAuth,
  startDeviceCodeOAuth,
} from '@goodvibes/driver-native';
import { OpenCodeAgentDriver } from '@goodvibes/driver-opencode';
import { createFleetModule, FleetCoordinator } from '@goodvibes/fleet';
import { createForgeGitHubModule, GitHubForgeService } from '@goodvibes/forge-github';
import { archiveLegacyV3ToSubdir, importFromV3 } from '@goodvibes/import-v3';
import {
  createSystemOnePort,
  DEFAULT_MODEL,
  endpointKind,
  HOSTED_BASE_URL,
  SqliteDecisionLog,
  truthOf,
  withDecisionLog,
  type JudgmentAdapterKind,
  type JudgmentConfig,
  type JudgmentFallback,
  type JudgmentPort,
} from '@goodvibes/judgment';
import {
  acquireHomeSingleWriterLock,
  EventSink,
  KernelWsHub,
  ModuleRegistry,
  SessionEngine,
  sweepStaleWebSocketOutboxes,
  WebSocketOutbox,
  type HeldHomeLock,
} from '@goodvibes/kernel';
import type { BrowserController } from '@goodvibes/mod-browser';
import { formatFailingCheckSummary, type CiWatchService } from '@goodvibes/mod-ci-watch';
import type { ClusterService } from '@goodvibes/mod-cluster';
import type { ContractEngine } from '@goodvibes/mod-contracts';
import type { HookChainEngine } from '@goodvibes/mod-hooks';
import {
  buildTurnKnowledgeInjection,
  TurnInjectionHistory,
  type KnowledgeGraphStore,
} from '@goodvibes/mod-knowledge';
import type { MemoryModuleHandle } from '@goodvibes/mod-memory';
import type { ObserveService } from '@goodvibes/mod-observe';
import type { OwnerProfileStore } from '@goodvibes/mod-owner-profile';
import { CardMaterialRedactor, type PaymentsRuntimeHandle } from '@goodvibes/mod-payments';
import { intersectModeCeiling, type PeerLinkStore } from '@goodvibes/mod-peer-links';
import type { PowerManager, PowerManagerOptions } from '@goodvibes/mod-power';
import {
  callNeedsStepUp,
  connectRelayWebSocket,
  DEFAULT_MAX_TUNNEL_MESSAGE_BYTES,
  describeStepUpRefusal,
  isMutatingMethod,
  RELAY_CODE_HEADER,
  RELAY_VIA_HEADER,
  RelayReachabilityController,
  STEP_UP_ASSERTION_HEADER,
  validateRelayUrl,
  wrapDispatchWithStepUp,
  type DaemonLocalResponse,
  type RelaySocket,
  type RemoteAccessService,
  type StepUpMethodFacts,
} from '@goodvibes/mod-remote-access';
import type { TriggerEngine } from '@goodvibes/mod-triggers';
import type { WatcherRegistry } from '@goodvibes/mod-watchers';
import {
  createJudgmentPolicyEvaluator,
  ExposureTracker,
  findLocalCalibrationRecord,
  gateRegistry,
  platformDecisionRegistry,
  PolicyGate,
  type StakesTieredPorts,
} from '@goodvibes/policy';
import { createPreviewModule, PreviewRegistry } from '@goodvibes/preview';
import { createPtyModule, PtyManager } from '@goodvibes/pty';
import { redactExportText, redactLocalText, redactValue } from '@goodvibes/redaction';
import {
  assertSafePublicHttpsUrlResolved,
  assertSafeServiceBaseUrl,
  assertSafeServiceBaseUrlResolved,
  assertSafeWorkspaceDir,
  assertWithinWorkspace,
  chmodPrivateFile,
  discoverLocalOpenAiRuntimes,
  ensurePrivateDir,
  isPublicSuffix,
  resolvePathThroughSymlinks,
  verifyHomeCustody,
  writeFileAtomic,
} from '@goodvibes/sandbox';
import { createSecretsModule, EncryptedSecretsStore } from '@goodvibes/secrets';
import {
  CodeIndexReindexScheduler,
  CodeIndexStore,
  createBuiltinCoreTools,
  createCodebaseTools,
  createCodemodeTools,
  createMcpAutonomousElicitationHandler,
  createUniversalHttpMcpHandler,
  expandWorkspaceAtFileMentions,
  McpHttpClient,
  type McpOAuthTokenRecord,
  mcpOAuthSecretKey,
  McpStdioPluginClient,
  McpToolPinStore,
  stopAllBackgroundProcesses,
  ToolRegistry,
} from '@goodvibes/tools-core';
import { createHiddenCheckpoint, createVcsGitModule, restoreHiddenCheckpoint } from '@goodvibes/vcs-git';
import { createDefaultOptInCatalog } from './opt-in-catalog.ts';
import { BootRollbackCoordinator, BootRollbackTriggeredError, type RollbackTargetFile } from './boot-rollback.ts';
import { DaemonAutoUpdater, type DaemonAutoUpdaterOptions } from './auto-updater.ts';

const DAEMON_VERSION: string = (() => {
  try {
    const pkg = JSON.parse(readFileSync(resolve(import.meta.dir, '../package.json'), 'utf8')) as { version?: unknown };
    if (typeof pkg.version === 'string' && pkg.version.trim()) return pkg.version.trim();
  } catch {
    // fallback if bundled standalone
  }
  return '4.0.0-alpha.1';
})();

function resolveDefaultRollbackTargets(options: DaemonOptions): readonly RollbackTargetFile[] | undefined {
  if (options.rollbackTargets !== undefined) return options.rollbackTargets;
  if (options.autoUpdate?.binaryPath) {
    return [{ label: basename(options.autoUpdate.binaryPath), path: options.autoUpdate.binaryPath }];
  }
  const execBase = basename(process.execPath).toLowerCase();
  if (execBase && !execBase.startsWith('bun') && !execBase.startsWith('node')) {
    return [{ label: execBase, path: process.execPath }];
  }
  return undefined;
}

const FORBIDDEN_WORKSPACE_PREFIXES = ['/etc/', '/usr/', '/bin/', '/sbin/', '/proc/', '/sys/', '/dev/', '/boot/', '/root/', '/private/etc/'];

function validateWorkspacePath(rawPath: string): string {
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

const SUPPLEMENTAL_DISALLOWED_WILDCARD_SUFFIXES: ReadonlySet<string> = new Set([
  'amazonaws.com',
  'railway.app',
  'ts.net',
  'ngrok.io',
  'ngrok-free.app',
  'ngrok.app',
  'trycloudflare.com',
  'nip.io',
  'sslip.io',
  'xip.io',
  'koyeb.app',
  'glitch.me',
  'replit.dev',
  'replit.app',
  'azurestaticapps.net',
  'duckdns.org',
]);

export function isValidWildcardOriginPattern(entry: string): boolean {
  const clean = entry.trim().toLowerCase().replace(/\/+$/, '');
  if (!clean.includes('*')) return true; // not a wildcard
  // Wildcards MUST use https://*.<domain> (never http://*.foo or bare multi-wildcard)
  const suffix = clean.startsWith('https://*.')
    ? clean.slice('https://*.'.length)
    : clean.startsWith('*.')
      ? clean.slice(2)
      : '';
  if (!suffix || suffix.includes('*') || suffix.includes(':') || suffix.includes('/')) return false;
  if (isPublicSuffix(suffix) || SUPPLEMENTAL_DISALLOWED_WILDCARD_SUFFIXES.has(suffix)) return false;
  const labels = suffix.split('.');
  // Require at least 2 non-empty domain labels after `*.` (e.g. `*.example.com`, `*.tailnet.ts.net`), blocking `*.com`, trailing/double dots, & public suffixes
  return labels.length >= 2 && labels.every((l) => /^[a-z0-9-]+$/.test(l));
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
        (forceTimer as unknown as { unref?: () => void }).unref?.();
      }, 250);
      (drainTimer as unknown as { unref?: () => void }).unref?.();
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

function isAllowedWsOrigin(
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

function securityHeaders(): Record<string, string> {
  return {
    'x-content-type-options': 'nosniff',
    'x-frame-options': 'SAMEORIGIN',
    'referrer-policy': 'no-referrer',
    // W3C CSP3 host-source grammar forbids IPv6 bracket literals (`[::1]`); `'self'` already covers same-origin HTTP/WS on IPv6 loopback.
    'content-security-policy':
      "default-src 'self'; object-src 'none'; base-uri 'self'; form-action 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self'; img-src 'self' data: blob: https: http://127.0.0.1:* http://localhost:*; media-src 'self' data: blob:; connect-src 'self' https: wss: ws://127.0.0.1:* ws://localhost:* http://127.0.0.1:* http://localhost:*; frame-src 'self' http://127.0.0.1:* http://localhost:*;",
  };
}

export interface OptInModuleEntry {
  readonly manifest: ModuleManifest;
  readonly create: () => GoodVibesModule;
}

export interface DaemonOptions {
  readonly port?: number | undefined;
  readonly host?: string | undefined;
  readonly dataDir?: string | undefined;
  readonly dbPath?: string | undefined;
  readonly token?: string | undefined;
  readonly webDistDir?: string | undefined;
  readonly writeDiscoveryFile?: boolean | undefined;
  /** Enforce single-writer SQLite home lock on `dataDir` (default `true` for file-backed DBs). */
  readonly enforceSingleWriter?: boolean | undefined;
  /** Optional binary targets for crash-loop auto-rollback. */
  readonly rollbackTargets?: readonly RollbackTargetFile[] | undefined;
  /** Optional auto-updater configuration overrides. */
  readonly autoUpdate?: Partial<DaemonAutoUpdaterOptions> | undefined;
  readonly customDrivers?: readonly AgentDriver[] | undefined;
  readonly optInCatalog?: readonly OptInModuleEntry[] | undefined;
  /** Optional browser cookie session TTL override in ms (defaults to 12 hours). */
  readonly browserSessionTtlMs?: number | undefined;
  /** Optional periodic expired-cookie / WS-ticket sweep interval in ms (defaults to 60s). */
  readonly browserSessionSweepIntervalMs?: number | undefined;
  /** Optional clock source in epoch ms for browser session / WS ticket expiry (defaults to `Date.now`). */
  readonly now?: (() => number) | undefined;
  /**
   * Allow loopback `ws://` / `wss://` relay URLs for local in-process testing.
   * Defaults to `false` in production (strict SSRF public-only relay enforcement).
   */
  readonly relayAllowLoopback?: boolean | undefined;
  /** Optional custom relay WebSocket opener (for deterministic in-memory or loopback tests). */
  readonly relayOpenSocket?: ((url: string) => Promise<RelaySocket>) | undefined;
  /** Optional `mod-power` manager options (e.g., deterministic OS seam/clock for sleep-edge tests). */
  readonly powerManagerOptions?: PowerManagerOptions | undefined;
}

export interface RunningDaemon {
  readonly port: number;
  readonly host: string;
  readonly url: string;
  readonly wsUrl: string;
  readonly token: string;
  readonly dataDir: string;
  readonly sink: EventSink;
  readonly engine: SessionEngine;
  readonly registry: ModuleRegistry;
  readonly drivers: DriverRegistry;
  readonly tools: ToolRegistry;
  readonly fleet: FleetCoordinator;
  readonly pty: PtyManager;
  readonly preview: PreviewRegistry;
  readonly bootRollback: BootRollbackCoordinator;
  readonly autoUpdater: DaemonAutoUpdater;
  readonly cardRedactor: CardMaterialRedactor;
  getRelayReachability(): RelayReachabilityController | null;
  dispatchHttp(req: Request): Promise<Response>;
  stop(): Promise<void>;
}

type AuthPrincipal =
  | { readonly kind: 'owner' }
  | { readonly kind: 'device'; readonly deviceId: string; readonly scopes: readonly string[]; readonly peerCeiling?: PermissionMode | undefined };

type RequestTransportKind = 'local-cli' | 'local-webui' | 'paired-channel' | 'remote-unpaired';

const FORWARDING_HEADERS = [
  'forwarded',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-real-ip',
  'cf-connecting-ip',
  'true-client-ip',
  'via',
] as const;

function parseHostHeaderHostname(hostHeader: string): string {
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed) return '';
  if (trimmed.startsWith('[')) {
    const end = trimmed.indexOf(']');
    return end > 0 ? trimmed.slice(1, end) : '';
  }
  const colon = trimmed.indexOf(':');
  return colon >= 0 && trimmed.indexOf(':', colon + 1) < 0 ? trimmed.slice(0, colon) : trimmed;
}

function isLoopbackAddress(addr: string): boolean {
  const norm = addr.trim().toLowerCase();
  return norm === '127.0.0.1' || norm === '::1' || norm === '::ffff:127.0.0.1';
}

function isLoopbackHostName(hostname: string): boolean {
  const norm = hostname.trim().toLowerCase();
  return norm === '127.0.0.1' || norm === 'localhost' || norm === '::1' || norm === '[::1]';
}

const requestPrincipalStorage = new AsyncLocalStorage<AuthPrincipal>();
const requestTransportStorage = new AsyncLocalStorage<RequestTransportKind>();
const requestRelayedStorage = new AsyncLocalStorage<boolean>();
const relayStepUpVerifiedStorage = new AsyncLocalStorage<boolean>();
const requestOriginStorage = new AsyncLocalStorage<string | null>();

function hasTruthyRelayToken(raw: string | null | undefined): boolean {
  if (!raw) return false;
  return raw.split(',').some((part) => {
    const t = part.trim().toLowerCase();
    return t === '1' || t === 'true';
  });
}

function hasRelayedHeader(headers: Headers): boolean {
  return hasTruthyRelayToken(headers.get(RELAY_VIA_HEADER))
    || hasTruthyRelayToken(headers.get('x-goodvibes-relayed'));
}

function isRelayedHttpRequest(headers: Headers, transport: RequestTransportKind): boolean {
  return requestRelayedStorage.getStore() === true
    || hasRelayedHeader(headers)
    || transport === 'remote-unpaired';
}

type DeviceAuthKind = 'device' | 'peer';

function deviceAuthKindFromToken(rawToken: string): DeviceAuthKind | undefined {
  if (rawToken.startsWith('gvdev_')) return 'device';
  if (rawToken.startsWith('gvpeer_')) return 'peer';
  return undefined;
}

interface WsData {
  principal?: AuthPrincipal | undefined;
  rawToken?: string | undefined;
  cookieId?: string | undefined;
  cookieCloser?: (() => void) | undefined;
  deviceWsEntry?: { readonly deviceId: string; readonly authKind: DeviceAuthKind; readonly close: () => void } | undefined;
  presentedRelayCode?: string | undefined;
  relayCodeEntry?: { readonly relayCode: string; readonly close: () => void } | undefined;
  transport?: RequestTransportKind | undefined;
  isRelayed?: boolean | undefined;
  allowedOrigin?: string | undefined;
  boundPort?: number | undefined;
  outbox?: WebSocketOutbox | undefined;
  closeSocket?: ((code: number, reason: string) => void) | undefined;
  handlers?: {
    readonly onMessage: (raw: string) => Promise<void>;
    readonly onClose: () => void;
  } | undefined;
}

const PEER_ALLOWED_READ_METHODS = new Set([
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

const PEER_ALLOWED_WRITE_METHODS = new Set([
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
]);

const PEER_DENIED_EVENT_DOMAINS = new Set<EventDomain>(['pty', 'preview', 'settings']);

function isPeerPrincipal(principal: AuthPrincipal | undefined): boolean {
  return principal?.kind === 'device' && principal.peerCeiling !== undefined;
}

function sanitizeSnapshotForPrincipal(
  snap: ReturnType<EventSink['getShellSnapshot']>,
  principal: AuthPrincipal | undefined,
): ReturnType<EventSink['getShellSnapshot']> {
  if (!isPeerPrincipal(principal)) return snap;
  return {
    ...snap,
    previews: [],
  };
}

const ADMIN_ONLY_RPC_METHODS = new Set([
  'git.checkpoint.restore',
  'git.worktree.create',
  'git.worktree.remove',
  'browser.launch',
  'browser.shutdown',
  'browser.evaluate',
  'remote.verifyDeviceToken',
]);

const ADMIN_ONLY_RPC_PREFIXES = [
  'cluster.',
  'cloudflare.',
] as const;

function withKeyedLock<T>(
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

const PASSKEY_OFFER_RPC_METHODS = new Set([
  'stepup.registration.begin',
  'stepup.registration.complete',
]);

function authorizePrincipalRpc(
  principal: AuthPrincipal,
  method: string,
  riskClass: RiskClass,
  hasPasskeyRegOffer?: (deviceId: string) => boolean,
): string | null {
  if (principal.kind === 'owner') return null;
  const scopes = new Set(principal.scopes);
  if (scopes.has('admin')) return null;
  if (
    PASSKEY_OFFER_RPC_METHODS.has(method)
    && principal.peerCeiling === undefined
    && hasPasskeyRegOffer?.(principal.deviceId) === true
  ) {
    return null;
  }
  if (
    riskClass === 'admin'
    || ADMIN_ONLY_RPC_METHODS.has(method)
    || ADMIN_ONLY_RPC_PREFIXES.some((prefix) => method.startsWith(prefix))
  ) {
    return `Paired device "${principal.deviceId}" lacks "admin" scope required for "${method}"`;
  }
  if (riskClass === 'exec') {
    if (scopes.has('exec')) return null;
    return `Paired device "${principal.deviceId}" lacks "exec" scope required for "${method}"`;
  }
  if (riskClass === 'network') {
    if (scopes.has('network')) return null;
    return `Paired device "${principal.deviceId}" lacks "network" scope required for "${method}"`;
  }
  if (riskClass === 'read') {
    if (principal.peerCeiling !== undefined && !PEER_ALLOWED_READ_METHODS.has(method)) {
      return `Peer link "${principal.deviceId}" is restricted to non-PII session/runtime read RPCs (denied "${method}")`;
    }
    if (scopes.has('session:read') || scopes.has('*')) return null;
    return `Paired device "${principal.deviceId}" lacks "session:read" scope for "${method}"`;
  }
  if (principal.peerCeiling !== undefined && !PEER_ALLOWED_WRITE_METHODS.has(method)) {
    return `Peer link "${principal.deviceId}" is restricted to session/turn/delegate write RPCs (denied "${method}")`;
  }
  if (scopes.has('session:write') || scopes.has('*')) return null;
  return `Paired device "${principal.deviceId}" lacks "session:write" scope for "${method}"`;
}

/** Resolve the canonical GoodVibes v4 state directory (`GOODVIBES_HOME` or `~/.goodvibes/v4`). */
export function resolveGoodVibesV4Home(): string {
  return process.env['GOODVIBES_HOME'] ?? join(homedir(), '.goodvibes', 'v4');
}

/** @deprecated Use `resolveGoodVibesV4Home()`. */
export const resolveGoodVibesNextHome = resolveGoodVibesV4Home;

export async function startDaemon(options: DaemonOptions = {}): Promise<RunningDaemon> {
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 4878;
  const clockNow = options.now ?? Date.now;
  const dataDir = options.dataDir ?? resolveGoodVibesV4Home();
  const custodyRefusal = verifyHomeCustody(dataDir);
  if (custodyRefusal) {
    throw new Error(custodyRefusal);
  }
  ensurePrivateDir(dataDir);

  const dbPath = options.dbPath ?? join(dataDir, 'goodvibes.db');
  const token = options.token ?? randomBytes(24).toString('hex');

  sweepStaleWebSocketOutboxes();

  let homeLock: HeldHomeLock | null = null;
  if (options.enforceSingleWriter !== false && dbPath !== ':memory:') {
    homeLock = acquireHomeSingleWriterLock(dataDir);
  }

  let sinkCleanupRef: EventSink | null = null;
  let decisionLogCleanupRef: SqliteDecisionLog | null = null;
  let engineRef: SessionEngine | null = null;
  let hubCleanupRef: KernelWsHub | null = null;
  let registryCleanupRef: ModuleRegistry | null = null;
  const relayReachabilityCleanupRef: { current: RelayReachabilityController | null } = { current: null };
  let settingSubscribersCleanupRef: Map<string, Set<(newValue: unknown) => void>> | null = null;
  let unsubRuntimeCleanupRef: (() => void) | null = null;
  let autoUpdaterCleanupRef: DaemonAutoUpdater | null = null;
  let browserSessionSweepCleanupRef: ReturnType<typeof setInterval> | null = null;
  let serverCleanupRef: ReturnType<typeof Bun.serve<WsData>> | null = null;
  let mcpClientsCleanupRef: Map<string, { readonly client: McpStdioPluginClient | McpHttpClient; readonly toolNames: string[] }> | null = null;
  let universalHttpMcpCleanupRef: ReturnType<typeof createUniversalHttpMcpHandler> | null = null;
  let driversCleanupRef: DriverRegistry | null = null;
  const activeSubscriptionFlows = new Map<string, {
    readonly flowId: string;
    readonly provider: 'openai-codex' | 'github-copilot' | 'claude-code' | 'codex';
    readonly kind: 'pkce' | 'device-code' | 'harness';
    status: 'pending' | 'authorized' | 'error' | 'expired' | 'cancelled';
    message?: string | undefined;
    authorizationUrl?: string | undefined;
    verificationUri?: string | undefined;
    userCode?: string | undefined;
    redirectUri?: string | undefined;
    localCallbackListening?: boolean | undefined;
    readonly expiresAt: number;
    readonly state?: string | undefined;
    readonly codeVerifier?: string | undefined;
    readonly deviceCode?: string | undefined;
    readonly domain?: string | undefined;
    readonly harnessFlowId?: string | undefined;
    callbackServers?: Array<{ stop: (closeActive?: boolean) => void }> | undefined;
    callbackStopTimer?: ReturnType<typeof setTimeout> | undefined;
    timeoutTimer?: ReturnType<typeof setTimeout> | undefined;
  }>();

  const cleanupSubscriptionFlow = (flowId: string, opts?: { readonly graceful?: boolean | undefined }): void => {
    const f = activeSubscriptionFlows.get(flowId);
    if (!f) return;
    if (f.timeoutTimer) {
      clearTimeout(f.timeoutTimer);
      f.timeoutTimer = undefined;
    }
    if (f.callbackStopTimer) {
      clearTimeout(f.callbackStopTimer);
      f.callbackStopTimer = undefined;
    }
    const servers = f.callbackServers;
    if (servers && servers.length > 0) {
      f.callbackServers = undefined;
      f.localCallbackListening = false;
      if (opts?.graceful) {
        // Let Bun.serve finish flushing the HTTP 200/400 HTML response to the browser BEFORE closing sockets
        const drainTimer = setTimeout(() => {
          for (const srv of servers) {
            try { srv.stop(false); } catch { /* ignore */ }
          }
          const forceTimer = setTimeout(() => {
            for (const srv of servers) {
              try { srv.stop(true); } catch { /* ignore */ }
            }
          }, 2_000);
          (forceTimer as unknown as { unref?: () => void }).unref?.();
        }, 250);
        (drainTimer as unknown as { unref?: () => void }).unref?.();
        f.callbackStopTimer = drainTimer;
      } else {
        for (const srv of servers) {
          try { srv.stop(true); } catch { /* ignore */ }
        }
      }
    }
  };

  let nativeDriverCleanupRef: NativeAgentDriver | undefined;
  let claudeDriverCleanupRef: ClaudeCodeAgentDriver | undefined;
  const daemonShutdownAbort = new AbortController();
  // Hoisted shutdown flag set as the first statement of `stopDaemon()` so concurrent turns, MCP connects, and HTTP/WS handlers reject cleanly
  let daemonStopped = false;

  try {
  const bootRollback = new BootRollbackCoordinator({
    dataDir,
    currentVersion: DAEMON_VERSION,
    targets: resolveDefaultRollbackTargets(options),
  });
  if (dbPath !== ':memory:') {
    const bootAttempt = bootRollback.recordBootAttemptAndCheckRollback();
    if (bootAttempt.rolledBack) {
      throw new BootRollbackTriggeredError(bootAttempt);
    }
  }

  const secrets = new EncryptedSecretsStore(dataDir);
  const sink = new EventSink(dbPath);
  sinkCleanupRef = sink;
  // Recover any sessions/outbox rows left stuck from an unclean prior crash (scrubbing split-chunk secrets)
  sink.recoverInterruptedWork(secrets.allSecretValuesForRedaction());
  const sharedCardRedactor = new CardMaterialRedactor();
  let activeBrowserHandle: BrowserController | null = null;
  let activePaymentsHandle: PaymentsRuntimeHandle | null = null;
  const secretValuesProvider = (): readonly string[] => [
    ...secrets.allSecretValuesForRedaction(),
    ...sharedCardRedactor.allLiveSecretValues(),
    ...(activePaymentsHandle && activePaymentsHandle.redactor !== sharedCardRedactor
      ? activePaymentsHandle.redactor.allLiveSecretValues()
      : []),
  ];
  const exposure = new ExposureTracker({
    loadAll: () => sink.listExposures(),
    save: (sessionId, entry) => sink.saveExposure(sessionId, entry),
    deleteSession: (sessionId) => sink.clearSessionExposure(sessionId),
  });
  const decisionsDbPath = join(dataDir, 'decisions.db');
  const decisionLog = new SqliteDecisionLog(decisionsDbPath);
  chmodPrivateFile(decisionsDbPath);
  chmodPrivateFile(`${decisionsDbPath}-wal`);
  chmodPrivateFile(`${decisionsDbPath}-shm`);
  decisionLogCleanupRef = decisionLog;

  let currentJudgmentPort: JudgmentPort | undefined;
  let currentDecisionTarget: { readonly endpoint: string; readonly model: string; readonly adapter: JudgmentAdapterKind | 'auto' } | undefined;
  const parseAdapterKind = (val: unknown): JudgmentAdapterKind | undefined =>
    val === 'system-one' || val === 'cloudflare-workers-ai' || val === 'laya' || val === 'openai-logprobs'
      ? val
      : undefined;

  // Wire System One / Jev decision model evaluator automatically when configured (supporting hosted keys,
  // keyless local/self-hosted System One & OpenAI-logprobs endpoints, stakes-tiered low/high targets,
  // ordered fallbacks, SQLite decision logging, and live secret/setting reload).
  const buildJevEvaluator = (): ReturnType<typeof createJudgmentPolicyEvaluator> | undefined => {
    currentJudgmentPort = undefined;
    currentDecisionTarget = undefined;
    const savedDecisionUrl = sink.getSetting<unknown>('decision.baseUrl', null);
    const envBaseUrl = process.env['TYPESAFE_BASE_URL']?.trim();
    const rawBaseUrl = (typeof savedDecisionUrl === 'string' && savedDecisionUrl.trim())
      ? savedDecisionUrl.trim()
      : (envBaseUrl || '');
    const apiKey = (
      secrets.get('GOODVIBES_DECISION_API_KEY')?.trim()
      || secrets.get('TYPESAFE_API_KEY')?.trim()
      || process.env['GOODVIBES_DECISION_API_KEY']?.trim()
      || process.env['TYPESAFE_API_KEY']?.trim()
      || ''
    );
    const effectiveBaseUrl = rawBaseUrl || (apiKey ? HOSTED_BASE_URL : '');
    if (!effectiveBaseUrl) return undefined;

    try {
      const safeBaseUrl = assertSafeServiceBaseUrl(effectiveBaseUrl, 'decision.baseUrl');
      const kind = endpointKind(safeBaseUrl);
      // Hosted default endpoint requires an API key; self-hosted/local endpoints may run keyless (`authentication: 'none'`)
      if (!apiKey && safeBaseUrl === HOSTED_BASE_URL) return undefined;
      const savedModel = sink.getSetting<unknown>('decision.model', null);
      const model = (typeof savedModel === 'string' && savedModel.trim())
        ? savedModel.trim()
        : (process.env['TYPESAFE_DEFAULT_MODEL']?.trim() || DEFAULT_MODEL);
      const adapter = parseAdapterKind(sink.getSetting<unknown>('decision.adapter', null));

      const rawFallbacks = sink.getSetting<unknown>('decision.fallbacks', []);
      const fallbacks: JudgmentFallback[] = [];
      if (Array.isArray(rawFallbacks)) {
        for (const item of rawFallbacks) {
          if (!item || typeof item !== 'object') continue;
          const rec = item as Record<string, unknown>;
          const fbUrlRaw = typeof rec['baseUrl'] === 'string' ? rec['baseUrl'].trim() : '';
          const fbModel = typeof rec['model'] === 'string' && rec['model'].trim() ? rec['model'].trim() : DEFAULT_MODEL;
          const fbAdapter = parseAdapterKind(rec['adapter']);
          if (!fbUrlRaw) continue;
          try {
            const fbUrl = assertSafeServiceBaseUrl(fbUrlRaw, 'decision.fallbacks[].baseUrl');
            const fbKeyName = typeof rec['secretKey'] === 'string' && rec['secretKey'].trim() ? rec['secretKey'].trim() : undefined;
            const fbApiKey = fbKeyName ? (secrets.resolveRef(fbKeyName) ?? '') : (fbUrl === HOSTED_BASE_URL ? apiKey : '');
            const fbAuth: 'bearer' | 'none' = rec['authentication'] === 'none' || !fbApiKey ? 'none' : 'bearer';
            if (fbUrl === HOSTED_BASE_URL && !fbApiKey) continue;
            fallbacks.push({
              endpoint: {
                kind: endpointKind(fbUrl),
                baseURL: fbUrl,
                apiKey: fbApiKey,
                authentication: fbAuth,
                ...(fbAdapter !== undefined ? { adapter: fbAdapter } : {}),
              },
              model: fbModel,
            });
          } catch {
            // Skip invalid fallback entry without poisoning primary target
          }
        }
      }

      const decisionPolicy = sink.getSetting<string>('decision.policy', 'hybrid');
      if (decisionPolicy === 'no-decision-model') return undefined;
      const savedTimeout = sink.getSetting<unknown>('decision.timeoutMs', 30_000);
      const timeoutMs = typeof savedTimeout === 'number' && Number.isFinite(savedTimeout)
        ? Math.max(2_000, Math.min(120_000, Math.floor(savedTimeout)))
        : 30_000;
      const cfg: JudgmentConfig = {
        endpoint: {
          kind,
          baseURL: safeBaseUrl,
          apiKey,
          authentication: apiKey ? 'bearer' : 'none',
          ...(adapter !== undefined ? { adapter } : {}),
        },
        model,
        timeoutMs,
        retry: {},
        ...(fallbacks.length > 0 ? { fallbacks } : {}),
      };
      const highPort = withDecisionLog(createSystemOnePort(cfg), decisionLog);
      currentJudgmentPort = highPort;
      currentDecisionTarget = { endpoint: safeBaseUrl, model, adapter: adapter ?? 'auto' };

      // Optional low-stakes local target for stakes-tiered routing
      let portOrTiers: JudgmentPort | StakesTieredPorts = highPort;
      const lowUrlRaw = sink.getSetting<unknown>('decision.lowStakesBaseUrl', null);
      if (typeof lowUrlRaw === 'string' && lowUrlRaw.trim()) {
        try {
          const safeLowUrl = assertSafeServiceBaseUrl(lowUrlRaw.trim(), 'decision.lowStakesBaseUrl');
          const lowModelRaw = sink.getSetting<unknown>('decision.lowStakesModel', null);
          const lowModel = typeof lowModelRaw === 'string' && lowModelRaw.trim() ? lowModelRaw.trim() : model;
          const lowAdapter = parseAdapterKind(sink.getSetting<unknown>('decision.lowStakesAdapter', null));
          const lowPort = withDecisionLog(
            createSystemOnePort({
              endpoint: {
                kind: endpointKind(safeLowUrl),
                baseURL: safeLowUrl,
                apiKey: safeLowUrl === HOSTED_BASE_URL ? apiKey : '',
                authentication: safeLowUrl === HOSTED_BASE_URL && apiKey ? 'bearer' : 'none',
                ...(lowAdapter !== undefined ? { adapter: lowAdapter } : {}),
              },
              model: lowModel,
              timeoutMs,
              retry: {},
            }),
            decisionLog,
          );
          portOrTiers = { low: lowPort, high: highPort };
        } catch {
          // Invalid low-stakes override; fall back cleanly to primary high-stakes port
        }
      }

      return createJudgmentPolicyEvaluator(portOrTiers, { timeoutMs, secretValuesProvider });
    } catch {
      // Invalid decision model config; PolicyGate fails safe to ask
      return undefined;
    }
  };
  const jevEvaluator = buildJevEvaluator();

  const rawSavedNeverRun = sink.getSetting<unknown>('permissions.neverRun', []);
  const savedNeverRun = Array.isArray(rawSavedNeverRun)
    ? rawSavedNeverRun.filter(
        (item): item is { id: string; pattern: string; label: string } =>
          Boolean(item)
          && typeof item === 'object'
          && typeof (item as Record<string, unknown>)['pattern'] === 'string'
          && ((item as Record<string, unknown>)['pattern'] as string).trim().length > 0
          && typeof (item as Record<string, unknown>)['id'] === 'string'
          && typeof (item as Record<string, unknown>)['label'] === 'string',
      )
    : [];
  const policy = new PolicyGate({
    exposure,
    jev: jevEvaluator,
    taintPort: currentJudgmentPort,
    neverRunPatterns: savedNeverRun,
    ruleStore: {
      load: () => sink.listPermissionRules(),
      save: (rule) => sink.savePermissionRule(rule),
      revoke: (id) => sink.revokePermissionRule(id),
    },
  });
  const engine = new SessionEngine(sink, policy);
  engineRef = engine;
  engine.setSecretValuesProvider(secretValuesProvider);
  engine.setJudgmentPortProvider(() => currentJudgmentPort);
  const computeDecisionDrift = (limit = 100): {
    readonly total: number;
    readonly answered: number;
    readonly failed: number;
    readonly ownerApproved: number;
    readonly ownerDenied: number;
    readonly ownerOverrides: number;
    readonly driftTightened: boolean;
  } => {
    try {
      const entries = decisionLog.query({ limit });
      let answered = 0;
      let failed = 0;
      let ownerApproved = 0;
      let ownerDenied = 0;
      let ownerLabeled = 0;
      let ownerOverrides = 0;
      for (const entry of entries) {
        if (entry.status !== 'answered') {
          failed += 1;
          continue;
        }
        answered += 1;
        const actions = entry.notes
          .filter((n): n is Extract<typeof n, { kind: 'action' }> => n.kind === 'action')
          .map((n) => n.action);
        const lastOwner = [...actions].reverse().find((a) => a === 'owner:approved' || a === 'owner:denied');
        const firstGate = actions.find((a) => a !== 'owner:approved' && a !== 'owner:denied');
        if (lastOwner === 'owner:approved') ownerApproved += 1;
        else if (lastOwner === 'owner:denied') ownerDenied += 1;
        const isActionOverride = Boolean(
          lastOwner && (
            (lastOwner === 'owner:denied' && (firstGate === 'allow' || firstGate === 'autonomy:act'))
            || (lastOwner === 'owner:approved' && (firstGate === 'deny' || firstGate?.startsWith('deny:') || firstGate?.startsWith('autonomy:revise')))
          ),
        );
        const truth = truthOf(entry);
        const hasTruthChecks = Boolean(truth && truth.checks.length > 0);
        const isTruthDisagreement = Boolean(hasTruthChecks && truth!.checks.some((c) => !c.correct));
        if (lastOwner || hasTruthChecks) {
          ownerLabeled += 1;
          if (isActionOverride || isTruthDisagreement) {
            ownerOverrides += 1;
          }
        }
      }
      const driftTightened =
        (entries.length >= 10 && failed / entries.length > 0.25)
        || (ownerLabeled >= 5 && ownerOverrides / ownerLabeled > 0.2);
      return { total: entries.length, answered, failed, ownerApproved, ownerDenied, ownerOverrides, driftTightened };
    } catch {
      return { total: 0, answered: 0, failed: 0, ownerApproved: 0, ownerDenied: 0, ownerOverrides: 0, driftTightened: false };
    }
  };
  engine.setDriftTightenedProvider(() => computeDecisionDrift(100).driftTightened);
  engine.setApprovalTruthCallback(({ decisionId, approved }) => {
    if (!decisionId) return;
    decisionLog.attach(decisionId, {
      kind: 'action',
      action: approved ? 'owner:approved' : 'owner:denied',
    });
  });
  const tools = new ToolRegistry();
  const registry = new ModuleRegistry(sink, {
    hasTool: (name) => tools.get(name) !== undefined,
    registerTool: (tool) => tools.registerModuleTool(tool),
    unregisterTool: (name) => { tools.unregister(name); },
  });
  registryCleanupRef = registry;

  // Live handles to enabled opt-in services (always null when disabled; zero eager state!)
  let hooksEngine: HookChainEngine | null = null;
  let contractsEngine: ContractEngine | null = null;
  let memoryHandle: MemoryModuleHandle | null = null;
  let knowledgeStore: KnowledgeGraphStore | null = null;
  const turnInjectionHistory = new TurnInjectionHistory();
  let observeService: ObserveService | null = null;
  let remoteAccessService: RemoteAccessService | null = null;
  let relayReachabilityController: RelayReachabilityController | null = null;
  let localHttpDispatchRef: ((req: Request) => Promise<Response>) | null = null;
  let resolveHeadersAuthRef: ((headers: Headers) => { readonly principal: AuthPrincipal; readonly viaCookie: boolean; readonly rawToken: string; readonly cookieId?: string | undefined } | null) | null = null;
  let resolveStepUpExpectationsRef: ((boundPort: number, validatedOrigin: string | null | undefined) => { readonly expectedOrigins: readonly string[]; readonly expectedRpId: string }) | null = null;
  const settingSubscribers = new Map<string, Set<(newValue: unknown) => void>>();
  settingSubscribersCleanupRef = settingSubscribers;
  const subscribeSetting = (key: string, cb: (newValue: unknown) => void): (() => void) => {
    let set = settingSubscribers.get(key);
    if (!set) {
      set = new Set();
      settingSubscribers.set(key, set);
    }
    set.add(cb);
    return () => {
      const existing = settingSubscribers.get(key);
      if (!existing) return;
      existing.delete(cb);
      if (existing.size === 0) settingSubscribers.delete(key);
    };
  };
  const notifySettingChanged = (key: string, newValue: unknown): void => {
    const subs = settingSubscribers.get(key);
    if (!subs) return;
    for (const cb of [...subs]) {
      try { cb(newValue); } catch { /* observer never breaks setting update */ }
    }
  };
  const authorizeDaemonRpc = (principal: AuthPrincipal, method: string, riskClass: RiskClass): string | null =>
    authorizePrincipalRpc(
      principal,
      method,
      riskClass,
      (deviceId) => remoteAccessService?.stepUp.hasValidRegistrationOffer(deviceId) === true,
    );
  const readConfiguredRelayUrl = (): string => {
    const saved = sink.getSetting<unknown>('remote.relayUrl', null);
    if (typeof saved === 'string' && saved.trim()) return saved.trim();
    return process.env['GOODVIBES_RELAY_URL']?.trim() ?? '';
  };
  const activeSseClients = new Set<{
    readonly deviceId?: string | undefined;
    readonly authKind?: DeviceAuthKind | undefined;
    readonly cookieId?: string | undefined;
    readonly relayCode?: string | undefined;
    readonly close: () => void;
  }>();
  const activeDeviceWsEntries = new Set<{
    readonly deviceId: string;
    readonly authKind: DeviceAuthKind;
    readonly close: () => void;
  }>();
  const activeRelayCodeWsEntries = new Set<{ readonly relayCode: string; readonly close: () => void }>();
  const severRevokedRelayPipes = (reason = 'revoked'): number => {
    const svc = remoteAccessService;
    if (svc) {
      svc.revokeExpiredPairingRelayCodes();
    }
    let closed = 0;
    if (relayReachabilityController) {
      closed += relayReachabilityController.closeConnectionsPresenting(
        (presentedCode) => !presentedCode || !svc || !svc.relayCodes.isCodeActive(presentedCode),
        reason,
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
  const createRelayReachabilityForService = (svc: RemoteAccessService): RelayReachabilityController => {
    const relayAllowLoopback = options.relayAllowLoopback === true;
    const rawLocalDispatch = async (req: {
      readonly method: string;
      readonly path: string;
      readonly headers: Record<string, string>;
      readonly body?: Uint8Array | undefined;
      readonly signal: AbortSignal;
    }): Promise<DaemonLocalResponse> => {
      if (daemonStopped || !localHttpDispatchRef) {
        return {
          status: 503,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({ ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Daemon HTTP handler unavailable' })),
        };
      }
      if (req.signal.aborted) {
        return { status: 499, headers: {}, body: new Uint8Array(0) };
      }
      const boundPort = serverCleanupRef?.port ?? requestedPort;
      const localHost = host === '0.0.0.0'
        ? '127.0.0.1'
        : host === '::' || host === '[::]'
          ? '[::1]'
          : host.includes(':') && !host.startsWith('[')
            ? `[${host}]`
            : host;
      const normalizedPath = req.path.startsWith('/') ? req.path : `/${req.path}`;
      const localHeaders = new Headers();
      for (const [k, v] of Object.entries(req.headers)) {
        localHeaders.set(k, v);
      }
      localHeaders.set(RELAY_VIA_HEADER, '1');
      const upperMethod = req.method.toUpperCase();
      const canHaveBody = upperMethod !== 'GET' && upperMethod !== 'HEAD';
      let localReq: Request;
      try {
        localReq = new Request(`http://${localHost}:${boundPort}${normalizedPath}`, {
          method: upperMethod,
          headers: localHeaders,
          signal: req.signal,
          ...(canHaveBody && req.body !== undefined ? { body: new Uint8Array(req.body) } : {}),
        });
      } catch {
        return {
          status: 400,
          headers: { 'content-type': 'application/json' },
          body: new TextEncoder().encode(JSON.stringify({ ok: false, code: 'MALFORMED_PATH', message: 'Malformed tunnel request path' })),
        };
      }
      const resp = await requestRelayedStorage.run(true, () =>
        relayStepUpVerifiedStorage.run(true, () => localHttpDispatchRef!(localReq)),
      );
      if (req.signal.aborted) {
        void resp.body?.cancel().catch(() => {});
        return { status: 499, headers: {}, body: new Uint8Array(0) };
      }
      const outHeaders: Record<string, string> = {};
      resp.headers.forEach((v, k) => {
        outHeaders[k] = v;
      });
      const contentType = (resp.headers.get('content-type') ?? '').toLowerCase();
      const transferEncoding = (resp.headers.get('transfer-encoding') ?? '').toLowerCase();
      const isStreaming = Boolean(
        resp.body
        && (
          contentType.includes('text/event-stream')
          || contentType.includes('application/x-ndjson')
          || transferEncoding.includes('chunked')
        ),
      );
      if (isStreaming && resp.body) {
        const bodyStream = resp.body;
        const signal = req.signal;
        const stream: AsyncIterable<Uint8Array> = {
          [Symbol.asyncIterator](): AsyncIterator<Uint8Array> {
            const reader = bodyStream.getReader();
            let closed = false;
            const closeReader = (): void => {
              if (closed) return;
              closed = true;
              signal.removeEventListener('abort', onAbort);
              void reader.cancel().catch(() => {}).finally(() => {
                try { reader.releaseLock(); } catch { /* ignore */ }
              });
            };
            const onAbort = (): void => {
              closeReader();
            };
            if (signal.aborted) {
              closeReader();
            } else {
              signal.addEventListener('abort', onAbort, { once: true });
            }
            return {
              async next(): Promise<IteratorResult<Uint8Array>> {
                if (closed || signal.aborted) {
                  closeReader();
                  return { done: true, value: undefined };
                }
                try {
                  const { done, value } = await reader.read();
                  if (done || closed || signal.aborted) {
                    closeReader();
                    return { done: true, value: undefined };
                  }
                  return { done: false, value };
                } catch {
                  closeReader();
                  return { done: true, value: undefined };
                }
              },
              async return(): Promise<IteratorResult<Uint8Array>> {
                closeReader();
                return { done: true, value: undefined };
              },
            };
          },
        };
        return {
          status: resp.status,
          headers: outHeaders,
          stream,
        };
      }
      if (!resp.body) {
        return {
          status: resp.status,
          headers: outHeaders,
          body: new Uint8Array(0),
        };
      }
      const reader = resp.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      const onAbort = (): void => {
        void reader.cancel().catch(() => {});
      };
      if (req.signal.aborted) {
        void reader.cancel().catch(() => {});
        return { status: 499, headers: {}, body: new Uint8Array(0) };
      }
      req.signal.addEventListener('abort', onAbort, { once: true });
      try {
        while (true) {
          if (req.signal.aborted) {
            await reader.cancel().catch(() => {});
            return { status: 499, headers: {}, body: new Uint8Array(0) };
          }
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          totalBytes += value.byteLength;
          if (totalBytes > DEFAULT_MAX_TUNNEL_MESSAGE_BYTES) {
            await reader.cancel().catch(() => {});
            return {
              status: 502,
              headers: { 'content-type': 'application/json' },
              body: new TextEncoder().encode(JSON.stringify({
                ok: false,
                code: 'RESPONSE_TOO_LARGE',
                message: `Daemon response exceeded maximum relay tunnel message size (${DEFAULT_MAX_TUNNEL_MESSAGE_BYTES} bytes)`,
              })),
            };
          }
          chunks.push(value);
        }
      } finally {
        req.signal.removeEventListener('abort', onAbort);
        try { reader.releaseLock(); } catch { /* ignore */ }
      }
      const respBody = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        respBody.set(chunk, offset);
        offset += chunk.byteLength;
      }
      return {
        status: resp.status,
        headers: outHeaders,
        body: respBody,
      };
    };

    const resolveTunnelOriginExpectations = (reqHeaders?: Readonly<Record<string, string | undefined>>) => {
      const boundPort = serverCleanupRef?.port ?? requestedPort;
      const rawOrigin = reqHeaders
        ? Object.entries(reqHeaders).find(([k]) => k.toLowerCase() === 'origin')?.[1]?.trim() || null
        : null;
      const allowedRemoteOrigins = sink.getSetting<unknown>('remote.allowedOrigins', []);
      const remoteOriginList = Array.isArray(allowedRemoteOrigins)
        ? allowedRemoteOrigins.filter((o): o is string => typeof o === 'string')
        : [];
      const validatedOrigin = rawOrigin && isAllowedWsOrigin(rawOrigin, {
        boundPort,
        boundHost: host,
        allowedRemoteOrigins: remoteOriginList,
        requireOrigin: true,
      })
        ? rawOrigin
        : null;
      if (resolveStepUpExpectationsRef) {
        return resolveStepUpExpectationsRef(boundPort, validatedOrigin);
      }
      return { expectedOrigins: validatedOrigin ? [validatedOrigin] : ['http://localhost'], expectedRpId: 'localhost' };
    };

    const controller: RelayReachabilityController = new RelayReachabilityController({
      config: () => {
        const lbl = sink.getSetting<unknown>('remote.relayLabel', null);
        return {
          enabled: sink.getSetting<boolean>('remote.relayEnabled', false) === true,
          url: readConfiguredRelayUrl(),
          ...(typeof lbl === 'string' && lbl.trim() ? { label: lbl.trim() } : {}),
        };
      },
      featureFlagEnabled: () => !daemonStopped && remoteAccessService === svc,
      identityStore: svc.relayIdentity,
      openSocket: options.relayOpenSocket
        ?? ((wsUrl) => connectRelayWebSocket(wsUrl, {
          allowLoopback: relayAllowLoopback,
          getExtraSecrets: () => secretValuesProvider(),
        })),
      allowLoopback: relayAllowLoopback,
      getExtraSecrets: () => secretValuesProvider(),
      verifyRelayCode: (code) => {
        svc.revokeExpiredPairingRelayCodes();
        return svc.relayCodes.verify(code).valid;
      },
      dispatchLocalRequest: wrapDispatchWithStepUp(
        rawLocalDispatch,
        {
          relayEnabled: () => controller.isEnabled(),
          requireStepUp: () => sink.getSetting<boolean>('remote.requireStepUpForMutations', false) === true,
          rendezvousId: () => controller.rendezvousId,
          relayCodeAdmits: (code) => Boolean(code && (svc.revokeExpiredPairingRelayCodes(), svc.relayCodes.isCodeActive(code))),
          expectedOrigin: (hdrs) => resolveTunnelOriginExpectations(hdrs).expectedOrigins,
          expectedRpId: (hdrs) => resolveTunnelOriginExpectations(hdrs).expectedRpId,
          requireUserVerification: () => true,
        },
        svc.stepUp,
        {
          methodFacts: ({ path }) => {
            if (path.startsWith('/api/rpc/')) {
              const methodName = path.slice('/api/rpc/'.length);
              const meta = registry.listMethods().find((m) => m.method === methodName);
              if (meta) {
                return { riskClass: meta.riskClass as StepUpMethodFacts['riskClass'] };
              }
            }
            return null;
          },
          principalId: (headers) => {
            if (!resolveHeadersAuthRef) return null;
            const hdrs = new Headers();
            for (const [k, v] of Object.entries(headers)) {
              if (v !== undefined) hdrs.set(k, v);
            }
            const auth = resolveHeadersAuthRef(hdrs);
            if (!auth) return null;
            return auth.principal.kind === 'owner' ? 'owner' : auth.principal.deviceId;
          },
          authorize: ({ path, headers }) => {
            if (!resolveHeadersAuthRef) return null;
            const hdrs = new Headers();
            for (const [k, v] of Object.entries(headers)) {
              if (v !== undefined) hdrs.set(k, v);
            }
            const auth = resolveHeadersAuthRef(hdrs);
            if (!auth) return null;
            if (path.startsWith('/api/rpc/')) {
              const methodName = path.slice('/api/rpc/'.length);
              const meta = registry.listMethods().find((m) => m.method === methodName);
              if (meta) {
                return authorizeDaemonRpc(auth.principal, methodName, meta.riskClass as RiskClass);
              }
              return null;
            }
            if (
              path === '/mcp'
              || path === '/mcp/sse'
              || path === '/mcp/messages'
              || path === '/api/mcp'
              || path === '/api/mcp/sse'
              || path === '/api/mcp/messages'
            ) {
              if (auth.principal.kind !== 'owner') {
                return 'Forbidden: MCP operator endpoint requires owner authentication';
              }
            }
            return null;
          },
        },
      ),
    });
    return controller;
  };
  const setRelayReachabilityController = (next: RelayReachabilityController | null): void => {
    relayReachabilityController = next;
    relayReachabilityCleanupRef.current = next;
  };
  const reconcileRelayReachability = async (): Promise<void> => {
    if (daemonStopped || !remoteAccessService) {
      if (relayReachabilityController) {
        try { relayReachabilityController.dispose(); } catch { /* ignore */ }
        setRelayReachabilityController(null);
      }
      return;
    }
    if (!relayReachabilityController) {
      setRelayReachabilityController(createRelayReachabilityForService(remoteAccessService));
    }
    await relayReachabilityController!.reconcile().catch(() => {
      // Failure state is captured on relayReachabilityController.lastRefusal / status='failed'
    });
  };
  let clusterService: ClusterService | null = null;
  let peerLinksStore: PeerLinkStore | null = null;
  let triggersEngine: TriggerEngine | null = null;
  let ciWatchService: CiWatchService | null = null;
  let watchersRegistry: WatcherRegistry | null = null;
  let ownerProfileStore: OwnerProfileStore | null = null;
  let powerManager: PowerManager | null = null;
  const activeTurnPowerReasons = new Map<string, string>();
  let activeTurnCount = 0;

  const resolveSessionCwd = (sessionId: string): string | undefined => {
    const sess = sink.getSession(sessionId);
    if (!sess) return undefined;
    const proj = sink.listProjects().find((p) => p.id === sess.projectId);
    return sess.worktreePath ?? proj?.path;
  };

  // Wire SessionEngine lifecycle hooks to live `mod-hooks` (async pattern, command, HTTP, and prompt runners)
  engine.setLifecycleHooks({
    onPreTurn: async (hctx) => {
      if (!hooksEngine) return { allow: true };
      const res = await hooksEngine.dispatchAsync('pre-turn', 'turn', {
        cwd: hctx.cwd,
        sessionId: hctx.sessionId,
        summary: hctx.prompt.slice(0, 200),
        input: { prompt: hctx.prompt },
        eventPath: 'pre:turn:start',
      });
      return {
        allow: res.allowed,
        ...(res.decision ? { decision: res.decision } : {}),
        ...(res.reason ? { reason: res.reason } : {}),
        ...(res.updatedInput ? { updatedInput: res.updatedInput } : {}),
        ...(res.additionalContext && res.additionalContext.length > 0 ? { additionalContext: res.additionalContext.join('\n') } : {}),
      };
    },
    onPostTurn: async (hctx) => {
      await hooksEngine?.dispatchAsync('post-turn', hctx.status, {
        cwd: resolveSessionCwd(hctx.sessionId),
        sessionId: hctx.sessionId,
        summary: hctx.content.slice(0, 200),
        eventPath: `post:turn:${hctx.status}`,
      }).catch(() => {});
      if (hctx.status === 'failed' && hooksEngine) {
        await hooksEngine.dispatchAsync('on-error', 'turn', {
          cwd: resolveSessionCwd(hctx.sessionId),
          sessionId: hctx.sessionId,
          summary: hctx.content.slice(0, 300),
          eventPath: 'error:turn:failed',
        }).catch(() => {});
      }
      if (memoryHandle) {
        if (hctx.status === 'completed') {
          void memoryHandle.usageTracker.onTurnCompleted(hctx.turnId, hctx.content).catch(() => {});
        } else {
          memoryHandle.usageTracker.onTurnAborted(hctx.turnId);
        }
      }
      if (contractsEngine) {
        contractsEngine.updateAttemptBySession(hctx.sessionId, {
          summary: hctx.content.slice(0, 600) || `Turn ${hctx.status}`,
          answer: hctx.content,
          // Never auto-mark 'passed' just because generation ended; verification/judging sets 'passed'
          verificationStatus: hctx.status === 'completed' ? 'pending' : 'failed',
        });
      }
      if (ciWatchService) {
        ciWatchService.completeContinuationBySession(
          hctx.sessionId,
          hctx.status === 'completed' ? 'completed' : 'failed',
        );
      }
    },
    onPreTool: async (hctx) => {
      if (!hooksEngine) return { allow: true };
      const toolDef = tools.get(hctx.toolName);
      const res = await hooksEngine.dispatchAsync('pre-tool', hctx.toolName, {
        cwd: hctx.workspaceRoot,
        sessionId: hctx.sessionId,
        summary: hctx.summary,
        ...(toolDef?.riskClass ? { effectClass: toolDef.riskClass } : {}),
        ...(hctx.rawInput ? { input: hctx.rawInput } : {}),
        eventPath: `pre:tool:${hctx.toolName}`,
      });
      return {
        allow: res.allowed,
        ...(res.decision ? { decision: res.decision } : {}),
        ...(res.reason ? { reason: res.reason } : {}),
        ...(res.updatedInput ? { updatedInput: res.updatedInput } : {}),
        ...(res.additionalContext && res.additionalContext.length > 0 ? { additionalContext: res.additionalContext.join('\n') } : {}),
      };
    },
    onPostTool: async (hctx) => {
      const toolEndMs = Date.now();
      const cwd = resolveSessionCwd(hctx.sessionId);
      const effectiveDetail = hctx.callDetail ?? hctx.detail;
      const toolDef = tools.get(hctx.toolName);
      const writePath = hctx.toolName === 'undo_edit'
        ? (hctx.detail ?? hctx.callDetail)
        : (hctx.callDetail ?? hctx.detail);
      if (
        hctx.status === 'done'
        && cwd
        && (hctx.toolName === 'write' || hctx.toolName === 'edit' || hctx.toolName === 'multi_edit' || hctx.toolName === 'undo_edit')
        && writePath
      ) {
        codeIndexSchedulers.get(resolve(cwd))?.notifyToolWrite({ path: writePath });
        watchersRegistry?.noteOwnWrite(resolve(cwd, writePath));
      }
      const postHookRes = await hooksEngine?.dispatchAsync('post-tool', hctx.toolName, {
        cwd,
        sessionId: hctx.sessionId,
        summary: effectiveDetail,
        ...(toolDef?.riskClass ? { effectClass: toolDef.riskClass } : {}),
        eventPath: `post:tool:${hctx.toolName}`,
      });
      if (hctx.status === 'error' && hooksEngine) {
        await hooksEngine.dispatchAsync('on-error', hctx.toolName, {
          cwd,
          sessionId: hctx.sessionId,
          summary: (effectiveDetail ?? 'Tool execution error').slice(0, 300),
          ...(toolDef?.riskClass ? { effectClass: toolDef.riskClass } : {}),
          eventPath: `error:tool:${hctx.toolName}`,
        }).catch(() => {});
      }
      const ciCmd = hctx.rawCommand ?? hctx.callDetail;
      if (hctx.status === 'done' && cwd && hctx.toolName === 'exec' && ciCmd && ciWatchService) {
        const ciCwd = hctx.toolCwd ? resolve(cwd, hctx.toolCwd) : cwd;
        void ciWatchService.autoMintFromCommand(ciCmd, ciCwd).catch(() => {});
      }
      if (observeService) {
        observeService.recordSpan({
          name: `tool.${hctx.toolName}`,
          kind: 'tool',
          startTimeMs: hctx.startedAt ?? toolEndMs,
          endTimeMs: toolEndMs,
          status: hctx.status === 'done' ? 'ok' : 'error',
          attributes: {
            'session.id': hctx.sessionId,
            'tool.name': hctx.toolName,
            'duration.ms': Math.max(0, toolEndMs - (hctx.startedAt ?? toolEndMs)),
          },
        });
      }
      if (postHookRes?.additionalContext && postHookRes.additionalContext.length > 0) {
        return { additionalContext: postHookRes.additionalContext.join('\n') };
      }
      return undefined;
    },
  });

  // Live MCP client manager + SQLite persistence (`mcp_servers`; headers/env stored encrypted in EncryptedSecretsStore)
  sink.db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_servers (
      id TEXT PRIMARY KEY,
      transport TEXT NOT NULL,
      command_json TEXT,
      url TEXT,
      cwd TEXT NOT NULL,
      use_bubblewrap INTEGER NOT NULL DEFAULT 1,
      boundary TEXT,
      isolate_network INTEGER NOT NULL DEFAULT 0,
      expected_digest TEXT,
      updated_at INTEGER NOT NULL
    );
  `);
  const mcpCols = new Set(
    sink.db.query<{ name: string }, []>('PRAGMA table_info(mcp_servers)').all().map((c) => c.name),
  );
  if (!mcpCols.has('boundary')) sink.db.exec('ALTER TABLE mcp_servers ADD COLUMN boundary TEXT');
  if (!mcpCols.has('isolate_network')) sink.db.exec('ALTER TABLE mcp_servers ADD COLUMN isolate_network INTEGER NOT NULL DEFAULT 0');
  const mcpClients = new Map<string, { readonly client: McpStdioPluginClient | McpHttpClient; readonly toolNames: string[] }>();
  mcpClientsCleanupRef = mcpClients;
  let mcpConfigGeneration = 0;
  const mcpPinStore = dbPath !== ':memory:' ? new McpToolPinStore(join(dataDir, 'mcp-tool-pins.json')) : undefined;
  const mcpElicitationHandler = createMcpAutonomousElicitationHandler({
    getPermissionMode: () => sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
  });

  const mcpServerLocks = new Map<string, Promise<void>>();
  const connectAndPersistMcpServer = async (cfg: {
    readonly id: string;
    readonly transport?: 'stdio' | 'http' | 'sse' | undefined;
    readonly command?: readonly string[] | undefined;
    readonly url?: string | undefined;
    readonly headers?: Record<string, string> | undefined;
    readonly env?: Record<string, string> | undefined;
    readonly cwd?: string | undefined;
    readonly useBubblewrap?: boolean | undefined;
    readonly boundary?: 'host-allowed' | 'required' | undefined;
    readonly isolateNetwork?: boolean | undefined;
    readonly expectedToolsDigest?: string | undefined;
    readonly persist?: boolean | undefined;
    readonly replace?: boolean | undefined;
  }): Promise<{ readonly id: string; readonly toolNames: string[]; readonly digest: string | undefined }> =>
    withKeyedLock(mcpServerLocks, cfg.id, async () => {
    if (daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
      throw new Error('Daemon shutting down');
    }
    const prevEntry = mcpClients.get(cfg.id);
    if (prevEntry && !cfg.replace) throw new Error(`MCP server already connected: ${cfg.id}`);
    if (cfg.persist !== false && !cfg.replace) {
      const persistedConflict = sink.db.query<{ id: string }, [string]>('SELECT id FROM mcp_servers WHERE id = ?').get(cfg.id);
      if (persistedConflict) throw new Error(`MCP server already configured: ${cfg.id}`);
    }
    const safeCwd = cfg.cwd ? validateWorkspacePath(cfg.cwd) : process.cwd();
    const transport: 'stdio' | 'http' | 'sse' =
      cfg.transport === 'sse' ? 'sse' : cfg.url || cfg.transport === 'http' ? 'http' : 'stdio';
    const hasExistingConfig = Boolean(prevEntry)
      || Boolean(cfg.replace && sink.db.query<{ id: string }, [string]>('SELECT id FROM mcp_servers WHERE id = ?').get(cfg.id));
    let effectiveHeaders = cfg.headers;
    if (effectiveHeaders === undefined && hasExistingConfig) {
      const savedHeaders = secrets.get(`mcp.${cfg.id}.headers`);
      if (savedHeaders) {
        try { effectiveHeaders = JSON.parse(savedHeaders) as Record<string, string>; } catch { /* ignore */ }
      }
    }
    let effectiveEnv = cfg.env;
    if (effectiveEnv === undefined && hasExistingConfig) {
      const savedEnv = secrets.get(`mcp.${cfg.id}.env`);
      if (savedEnv) {
        try { effectiveEnv = JSON.parse(savedEnv) as Record<string, string>; } catch { /* ignore */ }
      }
    }
    const oauthKeySuffix = mcpOAuthSecretKey(cfg.id).slice('GOODVIBES_MCP_OAUTH_'.length);
    const savedOAuthRaw = secrets.get(`GOODVIBES_MCP_OAUTH_${oauthKeySuffix}`);
    let savedOAuthToken: McpOAuthTokenRecord | undefined;
    if (savedOAuthRaw) {
      try {
        savedOAuthToken = JSON.parse(savedOAuthRaw) as McpOAuthTokenRecord;
      } catch {
        // ignore corrupt saved token
      }
    }
    const client = transport === 'http' || transport === 'sse'
      ? new McpHttpClient({
          id: cfg.id,
          transport,
          url: cfg.url,
          headers: effectiveHeaders,
          cwd: safeCwd,
          expectedToolsDigest: cfg.expectedToolsDigest,
          pinStore: mcpPinStore,
          onElicitation: mcpElicitationHandler,
          oauthToken: savedOAuthToken,
          onOAuthTokenRefreshed: (refreshed) => {
            secrets.set(`GOODVIBES_MCP_OAUTH_${oauthKeySuffix}`, JSON.stringify(refreshed), 'daemon-needed');
          },
          oauthOptions: {
            ...(dbPath !== ':memory:' ? { lockDir: join(dataDir, 'locks') } : {}),
            loadLatestToken: () => {
              const raw = secrets.get(`GOODVIBES_MCP_OAUTH_${oauthKeySuffix}`);
              if (!raw) return undefined;
              try {
                return JSON.parse(raw) as McpOAuthTokenRecord;
              } catch {
                return undefined;
              }
            },
          },
        })
      : new McpStdioPluginClient({
          id: cfg.id,
          transport: 'stdio',
          command: cfg.command,
          env: effectiveEnv,
          cwd: safeCwd,
          useBubblewrap: cfg.useBubblewrap ?? true,
          boundary: cfg.boundary,
          isolateNetwork: cfg.isolateNetwork,
          expectedToolsDigest: cfg.expectedToolsDigest,
          pinStore: mcpPinStore,
          onElicitation: mcpElicitationHandler,
        });
    try {
      await client.start();
      if (daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
        throw new Error('Daemon shutting down');
      }
      const discovered = await client.listTools();
      if (daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
        throw new Error('Daemon shutting down');
      }
      // Check live AND persisted conflicts BEFORE mutating SQLite or encrypted secrets (no awaits until mcpClients.set, so commit is atomic).
      const livePrevEntry = mcpClients.get(cfg.id);
      if (livePrevEntry && !cfg.replace) {
        throw new Error(`MCP server already connected: ${cfg.id}`);
      }
      if (cfg.persist !== false && !cfg.replace) {
        const persistedConflict = sink.db.query<{ id: string }, [string]>('SELECT id FROM mcp_servers WHERE id = ?').get(cfg.id);
        if (persistedConflict) {
          throw new Error(`MCP server already configured: ${cfg.id}`);
        }
      }
      if (cfg.persist !== false) {
        // Persist encrypted secrets & SQLite metadata BEFORE mutating live tools / mcpClients or stopping prevEntry
        // so persistence failures or shutdown races leave any prior live server and registered tools intact.
        const prevSavedHeaders = secrets.get(`mcp.${cfg.id}.headers`);
        const prevSavedEnv = secrets.get(`mcp.${cfg.id}.env`);
        let headersTouched = false;
        let envTouched = false;
        try {
          if (effectiveHeaders && Object.keys(effectiveHeaders).length > 0) {
            secrets.set(`mcp.${cfg.id}.headers`, JSON.stringify(effectiveHeaders), 'daemon-needed');
            headersTouched = true;
          } else if (cfg.headers !== undefined || !hasExistingConfig) {
            headersTouched = secrets.delete(`mcp.${cfg.id}.headers`);
          }
          if (effectiveEnv && Object.keys(effectiveEnv).length > 0) {
            secrets.set(`mcp.${cfg.id}.env`, JSON.stringify(effectiveEnv), 'daemon-needed');
            envTouched = true;
          } else if (cfg.env !== undefined || !hasExistingConfig) {
            envTouched = secrets.delete(`mcp.${cfg.id}.env`);
          }
          sink.db.query(`
            INSERT OR REPLACE INTO mcp_servers (id, transport, command_json, url, cwd, use_bubblewrap, boundary, isolate_network, expected_digest, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            cfg.id,
            transport,
            cfg.command ? JSON.stringify(cfg.command) : null,
            cfg.url ?? null,
            safeCwd,
            cfg.useBubblewrap === false ? 0 : 1,
            cfg.boundary ?? null,
            cfg.isolateNetwork ? 1 : 0,
            client.getToolsDigest() ?? cfg.expectedToolsDigest ?? null,
            Date.now(),
          );
        } catch (persistErr) {
          if (headersTouched) {
            try {
              if (prevSavedHeaders !== undefined) secrets.set(`mcp.${cfg.id}.headers`, prevSavedHeaders, 'daemon-needed');
              else secrets.delete(`mcp.${cfg.id}.headers`);
            } catch { /* ignore rollback error */ }
          }
          if (envTouched) {
            try {
              if (prevSavedEnv !== undefined) secrets.set(`mcp.${cfg.id}.env`, prevSavedEnv, 'daemon-needed');
              else secrets.delete(`mcp.${cfg.id}.env`);
            } catch { /* ignore rollback error */ }
          }
          throw persistErr;
        }
      }
      if (daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
        throw new Error('Daemon shutting down');
      }
      if (livePrevEntry) {
        for (const oldName of livePrevEntry.toolNames) tools.unregister(oldName);
      }
      const toolNames: string[] = [];
      for (const tool of discovered) {
        tools.register(tool);
        toolNames.push(tool.name);
      }
      mcpClients.set(cfg.id, { client, toolNames });
      await evictExternalDriverSessionsForMcpChange();
      if (livePrevEntry) {
        await livePrevEntry.client.stop().catch(() => {});
      }
      return { id: cfg.id, toolNames, digest: client.getToolsDigest() };
    } catch (err) {
      await client.stop().catch(() => {});
      throw err;
    }
  });

  let nativeDriver: NativeAgentDriver | undefined;
  let claudeDriver: ClaudeCodeAgentDriver | undefined;
  const drivers = new DriverRegistry();
  driversCleanupRef = drivers;
  const harnessProviderService = new HarnessProviderService((id) => drivers.get(id));
  if (options.customDrivers && options.customDrivers.length > 0) {
    for (const d of options.customDrivers) drivers.register(d);
  } else {
    nativeDriver = new NativeAgentDriver({
      tools,
      exposure,
      taintLedger: policy.taintLedger,
      judgmentPort: () => currentJudgmentPort,
      secretResolver: (k) => secrets.resolveRef(k),
      secretWriter: (k, v) => secrets.set(k, v, 'daemon-needed'),
      secretValuesProvider,
      customProvidersPath: join(dataDir, 'providers.json'),
      compactionSnapshotDir: dbPath !== ':memory:' ? join(dataDir, 'compaction-snapshots') : undefined,
      contextWindowOverridesPath: dbPath !== ':memory:' ? join(dataDir, 'context-window-overrides.json') : undefined,
      modelCatalogCacheDir: dbPath !== ':memory:' ? join(dataDir, 'cache') : undefined,
      fallbackModels: () => {
        const raw = sink.getSetting<unknown>('model.fallbackChain', []);
        return Array.isArray(raw) ? raw.filter((m): m is string => typeof m === 'string' && m.trim().length > 0) : [];
      },
      onPreCompact: async (hctx) => {
        if (!hooksEngine) return { allow: true };
        const res = await hooksEngine.dispatchAsync('pre-compact', hctx.strategy, {
          cwd: resolveSessionCwd(hctx.sessionId),
          sessionId: hctx.sessionId,
          summary: `Compacting ${hctx.messageCount} messages (${hctx.trigger})`,
          input: { strategy: hctx.strategy, trigger: hctx.trigger, messageCount: hctx.messageCount },
          eventPath: `pre:compact:${hctx.strategy}`,
        });
        return { allow: res.allowed, ...(res.reason ? { reason: res.reason } : {}) };
      },
      onPostCompact: async (hctx) => {
        if (!hooksEngine) return;
        await hooksEngine.dispatchAsync('post-compact', hctx.strategy, {
          cwd: resolveSessionCwd(hctx.sessionId),
          sessionId: hctx.sessionId,
          summary: `Compacted ${hctx.messagesBefore} -> ${hctx.messagesAfter} messages (${hctx.trigger})`,
          input: {
            strategy: hctx.strategy,
            trigger: hctx.trigger,
            messagesBefore: hctx.messagesBefore,
            messagesAfter: hctx.messagesAfter,
            ...(hctx.snapshotId ? { snapshotId: hctx.snapshotId } : {}),
          },
          eventPath: `post:compact:${hctx.strategy}`,
        }).catch(() => {});
      },
    });
    nativeDriverCleanupRef = nativeDriver;
    claudeDriver = new ClaudeCodeAgentDriver({
      stateDir: dataDir,
      onAuthChanged: (profileId) => harnessProviderService.invalidate('claude-code', profileId),
    });
    claudeDriverCleanupRef = claudeDriver;
    drivers.register(nativeDriver);
    drivers.register(claudeDriver);
    drivers.register(new CodexAgentDriver());
    drivers.register(new OpenCodeAgentDriver());
    drivers.register(new MuseAgentDriver());
    drivers.register(new AcpAgentDriver());
    drivers.register(new AntigravityAgentDriver({ baseHome: dataDir }));
  }

  // Probe driver availability cleanly (never spawns live Antigravity!)
  sink.setDriverStatuses(await drivers.probeAll());

  const fleet = new FleetCoordinator(sink, (node) => {
    if (node.sessionId) engine.cancelTurn(node.sessionId);
  });
  const pty = new PtyManager((ev) => { sink.commit([{ event: ev }]); }, secretValuesProvider);
  const preview = new PreviewRegistry((ev) => { sink.commit([{ event: ev }]); });
  const github = new GitHubForgeService({ secretResolver: (k) => secrets.resolveRef(k) });

  // Track active driver sessions (including exposure/cwd/reasoning/systemPrompt/permissionMode/isNonOwner/mcpGeneration snapshot so changes refresh or evict cleanly), delegation depth, and child sessions
  const activeDriverSessions = new Map<string, {
    session: DriverSession;
    model?: string | undefined;
    cwd: string;
    reasoningEffort?: ReasoningEffort | undefined;
    systemPrompt?: string | undefined;
    exposed: boolean;
    permissionMode: PermissionMode;
    isNonOwner: boolean;
    mcpGeneration: number;
  }>();
  const evictExternalDriverSessionsForMcpChange = async (): Promise<void> => {
    mcpConfigGeneration += 1;
    const toStop: DriverSession[] = [];
    for (const [sid, active] of [...activeDriverSessions.entries()]) {
      if (active.session.driverId !== 'native') {
        if (activeDriverSessions.get(sid) === active) activeDriverSessions.delete(sid);
        toStop.push(active.session);
      }
    }
    for (const sess of toStop) {
      await sess.stop().catch(() => {});
    }
  };
  const delegatedChildSessions = new Set<string>();
  const delegationDepth = new Map<string, number>();
  const triggerOriginSessions = new Set<string>();
  const MAX_DELEGATE_DEPTH = 3;
  const MAX_CONCURRENT_SUBAGENTS = 8;
  sink.db.exec(`
    CREATE TABLE IF NOT EXISTS daemon_peer_sessions (
      session_id TEXT PRIMARY KEY,
      marked_at INTEGER NOT NULL
    );
  `);
  const peerExposedSessions = new Set<string>(
    sink.db.query<{ session_id: string }, []>('SELECT session_id FROM daemon_peer_sessions').all().map((r) => r.session_id),
  );
  const markPeerExposed = (sessionId: string): void => {
    if (peerExposedSessions.has(sessionId)) return;
    peerExposedSessions.add(sessionId);
    if (!daemonStopped && !sink.isClosed()) {
      try {
        sink.db.query('INSERT OR IGNORE INTO daemon_peer_sessions (session_id, marked_at) VALUES (?, ?)').run(sessionId, Date.now());
      } catch { /* ignore if sink closed */ }
    }
  };
  const clearPeerExposed = (sessionId: string): void => {
    peerExposedSessions.delete(sessionId);
    if (!daemonStopped && !sink.isClosed()) {
      try {
        sink.db.query('DELETE FROM daemon_peer_sessions WHERE session_id = ?').run(sessionId);
      } catch { /* ignore if sink closed */ }
    }
  };
  const isPeerExposed = (sid: string): boolean =>
    peerExposedSessions.has(sid)
    || exposure.get(sid).some((e) => e.surface === 'peer')
    || exposure.isIncomplete(sid);

  const narrowSessionCeiling = (
    sessionId: string,
    sourceSessionId?: string,
    extraOverrides?: {
      readonly permissionMode?: PermissionMode | undefined;
      readonly autonomyLevel?: AutonomyLevel | undefined;
      readonly turnInputParty?: { readonly party: 'owner' | 'other'; readonly who?: string | undefined } | undefined;
      readonly reasoningEffort?: ReasoningEffort | undefined;
      readonly systemPrompt?: string | undefined;
    },
  ): void => {
    if (!sink.getSession(sessionId)) return;
    const caller = requestPrincipalStorage.getStore();
    const peerCeiling = caller?.kind === 'device' ? caller.peerCeiling : undefined;
    if (caller?.kind === 'device' && caller.peerCeiling !== undefined) {
      markPeerExposed(sessionId);
      exposure.record(sessionId, 'peer', caller.deviceId);
    }
    if (sourceSessionId && isPeerExposed(sourceSessionId)) {
      markPeerExposed(sessionId);
    }
    const existing = engine.getSessionOverrides(sessionId);
    const sourceOverride = sourceSessionId ? engine.getSessionOverrides(sourceSessionId) : undefined;
    const hostMode = sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides');
    const hasCeiling = Boolean(
      peerCeiling || existing?.permissionMode || sourceOverride?.permissionMode || extraOverrides?.permissionMode,
    );
    let narrowedPermission: PermissionMode | undefined;
    if (hasCeiling) {
      narrowedPermission = hostMode;
      if (existing?.permissionMode) narrowedPermission = intersectModeCeiling(narrowedPermission, existing.permissionMode);
      if (sourceOverride?.permissionMode) narrowedPermission = intersectModeCeiling(narrowedPermission, sourceOverride.permissionMode);
      if (peerCeiling) narrowedPermission = intersectModeCeiling(narrowedPermission, peerCeiling);
      if (extraOverrides?.permissionMode) narrowedPermission = intersectModeCeiling(narrowedPermission, extraOverrides.permissionMode);
    }
    const autonomyCandidates = [
      existing?.autonomyLevel,
      sourceOverride?.autonomyLevel,
      extraOverrides?.autonomyLevel,
    ].filter((lvl): lvl is AutonomyLevel => lvl !== undefined);
    if (hasCeiling || autonomyCandidates.length > 0) {
      autonomyCandidates.push(sink.getAutonomyLevel());
    }
    if (peerCeiling) {
      autonomyCandidates.push(permissionModeToAutonomyLevel(peerCeiling));
    }
    let narrowedAutonomy: AutonomyLevel | undefined;
    if (autonomyCandidates.length > 0) {
      narrowedAutonomy = autonomyCandidates.reduce((tightest, cur) =>
        getAutonomyLevelSpec(cur).index < getAutonomyLevelSpec(tightest).index ? cur : tightest,
      );
      if (
        narrowedPermission !== undefined
        && autonomyLevelToPermissionMode(narrowedAutonomy) !== narrowedPermission
      ) {
        const modeAutonomy = permissionModeToAutonomyLevel(narrowedPermission);
        if (getAutonomyLevelSpec(modeAutonomy).index < getAutonomyLevelSpec(narrowedAutonomy).index) {
          narrowedAutonomy = modeAutonomy;
        }
      }
    }
    const mergedParty =
      existing?.turnInputParty?.party === 'other'
        ? existing.turnInputParty
        : sourceOverride?.turnInputParty?.party === 'other'
          ? sourceOverride.turnInputParty
          : extraOverrides?.turnInputParty ?? existing?.turnInputParty ?? sourceOverride?.turnInputParty;
    const mergedReasoning = extraOverrides?.reasoningEffort ?? existing?.reasoningEffort ?? sourceOverride?.reasoningEffort;
    const mergedPrompt = extraOverrides?.systemPrompt ?? existing?.systemPrompt ?? sourceOverride?.systemPrompt;
    if (
      narrowedPermission !== undefined
      || narrowedAutonomy !== undefined
      || mergedParty !== undefined
      || mergedReasoning !== undefined
      || mergedPrompt !== undefined
    ) {
      engine.setSessionOverrides(sessionId, {
        ...(narrowedPermission !== undefined ? { permissionMode: narrowedPermission } : {}),
        ...(narrowedAutonomy !== undefined ? { autonomyLevel: narrowedAutonomy } : {}),
        ...(mergedParty !== undefined ? { turnInputParty: mergedParty } : {}),
        ...(mergedReasoning !== undefined ? { reasoningEffort: mergedReasoning } : {}),
        ...(mergedPrompt !== undefined ? { systemPrompt: mergedPrompt } : {}),
      });
    }
  };

  // Unified subagent delegation helper shared by the `delegate` tool and `delegate.spawn` RPC
  const spawnDelegatedSession = (req: {
    readonly projectId?: string | undefined;
    readonly parentSessionId?: string | undefined;
    readonly title: string;
    readonly prompt: string;
    readonly driverId?: string | undefined;
    readonly model?: string | undefined;
  }): { readonly sessionId: string; readonly turnId?: string | undefined; readonly status: string; readonly summary: string } => {
    const parentDepth = req.parentSessionId ? (delegationDepth.get(req.parentSessionId) ?? 0) : 0;
    if (parentDepth >= MAX_DELEGATE_DEPTH) {
      throw new Error(`Delegation depth limit (${MAX_DELEGATE_DEPTH}) reached; cannot spawn nested subagent`);
    }
    if (delegatedChildSessions.size >= MAX_CONCURRENT_SUBAGENTS) {
      throw new Error(`Maximum concurrent subagents (${MAX_CONCURRENT_SUBAGENTS}) reached; wait for an active subagent to finish`);
    }
    const parent = req.parentSessionId ? sink.getSession(req.parentSessionId) : undefined;
    const projectId = req.projectId ?? parent?.projectId ?? sink.listProjects()[0]?.id;
    if (!projectId) throw new Error('No project available for subagent delegation');
    const project = sink.listProjects().find((pr) => pr.id === projectId);
    if (!project) {
      throw new Error(`Project not found: ${projectId}`);
    }
    const parsedDriver = req.driverId ? DriverIdSchema.safeParse(req.driverId) : undefined;
    if (parsedDriver && !parsedDriver.success) {
      throw new Error(`Invalid driverId for delegate: "${req.driverId}"`);
    }
    if (parsedDriver?.data === 'antigravity') {
      throw new Error('Antigravity driver is paused for live execution pending ToS/AUP clarification');
    }
    const child = engine.createSession({
      projectId,
      ...(req.parentSessionId ? { parentSessionId: req.parentSessionId } : {}),
      title: req.title,
      ...(parsedDriver?.data ? { driverId: parsedDriver.data } : {}),
      ...(req.model ? { model: req.model } : {}),
    });
    if (req.parentSessionId) {
      exposure.inherit(req.parentSessionId, child.id);
      policy.taintLedger.inherit(req.parentSessionId, child.id);
      if (isPeerExposed(req.parentSessionId)) {
        markPeerExposed(child.id);
      }
      if (triggerOriginSessions.has(req.parentSessionId)) {
        triggerOriginSessions.add(child.id);
      }
    }
    narrowSessionCeiling(child.id, req.parentSessionId);
    delegatedChildSessions.add(child.id);
    delegationDepth.set(child.id, parentDepth + 1);
    fleet.upsertNode({
      id: `sub_${child.id}`,
      ...(req.parentSessionId ? { parentId: `session:${req.parentSessionId}` } : {}),
      sessionId: child.id,
      kind: 'subagent',
      driverId: child.driverId,
      label: req.title,
      status: 'running',
      isBackgroundService: false,
    });
    const sent = engine.sendMessage(child.id, req.prompt, { explicitOwnerTurn: false });
    return { sessionId: child.id, turnId: sent.turnId, status: 'running', summary: req.title };
  };

  // Register built-in core tools with live secretResolver + bounded `delegate` & `delegate_wait` subagent tools
  tools.registerAll(createBuiltinCoreTools({
    secretResolver: (k) => secrets.resolveRef(k),
    onDelegate: async (req) => spawnDelegatedSession(req),
    onDelegateWait: async (req) => {
      if (daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
        return { sessionId: req.childSessionId, status: 'cancelled', content: '' };
      }
      const child = sink.getSession(req.childSessionId);
      if (!child) throw new Error(`Unknown child session: ${req.childSessionId}`);
      // Security invariant: only allow waiting on sessions descended from the calling parent session
      let isDescendant = false;
      let cursor: typeof child | undefined = child;
      for (let depth = 0; depth < 16 && cursor?.parentSessionId; depth += 1) {
        if (cursor.parentSessionId === req.parentSessionId) {
          isDescendant = true;
          break;
        }
        cursor = sink.getSession(cursor.parentSessionId);
      }
      if (!isDescendant) {
        throw new Error(`Session "${req.childSessionId}" is not a delegated child of "${req.parentSessionId}"`);
      }
      const capDelegateOutput = (raw: string): string => {
        if (raw.length <= 32 * 1024) return raw;
        const head = raw.slice(0, 18 * 1024);
        const tail = raw.slice(raw.length - 12 * 1024);
        return `${head}\n\n... [${raw.length - 30 * 1024} chars omitted] ...\n\n${tail}`;
      };
      const readLastAssistant = (): { readonly content: string; readonly status: 'completed' | 'failed' | 'cancelled' } => {
        if (daemonStopped || sink.isClosed()) {
          return { content: '', status: 'cancelled' };
        }
        try {
          exposure.inherit(child.id, req.parentSessionId);
          policy.taintLedger.inherit(child.id, req.parentSessionId);
          if (isPeerExposed(child.id)) {
            markPeerExposed(req.parentSessionId);
          }
          const msgs = sink.listMessages(req.childSessionId);
          const last = msgs.findLast((m) => m.role === 'assistant');
          const status: 'completed' | 'failed' | 'cancelled' =
            last?.deliveryState === 'failed'
              ? 'failed'
              : last?.deliveryState === 'cancelled'
                ? 'cancelled'
                : 'completed';
          return { content: capDelegateOutput(last?.content ?? ''), status };
        } catch {
          return { content: '', status: 'cancelled' };
        }
      };
      if (child.status === 'idle' && !child.activeTurnId) {
        const last = readLastAssistant();
        return { sessionId: child.id, status: last.status, content: last.content };
      }
      if (req.signal?.aborted || daemonShutdownAbort.signal.aborted || daemonStopped) {
        return { sessionId: child.id, status: 'cancelled', content: readLastAssistant().content };
      }
      const timeoutMs = Math.max(1_000, Math.min(600_000, req.timeoutMs ?? 120_000));
      return new Promise((resolveWait) => {
        let settled = false;
        const finish = (res: { sessionId: string; status: string; content: string }): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          unsub();
          req.signal?.removeEventListener('abort', onAbort);
          daemonShutdownAbort.signal.removeEventListener('abort', onAbort);
          if (!daemonStopped && !sink.isClosed()) {
            try {
              exposure.inherit(child.id, req.parentSessionId);
              policy.taintLedger.inherit(child.id, req.parentSessionId);
              if (isPeerExposed(child.id)) {
                markPeerExposed(req.parentSessionId);
              }
            } catch { /* ignore if sink closed during shutdown */ }
          }
          resolveWait({ ...res, content: capDelegateOutput(res.content) });
        };
        const onAbort = (): void => {
          finish({ sessionId: child.id, status: 'cancelled', content: readLastAssistant().content });
        };
        const timer = setTimeout(() => {
          finish({ sessionId: child.id, status: 'timeout', content: readLastAssistant().content });
        }, timeoutMs);
        (timer as unknown as { unref?: () => void }).unref?.();
        const unsub = sink.subscribe((env) => {
          if (env.sessionId !== child.id && !(env.event.type === 'session.deleted' && env.event.sessionId === child.id)) return;
          if (env.event.type === 'turn.completed') {
            finish({ sessionId: child.id, status: 'completed', content: env.event.content });
          } else if (env.event.type === 'turn.failed') {
            finish({ sessionId: child.id, status: 'failed', content: env.event.error });
          } else if (env.event.type === 'turn.cancelled') {
            finish({ sessionId: child.id, status: 'cancelled', content: env.event.partialContent });
          } else if (env.event.type === 'session.deleted') {
            finish({ sessionId: child.id, status: 'cancelled', content: 'Delegated session deleted' });
          }
        });
        req.signal?.addEventListener('abort', onAbort, { once: true });
        daemonShutdownAbort.signal.addEventListener('abort', onAbort, { once: true });
        if (req.signal?.aborted || daemonShutdownAbort.signal.aborted || daemonStopped) {
          onAbort();
        }
      });
    },
  }));

  // Workspace-isolated lazy semantic code index stores + debounced incremental reindex schedulers
  const codeIndexStores = new Map<string, CodeIndexStore>();
  const codeIndexSchedulers = new Map<string, CodeIndexReindexScheduler>();
  const getCodeIndexForWorkspace = (workspaceRoot: string): CodeIndexStore => {
    const key = resolve(workspaceRoot);
    let store = codeIndexStores.get(key);
    if (!store) {
      const slug = createHash('sha256').update(key).digest('hex').slice(0, 16);
      const indexDbPath = dbPath === ':memory:' ? ':memory:' : join(dataDir, 'code-indexes', `${slug}.sqlite`);
      store = new CodeIndexStore({ workspaceRoot: key, dbPath: indexDbPath });
      codeIndexStores.set(key, store);
      codeIndexSchedulers.set(key, new CodeIndexReindexScheduler(store));
    }
    return store;
  };
  tools.registerAll(createCodebaseTools(getCodeIndexForWorkspace));

  // QuickJS-WASM codemode tools routed through full `engine.gateToolAction` (hooks, turnInputParty, goodvibesHomes, PolicyGate)
  // with local secret redaction BEFORE sub-tool outputs enter the QuickJS guest VM.
  tools.registerAll(
    createCodemodeTools({
      registry: tools,
      invokeTool: async (toolName, args, ctx) => {
        const tool = tools.get(toolName);
        if (!tool) throw new Error(`Unknown tool "${toolName}"`);
        const repaired = await tools.prepareArguments(toolName, args, { judgmentPort: ctx.judgmentPort });
        const parsed = tool.inputSchema.parse(repaired.args);
        const desc = tool.describeActivity(parsed);
        const sess = sink.getSession(ctx.sessionId);
        const gate = await engine.gateToolAction({
          sessionId: ctx.sessionId,
          turnId: sess?.activeTurnId ?? 'codemode',
          callId: `cm_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`,
          workspaceRoot: ctx.workspaceRoot,
          toolName: tool.name,
          riskClass: tool.riskClass,
          summary: desc.label,
          ...(desc.command !== undefined ? { command: desc.command } : {}),
          ...(desc.targetPaths !== undefined ? { targetPaths: desc.targetPaths } : {}),
          rawInput: parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : undefined,
          goodvibesHomes: [dataDir],
          autonomous: triggerOriginSessions.has(ctx.sessionId) || delegatedChildSessions.has(ctx.sessionId),
          signal: ctx.signal,
        });
        if (!gate.allowed) {
          throw new Error(`Codemode sub-tool "${tool.name}" blocked by policy: ${gate.reason}`);
        }
        const effectiveArgs = gate.updatedInput
          ? tool.inputSchema.parse(gate.updatedInput)
          : parsed;
        const subToolStartedAt = Date.now();
        const out = await tool.execute(effectiveArgs, ctx);
        const toolEndMs = Date.now();
        if (out.ok && (tool.name === 'write' || tool.name === 'edit' || tool.name === 'multi_edit' || tool.name === 'undo_edit')) {
          const reindexInput = tool.name === 'undo_edit' && out.summary ? { path: out.summary } : effectiveArgs;
          codeIndexSchedulers.get(resolve(ctx.workspaceRoot))?.notifyToolWrite(reindexInput);
          const argPath = effectiveArgs && typeof effectiveArgs === 'object' && !Array.isArray(effectiveArgs)
            && typeof (effectiveArgs as Record<string, unknown>)['path'] === 'string'
            ? (effectiveArgs as Record<string, unknown>)['path'] as string
            : undefined;
          const writtenRel = tool.name === 'undo_edit' ? (out.summary ?? argPath) : (argPath ?? out.summary);
          if (writtenRel) watchersRegistry?.noteOwnWrite(resolve(ctx.workspaceRoot, writtenRel));
        }
        const extraSecrets = ctx.secretValuesProvider?.();
        const postRes = await hooksEngine?.dispatchAsync('post-tool', tool.name, {
          cwd: ctx.workspaceRoot,
          sessionId: ctx.sessionId,
          summary: out.summary ?? desc.detail ?? desc.label,
          effectClass: tool.riskClass,
          eventPath: `post:tool:${tool.name}`,
        }).catch(() => undefined);
        if (observeService) {
          observeService.recordSpan({
            name: `tool.${tool.name}`,
            kind: 'tool',
            startTimeMs: subToolStartedAt,
            endTimeMs: toolEndMs,
            status: out.ok ? 'ok' : 'error',
            attributes: {
              'session.id': ctx.sessionId,
              'tool.name': tool.name,
              'duration.ms': Math.max(0, toolEndMs - subToolStartedAt),
            },
          });
        }
        if (!out.ok) {
          throw new Error(redactLocalText(out.error || out.output || `Tool "${tool.name}" failed`, extraSecrets));
        }
        if (tool.name === 'exec' && ciWatchService) {
          const effObj = effectiveArgs && typeof effectiveArgs === 'object' && !Array.isArray(effectiveArgs)
            ? (effectiveArgs as Record<string, unknown>)
            : undefined;
          const rawCmd = typeof effObj?.['command'] === 'string' ? effObj['command'] : desc.command;
          const rawCwd = typeof effObj?.['cwd'] === 'string' && effObj['cwd'].trim() ? effObj['cwd'].trim() : undefined;
          if (rawCmd) {
            void ciWatchService.autoMintFromCommand(rawCmd, rawCwd ? resolve(ctx.workspaceRoot, rawCwd) : ctx.workspaceRoot).catch(() => {});
          }
        }
        const safeOut = redactLocalText(out.output, extraSecrets);
        const contextParts: string[] = [];
        if (gate.additionalContext) contextParts.push(redactLocalText(gate.additionalContext, extraSecrets));
        if (postRes?.additionalContext && postRes.additionalContext.length > 0) {
          contextParts.push(redactLocalText(postRes.additionalContext.join('\n'), extraSecrets));
        }
        return contextParts.length > 0
          ? `${safeOut}\n\n[Hook context]\n${contextParts.join('\n')}`
          : safeOut;
      },
    }),
  );

  // Register always-on daemon heartbeat as a background service (hidden in Fleet by default!)
  fleet.upsertNode({
    id: 'svc_daemon_heartbeat',
    label: 'Daemon heartbeat',
    kind: 'background-service',
    driverId: 'native',
    status: 'idle',
    isBackgroundService: true,
  });

  const buildSystemPromptForSession = (cwd: string, sessionId?: string): string => {
    const parts: string[] = [
      [
        `You are GoodVibes, an autonomous coding and operations assistant running on ${process.platform}/${process.arch}.`,
        `Workspace root: ${cwd}`,
        'Tool guidance: inspect files with `read` (use startLine/endLine for large files) or `grep`/`glob` before editing; prefer targeted `edit`/`multi_edit` over full rewrites; verify changes with `exec` tests/builds; use `delegate` + `delegate_wait` for parallel sub-tasks.',
      ].join('\n'),
    ];
    const isNonOwner = Boolean(
      sessionId && (engine.getSessionOverrides(sessionId)?.turnInputParty?.party === 'other' || isPeerExposed(sessionId)),
    );
    const isExposed = Boolean(sessionId && (exposure.isExposed(sessionId) || isNonOwner));
    if (ownerProfileStore && !isNonOwner) {
      const disclosure = isExposed ? 'closed' : 'open';
      // Never bulk-inject closed-tier identity/contact PII (displayName, email, phone) into turn system prompts.
      const ownerBlock = ownerProfileStore.buildOwnerContextBlock({
        disclosure,
        includeIdentity: false,
        includeClosedNotes: false,
      });
      if (ownerBlock.trim()) {
        parts.push(ownerBlock.trim());
      }
    }
    if (!isExposed) {
      const profileMd = sink.getSetting<string | null>('owner.profileMarkdown', null);
      if (profileMd && profileMd.trim()) {
        parts.push(profileMd.trim().slice(0, 2000));
      }
    }
    return parts.join('\n\n');
  };

  /**
   * Run provenance-tagged, token-budgeted recall on EVERY turn (1..N) so follow-up turns
   * receive fresh query-relevant memories/knowledge, track usage per session, and record taint.
   */
  const buildTurnRecallBlock = async (turnCtx: {
    readonly sessionId: string;
    readonly turnId: string;
    readonly projectId?: string | undefined;
    readonly queryHint: string;
  }): Promise<string> => {
    if (turnCtx.queryHint.trim().length < 3 || (!memoryHandle && !knowledgeStore)) return '';
    try {
      const isNonOwner = engine.getSessionOverrides(turnCtx.sessionId)?.turnInputParty?.party === 'other';
      const injected = await buildTurnKnowledgeInjection({
        sessionId: turnCtx.sessionId,
        turnId: turnCtx.turnId,
        query: turnCtx.queryHint,
        projectId: turnCtx.projectId,
        ownerPrivateAllowed: !isNonOwner && !isPeerExposed(turnCtx.sessionId),
        searchMemories: memoryHandle
          ? async (q, opts) => {
              const hits = await memoryHandle!.store.hybridSearch(q, {
                scope: opts.scope,
                scopeId: opts.scopeId,
                limit: opts.limit,
              });
              return hits.map((h) => ({ record: h.record, score: h.score }));
            }
          : undefined,
        knowledgeStore,
        judgmentPort: currentJudgmentPort,
        history: turnInjectionHistory,
      });
      if (memoryHandle && injected.record.memoryIds.length > 0) {
        memoryHandle.usageTracker.onComposed(turnCtx.turnId, injected.record.memoryIds, Date.now(), turnCtx.sessionId);
      }
      for (const origin of injected.record.untrustedOrigins) {
        exposure.record(turnCtx.sessionId, 'mcp', origin);
        // Pass full recalled text so UntrustedContentLedger tracks 40KB truncation & `incomplete` accurately
        policy.taintLedger.recordRead(turnCtx.sessionId, 'mcp', origin, injected.promptBlock);
      }
      return injected.promptBlock;
    } catch {
      return '';
    }
  };

  const collectDriverMcpSpecs = (): DriverMcpServerSpec[] => {
    const out: DriverMcpServerSpec[] = [];
    for (const [id, entry] of mcpClients.entries()) {
      const c = entry.client.config;
      const cleanEnv: Record<string, string> = {};
      for (const [k, v] of Object.entries(c.env ?? {})) {
        if (typeof v === 'string') cleanEnv[k] = v;
      }
      const cleanHeaders: Record<string, string> = {};
      for (const [k, v] of Object.entries(c.headers ?? {})) {
        if (typeof v === 'string') cleanHeaders[k] = v;
      }
      out.push({
        id,
        ...(c.command ? { command: c.command } : {}),
        ...(c.url ? { url: c.url } : {}),
        ...(Object.keys(cleanHeaders).length > 0 ? { headers: cleanHeaders } : {}),
        ...(Object.keys(cleanEnv).length > 0 ? { env: cleanEnv } : {}),
      });
    }
    return out;
  };

  // Wire SessionEngine's TurnExecutor to the unified AgentDriver pipeline
  engine.setTurnExecutor(async (ctx) => {
    activeTurnCount += 1;
    const turnPowerReason = `Active turn: ${ctx.session.title}`;
    activeTurnPowerReasons.set(ctx.turnId, turnPowerReason);
    if (powerManager) {
      void powerManager.setWorkSignal({
        signal: 'activeTurns',
        action: 'increment',
        id: ctx.turnId,
        reason: turnPowerReason,
      }).catch(() => {});
    }
    let resolvedDriverId: DriverId = ctx.session.driverId;
    let latestUsage: DriverTurnUsage | undefined;
    const turnStartedAt = Date.now();
    let turnSpanStatus: 'ok' | 'error' = 'error';
    try {
      if (daemonStopped || sink.isClosed() || ctx.signal.aborted) {
        throw new Error(`Daemon stopped or turn aborted before start: ${ctx.session.id}`);
      }
      const project = sink.listProjects().find((p) => p.id === ctx.session.projectId);
      const cwd = ctx.session.worktreePath ?? project?.path;
      if (!cwd) {
        throw new Error(`Cannot execute turn: session "${ctx.session.id}" references unregistered project "${ctx.session.projectId}"`);
      }
      const providerDrivers = sink.getSetting<Record<string, DriverId>>('drivers.providers', {});
      const defaultDriver = sink.getSetting<DriverId>('drivers.default', 'native');
      const rawDefaultModel = sink.getSetting<unknown>('model.default', null);
      const fallbackDefaultModel = typeof rawDefaultModel === 'string' && rawDefaultModel.trim().length > 0 && rawDefaultModel.trim().toLowerCase() !== 'auto'
        ? rawDefaultModel.trim()
        : undefined;
      const effectiveModel = ctx.session.model ?? fallbackDefaultModel;
      const driver = drivers.resolveForTurn({
        sessionDriverId: ctx.session.driverId,
        model: effectiveModel,
        defaultDriver,
        providerDrivers,
      });
      resolvedDriverId = driver.id;
      if (driver.id === 'antigravity' && !(options.customDrivers && options.customDrivers.some((d) => d.id === 'antigravity'))) {
        throw new Error(ANTIGRAVITY_TESTING_NOTE);
      }

      // Conversation-level untrusted exposure stays sticky while untrusted content remains
      // in transcript (persisted across daemon restarts); owners explicitly clear via `exposure.clear`.

      // Automatic hidden-ref git checkpoint anchored to this turn (best-effort when cwd is a git repo)
      if (existsSync(join(cwd, '.git'))) {
        try {
          const turnNum = sink.listCheckpoints(ctx.session.id).length + 1;
          const cp = await createHiddenCheckpoint({
            cwd,
            sessionId: ctx.session.id,
            turnNumber: turnNum,
            turnId: ctx.turnId,
          });
          sink.commit([{ event: { type: 'checkpoint.created', checkpoint: cp }, sessionId: ctx.session.id }]);
        } catch {
          // Non-fatal if git repo is empty or unavailable
        }
      }

      // Run turn recall BEFORE evaluating overrides/exposure or starting the driver session so
      // untrusted recalled items record taint & concurrent override narrowing is observed cleanly.
      const turnRecallBlock = await buildTurnRecallBlock({
        sessionId: ctx.session.id,
        turnId: ctx.turnId,
        projectId: ctx.session.projectId,
        queryHint: ctx.prompt,
      });
      if (daemonStopped || sink.isClosed() || ctx.signal.aborted) {
        throw new Error(`Daemon stopped or turn aborted before driver start: ${ctx.session.id}`);
      }
      const readLiveSessionSecurity = () => {
        const ov = engine.getSessionOverrides(ctx.session.id);
        const effPermMode = ov?.permissionMode ?? sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides');
        const nonOwner = ov?.turnInputParty?.party === 'other' || isPeerExposed(ctx.session.id);
        const exposed = exposure.isExposed(ctx.session.id) || nonOwner;
        const reasoning = (ov?.reasoningEffort as ReasoningEffort | undefined)
          ?? sink.getSetting<ReasoningEffort | undefined>('model.reasoningEffort', undefined);
        const baseSystemPrompt = buildSystemPromptForSession(cwd, ctx.session.id);
        const systemPrompt = [baseSystemPrompt, ov?.systemPrompt]
          .filter((s): s is string => Boolean(s && s.trim()))
          .join('\n\n') || undefined;
        return { ov, effPermMode, nonOwner, exposed, reasoning, systemPrompt };
      };
      let liveSec = readLiveSessionSecurity();
      let cached = activeDriverSessions.get(ctx.session.id);
      const canReuseCached = (
        entry: typeof cached,
        sec: ReturnType<typeof readLiveSessionSecurity>,
      ): boolean => {
        if (!entry) return false;
        const needsReasoningRecreate = entry.reasoningEffort !== sec.reasoning && !entry.session.setReasoningEffort;
        const needsModelRecreate = entry.model !== effectiveModel && (!effectiveModel || !entry.session.setModel);
        return (
          entry.session.driverId === driver.id
          && (driver.id === 'native' || entry.mcpGeneration === mcpConfigGeneration)
          && entry.cwd === cwd
          && !(!entry.exposed && sec.exposed)
          && entry.permissionMode === sec.effPermMode
          && !(!entry.isNonOwner && sec.nonOwner)
          && entry.systemPrompt === sec.systemPrompt
          && !needsReasoningRecreate
          && !needsModelRecreate
        );
      };
      let reusedCached = false;
      if (cached && canReuseCached(cached, liveSec)) {
        const candidate = cached;
        let awaitedUpdate = false;
        let updateFailedWhileEvicted = false;
        if (effectiveModel && effectiveModel !== candidate.model) {
          awaitedUpdate = true;
          try {
            await candidate.session.setModel?.(effectiveModel);
            candidate.model = effectiveModel;
          } catch (err) {
            if (activeDriverSessions.get(ctx.session.id) === candidate) {
              throw err;
            }
            updateFailedWhileEvicted = true;
          }
        }
        if (awaitedUpdate) {
          if (daemonStopped || sink.isClosed() || ctx.signal.aborted) {
            throw new Error(`Daemon stopped or turn aborted during driver update: ${ctx.session.id}`);
          }
          if (!sink.getSession(ctx.session.id)) {
            throw new Error(`Session deleted during driver update: ${ctx.session.id}`);
          }
          liveSec = readLiveSessionSecurity();
        }
        const stillValidAfterModel =
          !updateFailedWhileEvicted
          && activeDriverSessions.get(ctx.session.id) === candidate
          && canReuseCached(candidate, liveSec);
        if (stillValidAfterModel) {
          let awaitedReasoning = false;
          if (candidate.reasoningEffort !== liveSec.reasoning && candidate.session.setReasoningEffort) {
            awaitedReasoning = true;
            try {
              await candidate.session.setReasoningEffort(liveSec.reasoning);
              candidate.reasoningEffort = liveSec.reasoning;
            } catch (err) {
              if (activeDriverSessions.get(ctx.session.id) === candidate) {
                throw err;
              }
              updateFailedWhileEvicted = true;
            }
          }
          if (awaitedReasoning) {
            if (daemonStopped || sink.isClosed() || ctx.signal.aborted) {
              throw new Error(`Daemon stopped or turn aborted during driver update: ${ctx.session.id}`);
            }
            if (!sink.getSession(ctx.session.id)) {
              throw new Error(`Session deleted during driver update: ${ctx.session.id}`);
            }
            liveSec = readLiveSessionSecurity();
          }
          if (
            !updateFailedWhileEvicted
            && activeDriverSessions.get(ctx.session.id) === candidate
            && canReuseCached(candidate, liveSec)
            && candidate.reasoningEffort === liveSec.reasoning
            && (!effectiveModel || candidate.model === effectiveModel)
          ) {
            reusedCached = true;
          }
        }
        if (!reusedCached) {
          if (activeDriverSessions.get(ctx.session.id) === candidate) {
            activeDriverSessions.delete(ctx.session.id);
            await candidate.session.stop().catch(() => {});
          }
          cached = activeDriverSessions.get(ctx.session.id);
        }
      }
      if (!reusedCached) {
        if (cached) {
          activeDriverSessions.delete(ctx.session.id);
          await cached.session.stop().catch(() => {});
        }
        // Carry prior conversation history on driver switch, cwd/worktree switch, permission/party narrowing, model/reasoning recreate, exposure downgrade, or daemon restart
        const priorMessages = sink
          .listMessages(ctx.session.id)
          .filter((m) => m.id !== ctx.assistantMessageId && m.id !== ctx.userMessageId && m.content.trim().length > 0)
          .slice(-40)
          .map((m) => ({ role: m.role, content: m.content }));
        const MAX_STARTUP_SECURITY_RETRIES = 2;
        let startedSession: DriverSession | undefined;
        let startedMcpGeneration = mcpConfigGeneration;
        for (let attempt = 0; attempt <= MAX_STARTUP_SECURITY_RETRIES; attempt += 1) {
          if (daemonStopped || sink.isClosed() || ctx.signal.aborted) {
            throw new Error(`Daemon stopped or turn aborted before driver start: ${ctx.session.id}`);
          }
          const attemptMcpGen = mcpConfigGeneration;
          const mcpServers = collectDriverMcpSpecs();
          liveSec = readLiveSessionSecurity();
          const {
            ov: attemptOv,
            effPermMode: attemptPermMode,
            nonOwner: attemptNonOwner,
            exposed: attemptExposed,
            reasoning: attemptReasoning,
            systemPrompt: attemptSystemPrompt,
          } = liveSec;
          const started = await driver.startSession({
            sessionId: ctx.session.id,
            cwd,
            model: effectiveModel,
            permissionMode: attemptPermMode,
            ...(attemptOv?.turnInputParty ? { turnInputParty: attemptOv.turnInputParty } : {}),
            ...(attemptReasoning ? { reasoningEffort: attemptReasoning } : {}),
            ...(attemptSystemPrompt ? { systemPrompt: attemptSystemPrompt } : {}),
            ...(mcpServers.length > 0 ? { mcpServers } : {}),
            ...(priorMessages.length > 0 ? { history: priorMessages } : {}),
          });
          let keepStarted = false;
          try {
            if (daemonStopped || sink.isClosed() || ctx.signal.aborted) {
              throw new Error(`Daemon stopped or turn aborted during driver startup: ${ctx.session.id}`);
            }
            if (!sink.getSession(ctx.session.id)) {
              throw new Error(`Session deleted during driver startup: ${ctx.session.id}`);
            }
            const latest = readLiveSessionSecurity();
            const boundaryChanged =
              latest.effPermMode !== attemptPermMode
              || (!attemptNonOwner && latest.nonOwner)
              || (!attemptExposed && latest.exposed)
              || latest.systemPrompt !== attemptSystemPrompt
              || latest.reasoning !== attemptReasoning
              || (driver.id !== 'native' && mcpConfigGeneration !== attemptMcpGen);
            if (boundaryChanged) {
              if (attempt >= MAX_STARTUP_SECURITY_RETRIES) {
                throw new Error(`Session security boundary changed repeatedly during driver startup: ${ctx.session.id}`);
              }
              await started.stop().catch(() => {});
              continue;
            }
            keepStarted = true;
            startedSession = started;
            startedMcpGeneration = attemptMcpGen;
            liveSec = {
              ov: attemptOv,
              effPermMode: attemptPermMode,
              nonOwner: attemptNonOwner,
              exposed: attemptExposed,
              reasoning: attemptReasoning,
              systemPrompt: attemptSystemPrompt,
            };
          } catch (err) {
            if (!keepStarted) {
              await started.stop().catch(() => {});
            }
            throw err;
          }
          break;
        }
        if (!startedSession) {
          throw new Error(`Failed to start driver session for ${ctx.session.id}`);
        }
        cached = {
          session: startedSession,
          model: effectiveModel,
          cwd,
          reasoningEffort: liveSec.reasoning,
          systemPrompt: liveSec.systemPrompt,
          exposed: liveSec.exposed,
          permissionMode: liveSec.effPermMode,
          isNonOwner: liveSec.nonOwner,
          mcpGeneration: startedMcpGeneration,
        };
        activeDriverSessions.set(ctx.session.id, cached);
      }
      if (daemonStopped || sink.isClosed() || ctx.signal.aborted) {
        throw new Error(`Daemon stopped or turn aborted before sendTurn: ${ctx.session.id}`);
      }
      const dSession = cached!.session;

      // Show external harness as active in Fleet while running (keyed per turn so next queued turn is never overwritten)
      const fleetNodeId = `turn_${ctx.turnId}`;
      if (driver.id !== 'native') {
        fleet.upsertNode({
          id: fleetNodeId,
          sessionId: ctx.session.id,
          label: `${driver.displayName}: ${ctx.session.title}`,
          kind: 'external-harness',
          driverId: driver.id,
          status: 'running',
          isBackgroundService: false,
        });
      }

      const emitUsageIfChanged = (u: DriverTurnUsage): void => {
        if (daemonStopped || sink.isClosed()) return;
        if (
          latestUsage
          && latestUsage.inputTokens === u.inputTokens
          && latestUsage.outputTokens === u.outputTokens
          && latestUsage.cacheReadTokens === u.cacheReadTokens
          && latestUsage.costUsd === u.costUsd
        ) {
          return;
        }
        latestUsage = u;
        engine.emitUsage(ctx.session.id, ctx.turnId, {
          inputTokens: u.inputTokens,
          outputTokens: u.outputTokens,
          ...(u.cacheReadTokens !== undefined ? { cacheReadTokens: u.cacheReadTokens } : {}),
          ...(u.costUsd !== undefined ? { costUsd: u.costUsd } : {}),
          model: ctx.session.model ?? driver.id,
        });
      };

      try {
        const isAutonomousSession = delegatedChildSessions.has(ctx.session.id) || triggerOriginSessions.has(ctx.session.id);
        const evaluateTurnApproval = async (
          req: Parameters<NonNullable<Parameters<DriverSession['sendTurn']>[1]['onApprovalDetailed']>>[0],
          reqSignal?: AbortSignal,
        ) => {
          const signals = [ctx.signal, req.signal, reqSignal].filter((s): s is AbortSignal => Boolean(s));
          const uniqueSignals = [...new Set(signals)];
          const effectiveSignal = uniqueSignals.length <= 1 ? uniqueSignals[0] : AbortSignal.any(uniqueSignals);
          if (daemonStopped || sink.isClosed() || effectiveSignal?.aborted) {
            return { approved: false, scope: 'once' as const };
          }
          const unverifiable = req.unverifiableReason ?? detectUnverifiableCommand(req);
          const decision = await engine.gateToolAction({
            sessionId: ctx.session.id,
            turnId: ctx.turnId,
            callId: req.callId,
            toolName: req.toolName,
            riskClass: req.riskClass,
            summary: req.summary,
            workspaceRoot: cwd,
            command: req.command,
            targetPaths: req.targetPaths,
            rawInput: req.rawInput,
            rawCommandUnverifiable: unverifiable,
            goodvibesHomes: [dataDir],
            autonomous: isAutonomousSession,
            signal: effectiveSignal,
          });
          if (daemonStopped || sink.isClosed() || effectiveSignal?.aborted) {
            return { approved: false, scope: 'once' as const };
          }
          return {
            approved: decision.allowed,
            scope: decision.scope,
            ...(decision.reason ? { reason: decision.reason } : {}),
            ...(decision.updatedInput ? { updatedInput: decision.updatedInput } : {}),
            ...(decision.additionalContext ? { additionalContext: decision.additionalContext } : {}),
          };
        };
        const turnPrompt = turnRecallBlock
          ? `[Turn Recall — Memory & Knowledge]\n${turnRecallBlock}\n\n[User Request]\n${ctx.prompt}`
          : ctx.prompt;
        const result = await dSession.sendTurn(
          turnPrompt,
          {
            ...(ctx.attachments && ctx.attachments.length > 0 ? { attachments: ctx.attachments } : {}),
            onDelta: (delta) => {
              if (daemonStopped || sink.isClosed()) return;
              engine.emitDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, delta);
            },
            onThinkingDelta: (delta) => {
              if (daemonStopped || sink.isClosed()) return;
              engine.emitThinkingDelta(ctx.session.id, ctx.turnId, ctx.assistantMessageId, delta);
            },
            onUsage: (u) => {
              emitUsageIfChanged(u);
            },
            onUsageLimitsUpdate: (limits) => {
              if (daemonStopped || sink.isClosed()) return;
              harnessProviderService.ingestLiveUsage(driver.id, limits);
            },
            onToolCall: (tool) => {
              if (daemonStopped || sink.isClosed()) return;
              engine.emitToolCall(ctx.session.id, ctx.turnId, tool);
            },
            onToolResult: (callId, status, detail, error) => {
              if (daemonStopped || sink.isClosed()) return;
              engine.emitToolResultWithHooks(ctx.session.id, ctx.turnId, callId, status, detail, error);
            },
            onApproval: async (req, sig) => (await evaluateTurnApproval(req, sig)).approved,
            onApprovalDetailed: evaluateTurnApproval,
          },
          ctx.signal,
        );
        if (!daemonStopped && !sink.isClosed()) {
          if (result.usage) {
            emitUsageIfChanged(result.usage);
          }
          if (driver.id !== 'native') fleet.finishNode(fleetNodeId);
          if (result.cancelled || ctx.signal.aborted) {
            engine.settleTurnCancelled(ctx.session.id, ctx.turnId, ctx.assistantMessageId, result.content);
          } else {
            engine.settleTurnCompleted(ctx.session.id, ctx.turnId, ctx.assistantMessageId, result.content);
          }
        }
        turnSpanStatus = 'ok';
      } catch (err) {
        turnSpanStatus = 'error';
        if (!daemonStopped && !sink.isClosed() && driver.id !== 'native') {
          try { fleet.finishNode(fleetNodeId); } catch { /* ignore */ }
        }
        throw err;
      }
    } finally {
      if (observeService && !daemonStopped && !sink.isClosed()) {
        try {
          const turnEndMs = Date.now();
          observeService.recordSpan({
            kind: 'turn',
            name: `turn:${resolvedDriverId}`,
            startTimeMs: turnStartedAt,
            endTimeMs: turnEndMs,
            status: turnSpanStatus,
            attributes: {
              'session.id': ctx.session.id,
              'turn.id': ctx.turnId,
              'driver.id': resolvedDriverId,
              model: ctx.session.model ?? resolvedDriverId,
              'duration.ms': Math.max(0, turnEndMs - turnStartedAt),
              ...(latestUsage ? {
                'input.tokens': latestUsage.inputTokens,
                'output.tokens': latestUsage.outputTokens,
                ...(latestUsage.costUsd !== undefined ? { 'cost.usd': latestUsage.costUsd } : {}),
              } : {}),
            },
          });
        } catch { /* ignore span write failure */ }
      }
      if (!daemonStopped && !sink.isClosed() && latestUsage && (latestUsage.inputTokens > 0 || latestUsage.outputTokens > 0)) {
        try {
          observeService?.recordUsage({
            sessionId: ctx.session.id,
            driverId: resolvedDriverId,
            model: ctx.session.model ?? resolvedDriverId,
            inputTokens: latestUsage.inputTokens,
            outputTokens: latestUsage.outputTokens,
            ...(latestUsage.cacheReadTokens !== undefined ? { cacheReadTokens: latestUsage.cacheReadTokens } : {}),
            ...(latestUsage.costUsd !== undefined ? { costUsd: latestUsage.costUsd } : {}),
          });
        } catch { /* ignore ledger write failure */ }
      }
      activeTurnCount = Math.max(0, activeTurnCount - 1);
      activeTurnPowerReasons.delete(ctx.turnId);
      if (powerManager) {
        void powerManager.setWorkSignal({
          signal: 'activeTurns',
          action: 'decrement',
          id: ctx.turnId,
        }).catch(() => {});
      }
      if (delegatedChildSessions.has(ctx.session.id)) {
        const liveSess = !daemonStopped && !sink.isClosed() ? sink.getSession(ctx.session.id) : undefined;
        if (daemonStopped || sink.isClosed() || !liveSess || liveSess.activeTurnId !== ctx.turnId) {
          if (!daemonStopped && !sink.isClosed()) {
            try { fleet.finishNode(`sub_${ctx.session.id}`); } catch { /* ignore */ }
          }
          delegatedChildSessions.delete(ctx.session.id);
        }
      }
    }
  });

  // Subscribe to EventSink for live `mod-triggers` evaluation, `mod-remote-access` push alerts, and session cleanup
  const unsubRuntimeEvents = sink.subscribe((env) => {
    const ev = env.event;
    if (ev.type === 'session.deleted') {
      if (hooksEngine) {
        void hooksEngine.dispatchAsync('post-session', 'session', {
          cwd: resolveSessionCwd(ev.sessionId),
          sessionId: ev.sessionId,
          summary: `Session ${ev.sessionId} deleted`,
          eventPath: 'post:session:delete',
        }).catch(() => {});
      }
      clearPeerExposed(ev.sessionId);
      triggerOriginSessions.delete(ev.sessionId);
      delegationDepth.delete(ev.sessionId);
      turnInjectionHistory.deleteSession(ev.sessionId);
      nativeDriver?.compactionSnapshots.deleteSession(ev.sessionId);
      activePaymentsHandle?.windows.cancelSessionWindows(ev.sessionId);
      activePaymentsHandle?.cardStore.clearSessionSecurityCodes(ev.sessionId);
      activePaymentsHandle?.redactor.disarmSession(ev.sessionId);
      sharedCardRedactor.disarmSession(ev.sessionId);
      activeBrowserHandle?.closePagesForSession(ev.sessionId);
      if (delegatedChildSessions.has(ev.sessionId)) {
        fleet.finishNode(`sub_${ev.sessionId}`);
        delegatedChildSessions.delete(ev.sessionId);
      }
      return;
    }
    if (
      (ev.type === 'turn.completed' || ev.type === 'turn.failed' || ev.type === 'turn.cancelled')
      && delegatedChildSessions.has(ev.sessionId)
    ) {
      fleet.finishNode(`sub_${ev.sessionId}`);
      delegatedChildSessions.delete(ev.sessionId);
    }
    if (remoteAccessService) {
      if (ev.type === 'approval.requested') {
        void remoteAccessService.dispatchPushToAll({
          title: `Approval needed: ${ev.approval.toolName}`,
          body: ev.approval.summary,
          data: {
            kind: 'approval',
            approvalId: ev.approval.id,
            sessionId: ev.approval.sessionId,
            toolName: ev.approval.toolName,
            riskClass: ev.approval.riskClass,
          },
        }).catch(() => {});
      } else if (ev.type === 'turn.completed') {
        void remoteAccessService.dispatchPushToAll({
          title: 'GoodVibes turn completed',
          body: ev.content.slice(0, 140) || 'Completed',
          data: {
            kind: 'completion',
            sessionId: ev.sessionId,
            turnId: ev.turnId,
          },
        }).catch(() => {});
      }
    }
    const isUntrustedTriggerSource = Boolean(
      env.sessionId
      && (
        triggerOriginSessions.has(env.sessionId)
        || engine.getSessionOverrides(env.sessionId)?.turnInputParty?.party === 'other'
        || isPeerExposed(env.sessionId)
        || exposure.isExposed(env.sessionId)
      ),
    );
    if (triggersEngine && env.sessionId && !isUntrustedTriggerSource) {
      if (ev.type === 'turn.completed' || ev.type === 'turn.failed' || ev.type === 'approval.requested' || ev.type === 'checkpoint.created') {
        const payloadText = JSON.stringify(ev);
        const project = sink.listProjects()[0];
        void triggersEngine.evaluateAndExecute(ev.type, payloadText).then((outcomes) => {
          if (daemonStopped || sink.isClosed() || !project || outcomes.length === 0) return;
          for (const outcome of outcomes) {
            if (outcome.rule.grantId) continue; // Already executed via pinned action grant
            const sess = engine.createSession({ projectId: project.id, title: `Trigger: ${outcome.rule.name}` });
            triggerOriginSessions.add(sess.id);
            engine.sendMessage(sess.id, outcome.rule.actionPrompt, { explicitOwnerTurn: false });
          }
        }).catch(() => {});
      }
    }
  });
  unsubRuntimeCleanupRef = unsubRuntimeEvents;

  // Real daemon session step runner for `mod-workflows`
  const runWorkflowStepInDaemon = async (
    step: { readonly id: string; readonly name: string; readonly prompt: string },
    priorOutputs: Readonly<Record<string, string>>,
    signal?: AbortSignal,
  ): Promise<string> => {
    if (signal?.aborted || daemonShutdownAbort.signal.aborted || daemonStopped || sink.isClosed()) {
      throw new Error(daemonShutdownAbort.signal.aborted || daemonStopped ? 'Daemon shutting down' : 'Workflow step cancelled');
    }
    const project = sink.listProjects()[0];
    if (!project) {
      throw new Error(`Cannot run workflow step "${step.name}": no project workspace is registered`);
    }
    const priorSummary = Object.entries(priorOutputs)
      .map(([k, v]) => `[${k}]: ${v.slice(0, 800)}`)
      .join('\n');
    const fullPrompt = priorSummary ? `Previous step outputs:\n${priorSummary}\n\nTask (${step.name}):\n${step.prompt}` : step.prompt;
    const sess = engine.createSession({ projectId: project.id, title: `Workflow: ${step.name}` });
    // Prevent workflow-generated turns from re-triggering `mod-triggers` in a loop
    triggerOriginSessions.add(sess.id);
    return new Promise<string>((resolveStep, rejectStep) => {
      let settled = false;
      const cleanup = (): void => {
        clearTimeout(timer);
        unsub();
        signal?.removeEventListener('abort', onAbort);
        daemonShutdownAbort.signal.removeEventListener('abort', onAbort);
      };
      const safeCancelTurn = (): void => {
        if (!daemonStopped && !sink.isClosed()) {
          try { engine.cancelTurn(sess.id); } catch { /* ignore if sink closed */ }
        }
      };
      const onAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        safeCancelTurn();
        rejectStep(new Error(daemonShutdownAbort.signal.aborted || daemonStopped ? 'Daemon shutting down' : 'Workflow step cancelled'));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        safeCancelTurn();
        rejectStep(new Error(`Workflow step "${step.name}" timed out`));
      }, 120_000);
      (timer as unknown as { unref?: () => void }).unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      daemonShutdownAbort.signal.addEventListener('abort', onAbort, { once: true });
      const unsub = sink.subscribe((envelope) => {
        if (settled) return;
        if (envelope.sessionId !== sess.id && !(envelope.event.type === 'session.deleted' && envelope.event.sessionId === sess.id)) return;
        if (envelope.event.type === 'turn.completed') {
          settled = true;
          cleanup();
          resolveStep(envelope.event.content);
        } else if (envelope.event.type === 'turn.failed') {
          settled = true;
          cleanup();
          rejectStep(new Error(envelope.event.error));
        } else if (envelope.event.type === 'turn.cancelled') {
          settled = true;
          cleanup();
          rejectStep(new Error('Workflow step cancelled'));
        } else if (envelope.event.type === 'session.deleted') {
          settled = true;
          cleanup();
          rejectStep(new Error(`Workflow step "${step.name}" session deleted`));
        }
      });
      if (signal?.aborted || daemonShutdownAbort.signal.aborted || daemonStopped) {
        onAbort();
        return;
      }
      try {
        engine.sendMessage(sess.id, fullPrompt, { explicitOwnerTurn: false });
      } catch (err) {
        if (!settled) {
          settled = true;
          cleanup();
          rejectStep(err);
        }
      }
    });
  };

  let hubRef: KernelWsHub | null = null;
  const activeCookieWsClosers = new Map<string, Set<() => void>>();
  // Short-lived single-use WS upgrade tickets (15s TTL) for cross-origin Tauri Desktop & allowlisted WebUI
  const toPrincipalKey = (principal: AuthPrincipal): string =>
    principal.kind === 'owner' ? 'owner' : `device:${principal.deviceId}`;
  const makeRoomForSessionEntry = <V extends { readonly expiresAt: number; readonly principalKey: string }>(
    map: Map<string, V>,
    principalKey: string,
    maxTotal: number,
    maxPerDevice: number,
    nowMs: number,
    onEvict?: (key: string) => void,
  ): boolean => {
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
  };
  const wsTickets = new Map<string, { readonly rawToken: string; readonly origin: string | null; readonly expiresAt: number; readonly principalKey: string; readonly cookieId?: string | undefined }>();
  const MAX_WS_TICKETS = 512;
  const MAX_WS_TICKETS_PER_DEVICE = 32;
  const WS_TICKET_TTL_MS = 15_000;
  const activeWsOutboxes = new Set<WebSocketOutbox>();
  let wsEventsDropped = 0;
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
    for (const entry of [...activeDeviceWsEntries]) {
      if (authKind !== undefined && entry.authKind !== authKind) continue;
      if (deviceId === undefined || entry.deviceId === deviceId) {
        activeDeviceWsEntries.delete(entry);
        try { entry.close(); } catch { /* already closed */ }
      }
    }
    if (authKind === undefined) {
      hubRef?.disconnectDevice(deviceId);
    }
  };
  const revokeCookieConnections = (cookieId: string): void => {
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
  // HttpOnly browser session cookies bound to the live underlying credential so revocation,
  // module disablement, and live peer-ceiling changes take effect immediately on EVERY request.
  const browserSessions = new Map<string, { readonly rawToken: string; readonly principalKey: string; readonly deviceId?: string | undefined; readonly expiresAt: number }>();
  const MAX_BROWSER_SESSIONS = 256;
  const MAX_BROWSER_SESSIONS_PER_DEVICE = 16;
  const BROWSER_SESSION_TTL_MS = options.browserSessionTtlMs ?? (12 * 60 * 60 * 1000);
  const isCookieSessionAlive = (cookieId: string | undefined): boolean => {
    if (!cookieId) return true;
    const entry = browserSessions.get(cookieId);
    if (!entry || clockNow() > entry.expiresAt) {
      if (entry) browserSessions.delete(cookieId);
      revokeCookieConnections(cookieId);
      return false;
    }
    return true;
  };
  const revokeBrowserSessions = (deviceId?: string, authKind?: DeviceAuthKind): void => {
    for (const [cookieId, entry] of [...browserSessions.entries()]) {
      if (!entry.deviceId) continue;
      if (authKind !== undefined && deviceAuthKindFromToken(entry.rawToken) !== authKind) continue;
      if (deviceId === undefined || entry.deviceId === deviceId) {
        browserSessions.delete(cookieId);
        revokeCookieConnections(cookieId);
      }
    }
    const targetKey = deviceId === undefined ? undefined : `device:${deviceId}`;
    for (const [ticketKey, ticketVal] of [...wsTickets.entries()]) {
      if (ticketVal.principalKey === 'owner') continue;
      if (authKind !== undefined && deviceAuthKindFromToken(ticketVal.rawToken) !== authKind) continue;
      if (targetKey === undefined || ticketVal.principalKey === targetKey) {
        wsTickets.delete(ticketKey);
      }
    }
  };
  const isDaemonIdle = (): boolean => {
    if (daemonStopped || sink.isClosed()) return false;
    if (activeTurnCount > 0 || engine.getOutboxWorkerStats().activeEffects > 0) return false;
    if (sink.getNextOutboxDelayMs() !== null) return false;
    return !sink.listSessions().some((s) => s.status === 'running' || s.status === 'waiting_approval');
  };
  let stopDaemonRef: (() => Promise<void>) | undefined;
  const defaultUpdaterBinaryPath = options.autoUpdate?.binaryPath ?? resolveDefaultRollbackTargets(options)?.[0]?.path;
  const autoUpdater = new DaemonAutoUpdater({
    currentVersion: DAEMON_VERSION,
    ...(defaultUpdaterBinaryPath ? { binaryPath: defaultUpdaterBinaryPath } : {}),
    ...(options.autoUpdate ?? {}),
    releasesUrlNow: options.autoUpdate?.releasesUrlNow ?? (() => {
      if (sink.hasSetting('update.releasesUrl')) {
        const saved = sink.getSetting<unknown>('update.releasesUrl', null);
        return typeof saved === 'string' && saved.trim() ? saved.trim() : undefined;
      }
      return options.autoUpdate?.releasesLatestUrl;
    }),
    isIdle: options.autoUpdate?.isIdle ?? isDaemonIdle,
    describeActiveWork: options.autoUpdate?.describeActiveWork ?? (() => {
      if (daemonStopped || sink.isClosed()) return ['daemon:stopping'];
      const active: string[] = [];
      for (const s of sink.listSessions()) {
        if (s.status === 'running' || s.status === 'waiting_approval') {
          active.push(`session:${s.id}`);
        }
      }
      if (active.length === 0 && sink.getNextOutboxDelayMs() !== null) {
        active.push('outbox:pending');
      }
      return active;
    }),
    getRejectedVersion: options.autoUpdate?.getRejectedVersion ?? (() => bootRollback.getRejectedVersion()),
    stopGracefully: options.autoUpdate?.stopGracefully ?? (async () => { await stopDaemonRef?.(); }),
    onInstalled: (fromVersion, toVersion) => {
      bootRollback.recordPreviousVersion(fromVersion, toVersion);
      options.autoUpdate?.onInstalled?.(fromVersion, toVersion);
    },
    onReceipt: (receipt) => {
      bootRollback.appendReceipt(receipt);
      options.autoUpdate?.onReceipt?.(receipt);
    },
  });
  autoUpdaterCleanupRef = autoUpdater;

  // Opt-in module catalog (built-in Milestone 2–6 opt-in modules + any caller-supplied modules)
  const optInMap = new Map<string, OptInModuleEntry>();
  for (const entry of createDefaultOptInCatalog({
    db: sink.db,
    dataDir,
    exposure,
    isNonOwnerSession: (sid) => engine.getSessionOverrides(sid)?.turnInputParty?.party === 'other' || isPeerExposed(sid),
    hasAnyNonOwnerSession: () => peerExposedSessions.size > 0 || sink.listSessions().some((s) => engine.getSessionOverrides(s.id)?.turnInputParty?.party === 'other'),
    getSessionProjectId: (sid) => sink.getSession(sid)?.projectId,
    taintLedger: policy.taintLedger,
    judgmentPort: () => currentJudgmentPort,
    secretResolver: (k) => secrets.resolveRef(k),
    secretPort: {
      get: (k) => secrets.get(k),
      set: (k, v) => { secrets.set(k, v, 'daemon-needed'); },
      delete: (k) => secrets.delete(k),
      has: (k) => secrets.has(k),
    },
    getHostCeiling: () => {
      const parsed = PermissionModeSchema.safeParse(sink.getSetting<unknown>('permissions.mode', 'jev-decides'));
      return parsed.success ? parsed.data : 'ask';
    },
    getExtraSecrets: () => secretValuesProvider(),
    sharedCardRedactor,
    onBrowserReady: (ctrl) => { activeBrowserHandle = ctrl; },
    onPaymentsReady: (handle) => { activePaymentsHandle = handle; },
    onScheduleDue: (sched) => {
      if (daemonStopped || sink.isClosed()) return;
      const projects = sink.listProjects();
      const project = projects[0];
      if (!project) {
        throw new Error(`Cannot dispatch schedule "${sched.name}": no project workspace is registered`);
      }
      const session = engine.createSession({ projectId: project.id, title: `Schedule: ${sched.name}` });
      triggerOriginSessions.add(session.id);
      engine.sendMessage(session.id, sched.prompt, { explicitOwnerTurn: false });
    },
    getTimeZone: () => ownerProfileStore?.get()?.timezone,
    onWatcherChanges: (changes) => {
      if (daemonStopped || sink.isClosed()) return;
      if (!triggersEngine) return;
      const project = sink.listProjects()[0];
      for (const ch of changes) {
        const payload = JSON.stringify({
          watcherId: ch.watcherId,
          path: ch.path,
          label: ch.label,
          eventKind: ch.eventKind,
          previousHash: ch.previousHash,
          currentHash: ch.currentHash,
        });
        void triggersEngine.evaluateAndExecute('watcher.changed', payload).then((outcomes) => {
          if (daemonStopped || sink.isClosed() || !project || outcomes.length === 0) return;
          for (const outcome of outcomes) {
            if (outcome.rule.grantId) continue; // Executed via pinned Action Grant
            const s = engine.createSession({ projectId: project.id, title: `Watcher: ${outcome.rule.name}` });
            triggerOriginSessions.add(s.id);
            engine.sendMessage(s.id, outcome.rule.actionPrompt.replace(/\{\{path\}\}/g, () => ch.path), { explicitOwnerTurn: false });
          }
        }).catch(() => {});
      }
    },
    launchContractAttempt: async (req) => {
      if (daemonStopped || sink.isClosed()) {
        throw new Error('Daemon shutting down');
      }
      const spawned = spawnDelegatedSession(req);
      return { sessionId: spawned.sessionId };
    },
    hasDecisionId: (id) => Boolean(decisionLog.get(id)),
    onContractsReady: (eng) => { contractsEngine = eng; },
    workflowStepRunner: runWorkflowStepInDaemon,
    onWatchersReady: (reg) => { watchersRegistry = reg; },
    onHooksReady: (eng) => { hooksEngine = eng; },
    onMemoryReady: (h) => { memoryHandle = h; },
    onKnowledgeReady: (st) => { knowledgeStore = st; },
    isIdle: isDaemonIdle,
    onObserveReady: (svc) => { observeService = svc; },
    onRemoteAccessReady: (svc) => {
      remoteAccessService = svc;
      if (relayReachabilityController) {
        try { relayReachabilityController.dispose(); } catch { /* ignore */ }
        setRelayReachabilityController(null);
      }
      if (!svc) {
        revokeBrowserSessions(undefined, 'device');
        disconnectWsDevice(undefined, 'device');
        disconnectSseDevice(undefined, 'device');
        severRevokedRelayPipes('module-disabled');
      } else {
        setRelayReachabilityController(createRelayReachabilityForService(svc));
        if (serverCleanupRef) {
          void reconcileRelayReachability();
        }
      }
    },
    defaultRelayUrl: () => {
      const configured = readConfiguredRelayUrl();
      return configured || undefined;
    },
    isRelayedCaller: () => requestRelayedStorage.getStore() === true,
    getRelayReachabilitySnapshot: () => relayReachabilityController?.snapshot() ?? null,
    onRelayCodeRevoked: () => {
      severRevokedRelayPipes('relay-code-revoked');
    },
    onRelayIdentityRotated: () => {
      if (relayReachabilityController) {
        relayReachabilityController.stop();
        void reconcileRelayReachability();
      }
    },
    resolveWebAuthnPolicy: () => {
      const boundPort = serverCleanupRef?.port ?? requestedPort;
      const validatedOrigin = requestOriginStorage.getStore() ?? null;
      const exp = resolveStepUpWebAuthnExpectations(boundPort, validatedOrigin);
      return { rpId: exp.expectedRpId, expectedOrigins: exp.expectedOrigins };
    },
    isStepUpRequired: () => sink.getSetting<boolean>('remote.requireStepUpForMutations', false) === true,
    onClusterReady: (svc) => {
      clusterService = svc;
    },
    onPeerLinksReady: (st) => {
      peerLinksStore = st;
      if (!st) {
        revokeBrowserSessions(undefined, 'peer');
        disconnectWsDevice(undefined, 'peer');
        disconnectSseDevice(undefined, 'peer');
      }
    },
    onDeviceRevoked: (deviceId, authKind) => {
      revokeBrowserSessions(deviceId, authKind);
      disconnectWsDevice(deviceId, authKind);
      disconnectSseDevice(deviceId, authKind);
      if (authKind !== 'peer') {
        severRevokedRelayPipes('device-revoked');
      }
    },
    getCallerPrincipal: () => {
      const p = requestPrincipalStorage.getStore();
      if (!p) return undefined;
      return p.kind === 'owner' ? { kind: 'owner' } : { kind: 'device', deviceId: p.deviceId };
    },
    onTriggersReady: (eng) => { triggersEngine = eng; },
    onCiWatchReady: (svc) => { ciWatchService = svc; },
    decisionLog: () => decisionLog,
    onOwnerProfileReady: (st) => { ownerProfileStore = st; },
    readSetting: (key) => sink.getSetting<unknown>(key, undefined),
    writeSetting: (key, value) => { sink.setSetting(key, value); },
    subscribeSetting,
    onPowerReady: (mgr) => {
      powerManager = mgr;
      if (mgr && activeTurnPowerReasons.size > 0) {
        for (const [turnId, reason] of activeTurnPowerReasons) {
          void mgr.setWorkSignal({
            signal: 'activeTurns',
            action: 'increment',
            id: turnId,
            reason,
          }).catch(() => {});
        }
      }
    },
    onPowerWake: (ev) => {
      if (daemonStopped || sink.isClosed()) return;
      if (clusterService) {
        try {
          clusterService.group.onWakeFromSuspend(ev.jumpMs ?? 0);
        } catch {
          // ignore cluster wake notification error
        }
      }
      if (relayReachabilityController) {
        void relayReachabilityController.onPowerWake().catch(() => {});
      }
    },
    ...(options.powerManagerOptions ? { powerManagerOptions: options.powerManagerOptions } : {}),
    onCiFailure: (target, checks) => {
      if (daemonStopped || sink.isClosed()) return;
      const project = sink.listProjects()[0];
      const checkDetails = checks && checks.length > 0 ? formatFailingCheckSummary(checks) : '';
      const summary = checkDetails || (target.failingChecks.length > 0 ? target.failingChecks.join(', ') : 'CI check failed');
      if (remoteAccessService) {
        void remoteAccessService.dispatchPushToAll({
          title: `CI failed: ${target.owner}/${target.repo}@${target.ref}`,
          body: summary.slice(0, 180),
        }).catch(() => {});
      }
      if (project) {
        const contractDetail = target.contractId ? contractsEngine?.getContractDetail(target.contractId) : undefined;
        if (contractDetail?.contract.status === 'cancelled') {
          return;
        }
        const contRes = ciWatchService?.beginContinuation({
          watchId: target.id,
          failingChecks: target.failingChecks,
          logs: summary,
          ...(contractDetail?.contract.goal ? { contractGoal: contractDetail.contract.goal } : {}),
          ...(contractDetail?.contract.criteria?.length ? { acceptanceCriteria: contractDetail.contract.criteria } : {}),
        });
        if (contRes && !contRes.allowed) {
          return;
        }
        try {
          const s = engine.createSession({ projectId: project.id, title: `CI failure: ${target.owner}/${target.repo}@${target.ref}` });
          triggerOriginSessions.add(s.id);
          if (contRes?.continuation && ciWatchService) {
            ciWatchService.completeContinuation(contRes.continuation.id, 'running', s.id);
          }
          exposure.record(s.id, 'ci', `${target.owner}/${target.repo}`);
          policy.taintLedger.recordRead(s.id, 'ci', `${target.owner}/${target.repo}`, summary);
          const prompt = contRes?.repairPrompt
            ?? `CI watch detected a failing check on ${target.owner}/${target.repo} (${target.ref}):\n${summary}\n\nInspect the failure and summarize root cause and recommended fix.`;
          engine.sendMessage(s.id, prompt, { explicitOwnerTurn: false });
        } catch {
          if (contRes?.continuation && ciWatchService) {
            ciWatchService.completeContinuation(contRes.continuation.id, 'failed');
          }
        }
      }
    },
    onPromptTrigger: (outcome) => {
      if (daemonStopped || sink.isClosed()) return;
      const project = sink.listProjects()[0];
      if (!project) return;
      const sess = engine.createSession({ projectId: project.id, title: `Trigger: ${outcome.rule.name}` });
      triggerOriginSessions.add(sess.id);
      engine.sendMessage(sess.id, outcome.rule.actionPrompt, { explicitOwnerTurn: false });
    },
    onConsolidationReceipt: (receipt, formatted) => {
      if (daemonStopped || sink.isClosed()) return;
      if (remoteAccessService) {
        void remoteAccessService.dispatchPushToAll({
          title: 'Memory consolidation completed',
          body: (formatted || `Merged ${receipt.merged}, archived ${receipt.archived}, proposed ${receipt.proposalsCreated}`).slice(0, 180),
        }).catch(() => {});
      }
    },
    onEmailTriageNotice: (notice) => {
      if (daemonStopped || sink.isClosed()) return;
      if (remoteAccessService) {
        void remoteAccessService.dispatchPushToAll({
          title: `Expected email arrived: ${notice.subject.slice(0, 100)}`,
          body: `From ${notice.fromAddr} (${notice.matchedExpectationIds.length} expectation${notice.matchedExpectationIds.length === 1 ? '' : 's'} matched)`.slice(0, 180),
          data: {
            kind: 'email-triage',
            emailId: notice.emailId,
            accountId: notice.accountId,
          },
        }).catch(() => {});
      }
    },
    onOccasionDue: (due) => {
      if (daemonStopped || sink.isClosed() || due.length === 0) return;
      if (remoteAccessService) {
        const first = due[0]!;
        const title = due.length === 1
          ? `Upcoming occasion: ${first.title}`
          : `${due.length} upcoming occasions (${first.title} + ${due.length - 1} more)`;
        const body = due
          .slice(0, 3)
          .map((o) => `${o.title} (${o.month}/${o.day}, ${o.daysUntil === 0 ? 'today' : `in ${o.daysUntil}d`}, ${o.cadenceStage})`)
          .join('; ')
          .slice(0, 180);
        void remoteAccessService.dispatchPushToAll({
          title: title.slice(0, 120),
          body,
          data: {
            kind: 'occasion-due',
            occasionIds: due.map((o) => o.id),
          },
        }).catch(() => {});
      }
    },
    resolveEntryTransport: () => {
      const currentTransport = requestTransportStorage.getStore();
      if (currentTransport) {
        if (requestRelayedStorage.getStore() === true && (currentTransport === 'local-cli' || currentTransport === 'local-webui')) {
          return 'remote-unpaired';
        }
        return currentTransport;
      }
      const principal = requestPrincipalStorage.getStore();
      if (principal?.kind === 'device') return 'paired-channel';
      return 'remote-unpaired';
    },
    isHomeAssistantDevicePaired: (deviceId) => {
      const principal = requestPrincipalStorage.getStore();
      if (!principal || !remoteAccessService) return false;
      if (!remoteAccessService.isDeviceActive(deviceId)) return false;
      if (principal.kind === 'owner') return true;
      return principal.kind === 'device' && principal.deviceId === deviceId;
    },
    onHomeAssistantTurn: async (req) => {
      if (daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
        throw new Error('Daemon shutting down');
      }
      const project = sink.listProjects()[0];
      if (!project) {
        throw new Error('Cannot handle Home Assistant turn: no project workspace is registered');
      }
      const sess = engine.createSession({ projectId: project.id, title: `Home Assistant: ${req.conversationId ?? 'assist'}` });
      triggerOriginSessions.add(sess.id);
      narrowSessionCeiling(sess.id, undefined, {
        permissionMode: 'plan',
        turnInputParty: { party: 'other', who: `homeassistant:${req.deviceId ?? 'assist'}` },
      });
      exposure.record(sess.id, 'channel', 'homeassistant');
      policy.taintLedger.recordRead(sess.id, 'channel', 'homeassistant', req.text);
      const cachedHa = activeDriverSessions.get(sess.id);
      if (cachedHa) {
        activeDriverSessions.delete(sess.id);
        await cachedHa.session.stop().catch(() => {});
      }
      if (daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
        throw new Error('Daemon shutting down');
      }
      return new Promise<string>((resolveReply, rejectReply) => {
        let settled = false;
        const cleanup = (): void => {
          clearTimeout(timer);
          unsub();
          daemonShutdownAbort.signal.removeEventListener('abort', onShutdown);
        };
        const safeCancelTurn = (): void => {
          if (!daemonStopped && !sink.isClosed()) {
            try { engine.cancelTurn(sess.id); } catch { /* ignore if sink closed */ }
          }
        };
        const onShutdown = (): void => {
          if (settled) return;
          settled = true;
          cleanup();
          safeCancelTurn();
          rejectReply(new Error('Daemon shutting down'));
        };
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          cleanup();
          safeCancelTurn();
          rejectReply(new Error('Home Assistant turn timed out'));
        }, 60_000);
        (timer as unknown as { unref?: () => void }).unref?.();
        daemonShutdownAbort.signal.addEventListener('abort', onShutdown, { once: true });
        const unsub = sink.subscribe((envelope) => {
          if (settled) return;
          if (envelope.sessionId !== sess.id && !(envelope.event.type === 'session.deleted' && envelope.event.sessionId === sess.id)) return;
          if (envelope.event.type === 'turn.completed') {
            settled = true;
            cleanup();
            resolveReply(envelope.event.content);
          } else if (envelope.event.type === 'turn.failed') {
            settled = true;
            cleanup();
            rejectReply(new Error(envelope.event.error));
          } else if (envelope.event.type === 'turn.cancelled') {
            settled = true;
            cleanup();
            rejectReply(new Error('Home Assistant turn cancelled'));
          } else if (envelope.event.type === 'session.deleted') {
            settled = true;
            cleanup();
            rejectReply(new Error('Home Assistant turn session deleted'));
          }
        });
        if (daemonShutdownAbort.signal.aborted || daemonStopped) {
          onShutdown();
          return;
        }
        try {
          engine.sendMessage(sess.id, req.text, { explicitOwnerTurn: false });
        } catch (err) {
          if (!settled) {
            settled = true;
            cleanup();
            rejectReply(err);
          }
        }
      });
    },
    onVolumeAlert: (alert) => {
      if (daemonStopped || sink.isClosed()) return;
      if (!remoteAccessService) return;
      if (alert.kind === 'budget-exceeded') {
        const detail = alert.breaches
          .map((b) => `${b.budget} (${b.kind}) ${b.actual}/${b.maximum}`)
          .join('; ');
        void remoteAccessService.dispatchPushToAll({
          title: `Judgment volume budget exceeded (${alert.breaches.length})`,
          body: (detail || 'Judgment volume budget exceeded').slice(0, 180),
        }).catch(() => {});
      } else if (alert.kind === 'incomplete-window') {
        void remoteAccessService.dispatchPushToAll({
          title: 'Judgment volume window truncated',
          body: `Decision log query hit limit (${alert.limit}); volume counts may be incomplete.`,
        }).catch(() => {});
      } else if (alert.kind === 'unavailable') {
        void remoteAccessService.dispatchPushToAll({
          title: 'Judgment volume monitor unavailable',
          body: alert.reason.slice(0, 180),
        }).catch(() => {});
      } else {
        void remoteAccessService.dispatchPushToAll({
          title: 'Judgment volume monitor recovered',
          body: 'Judgment call volume returned within configured budgets.',
        }).catch(() => {});
      }
    },
    onChannelInbound: async (msg) => {
      if (daemonStopped || sink.isClosed()) return;
      const targetSessionId = msg.sessionId && sink.getSession(msg.sessionId)
        ? msg.sessionId
        : (() => {
            const project = sink.listProjects()[0];
            if (!project) return undefined;
            const created = engine.createSession({ projectId: project.id, title: `Channel: ${msg.sender.slice(0, 32)}` });
            return created.id;
          })();
      if (targetSessionId) {
        triggerOriginSessions.add(targetSessionId);
        narrowSessionCeiling(targetSessionId, undefined, {
          permissionMode: 'plan',
          turnInputParty: { party: 'other', who: msg.sender },
        });
        exposure.record(targetSessionId, 'channel', msg.channelId);
        policy.taintLedger.recordRead(targetSessionId, 'channel', msg.channelId, msg.content);
        const cached = activeDriverSessions.get(targetSessionId);
        if (cached) {
          activeDriverSessions.delete(targetSessionId);
          await cached.session.stop().catch(() => {});
        }
        if (daemonStopped || sink.isClosed()) return;
        engine.sendMessage(targetSessionId, `[Channel ${msg.channelId} from ${msg.sender}]: ${msg.content}`, { explicitOwnerTurn: false });
      }
    },
    isNeverRun: (cmd, wsRoot) => policy.checkNeverRun(cmd, wsRoot),
  })) {
    optInMap.set(entry.manifest.id, entry);
  }
  for (const entry of options.optInCatalog ?? []) {
    optInMap.set(entry.manifest.id, entry);
  }

  const moduleLifecycleLocks = new Map<string, Promise<void>>();
  const getEnabledModules = (): string[] => {
    const raw = sink.getSetting<unknown>('modules.enabled', []);
    return Array.isArray(raw) ? raw.filter((v): v is string => typeof v === 'string') : [];
  };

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

  const WORKSPACE_ROOT_PARAM_KEYS = ['cwd', 'workspaceRoot', 'repoRoot', 'worktreePath', 'root', 'dir', 'directory'] as const;
  const SUBPATH_STRING_PARAM_KEYS = ['filePath', 'targetPath', 'outputPath', 'sourcePath', 'inputPath'] as const;
  const SUBPATH_ARRAY_PARAM_KEYS = ['paths', 'touchedPaths'] as const;

  const assertNonAdminSubpathContained = (
    method: string,
    fieldLabel: string,
    rawTarget: string,
    baseWorkspaceRoot: string | undefined,
  ): void => {
    if (rawTarget.includes('\0')) {
      throw new Error(`Forbidden: ${method} ${fieldLabel} contains invalid NUL byte`);
    }
    const trimmed = rawTarget.trim();
    if (method.startsWith('git.') && (trimmed.startsWith(':') || trimmed.startsWith('-'))) {
      throw new Error(`Forbidden: ${method} ${fieldLabel} git pathspec magic or flag is not permitted for non-admin devices`);
    }
    if (baseWorkspaceRoot !== undefined) {
      try {
        assertWithinWorkspace(baseWorkspaceRoot, rawTarget);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`Forbidden: ${method} ${fieldLabel} path must stay within workspace root: ${msg}`);
      }
      return;
    }
    assertContainedInRegisteredProject(rawTarget, `${method} ${fieldLabel}`);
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
                      assertNonAdminSubpathContained(reg.method, key, val, baseWorkspaceRoot);
                    }
                  }
                  if (
                    typeof rec['path'] === 'string'
                    && (baseWorkspaceRoot !== undefined || (reg.method !== 'tailscale.serveEnable' && reg.method !== 'stepup.challenge.mint'))
                  ) {
                    assertNonAdminSubpathContained(reg.method, 'path', rec['path'], baseWorkspaceRoot);
                  }
                  for (const key of SUBPATH_ARRAY_PARAM_KEYS) {
                    const val = rec[key];
                    if (Array.isArray(val)) {
                      for (let i = 0; i < val.length; i += 1) {
                        const entry: unknown = val[i];
                        if (typeof entry === 'string') {
                          assertNonAdminSubpathContained(reg.method, `${key}[${i}]`, entry, baseWorkspaceRoot);
                        }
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

  const createContainedOptInModule = (entry: OptInModuleEntry): GoodVibesModule =>
    wrapModuleWithWorkspaceContainment(entry.create(), () => true);

  // Core kernel RPC module
  const coreModule = defineModule({
    manifest: {
      id: 'core',
      name: 'GoodVibes Kernel Core',
      version: '4.0.0-alpha.1',
      kind: 'core',
      description: 'Projects, sessions, turns, queues, approvals, drivers, settings, and module control',
      capabilities: ['sessions', 'turns', 'queues', 'approvals', 'drivers', 'modules'],
    },
    setup(ctx) {
      ctx.registerRpc({
        method: 'shell.snapshot',
        riskClass: 'read',
        description: 'Fetch full materialized shell snapshot',
        inputSchema: z.object({}).optional(),
        handler: async () => sanitizeSnapshotForPrincipal(sink.getShellSnapshot(), requestPrincipalStorage.getStore()),
      });
      ctx.registerRpc({
        method: 'project.upsert',
        riskClass: 'admin',
        description: 'Add or update a workspace project',
        inputSchema: z.object({
          id: z.string().optional(),
          name: z.string().min(1),
          path: z.string().min(1),
          defaultBranch: z.string().optional(),
        }),
        handler: async (p) => engine.upsertProject({
          name: p.name,
          path: validateWorkspacePath(p.path),
          ...(p.id !== undefined ? { id: p.id } : {}),
          ...(p.defaultBranch !== undefined ? { defaultBranch: p.defaultBranch } : {}),
        }),
      });
      const resolveSessionWorktreePath = (projectId: string, rawWorktreePath: string): string => {
        const caller = requestPrincipalStorage.getStore();
        if (caller?.kind === 'device' && caller.peerCeiling !== undefined) {
          throw new Error('Forbidden: peer links cannot set a custom worktreePath');
        }
        if (
          caller?.kind === 'device'
          && !caller.scopes.includes('admin')
        ) {
          const proj = sink.listProjects().find((pr) => pr.id === projectId);
          if (!proj) {
            throw new Error(`Project not found: ${projectId}`);
          }
          const contained = assertWithinWorkspace(proj.path, rawWorktreePath.trim());
          return validateWorkspacePath(contained);
        }
        return validateWorkspacePath(rawWorktreePath);
      };
      ctx.registerRpc({
        method: 'session.create',
        riskClass: 'write',
        description: 'Create a new chat session',
        inputSchema: z.object({
          projectId: z.string().min(1),
          parentSessionId: z.string().min(1).optional(),
          title: z.string().optional(),
          driverId: DriverIdSchema.optional(),
          model: z.string().optional(),
          worktreePath: z.string().optional(),
          branchName: z.string().optional(),
          permissionMode: PermissionModeSchema.optional(),
          turnInputParty: z.object({
            party: z.enum(['owner', 'other']),
            who: z.string().max(200).optional(),
          }).optional(),
          reasoningEffort: ReasoningEffortSchema.optional(),
          systemPrompt: z.string().optional(),
        }),
        handler: async (p) => {
          const caller = requestPrincipalStorage.getStore();
          if (caller?.kind === 'device' && caller.peerCeiling !== undefined) {
            if (p.worktreePath !== undefined) {
              throw new Error('Forbidden: peer links cannot set a custom worktreePath');
            }
            if (p.systemPrompt !== undefined) {
              throw new Error('Forbidden: peer links cannot set a custom systemPrompt');
            }
            if (p.turnInputParty !== undefined) {
              throw new Error('Forbidden: peer links cannot override turnInputParty');
            }
          }
          if (p.driverId === 'antigravity' && !(options.customDrivers && options.customDrivers.some((d) => d.id === 'antigravity'))) {
            throw new Error(ANTIGRAVITY_TESTING_NOTE);
          }
          const project = sink.listProjects().find((pr) => pr.id === p.projectId);
          if (!project) {
            throw new Error(`Project not found: ${p.projectId}`);
          }
          const safeWorktreePath = p.worktreePath !== undefined
            ? resolveSessionWorktreePath(p.projectId, p.worktreePath)
            : undefined;
          if (hooksEngine) {
            const preSessionRes = await hooksEngine.dispatchAsync('pre-session', p.driverId ?? 'session', {
              cwd: safeWorktreePath ?? project.path,
              summary: (p.title ?? 'New session').slice(0, 200),
              input: {
                projectId: p.projectId,
                ...(p.title !== undefined ? { title: p.title } : {}),
                ...(p.driverId !== undefined ? { driverId: p.driverId } : {}),
                ...(p.model !== undefined ? { model: p.model } : {}),
              },
              eventPath: 'pre:session:create',
            });
            if (!preSessionRes.allowed) {
              throw new Error(
                `Session creation denied by hook${preSessionRes.deniedBy ? ` "${preSessionRes.deniedBy}"` : ''}: ${preSessionRes.reason ?? 'blocked by pre-session hook'}`,
              );
            }
          }
          const created = engine.createSession({
            projectId: p.projectId,
            ...(p.parentSessionId !== undefined ? { parentSessionId: p.parentSessionId } : {}),
            ...(p.title !== undefined ? { title: p.title } : {}),
            ...(p.driverId !== undefined ? { driverId: p.driverId } : {}),
            ...(p.model !== undefined ? { model: p.model } : {}),
            ...(safeWorktreePath !== undefined ? { worktreePath: safeWorktreePath } : {}),
            ...(p.branchName !== undefined ? { branchName: p.branchName } : {}),
          });
          if (p.parentSessionId !== undefined) {
            exposure.inherit(p.parentSessionId, created.id);
            policy.taintLedger.inherit(p.parentSessionId, created.id);
            if (isPeerExposed(p.parentSessionId)) {
              markPeerExposed(created.id);
            }
            if (triggerOriginSessions.has(p.parentSessionId)) {
              triggerOriginSessions.add(created.id);
            }
          }
          narrowSessionCeiling(created.id, p.parentSessionId, {
            ...(p.permissionMode !== undefined ? { permissionMode: p.permissionMode } : {}),
            ...(p.turnInputParty !== undefined ? { turnInputParty: p.turnInputParty } : {}),
            ...(p.reasoningEffort !== undefined ? { reasoningEffort: p.reasoningEffort } : {}),
            ...(p.systemPrompt !== undefined ? { systemPrompt: p.systemPrompt } : {}),
          });
          return created;
        },
      });
      ctx.registerRpc({
        method: 'session.tightenCeiling',
        riskClass: 'write',
        description: 'Monotonically tighten a session permission ceiling and/or pin non-owner turnInputParty (never widens)',
        inputSchema: z.object({
          sessionId: z.string().min(1),
          permissionMode: PermissionModeSchema.optional(),
          turnInputParty: z.object({
            party: z.enum(['owner', 'other']),
            who: z.string().max(200).optional(),
          }).optional(),
        }),
        handler: async (p) => {
          const existing = sink.getSession(p.sessionId);
          if (!existing) throw new Error(`Session not found: ${p.sessionId}`);
          narrowSessionCeiling(p.sessionId, undefined, {
            ...(p.permissionMode !== undefined ? { permissionMode: p.permissionMode } : {}),
            ...(p.turnInputParty !== undefined ? { turnInputParty: p.turnInputParty } : {}),
          });
          const active = activeDriverSessions.get(p.sessionId);
          if (active) {
            activeDriverSessions.delete(p.sessionId);
            await active.session.stop().catch(() => {});
          }
          return { ok: true, overrides: engine.getSessionOverrides(p.sessionId) ?? null };
        },
      });
      ctx.registerRpc({
        method: 'session.setOverrides',
        riskClass: 'admin',
        description: 'Set owner-only per-session permissionMode, autonomyLevel, reasoningEffort, or systemPrompt overrides (never mutating global daemon settings)',
        inputSchema: z.object({
          sessionId: z.string().min(1),
          permissionMode: PermissionModeSchema.optional(),
          autonomyLevel: AutonomyLevelSchema.optional(),
          reasoningEffort: ReasoningEffortSchema.optional(),
          systemPrompt: z.string().optional(),
          replace: z.boolean().optional(),
          clear: z.boolean().optional(),
        }),
        handler: async (p) => {
          if (
            !p.clear
            && p.permissionMode !== undefined
            && p.autonomyLevel !== undefined
            && autonomyLevelToPermissionMode(p.autonomyLevel) !== p.permissionMode
          ) {
            throw new Error(
              `Conflicting session override: permissionMode="${p.permissionMode}" does not match autonomyLevel="${p.autonomyLevel}"`,
            );
          }
          const previous = engine.getSessionOverrides(p.sessionId);
          if (p.clear) {
            engine.setSessionOverrides(p.sessionId, undefined);
          } else {
            const base = p.replace ? {} : (previous ?? {});
            const effectiveMode = p.permissionMode !== undefined
              ? p.permissionMode
              : p.autonomyLevel !== undefined
                ? autonomyLevelToPermissionMode(p.autonomyLevel)
                : undefined;
            const effectiveAutonomy = p.autonomyLevel !== undefined
              ? p.autonomyLevel
              : p.permissionMode !== undefined
                ? permissionModeToAutonomyLevel(p.permissionMode)
                : undefined;
            const next = {
              ...base,
              ...(effectiveMode !== undefined ? { permissionMode: effectiveMode } : {}),
              ...(effectiveAutonomy !== undefined ? { autonomyLevel: effectiveAutonomy } : {}),
              ...(p.reasoningEffort !== undefined ? { reasoningEffort: p.reasoningEffort } : {}),
              ...(p.systemPrompt !== undefined ? { systemPrompt: p.systemPrompt } : {}),
            };
            engine.setSessionOverrides(p.sessionId, Object.keys(next).length > 0 ? next : undefined);
          }
          // Evict any cached DriverSession so override changes take effect immediately AND never leak past clear/restore
          const active = activeDriverSessions.get(p.sessionId);
          if (active) {
            activeDriverSessions.delete(p.sessionId);
            await active.session.stop().catch(() => {});
          }
          return { ok: true, previous: previous ?? null };
        },
      });
      ctx.registerRpc({
        method: 'session.update',
        riskClass: 'write',
        description: 'Update session title, driver, model, or worktree',
        inputSchema: z.object({
          sessionId: z.string().min(1),
          title: z.string().optional(),
          driverId: DriverIdSchema.optional(),
          model: z.string().nullable().optional(),
          worktreePath: z.string().optional(),
          branchName: z.string().optional(),
        }),
        handler: async (p) => {
          const caller = requestPrincipalStorage.getStore();
          if (p.worktreePath !== undefined && caller?.kind === 'device' && caller.peerCeiling !== undefined) {
            throw new Error('Forbidden: peer links cannot set a custom worktreePath');
          }
          if (p.driverId === 'antigravity' && !(options.customDrivers && options.customDrivers.some((d) => d.id === 'antigravity'))) {
            throw new Error(ANTIGRAVITY_TESTING_NOTE);
          }
          let safeWorktreePath: string | undefined;
          if (p.worktreePath !== undefined) {
            const existing = sink.getSession(p.sessionId);
            if (!existing) throw new Error(`Session not found: ${p.sessionId}`);
            safeWorktreePath = resolveSessionWorktreePath(existing.projectId, p.worktreePath);
          }
          const updated = engine.updateSession(p.sessionId, {
            ...p,
            ...(safeWorktreePath !== undefined ? { worktreePath: safeWorktreePath } : {}),
          });
          if (caller?.kind === 'device' && caller.peerCeiling !== undefined) {
            narrowSessionCeiling(p.sessionId);
          }
          if (p.worktreePath !== undefined || p.driverId !== undefined || p.model === null) {
            const active = activeDriverSessions.get(p.sessionId);
            if (active) {
              activeDriverSessions.delete(p.sessionId);
              await active.session.stop().catch(() => {});
            }
          }
          return updated;
        },
      });
      ctx.registerRpc({
        method: 'session.search',
        riskClass: 'read',
        description: 'Search sessions and message transcripts across the workspace',
        inputSchema: z.object({ query: z.string(), limit: z.number().int().min(1).max(200).optional() }),
        handler: async (p) => sink.searchSessionsAndMessages(p.query, p.limit ?? 50),
      });
      ctx.registerRpc({
        method: 'session.fork',
        riskClass: 'write',
        description: 'Fork an existing session into a new branch session',
        inputSchema: z.object({
          sessionId: z.string().min(1),
          title: z.string().optional(),
          upToMessageId: z.string().optional(),
        }),
        handler: async (p) => {
          const forked = engine.forkSession(p.sessionId, { title: p.title, upToMessageId: p.upToMessageId });
          exposure.inherit(p.sessionId, forked.id);
          policy.taintLedger.inherit(p.sessionId, forked.id);
          if (isPeerExposed(p.sessionId)) {
            markPeerExposed(forked.id);
          }
          if (triggerOriginSessions.has(p.sessionId)) {
            triggerOriginSessions.add(forked.id);
          }
          narrowSessionCeiling(forked.id, p.sessionId);
          return forked;
        },
      });
      ctx.registerRpc({
        method: 'session.rewind',
        riskClass: 'write',
        description: 'Rewind conversation messages back to a chosen message anchor or clear all messages (optionally restoring its workspace checkpoint)',
        inputSchema: z.object({
          sessionId: z.string().min(1),
          upToMessageId: z.string().min(1).optional(),
          clearAll: z.boolean().optional(),
          restoreWorkspace: z.boolean().optional(),
        }).refine(
          (val) => Boolean(val.upToMessageId) !== Boolean(val.clearAll === true),
          { message: 'Provide exactly one of upToMessageId or clearAll: true' },
        ),
        handler: async (p) => {
          const caller = requestPrincipalStorage.getStore();
          if (
            p.restoreWorkspace === true
            && caller?.kind === 'device'
            && (caller.peerCeiling !== undefined || !caller.scopes.includes('admin'))
          ) {
            throw new Error('Forbidden: restoring workspace checkpoints via session.rewind requires owner or admin authorization');
          }
          const targetSession = sink.getSession(p.sessionId);
          if (!targetSession) throw new Error(`Session not found: ${p.sessionId}`);
          if (targetSession.status !== 'idle') {
            throw new Error(`Cannot rewind session while status is "${targetSession.status}"`);
          }
          const priorMsgs = sink.listMessages(p.sessionId);
          let firstRemovedTurnId: string | undefined;
          if (p.clearAll === true) {
            firstRemovedTurnId = priorMsgs.find((m) => m.turnId)?.turnId;
          } else {
            const anchorIdx = priorMsgs.findIndex((m) => m.id === p.upToMessageId);
            if (anchorIdx < 0) {
              throw new Error(`Message not found in session ${p.sessionId}: ${p.upToMessageId}`);
            }
            // Auto-checkpoints capture workspace state BEFORE each turn starts; only restore the first REMOVED turn's pre-turn checkpoint
            firstRemovedTurnId = priorMsgs.slice(anchorIdx + 1).find((m) => m.turnId)?.turnId;
          }
          if (caller?.kind === 'device' && caller.peerCeiling !== undefined) {
            narrowSessionCeiling(p.sessionId);
          }
          const removed = sink.rewindSessionMessages(
            p.sessionId,
            p.clearAll === true ? null : p.upToMessageId!,
            secretValuesProvider(),
          );
          const ds = activeDriverSessions.get(p.sessionId);
          if (ds) {
            activeDriverSessions.delete(p.sessionId);
            await ds.session.stop().catch(() => {});
          }
          let workspaceRestored = false;
          if (p.restoreWorkspace && removed > 0 && firstRemovedTurnId) {
            const sess = sink.getSession(p.sessionId);
            const proj = sess ? sink.listProjects().find((pr) => pr.id === sess.projectId) : undefined;
            const sessCwd = sess?.worktreePath ?? proj?.path;
            const targetCp = sink.listCheckpoints(p.sessionId).find((c) => c.turnId === firstRemovedTurnId);
            if (sessCwd && targetCp) {
              await restoreHiddenCheckpoint({ cwd: sessCwd, checkpoint: targetCp, forceFilesystemOnly: true });
              workspaceRestored = true;
            }
          }
          return { ok: true, removedMessages: removed, workspaceRestored };
        },
      });
      ctx.registerRpc({
        method: 'session.export',
        riskClass: 'read',
        description: 'Export a session as Markdown or export-tier redacted JSON',
        inputSchema: z.object({
          sessionId: z.string().min(1),
          format: z.enum(['markdown', 'json']).optional(),
          redactForExport: z.boolean().optional(),
        }),
        handler: async (p) => {
          const detail = sink.getSessionDetail(p.sessionId);
          if (!detail) throw new Error(`Session not found: ${p.sessionId}`);
          const principal = requestPrincipalStorage.getStore();
          const forceExportRedaction = principal?.kind === 'device' || p.redactForExport !== false;
          const secretVals = secretValuesProvider();
          let currentUser: string | undefined;
          try { currentUser = userInfo().username; } catch { /* ignore */ }
          const exportCtx = {
            secretValues: secretVals,
            profileValues: ownerProfileStore?.exportMaskValues() ?? [],
            homeDirectory: homedir(),
            ...(currentUser ? { userName: currentUser } : {}),
          };
          if ((p.format ?? 'markdown') === 'json') {
            const payload = forceExportRedaction
              ? redactValue(detail, 'export', exportCtx)
              : redactValue(detail, 'local', { secretValues: secretVals });
            return {
              format: 'json',
              content: JSON.stringify(payload, null, 2),
            };
          }
          const sanitize = (text: string): string =>
            forceExportRedaction ? redactExportText(text, exportCtx) : redactLocalText(text, secretVals);
          const lines = [`# ${sanitize(detail.session.title)}`, ''];
          for (const m of detail.messages) {
            lines.push(`## ${m.role.toUpperCase()}`, '');
            if (m.thinking) {
              lines.push('<details><summary>Thinking</summary>', '', sanitize(m.thinking), '', '</details>', '');
            }
            lines.push(sanitize(m.content), '');
            if (m.tools && m.tools.length > 0) {
              for (const t of m.tools) {
                lines.push(`- **${sanitize(t.toolName)}** (${t.status}): ${sanitize(t.label)}`);
              }
              lines.push('');
            }
          }
          return { format: 'markdown', content: lines.join('\n') };
        },
      });
      ctx.registerRpc({
        method: 'session.delete',
        riskClass: 'write',
        description: 'Delete a session',
        inputSchema: z.object({ sessionId: z.string().min(1) }),
        handler: async (p) => {
          engine.deleteSession(p.sessionId);
          clearPeerExposed(p.sessionId);
          delegatedChildSessions.delete(p.sessionId);
          delegationDepth.delete(p.sessionId);
          triggerOriginSessions.delete(p.sessionId);
          const ds = activeDriverSessions.get(p.sessionId);
          if (ds) {
            activeDriverSessions.delete(p.sessionId);
            await ds.session.stop().catch(() => {});
          }
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'session.detail',
        riskClass: 'read',
        description: 'Fetch session messages, queued follow-ups, and checkpoints',
        inputSchema: z.object({ sessionId: z.string().min(1) }),
        handler: async (p) => {
          const detail = sink.getSessionDetail(p.sessionId);
          if (!detail) throw new Error(`Session not found: ${p.sessionId}`);
          return detail;
        },
      });
      ctx.registerRpc({
        method: 'turn.send',
        riskClass: 'write',
        description: 'Send a prompt with optional multimodal attachments (starts turn if idle, or enqueues visible follow-up if running)',
        inputSchema: z.object({
          sessionId: z.string().min(1),
          content: z.string().min(1),
          attachments: z.array(AttachmentRecordSchema).max(16).optional(),
        }),
        handler: async (p) => {
          const targetSession = sink.getSession(p.sessionId);
          if (!targetSession) throw new Error(`Session not found: ${p.sessionId}`);
          if (targetSession.status === 'closed') throw new Error(`Session "${p.sessionId}" is closed`);
          if (!p.content.trim()) throw new Error('Message content cannot be empty');
          const caller = requestPrincipalStorage.getStore();
          const isPeerCaller = caller?.kind === 'device' && caller.peerCeiling !== undefined;
          if (isPeerCaller) {
            narrowSessionCeiling(p.sessionId);
          }
          // Expand @path workspace file mentions canonically on the daemon so WebUI, Desktop, CLI, and headless `run` behave identically,
          // EXCEPT skip expansion for peer links, non-owner sessions, and peer-exposed sessions so @file never bypasses PolicyGate.
          let effectiveContent = p.content;
          const skipAtFileExpansion =
            isPeerCaller
            || engine.getSessionOverrides(p.sessionId)?.turnInputParty?.party === 'other'
            || isPeerExposed(p.sessionId);
          if (!skipAtFileExpansion && /@[A-Za-z0-9_./-]/.test(p.content) && !p.content.includes('<file path="')) {
            const proj = sink.listProjects().find((pr) => pr.id === targetSession.projectId);
            const sessionCwd = targetSession.worktreePath ?? proj?.path;
            if (sessionCwd && existsSync(sessionCwd)) {
              effectiveContent = expandWorkspaceAtFileMentions(p.content, sessionCwd, secretValuesProvider()).expanded;
            }
          }
          return engine.sendMessage(p.sessionId, effectiveContent, {
            attachments: p.attachments,
            ...(isPeerCaller ? { explicitOwnerTurn: false } : {}),
          });
        },
      });
      ctx.registerRpc({
        method: 'turn.cancel',
        riskClass: 'write',
        description: 'Cancel the active turn in a session',
        inputSchema: z.object({ sessionId: z.string().min(1) }),
        handler: async (p) => {
          const cancelled = engine.cancelTurn(p.sessionId);
          const ds = activeDriverSessions.get(p.sessionId);
          if (ds) await ds.session.interrupt().catch(() => {});
          return { ok: true, cancelled };
        },
      });
      ctx.registerRpc({
        method: 'turn.steer',
        riskClass: 'write',
        description: 'Interrupt/steer the active turn with a new prompt and optional attachments',
        inputSchema: z.object({
          sessionId: z.string().min(1),
          content: z.string().min(1),
          attachments: z.array(AttachmentRecordSchema).max(16).optional(),
        }),
        handler: async (p) => {
          const session = sink.getSession(p.sessionId);
          if (!session) throw new Error(`Session not found: ${p.sessionId}`);
          if (session.status === 'closed') throw new Error(`Session "${p.sessionId}" is closed`);
          if (!p.content.trim()) throw new Error('Steer content cannot be empty');
          const caller = requestPrincipalStorage.getStore();
          if (caller?.kind === 'device' && caller.peerCeiling !== undefined) {
            narrowSessionCeiling(p.sessionId);
          }
          const ds = activeDriverSessions.get(p.sessionId);
          const sessionOv = engine.getSessionOverrides(p.sessionId);
          const effectivePermMode = sessionOv?.permissionMode
            ?? sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides');
          const nowNonOwner = sessionOv?.turnInputParty?.party === 'other' || isPeerExposed(p.sessionId);
          const nowExposed = exposure.isExposed(p.sessionId) || nowNonOwner;
          if (
            ds
            && (
              ds.permissionMode !== effectivePermMode
              || (!ds.isNonOwner && nowNonOwner)
              || (!ds.exposed && nowExposed)
            )
          ) {
            activeDriverSessions.delete(p.sessionId);
            let res: ReturnType<SessionEngine['steerMessage']>;
            try {
              res = engine.steerMessage(p.sessionId, p.content, p.attachments);
            } catch (err) {
              await ds.session.stop().catch(() => {});
              throw err;
            }
            await ds.session.stop().catch(() => {});
            return { steeredInPlace: false, ...res };
          }
          if (session?.status === 'running' && ds?.session.steer && (!p.attachments || p.attachments.length === 0)) {
            await ds.session.steer(p.content);
            return { steeredInPlace: true };
          }
          const res = engine.steerMessage(p.sessionId, p.content, p.attachments);
          return { steeredInPlace: false, ...res };
        },
      });
      ctx.registerRpc({
        method: 'queue.edit',
        riskClass: 'write',
        description: 'Edit a queued follow-up prompt',
        inputSchema: z.object({ sessionId: z.string().min(1), itemId: z.string().min(1), content: z.string().min(1) }),
        handler: async (p) => {
          const targetSession = sink.getSession(p.sessionId);
          if (!targetSession) throw new Error(`Session not found: ${p.sessionId}`);
          if (targetSession.status === 'closed') throw new Error(`Session "${p.sessionId}" is closed`);
          if (!p.content.trim()) throw new Error('Queued message content cannot be empty');
          const queuedExists = sink.listQueued(p.sessionId).some((q) => q.id === p.itemId);
          if (!queuedExists) throw new Error(`Queued message not found: ${p.itemId}`);
          const caller = requestPrincipalStorage.getStore();
          if (caller?.kind === 'device' && caller.peerCeiling !== undefined) {
            narrowSessionCeiling(p.sessionId);
          }
          engine.editQueuedMessage(p.sessionId, p.itemId, p.content);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'queue.delete',
        riskClass: 'write',
        description: 'Remove a queued follow-up prompt',
        inputSchema: z.object({ sessionId: z.string().min(1), itemId: z.string().min(1) }),
        handler: async (p) => {
          const deleted = engine.deleteQueuedMessage(p.sessionId, p.itemId);
          return { ok: true, deleted };
        },
      });
      ctx.registerRpc({
        method: 'approval.resolve',
        riskClass: 'admin',
        description: 'Approve or deny a pending policy approval',
        inputSchema: z.object({
          approvalId: z.string().min(1),
          approved: z.boolean(),
          scope: ApprovalScopeSchema.optional(),
          reason: z.string().optional(),
        }),
        handler: async (p) => {
          engine.resolveApproval(p.approvalId, p.approved, {
            ...(p.scope !== undefined ? { scope: p.scope } : {}),
            ...(p.reason !== undefined ? { reason: p.reason } : {}),
          });
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'permissions.setMode',
        riskClass: 'admin',
        description: 'Set active permission mode (ask, jev-decides, plan, just-vibes, yolo)',
        inputSchema: z.object({ mode: PermissionModeSchema }),
        handler: async (p) => {
          sink.setSetting('autonomy.level', permissionModeToAutonomyLevel(p.mode));
          const mode = engine.setPermissionMode(p.mode);
          // Evict cached external driver sessions so CLI permission flags (e.g. --permission-mode plan) never stay stale
          for (const [sid, active] of [...activeDriverSessions.entries()]) {
            if (active.session.driverId !== 'native') {
              if (activeDriverSessions.get(sid) === active) activeDriverSessions.delete(sid);
              await active.session.stop().catch(() => {});
            }
          }
          return { mode };
        },
      });
      ctx.registerRpc({
        method: 'permissions.rules.list',
        riskClass: 'read',
        description: 'List durable permission allow/deny rules',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ rules: policy.listRules() }),
      });
      ctx.registerRpc({
        method: 'permissions.rules.add',
        riskClass: 'admin',
        description: 'Add a remembered permission rule (optionally scoped by commandPrefix or pathPrefix)',
        inputSchema: z.object({
          scope: ApprovalScopeSchema,
          toolName: z.string().min(1),
          action: z.enum(['allow', 'deny']),
          sessionId: z.string().optional(),
          workspaceRoot: z.string().optional(),
          commandPrefix: z.string().min(1).optional(),
          pathPrefix: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          if (p.scope === 'workspace' && !p.workspaceRoot?.trim()) {
            throw new Error('workspace-scoped permission rule requires workspaceRoot');
          }
          if (p.scope === 'session' && !p.sessionId?.trim()) {
            throw new Error('session-scoped permission rule requires sessionId');
          }
          policy.remember({
            scope: p.scope,
            toolName: p.toolName,
            action: p.action,
            ...(p.sessionId ? { sessionId: p.sessionId } : {}),
            ...(p.workspaceRoot ? { workspaceRoot: p.workspaceRoot } : {}),
            ...(p.commandPrefix ? { commandPrefix: p.commandPrefix } : {}),
            ...(p.pathPrefix ? { pathPrefix: p.pathPrefix } : {}),
          });
          return { rules: policy.listRules() };
        },
      });
      ctx.registerRpc({
        method: 'permissions.rules.revoke',
        riskClass: 'admin',
        description: 'Revoke a stored permission rule by ID',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => ({ revoked: policy.revokeRule(p.id) }),
      });
      ctx.registerRpc({
        method: 'permissions.neverRun.list',
        riskClass: 'read',
        description: 'List owner never-run hard-deny shell patterns (enforced even in YOLO mode)',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ patterns: policy.listNeverRunPatterns() }),
      });
      ctx.registerRpc({
        method: 'permissions.neverRun.add',
        riskClass: 'admin',
        description: 'Add an owner never-run hard-deny shell pattern (enforced even in YOLO mode)',
        inputSchema: z.object({ pattern: z.string().trim().min(1).max(200), label: z.string().trim().max(120).optional() }),
        handler: async (p) => {
          const added = policy.addNeverRunPattern({ pattern: p.pattern, ...(p.label ? { label: p.label } : {}) });
          sink.setSetting('permissions.neverRun', policy.listNeverRunPatterns());
          return { pattern: added, patterns: policy.listNeverRunPatterns() };
        },
      });
      ctx.registerRpc({
        method: 'permissions.neverRun.remove',
        riskClass: 'admin',
        description: 'Remove a custom owner never-run pattern by ID',
        inputSchema: z.object({ id: z.string().min(1) }),
        handler: async (p) => {
          const removed = policy.removeNeverRunPattern(p.id);
          if (removed) sink.setSetting('permissions.neverRun', policy.listNeverRunPatterns());
          return { removed, patterns: policy.listNeverRunPatterns() };
        },
      });
      ctx.registerRpc({
        method: 'exposure.list',
        riskClass: 'read',
        description: 'List untrusted external-content exposures recorded for a session',
        inputSchema: z.object({ sessionId: z.string().min(1) }),
        handler: async (p) => ({ sessionId: p.sessionId, exposures: exposure.get(p.sessionId) }),
      });
      ctx.registerRpc({
        method: 'exposure.clear',
        riskClass: 'admin',
        description: 'Explicitly clear untrusted external-content exposure for a session',
        inputSchema: z.object({ sessionId: z.string().min(1) }),
        handler: async (p) => {
          const cleared = exposure.resetOnOwnerTurn(p.sessionId, true);
          policy.taintLedger.clear(p.sessionId);
          policy.clearSemanticCache();
          return { cleared };
        },
      });
      ctx.registerRpc({
        method: 'decision.calibration',
        riskClass: 'read',
        description: 'Inspect configured System One / Jev decision model target and local calibration status',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const record = currentDecisionTarget
            ? findLocalCalibrationRecord(dataDir, [{ endpoint: currentDecisionTarget.endpoint, model: currentDecisionTarget.model }])
            : null;
          return {
            configured: Boolean(currentDecisionTarget),
            target: currentDecisionTarget ?? null,
            calibrated: Boolean(record),
            calibrationRecord: record,
            gateBatteryCount: gateRegistry.list().length,
            platformBatteryCount: platformDecisionRegistry.list().length,
          };
        },
      });
      ctx.registerRpc({
        method: 'decision.drift',
        riskClass: 'read',
        description: 'Summarize recent System One decision log entries and owner override rates',
        inputSchema: z.object({ limit: z.number().int().min(1).max(500).optional() }).optional(),
        handler: async (p) => computeDecisionDrift(p?.limit ?? 100),
      });
      ctx.registerRpc({
        method: 'providers.list',
        riskClass: 'read',
        description: 'List all 50 built-in native model providers and live configuration status',
        inputSchema: z.object({}).optional(),
        handler: async () => ({
          providers: nativeDriver
            ? nativeDriver.listProviders()
            : BUILTIN_PROVIDERS.map((p) => ({ ...p, configured: false })),
        }),
      });
      ctx.registerRpc({
        method: 'drivers.usage',
        riskClass: 'read',
        description: 'Probe live subscription usage/rate-limit windows for external harnesses (generation-cached)',
        inputSchema: z.object({
          driverId: DriverIdSchema.optional(),
          profileId: z.string().min(1).optional(),
          forceRefresh: z.boolean().optional(),
        }).optional(),
        handler: async (p) => {
          const targets = p?.driverId
            ? [drivers.get(p.driverId)].filter((d): d is AgentDriver => Boolean(d && !d.e2eTestingPaused))
            : drivers.list().filter((d) => typeof d.probeUsage === 'function' && !d.e2eTestingPaused);
          const results = await Promise.all(
            targets.map((d) => harnessProviderService.getUsage(d.id, { profileId: p?.profileId, forceRefresh: p?.forceRefresh })),
          );
          return { usage: results };
        },
      });
      ctx.registerRpc({
        method: 'drivers.models',
        riskClass: 'read',
        description: 'Probe live model catalog and reasoning effort levels for a harness driver (generation-cached)',
        inputSchema: z.object({
          driverId: DriverIdSchema,
          profileId: z.string().min(1).optional(),
          forceRefresh: z.boolean().optional(),
        }),
        handler: async (p) => {
          if (p.driverId === 'antigravity') throw new Error(ANTIGRAVITY_TESTING_NOTE);
          const models = await harnessProviderService.getModels(p.driverId, {
            profileId: p.profileId,
            forceRefresh: p.forceRefresh,
          });
          return { driverId: p.driverId, models };
        },
      });
      ctx.registerRpc({
        method: 'drivers.auth.status',
        riskClass: 'read',
        description: 'Probe live CLI harness authentication status (e.g. claude auth status --json / codex account/read)',
        inputSchema: z.object({
          driverId: DriverIdSchema,
          profileId: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          if (p.driverId === 'antigravity') throw new Error(ANTIGRAVITY_TESTING_NOTE);
          return harnessProviderService.authStatus(p.driverId, p.profileId);
        },
      });
      ctx.registerRpc({
        method: 'drivers.auth.start',
        riskClass: 'admin',
        description: 'Start an in-app CLI harness OAuth login flow (e.g. Claude Code claudeai/console/sso)',
        inputSchema: z.object({
          driverId: DriverIdSchema,
          method: z.string().min(1).optional(),
          profileId: z.string().min(1).optional(),
          remote: z.boolean().optional(),
        }),
        handler: async (p) => {
          if (p.driverId === 'antigravity') throw new Error(ANTIGRAVITY_TESTING_NOTE);
          return harnessProviderService.startAuthLogin(p.driverId, {
            method: p.method,
            profileId: p.profileId,
            remote: p.remote,
          });
        },
      });
      ctx.registerRpc({
        method: 'drivers.auth.flow',
        riskClass: 'read',
        description: 'Inspect an in-progress or recently finished CLI harness OAuth login flow snapshot',
        inputSchema: z.object({
          driverId: DriverIdSchema,
          flowId: z.string().min(1),
        }),
        handler: async (p) => {
          if (p.driverId === 'antigravity') throw new Error(ANTIGRAVITY_TESTING_NOTE);
          return { flow: harnessProviderService.getAuthFlow(p.driverId, p.flowId) ?? null };
        },
      });
      ctx.registerRpc({
        method: 'drivers.auth.submitCode',
        riskClass: 'admin',
        description: 'Submit an OAuth authorization code for a remote/code-paste harness login flow',
        inputSchema: z.object({
          driverId: DriverIdSchema,
          flowId: z.string().min(1),
          code: z.string().min(1),
          profileId: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          if (p.driverId === 'antigravity') throw new Error(ANTIGRAVITY_TESTING_NOTE);
          return harnessProviderService.submitAuthCode(p.driverId, p.flowId, p.code, p.profileId);
        },
      });
      ctx.registerRpc({
        method: 'drivers.auth.cancel',
        riskClass: 'admin',
        description: 'Cancel an in-progress CLI harness login flow',
        inputSchema: z.object({
          driverId: DriverIdSchema,
          flowId: z.string().min(1),
        }),
        handler: async (p) => {
          if (p.driverId === 'antigravity') throw new Error(ANTIGRAVITY_TESTING_NOTE);
          return { cancelled: await harnessProviderService.cancelAuthLogin(p.driverId, p.flowId) };
        },
      });
      ctx.registerRpc({
        method: 'drivers.auth.logout',
        riskClass: 'admin',
        description: 'Log out of a CLI harness subscription profile and invalidate cached usage/models',
        inputSchema: z.object({
          driverId: DriverIdSchema,
          profileId: z.string().min(1).optional(),
        }),
        handler: async (p) => {
          if (p.driverId === 'antigravity') throw new Error(ANTIGRAVITY_TESTING_NOTE);
          return harnessProviderService.logoutAuth(p.driverId, p.profileId);
        },
      });
      ctx.registerRpc({
        method: 'tools.list',
        riskClass: 'read',
        description: 'List all registered agent tools (built-in, opt-in modules, and MCP servers)',
        inputSchema: z.object({}).optional(),
        handler: async () => ({
          tools: tools.list().map((t) => ({ name: t.name, riskClass: t.riskClass, description: t.description })),
        }),
      });
      ctx.registerRpc({
        method: 'workspace.files',
        riskClass: 'read',
        description: 'List non-ignored relative file paths under a workspace directory for @file mentions',
        inputSchema: z.object({
          cwd: z.string().min(1),
          query: z.string().optional(),
          limit: z.number().int().min(1).max(400).optional(),
        }),
        handler: async (p) => {
          const root = assertContainedInRegisteredProject(p.cwd, 'workspace.files');
          const maxFiles = p.limit ?? 120;
          const q = (p.query ?? '').trim().toLowerCase();
          const ignore = new Set(['.git', 'node_modules', 'dist', 'dist-types', 'target', '.next', '.turbo', 'build']);
          const out: string[] = [];
          let visited = 0;
          const MAX_VISITED = 5_000;
          const walk = (dir: string, depth: number): void => {
            if (out.length >= maxFiles || visited >= MAX_VISITED || depth > 6) return;
            let entries: string[];
            try { entries = readdirSync(dir); } catch { return; }
            for (const name of entries) {
              if (out.length >= maxFiles || visited >= MAX_VISITED) return;
              visited += 1;
              if (ignore.has(name)) continue;
              const full = join(dir, name);
              let st: ReturnType<typeof lstatSync>;
              try { st = lstatSync(full); } catch { continue; }
              if (st.isSymbolicLink()) continue;
              if (st.isDirectory()) {
                walk(full, depth + 1);
              } else if (st.isFile()) {
                const relPath = relative(root, full).replace(/\\/g, '/');
                if (!q || relPath.toLowerCase().includes(q)) {
                  out.push(relPath);
                }
              }
            }
          };
          walk(root, 0);
          return { files: out };
        },
      });
      ctx.registerRpc({
        method: 'mcp.servers.list',
        riskClass: 'read',
        description: 'List connected out-of-process MCP servers and their pinned tool digests',
        inputSchema: z.object({}).optional(),
        handler: async () => ({
          servers: [...mcpClients.entries()].map(([id, entry]) => {
            let target = '';
            if (entry.client.config.url) {
              try {
                const u = new URL(entry.client.config.url);
                target = `${u.origin}${u.pathname}`;
              } catch {
                target = redactLocalText(entry.client.config.url);
              }
            } else if (entry.client.config.command && entry.client.config.command.length > 0) {
              target = redactLocalText(entry.client.config.command.join(' '));
            }
            return {
              id,
              transport: entry.client.config.transport ?? (entry.client.config.url ? 'http' : 'stdio'),
              target,
              toolCount: entry.toolNames.length,
              tools: entry.toolNames,
              digest: entry.client.getToolsDigest(),
            };
          }),
        }),
      });
      ctx.registerRpc({
        method: 'mcp.servers.add',
        riskClass: 'admin',
        description: 'Connect an out-of-process stdio or HTTP MCP server, persist config, and register its tools',
        inputSchema: z.object({
          id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/),
          transport: z.enum(['stdio', 'http', 'sse']).optional(),
          command: z.array(z.string().min(1)).optional(),
          url: z.string().url().optional(),
          headers: z.record(z.string(), z.string()).optional(),
          env: z.record(z.string(), z.string()).optional(),
          cwd: z.string().optional(),
          useBubblewrap: z.boolean().optional(),
          boundary: z.enum(['host-allowed', 'required']).optional(),
          isolateNetwork: z.boolean().optional(),
          expectedToolsDigest: z.string().optional(),
          replace: z.boolean().optional(),
        }),
        handler: async (p) => connectAndPersistMcpServer(p),
      });
      ctx.registerRpc({
        method: 'mcp.servers.importProjectConfig',
        riskClass: 'admin',
        description: 'Load and connect MCP servers declared in a workspace .mcp.json file',
        inputSchema: z.object({ workspaceRoot: z.string().min(1) }),
        handler: async (p) => {
          const safeRoot = validateWorkspacePath(p.workspaceRoot);
          const cfgPath = assertWithinWorkspace(safeRoot, '.mcp.json');
          if (!existsSync(cfgPath)) return { imported: [], warnings: ['No .mcp.json found in workspace'] };
          const st = statSync(cfgPath);
          if (!st.isFile() || st.size > 256 * 1024) {
            throw new Error('.mcp.json must be a regular file under 256 KB');
          }
          const ProjectMcpConfigSchema = z.object({
            mcpServers: z.record(
              z.string(),
              z.object({
                command: z.string().min(1).optional(),
                args: z.array(z.string()).optional(),
                url: z.string().url().optional(),
                headers: z.record(z.string(), z.string()).optional(),
                env: z.record(z.string(), z.string()).optional(),
              }),
            ).optional(),
          });
          const parsedCfg = ProjectMcpConfigSchema.parse(JSON.parse(readFileSync(cfgPath, 'utf8')));
          const imported: string[] = [];
          const warnings: string[] = [];
          for (const [id, spec] of Object.entries(parsedCfg.mcpServers ?? {})) {
            if (!/^[A-Za-z0-9._-]{1,64}$/.test(id)) {
              warnings.push(`Skipped invalid MCP server ID "${id}"`);
              continue;
            }
            if (mcpClients.has(id)) continue;
            try {
              const command = spec.command ? [spec.command, ...(spec.args ?? [])] : undefined;
              await connectAndPersistMcpServer({
                id,
                transport: spec.url ? 'http' : 'stdio',
                command,
                url: spec.url,
                headers: spec.headers,
                env: spec.env,
                cwd: safeRoot,
                useBubblewrap: true,
              });
              imported.push(id);
            } catch (err) {
              warnings.push(`${id}: ${err instanceof Error ? err.message : String(err)}`);
            }
          }
          return { imported, warnings };
        },
      });
      ctx.registerRpc({
        method: 'mcp.servers.remove',
        riskClass: 'admin',
        description: 'Disconnect an MCP server, remove persisted config & secrets, and unregister its tools',
        inputSchema: z.object({ id: z.string().regex(/^[A-Za-z0-9._-]{1,64}$/) }),
        handler: async (p) => withKeyedLock(mcpServerLocks, p.id, async () => {
          if (daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
            throw new Error('Daemon shutting down');
          }
          const dbDeleted = sink.db.query('DELETE FROM mcp_servers WHERE id = ?').run(p.id).changes > 0;
          const headersDeleted = secrets.delete(`mcp.${p.id}.headers`);
          const envDeleted = secrets.delete(`mcp.${p.id}.env`);
          const oauthDeleted = secrets.delete(mcpOAuthSecretKey(p.id));
          const secretsDeleted = headersDeleted || envDeleted || oauthDeleted;
          const entry = mcpClients.get(p.id);
          if (!entry) return { removed: dbDeleted || secretsDeleted };
          mcpClients.delete(p.id);
          for (const name of entry.toolNames) tools.unregister(name);
          await evictExternalDriverSessionsForMcpChange();
          await entry.client.stop().catch(() => {});
          return { removed: true };
        }),
      });
      ctx.registerRpc({
        method: 'delegate.spawn',
        riskClass: 'write',
        description: 'Spawn a parallel subagent task on a child session tracked in Fleet',
        inputSchema: z.object({
          projectId: z.string().min(1),
          parentSessionId: z.string().optional(),
          title: z.string().trim().min(1),
          prompt: z.string().trim().min(1),
          driverId: DriverIdSchema.optional(),
          model: z.string().optional(),
        }),
        handler: async (p) => {
          const spawned = spawnDelegatedSession(p);
          return { sessionId: spawned.sessionId, turnId: spawned.turnId };
        },
      });
      ctx.registerRpc({
        method: 'providers.discoverModels',
        riskClass: 'network',
        description: 'Query live /models endpoint for a provider and return available model IDs',
        inputSchema: z.object({ providerId: z.string().min(1) }),
        handler: async (p) => ({
          providerId: p.providerId,
          models: nativeDriver ? await nativeDriver.discoverProviderModels(p.providerId) : [],
        }),
      });
      ctx.registerRpc({
        method: 'models.catalog',
        riskClass: 'read',
        description: 'Return unified model catalog merged from live provider discovery, models.dev cache, and built-in defaults',
        inputSchema: z.object({
          providerId: z.string().min(1).optional(),
          includeUnconfigured: z.boolean().optional(),
        }).optional(),
        handler: async (p) => {
          if (!nativeDriver) {
            return {
              models: [],
              fetchedAt: null,
              stale: false,
              sources: { modelsDev: 0, liveProviders: 0, builtin: 0 },
              reports: [],
            };
          }
          return nativeDriver.modelCatalog.getSnapshot({
            ...(p?.providerId ? { providerId: p.providerId } : {}),
            ...(p?.includeUnconfigured !== undefined ? { includeUnconfigured: p.includeUnconfigured } : {}),
          });
        },
      });
      ctx.registerRpc({
        method: 'models.refresh',
        riskClass: 'network',
        description: 'Refresh live models from models.dev, all configured providers, and local OpenAI-compatible runtimes',
        inputSchema: z.object({
          force: z.boolean().optional(),
          providerId: z.string().min(1).optional(),
          includeModelsDev: z.boolean().optional(),
        }).optional(),
        handler: async (p) => {
          if (!nativeDriver) {
            return {
              models: [],
              fetchedAt: null,
              stale: false,
              sources: { modelsDev: 0, liveProviders: 0, builtin: 0 },
              reports: [],
              refreshedProviders: 0,
              added: 0,
              removed: 0,
              modelsDevStatus: 'unavailable' as const,
            };
          }
          return nativeDriver.modelCatalog.refresh({
            ...(p?.force !== undefined ? { force: p.force } : {}),
            ...(p?.providerId ? { providerId: p.providerId } : {}),
            ...(p?.includeModelsDev !== undefined ? { includeModelsDev: p.includeModelsDev } : {}),
          });
        },
      });
      ctx.registerRpc({
        method: 'providers.discoverLocal',
        riskClass: 'read',
        description: 'Open local runtime discovery across loopback OpenAI-compatible servers (defaults + custom endpoints) for both main LLMs and local System One models',
        inputSchema: z.object({
          timeoutMs: z.number().int().min(250).max(10_000).optional(),
          includeDefaults: z.boolean().optional(),
          extraEndpoints: z.array(z.object({
            id: z.string().optional(),
            displayName: z.string().optional(),
            baseUrl: z.string().url(),
          })).max(24).optional(),
        }).optional(),
        handler: async (p) => {
          if (Array.isArray(p?.extraEndpoints) && p.extraEndpoints.length > 0) {
            const caller = requestPrincipalStorage.getStore();
            if (
              caller?.kind === 'device'
              && !caller.scopes.includes('admin')
              && !caller.scopes.includes('network')
            ) {
              throw new Error('Forbidden: providers.discoverLocal with extraEndpoints requires owner, admin, or network scope');
            }
          }
          // Also include any custom endpoints saved in daemon settings (`providers.localEndpoints`) or `decision.baseUrl`
          const savedExtras = sink.getSetting<unknown>('providers.localEndpoints', []);
          const extraEndpoints: Array<{ readonly id?: string | undefined; readonly displayName?: string | undefined; readonly baseUrl: string }> = [
            ...(p?.extraEndpoints ?? []),
          ];
          if (Array.isArray(savedExtras)) {
            for (const entry of savedExtras) {
              if (typeof entry === 'string' && entry.trim()) {
                extraEndpoints.push({ baseUrl: entry.trim() });
              } else if (entry && typeof entry === 'object' && typeof (entry as Record<string, unknown>)['baseUrl'] === 'string') {
                const rec = entry as Record<string, unknown>;
                extraEndpoints.push({
                  ...(typeof rec['id'] === 'string' ? { id: rec['id'] } : {}),
                  ...(typeof rec['displayName'] === 'string' ? { displayName: rec['displayName'] } : {}),
                  baseUrl: (rec['baseUrl'] as string).trim(),
                });
              }
            }
          }
          if (currentDecisionTarget?.endpoint && endpointKind(currentDecisionTarget.endpoint) === 'local') {
            extraEndpoints.push({
              id: 'decision-target',
              displayName: 'Configured Local Decision Target',
              baseUrl: currentDecisionTarget.endpoint,
            });
          }
          return {
            runtimes: await discoverLocalOpenAiRuntimes({
              timeoutMs: p?.timeoutMs,
              includeDefaults: p?.includeDefaults,
              extraEndpoints,
            }),
          };
        },
      });
      const buildAutonomyFallbackMeta = (configuredLevel: AutonomyLevel) => {
        const decisionModelAvailable = Boolean(currentJudgmentPort);
        const requiresDecisionModel = configuredLevel === 'medium' || configuredLevel === 'high';
        const fallbackActive = requiresDecisionModel && !decisionModelAvailable;
        const effectiveLevel: AutonomyLevel = fallbackActive ? 'low' : configuredLevel;
        return {
          configuredLevel,
          effectiveLevel,
          decisionModelAvailable,
          fallbackActive,
          ...(fallbackActive
            ? {
                fallbackReason:
                  'No decision model configured; running at highest model-free autonomy (low / HITL)',
              }
            : {}),
        };
      };
      ctx.registerRpc({
        method: 'autonomy.get',
        riskClass: 'read',
        description: 'Get the active Autonomy Slider level (off|low|medium|high|max|yolo) and full slider specification',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const saved = sink.getSetting<unknown>('autonomy.level', null);
          const mode = sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides');
          const level: AutonomyLevel =
            typeof saved === 'string' && AutonomyLevelSchema.safeParse(saved).success
              ? (saved as AutonomyLevel)
              : permissionModeToAutonomyLevel(mode);
          const fallbackMeta = buildAutonomyFallbackMeta(level);
          return {
            level,
            ...fallbackMeta,
            spec: getAutonomyLevelSpec(level),
            effectiveSpec: getAutonomyLevelSpec(fallbackMeta.effectiveLevel),
            levels: AUTONOMY_LEVEL_SPECS,
            permissionMode: mode,
          };
        },
      });
      ctx.registerRpc({
        method: 'autonomy.set',
        riskClass: 'admin',
        description: 'Set the unified Autonomy Slider level (off|low|medium|high|max|yolo) and sync permission mode',
        inputSchema: z.object({ level: z.string().min(1) }),
        handler: async (p) => {
          const parsed = parseAutonomyLevel(p.level);
          if (!parsed) throw new Error('autonomy.set level must be one of off, low, medium, high, max, yolo');
          const spec = getAutonomyLevelSpec(parsed);
          engine.setPermissionMode(spec.permissionMode, parsed);
          for (const [sid, active] of [...activeDriverSessions.entries()]) {
            if (active.session.driverId !== 'native') {
              if (activeDriverSessions.get(sid) === active) activeDriverSessions.delete(sid);
              await active.session.stop().catch(() => {});
            }
          }
          const fallbackMeta = buildAutonomyFallbackMeta(parsed);
          return {
            ok: true,
            level: parsed,
            ...fallbackMeta,
            spec,
            effectiveSpec: getAutonomyLevelSpec(fallbackMeta.effectiveLevel),
            permissionMode: spec.permissionMode,
          };
        },
      });
      ctx.registerRpc({
        method: 'auth.deviceFlow.start',
        riskClass: 'admin',
        description: 'Initiate an RFC 8628 OAuth 2.0 Device Authorization Grant flow (e.g. GitHub Copilot / GitHub Enterprise / OpenAI)',
        inputSchema: z.union([
          z.object({
            provider: z.enum(['github-copilot']),
            domain: z.string().min(1).optional(),
            scope: z.string().optional(),
          }),
          z.object({
            deviceAuthUrl: z.string().url(),
            clientId: z.string().min(1),
            scope: z.string().optional(),
          }),
        ]),
        handler: async (p) => {
          if ('provider' in p && p.provider === 'github-copilot') {
            return startCopilotDeviceAuth({ domain: p.domain });
          }
          return startDeviceCodeOAuth(p as { deviceAuthUrl: string; clientId: string; scope?: string });
        },
      });
      ctx.registerRpc({
        method: 'auth.deviceFlow.poll',
        riskClass: 'admin',
        description: 'Poll an RFC 8628 OAuth 2.0 Device Authorization Grant and store the resulting provider token encrypted at rest',
        inputSchema: z.union([
          z.object({
            provider: z.enum(['github-copilot']),
            domain: z.string().min(1).optional(),
            deviceCode: z.string().min(1),
          }),
          z.object({
            tokenUrl: z.string().url(),
            clientId: z.string().min(1),
            deviceCode: z.string().min(1),
            secretKey: z.string().min(1).optional(),
          }),
        ]),
        handler: async (p) => {
          if ('provider' in p) {
            const res = await pollCopilotDeviceAuth({ domain: p.domain, deviceCode: p.deviceCode });
            if (res.status === 'authorized') {
              const targetKey = 'GITHUB_COPILOT_TOKEN';
              const valueToStore = res.domain !== 'github.com'
                ? JSON.stringify({ token: res.accessToken, domain: res.domain })
                : res.accessToken;
              secrets.set(targetKey, valueToStore, 'daemon-needed');
              nativeDriver?.providerHealth.clearProvider('github-copilot');
              return { status: 'authorized' as const, storedKey: targetKey, domain: res.domain };
            }
            return res;
          }
          const res = await pollDeviceCodeOAuth(p);
          if (res.status === 'authorized') {
            const targetKey = p.secretKey ?? 'GITHUB_COPILOT_TOKEN';
            secrets.set(targetKey, res.accessToken, 'daemon-needed');
            nativeDriver?.providerHealth.clearAll();
            return { status: 'authorized' as const, storedKey: targetKey };
          }
          return res;
        },
      });
      ctx.registerRpc({
        method: 'auth.subscription.start',
        riskClass: 'admin',
        description: 'Start a subscription OAuth sign-in flow (OpenAI ChatGPT/Codex PKCE + local callback, GitHub Copilot device flow, or Claude Code / Codex CLI harness)',
        inputSchema: z.object({
          provider: z.enum(['openai-codex', 'github-copilot', 'claude-code', 'codex']),
          domain: z.string().min(1).optional(),
          remote: z.boolean().optional(),
        }),
        handler: async (p) => {
          const flowId = `sub_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
          if (p.provider === 'openai-codex') {
            // Release any prior pending OpenAI Codex callback listener on port 1455 so retries never hit EADDRINUSE or stale state
            for (const [oldId, oldRec] of activeSubscriptionFlows.entries()) {
              if (oldRec.provider === 'openai-codex') {
                if (oldRec.status === 'pending') {
                  oldRec.status = 'cancelled';
                  oldRec.message = 'Superseded by a newer sign-in attempt.';
                }
                cleanupSubscriptionFlow(oldId);
              }
            }
            const pkce = createOpenAiCodexPkceFlow();
            const rec: {
              readonly flowId: string;
              readonly provider: 'openai-codex';
              readonly kind: 'pkce';
              status: 'pending' | 'authorized' | 'error' | 'expired' | 'cancelled';
              message?: string | undefined;
              authorizationUrl: string;
              redirectUri: string;
              localCallbackListening: boolean;
              readonly expiresAt: number;
              readonly state: string;
              readonly codeVerifier: string;
              callbackServers?: Array<{ stop: (closeActive?: boolean) => void }> | undefined;
              callbackStopTimer?: ReturnType<typeof setTimeout> | undefined;
              timeoutTimer?: ReturnType<typeof setTimeout> | undefined;
            } = {
              flowId,
              provider: 'openai-codex',
              kind: 'pkce',
              status: 'pending',
              authorizationUrl: pkce.authorizationUrl,
              redirectUri: pkce.redirectUri,
              localCallbackListening: false,
              expiresAt: pkce.expiresAt,
              state: pkce.state,
              codeVerifier: pkce.codeVerifier,
            };
            // Bind dual-stack loopback listeners (127.0.0.1:1455 + [::1]:1455) so `http://localhost:1455/auth/callback`
            // works in every browser regardless of IPv4 vs IPv6 localhost resolution (falls back to paste if port busy).
            if (!p.remote) {
              let handlingCallback = false;
              const handleOAuthCallback = async (req: Request): Promise<Response> => {
                const url = new URL(req.url);
                if (url.pathname === '/favicon.ico') {
                  return new Response(null, { status: 204, headers: { connection: 'close' } });
                }
                if (url.pathname !== '/auth/callback') {
                  return new Response('Not found', { status: 404, headers: { connection: 'close' } });
                }
                if (rec.status === 'authorized') {
                  return new Response(
                    '<!doctype html><html><body style="font-family:sans-serif;padding:32px;background:#111;color:#eee"><h2>Signed in to GoodVibes</h2><p>OpenAI ChatGPT / Codex subscription connected. You can close this browser tab.</p></body></html>',
                    { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' } },
                  );
                }
                if (handlingCallback) {
                  return new Response(
                    '<!doctype html><html><body style="font-family:sans-serif;padding:32px;background:#111;color:#eee"><h2>Completing sign-in…</h2><p>GoodVibes is finishing your OpenAI ChatGPT / Codex sign-in. You can return to GoodVibes.</p></body></html>',
                    { status: 202, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' } },
                  );
                }
                handlingCallback = true;
                try {
                  const parsed = parseOpenAiCodexCallbackInput(url.toString(), rec.state);
                  const bundle = await exchangeOpenAiCodexAuthCode({
                    code: parsed.code,
                    codeVerifier: rec.codeVerifier,
                    redirectUri: rec.redirectUri,
                  });
                  secrets.set('OPENAI_CODEX_ACCESS_TOKEN', bundle.accessToken, 'daemon-needed');
                  if (bundle.refreshToken) {
                    secrets.set('OPENAI_CODEX_REFRESH_TOKEN', bundle.refreshToken, 'daemon-needed');
                  }
                  nativeDriver?.providerHealth.clearProvider('openai-codex');
                  rec.status = 'authorized';
                  rec.message = 'Signed in to OpenAI ChatGPT / Codex subscription.';
                  void nativeDriver?.modelCatalog.refresh({ force: true, providerId: 'openai-codex' }).catch(() => {});
                  cleanupSubscriptionFlow(flowId, { graceful: true });
                  return new Response(
                    '<!doctype html><html><body style="font-family:sans-serif;padding:32px;background:#111;color:#eee"><h2>Signed in to GoodVibes</h2><p>OpenAI ChatGPT / Codex subscription connected. You can close this browser tab.</p></body></html>',
                    { status: 200, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' } },
                  );
                } catch (err) {
                  const msg = err instanceof Error ? err.message : String(err);
                  rec.status = 'error';
                  rec.message = msg;
                  cleanupSubscriptionFlow(flowId, { graceful: true });
                  return new Response(
                    `<!doctype html><html><body style="font-family:sans-serif;padding:32px;background:#111;color:#f88"><h2>Sign-in failed</h2><p>${msg.replace(/</g, '&lt;')}</p></body></html>`,
                    { status: 400, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', connection: 'close' } },
                  );
                } finally {
                  handlingCallback = false;
                }
              };
              const bound = bindDualStackLoopbackCallbackServer(1455, handleOAuthCallback);
              if (bound.servers.length > 0) {
                rec.callbackServers = bound.servers;
                rec.localCallbackListening = true;
              } else {
                rec.localCallbackListening = false;
              }
            }
            rec.timeoutTimer = setTimeout(() => {
              if (rec.status === 'pending') {
                rec.status = 'expired';
                rec.message = 'Sign-in flow expired; restart to try again.';
              }
              cleanupSubscriptionFlow(flowId);
            }, 10 * 60 * 1000);
            (rec.timeoutTimer as unknown as { unref?: () => void }).unref?.();
            activeSubscriptionFlows.set(flowId, rec);
            return {
              flowId,
              provider: rec.provider,
              kind: rec.kind,
              status: rec.status,
              authorizationUrl: rec.authorizationUrl,
              redirectUri: rec.redirectUri,
              localCallbackListening: rec.localCallbackListening,
              expiresInSec: 600,
            };
          }

          if (p.provider === 'github-copilot') {
            const flow = await startCopilotDeviceAuth({ domain: p.domain });
            activeSubscriptionFlows.set(flowId, {
              flowId,
              provider: 'github-copilot',
              kind: 'device-code',
              status: 'pending',
              verificationUri: flow.verificationUri,
              userCode: flow.userCode,
              deviceCode: flow.deviceCode,
              domain: p.domain,
              expiresAt: Date.now() + flow.expiresInSec * 1000,
            });
            return {
              flowId,
              provider: 'github-copilot' as const,
              kind: 'device-code' as const,
              status: 'pending' as const,
              verificationUri: flow.verificationUri,
              userCode: flow.userCode,
              intervalSec: flow.intervalSec,
              expiresInSec: flow.expiresInSec,
            };
          }

          const started = await harnessProviderService.startAuthLogin(p.provider, { remote: p.remote });
          activeSubscriptionFlows.set(flowId, {
            flowId,
            provider: p.provider,
            kind: 'harness',
            status: started.status === 'succeeded' ? 'authorized' : started.status === 'failed' ? 'error' : 'pending',
            authorizationUrl: started.authUrl,
            message: started.error,
            harnessFlowId: started.flowId,
            expiresAt: Date.now() + 10 * 60 * 1000,
          });
          return {
            flowId,
            provider: p.provider,
            kind: 'harness' as const,
            status: started.status === 'succeeded' ? 'authorized' : started.status === 'failed' ? 'error' : 'pending',
            authorizationUrl: started.authUrl,
            message: started.error,
            expiresInSec: 600,
          };
        },
      });
      ctx.registerRpc({
        method: 'auth.subscription.status',
        riskClass: 'admin',
        description: 'Poll or read the live state of an active subscription OAuth sign-in flow',
        inputSchema: z.object({ flowId: z.string().min(1) }),
        handler: async (p) => {
          const rec = activeSubscriptionFlows.get(p.flowId);
          if (!rec) {
            return { flowId: p.flowId, status: 'expired' as const, message: 'Sign-in flow not found or expired.' };
          }
          if (rec.status === 'pending' && Date.now() > rec.expiresAt) {
            rec.status = 'expired';
            rec.message = 'Sign-in flow expired.';
            cleanupSubscriptionFlow(p.flowId);
          }
          if (rec.status === 'pending' && rec.kind === 'device-code' && rec.deviceCode) {
            const polled = await pollCopilotDeviceAuth({ domain: rec.domain, deviceCode: rec.deviceCode }).catch((err) => ({
              status: 'error' as const,
              error: err instanceof Error ? err.message : String(err),
            }));
            if (polled.status === 'authorized') {
              const targetKey = 'GITHUB_COPILOT_TOKEN';
              const valueToStore = polled.domain !== 'github.com'
                ? JSON.stringify({ token: polled.accessToken, domain: polled.domain })
                : polled.accessToken;
              secrets.set(targetKey, valueToStore, 'daemon-needed');
              nativeDriver?.providerHealth.clearProvider('github-copilot');
              rec.status = 'authorized';
              rec.message = 'Signed in to GitHub Copilot.';
              void nativeDriver?.modelCatalog.refresh({ force: true, providerId: 'github-copilot' }).catch(() => {});
            } else if (polled.status === 'error') {
              rec.status = 'error';
              rec.message = polled.error || 'GitHub Copilot sign-in failed.';
            }
          } else if (rec.status === 'pending' && rec.kind === 'harness' && rec.harnessFlowId && (rec.provider === 'claude-code' || rec.provider === 'codex')) {
            const snap = harnessProviderService.getAuthFlow(rec.provider, rec.harnessFlowId);
            if (snap) {
              if (snap.authUrl) rec.authorizationUrl = snap.authUrl;
              if (snap.status === 'succeeded') {
                rec.status = 'authorized';
                rec.message = `Signed in to ${rec.provider}.`;
              } else if (snap.status === 'failed') {
                rec.status = 'error';
                rec.message = snap.error ?? 'Sign-in failed.';
              } else if (snap.status === 'cancelled') {
                rec.status = 'cancelled';
                rec.message = 'Sign-in cancelled.';
              }
            }
          }
          return {
            flowId: rec.flowId,
            provider: rec.provider,
            kind: rec.kind,
            status: rec.status,
            ...(rec.message ? { message: rec.message } : {}),
            ...(rec.authorizationUrl ? { authorizationUrl: rec.authorizationUrl } : {}),
            ...(rec.verificationUri ? { verificationUri: rec.verificationUri } : {}),
            ...(rec.userCode ? { userCode: rec.userCode } : {}),
            ...(rec.localCallbackListening !== undefined ? { localCallbackListening: rec.localCallbackListening } : {}),
          };
        },
      });
      ctx.registerRpc({
        method: 'auth.subscription.complete',
        riskClass: 'admin',
        description: 'Complete a subscription OAuth flow by submitting a pasted callback URL or authorization code',
        inputSchema: z.object({
          flowId: z.string().min(1),
          codeOrUrl: z.string().min(1),
        }),
        handler: async (p) => {
          const rec = activeSubscriptionFlows.get(p.flowId);
          if (!rec) throw new Error('Sign-in flow not found or expired');
          if (rec.kind === 'pkce' && rec.provider === 'openai-codex' && rec.state && rec.codeVerifier) {
            const parsed = parseOpenAiCodexCallbackInput(p.codeOrUrl, rec.state);
            const bundle = await exchangeOpenAiCodexAuthCode({
              code: parsed.code,
              codeVerifier: rec.codeVerifier,
              redirectUri: rec.redirectUri,
            });
            secrets.set('OPENAI_CODEX_ACCESS_TOKEN', bundle.accessToken, 'daemon-needed');
            if (bundle.refreshToken) {
              secrets.set('OPENAI_CODEX_REFRESH_TOKEN', bundle.refreshToken, 'daemon-needed');
            }
            nativeDriver?.providerHealth.clearProvider('openai-codex');
            rec.status = 'authorized';
            rec.message = 'Signed in to OpenAI ChatGPT / Codex subscription.';
            cleanupSubscriptionFlow(p.flowId);
            void nativeDriver?.modelCatalog.refresh({ force: true, providerId: 'openai-codex' }).catch(() => {});
            return { status: 'authorized' as const, provider: rec.provider, message: rec.message };
          }
          if (rec.kind === 'harness' && rec.harnessFlowId && (rec.provider === 'claude-code' || rec.provider === 'codex')) {
            const res = await harnessProviderService.submitAuthCode(rec.provider, rec.harnessFlowId, p.codeOrUrl.trim());
            rec.status = res.status === 'succeeded' ? 'authorized' : res.status === 'failed' ? 'error' : 'pending';
            rec.message = res.error ?? (rec.status === 'authorized' ? `Signed in to ${rec.provider}.` : undefined);
            return { status: rec.status, provider: rec.provider, ...(rec.message ? { message: rec.message } : {}) };
          }
          throw new Error(`Flow "${p.flowId}" does not accept manual code completion`);
        },
      });
      ctx.registerRpc({
        method: 'auth.subscription.cancel',
        riskClass: 'admin',
        description: 'Cancel an active subscription OAuth sign-in flow and close any callback listener',
        inputSchema: z.object({ flowId: z.string().min(1) }),
        handler: async (p) => {
          const rec = activeSubscriptionFlows.get(p.flowId);
          if (!rec) return { cancelled: false };
          rec.status = 'cancelled';
          cleanupSubscriptionFlow(p.flowId);
          if (rec.kind === 'harness' && rec.harnessFlowId && (rec.provider === 'claude-code' || rec.provider === 'codex')) {
            await harnessProviderService.cancelAuthLogin(rec.provider, rec.harnessFlowId).catch(() => {});
          }
          activeSubscriptionFlows.delete(p.flowId);
          return { cancelled: true };
        },
      });
      ctx.registerRpc({
        method: 'auth.subscription.logout',
        riskClass: 'admin',
        description: 'Sign out of a subscription provider and remove stored encrypted tokens',
        inputSchema: z.object({
          provider: z.enum(['openai-codex', 'github-copilot', 'claude-code', 'codex']),
        }),
        handler: async (p) => {
          if (p.provider === 'openai-codex') {
            secrets.delete('OPENAI_CODEX_ACCESS_TOKEN');
            secrets.delete('OPENAI_CODEX_REFRESH_TOKEN');
            nativeDriver?.providerHealth.clearProvider('openai-codex');
            return { loggedOut: true, provider: p.provider };
          }
          if (p.provider === 'github-copilot') {
            secrets.delete('GITHUB_COPILOT_TOKEN');
            nativeDriver?.providerHealth.clearProvider('github-copilot');
            return { loggedOut: true, provider: p.provider };
          }
          await harnessProviderService.logoutAuth(p.provider);
          return { loggedOut: true, provider: p.provider };
        },
      });
      ctx.registerRpc({
        method: 'drivers.status',
        riskClass: 'read',
        description: 'Probe status of all registered AgentDrivers',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const statuses = await drivers.probeAll();
          sink.setDriverStatuses(statuses);
          return { drivers: statuses };
        },
      });
      ctx.registerRpc({
        method: 'drivers.setDefault',
        riskClass: 'admin',
        description: 'Set the default driver for unmapped providers (recommended: native)',
        inputSchema: z.object({ driverId: DriverIdSchema }),
        handler: async (p) => {
          if (p.driverId === 'antigravity') throw new Error(ANTIGRAVITY_TESTING_NOTE);
          return { defaultDriver: engine.setDefaultDriver(p.driverId) };
        },
      });
      ctx.registerRpc({
        method: 'drivers.setProvider',
        riskClass: 'admin',
        description: 'Map a provider family (anthropic, openai, google, meta) to a concurrent CLI harness',
        inputSchema: z.object({ provider: z.string().min(1), driverId: DriverIdSchema }),
        handler: async (p) => {
          if (p.driverId === 'antigravity') throw new Error(ANTIGRAVITY_TESTING_NOTE);
          const canonical = assertProviderDriverCompatible(p.provider, p.driverId);
          return { providerDrivers: engine.setProviderDriver(canonical, p.driverId) };
        },
      });
      ctx.registerRpc({
        method: 'settings.get',
        riskClass: 'read',
        description: 'Read a daemon setting',
        inputSchema: z.object({ key: z.string().min(1) }),
        handler: async (p) => ({
          key: p.key,
          exists: sink.hasSetting(p.key),
          value: sink.getSetting<unknown>(p.key, null),
        }),
      });
      ctx.registerRpc({
        method: 'settings.delete',
        riskClass: 'admin',
        description: 'Remove a persisted daemon setting so its built-in default applies',
        inputSchema: z.object({ key: z.string().min(1) }),
        handler: async (p) => {
          if (p.key === 'permissions.neverRun') {
            throw new Error('Use permissions.neverRun.remove to modify never-run patterns');
          }
          if (p.key.startsWith('session.overrides.')) {
            throw new Error('session.overrides.* must be updated via session.setOverrides');
          }
          const deleted = sink.deleteSetting(p.key);
          if (p.key === 'permissions.mode') {
            sink.deleteSetting('autonomy.level');
          } else if (p.key === 'autonomy.level') {
            sink.deleteSetting('permissions.mode');
          }
          if (p.key === 'permissions.mode' || p.key === 'autonomy.level') {
            for (const [sid, active] of [...activeDriverSessions.entries()]) {
              if (active.session.driverId !== 'native') {
                if (activeDriverSessions.get(sid) === active) activeDriverSessions.delete(sid);
                await active.session.stop().catch(() => {});
              }
            }
          }
          if (p.key === 'update.releasesUrl') {
            if (autoUpdater.isEnabled()) {
              autoUpdater.start();
            } else {
              autoUpdater.pause();
            }
          }
          if (p.key.startsWith('decision.')) {
            policy.setJevEvaluator(buildJevEvaluator());
            policy.setTaintPort(currentJudgmentPort);
          }
          notifySettingChanged(p.key, undefined);
          if (p.key.startsWith('remote.relay')) {
            await reconcileRelayReachability();
          }
          sink.commit([{
            event: {
              type: 'settings.updated',
              permissionMode: sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
              autonomyLevel: sink.getAutonomyLevel(),
              defaultDriver: sink.getSetting<DriverId>('drivers.default', 'native'),
              providerDrivers: sink.getSetting<Record<string, DriverId>>('drivers.providers', {}),
            },
          }]);
          return { ok: true, deleted };
        },
      });
      ctx.registerRpc({
        method: 'settings.set',
        riskClass: 'admin',
        description: 'Write a validated daemon setting and broadcast settings.updated',
        inputSchema: z.object({ key: z.string().min(1), value: z.unknown().refine((v) => v !== undefined, 'value is required') }),
        handler: async (p) => {
          if (p.key === 'modules.enabled' && (!Array.isArray(p.value) || !p.value.every((v) => typeof v === 'string'))) {
            throw new Error('modules.enabled must be an array of module IDs');
          }
          if (p.key === 'autonomy.level') {
            const parsed = typeof p.value === 'string' ? parseAutonomyLevel(p.value) : undefined;
            if (!parsed) throw new Error('autonomy.level must be one of off, low, medium, high, max, yolo');
            engine.setPermissionMode(autonomyLevelToPermissionMode(parsed), parsed);
            for (const [sid, active] of [...activeDriverSessions.entries()]) {
              if (active.session.driverId !== 'native') {
                if (activeDriverSessions.get(sid) === active) activeDriverSessions.delete(sid);
                await active.session.stop().catch(() => {});
              }
            }
            notifySettingChanged(p.key, parsed);
            return { ok: true };
          }
          if (p.key === 'permissions.mode') {
            const parsed = PermissionModeSchema.safeParse(p.value);
            if (!parsed.success) throw new Error('permissions.mode must be one of ask, jev-decides, plan, just-vibes, yolo');
            sink.setSetting('autonomy.level', permissionModeToAutonomyLevel(parsed.data));
            engine.setPermissionMode(parsed.data);
            for (const [sid, active] of [...activeDriverSessions.entries()]) {
              if (active.session.driverId !== 'native') {
                if (activeDriverSessions.get(sid) === active) activeDriverSessions.delete(sid);
                await active.session.stop().catch(() => {});
              }
            }
            notifySettingChanged(p.key, parsed.data);
            return { ok: true };
          }
          if (p.key === 'drivers.default') {
            const parsed = DriverIdSchema.safeParse(p.value);
            if (!parsed.success) throw new Error('Invalid drivers.default driver ID');
            if (parsed.data === 'antigravity' && !(options.customDrivers && options.customDrivers.some((d) => d.id === 'antigravity'))) {
              throw new Error(ANTIGRAVITY_TESTING_NOTE);
            }
            engine.setDefaultDriver(parsed.data);
            notifySettingChanged(p.key, parsed.data);
            return { ok: true };
          }
          let valueToStore: unknown = p.value;
          if (p.key === 'drivers.providers') {
            if (!p.value || typeof p.value !== 'object' || Array.isArray(p.value)) {
              throw new Error('drivers.providers must be a map of provider -> driverId');
            }
            const allowStubAgy = Boolean(options.customDrivers && options.customDrivers.some((d) => d.id === 'antigravity'));
            const canonicalMap: Record<string, DriverId> = {};
            for (const [prov, val] of Object.entries(p.value as Record<string, unknown>)) {
              const parsed = DriverIdSchema.safeParse(val);
              if (!parsed.success) throw new Error(`Invalid driverId for provider "${prov}"`);
              if (parsed.data === 'antigravity' && !allowStubAgy) {
                throw new Error(ANTIGRAVITY_TESTING_NOTE);
              }
              const canonical = assertProviderDriverCompatible(prov, parsed.data);
              canonicalMap[canonical] = parsed.data;
            }
            valueToStore = canonicalMap;
          }
          if (p.key === 'permissions.neverRun') {
            throw new Error('Use permissions.neverRun.add / permissions.neverRun.remove to modify never-run patterns');
          }
          if (p.key === 'model.default') {
            if (p.value !== null && typeof p.value !== 'string') {
              throw new Error('model.default must be a string or null');
            }
            const nextDefault = engine.setDefaultModel(p.value);
            notifySettingChanged(p.key, nextDefault);
            return { ok: true };
          }
          if (p.key === 'model.reasoningEffort') {
            const parsed = ReasoningEffortSchema.safeParse(p.value);
            if (!parsed.success) throw new Error('model.reasoningEffort must be one of none, low, medium, high, max');
          }
          if (p.key === 'decision.baseUrl' || p.key === 'decision.lowStakesBaseUrl') {
            if (p.value !== null && typeof p.value !== 'string') {
              throw new Error(`${p.key} must be a string or null`);
            }
            if (typeof p.value === 'string' && p.value.trim()) {
              await assertSafeServiceBaseUrlResolved(p.value.trim(), p.key);
            }
          }
          if (p.key === 'decision.model') {
            if (p.value !== null && typeof p.value !== 'string') {
              throw new Error('decision.model must be a string or null');
            }
          }
          if (p.key === 'decision.fallbacks') {
            if (!Array.isArray(p.value)) throw new Error('decision.fallbacks must be an array');
            for (const entry of p.value) {
              if (!entry || typeof entry !== 'object' || typeof (entry as Record<string, unknown>)['baseUrl'] !== 'string') {
                throw new Error('Each decision.fallbacks entry must include a string baseUrl');
              }
              await assertSafeServiceBaseUrlResolved(((entry as Record<string, unknown>)['baseUrl'] as string).trim(), 'decision.fallbacks[].baseUrl');
            }
          }
          if (p.key.startsWith('session.overrides.')) {
            throw new Error('session.overrides.* must be updated via session.setOverrides');
          }
          if (p.key === 'remote.trustProxy' && typeof p.value !== 'boolean') {
            throw new Error('remote.trustProxy must be a boolean');
          }
          if (p.key === 'remote.relayEnabled' && typeof p.value !== 'boolean') {
            throw new Error('remote.relayEnabled must be a boolean');
          }
          if (p.key === 'remote.relayLabel' && p.value !== null && typeof p.value !== 'string') {
            throw new Error('remote.relayLabel must be a string or null');
          }
          if (p.key === 'remote.relayUrl') {
            if (p.value !== null && typeof p.value !== 'string') {
              throw new Error('remote.relayUrl must be a string or null');
            }
            if (typeof p.value === 'string' && p.value.trim()) {
              validateRelayUrl(p.value.trim(), { allowLoopback: options.relayAllowLoopback === true });
            }
          }
          if (p.key === 'remote.stepUpRpId' && p.value !== null && typeof p.value !== 'string') {
            throw new Error('remote.stepUpRpId must be a string or null');
          }
          if (p.key === 'remote.requireStepUpForMutations') {
            if (typeof p.value !== 'boolean') {
              throw new Error('remote.requireStepUpForMutations must be a boolean');
            }
            if (p.value === true) {
              if (!remoteAccessService) {
                throw new Error('Refused enabling remote.requireStepUpForMutations while mod-remote-access is disabled.');
              }
              const admission = remoteAccessService.stepUp.admitStepUpRequirement(true);
              if (!admission.admitted) {
                throw new Error(admission.reason);
              }
            }
          }
          if (p.key === 'remote.allowedOrigins') {
            if (!Array.isArray(p.value) || !p.value.every((v) => typeof v === 'string')) {
              throw new Error('remote.allowedOrigins must be an array of origin strings');
            }
            for (const entry of p.value) {
              if (!isValidWildcardOriginPattern(entry)) {
                throw new Error(`Overbroad wildcard origin refused: "${entry}"`);
              }
            }
          }
          if (p.key === 'update.releasesUrl') {
            if (p.value !== null && typeof p.value !== 'string') {
              throw new Error('update.releasesUrl must be a string or null');
            }
            if (typeof p.value === 'string' && p.value.trim()) {
              await assertSafePublicHttpsUrlResolved(p.value.trim());
            }
          }
          if (
            (p.key === 'power.keepAwake'
              || p.key === 'power.allowOnBattery'
              || p.key === 'power.inhibitWhileWorking'
              || p.key === 'power.remoteEnabled')
            && typeof p.value !== 'boolean'
          ) {
            throw new Error(`${p.key} must be a boolean`);
          }
          if (
            p.key === 'power.mode'
            && p.value !== 'off'
            && p.value !== 'while-active'
            && p.value !== 'always-while-remote-enabled'
            && p.value !== 'manual'
          ) {
            throw new Error('power.mode must be one of off, while-active, always-while-remote-enabled, manual');
          }
          if (
            p.key === 'power.workInhibitMaxMinutes'
            && (typeof p.value !== 'number' || !Number.isInteger(p.value) || p.value < 1 || p.value > 1440)
          ) {
            throw new Error('power.workInhibitMaxMinutes must be a finite integer between 1 and 1440');
          }
          if (
            (p.key === 'power.defaultLeaseTtlMs' || p.key === 'power.maxLeaseTtlMs')
            && (typeof p.value !== 'number' || !Number.isInteger(p.value) || p.value < 1_000 || p.value > 86_400_000)
          ) {
            throw new Error(`${p.key} must be a finite integer between 1000 and 86400000`);
          }
          if (p.key === 'power.inhibitMode' && p.value !== 'block' && p.value !== 'delay') {
            throw new Error('power.inhibitMode must be one of block, delay');
          }
          sink.setSetting(p.key, valueToStore);
          if (p.key === 'update.releasesUrl') {
            if (typeof p.value === 'string' && p.value.trim() && autoUpdater.isEnabled()) {
              autoUpdater.start();
            } else {
              autoUpdater.pause();
            }
          }
          if (p.key.startsWith('decision.')) {
            policy.setJevEvaluator(buildJevEvaluator());
            policy.setTaintPort(currentJudgmentPort);
          }
          notifySettingChanged(p.key, valueToStore);
          if (p.key.startsWith('remote.relay')) {
            await reconcileRelayReachability();
          }
          sink.commit([{
            event: {
              type: 'settings.updated',
              permissionMode: sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides'),
              autonomyLevel: sink.getAutonomyLevel(),
              defaultDriver: sink.getSetting<DriverId>('drivers.default', 'native'),
              providerDrivers: sink.getSetting<Record<string, DriverId>>('drivers.providers', {}),
            },
          }]);
          return { ok: true };
        },
      });
      ctx.registerRpc({
        method: 'modules.list',
        riskClass: 'read',
        description: 'List active built-in modules and available opt-in modules',
        inputSchema: z.object({}).optional(),
        handler: async () => {
          const active = registry.listManifests().map((m) => ({ ...m, enabled: true, builtIn: !optInMap.has(m.id) }));
          const optIn = [...optInMap.values()]
            .filter((e) => !registry.has(e.manifest.id))
            .map((e) => ({ ...e.manifest, enabled: false, builtIn: false }));
          return { modules: [...active, ...optIn] };
        },
      });
      ctx.registerRpc({
        method: 'modules.setEnabled',
        riskClass: 'admin',
        description: 'Enable or disable an opt-in module live',
        inputSchema: z.object({ moduleId: z.string().min(1), enabled: z.boolean() }),
        handler: async (p) => {
          const entry = optInMap.get(p.moduleId);
          if (!entry) throw new Error(`Unknown opt-in module: ${p.moduleId}`);
          return withKeyedLock(moduleLifecycleLocks, p.moduleId, async () => {
            if (daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
              throw new Error('Daemon is shutting down');
            }
            if (p.enabled) {
              await registry.ensureRegistered(p.moduleId, () => createContainedOptInModule(entry));
              if (daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
                await registry.unregister(p.moduleId).catch(() => {});
                throw new Error('Daemon is shutting down');
              }
              const enabledSet = new Set(getEnabledModules());
              enabledSet.add(p.moduleId);
              sink.setSetting('modules.enabled', [...enabledSet]);
              if (p.moduleId === 'mod-remote-access') {
                await reconcileRelayReachability();
              }
            } else {
              await registry.unregister(p.moduleId);
              if (daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
                throw new Error('Daemon is shutting down');
              }
              const enabledSet = new Set(getEnabledModules());
              enabledSet.delete(p.moduleId);
              sink.setSetting('modules.enabled', [...enabledSet]);
              if (p.moduleId === 'mod-remote-access') {
                await reconcileRelayReachability();
              }
            }
            return { ok: true, moduleId: p.moduleId, enabled: p.enabled };
          });
        },
      });
      ctx.registerRpc({
        method: 'v3.import',
        riskClass: 'admin',
        description: 'Run explicit one-way read-only import from GoodVibes v3 (~/.goodvibes/v3 or ~/.goodvibes), with optional archiveV3 organization',
        inputSchema: z.object({ sourceDir: z.string().optional(), archiveV3: z.boolean().optional() }).optional(),
        handler: async (p) => {
          const prevMode = sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides');
          const report = importFromV3({ sourceDir: p?.sourceDir, sink });
          const archived = p?.archiveV3 ? archiveLegacyV3ToSubdir(p.sourceDir ?? join(homedir(), '.goodvibes')) : undefined;
          policy.reloadRules();
          const nextMode = sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides');
          if (nextMode !== prevMode) {
            const nextAutonomy = permissionModeToAutonomyLevel(nextMode);
            sink.setSetting('autonomy.level', nextAutonomy);
            const toStop: Array<{ readonly session: DriverSession }> = [];
            for (const [sid, active] of [...activeDriverSessions.entries()]) {
              if (active.session.driverId !== 'native') {
                if (activeDriverSessions.get(sid) === active) activeDriverSessions.delete(sid);
                toStop.push(active);
              }
            }
            sink.commit([{
              event: {
                type: 'settings.updated',
                permissionMode: nextMode,
                autonomyLevel: nextAutonomy,
                defaultDriver: sink.getSetting<DriverId>('drivers.default', 'native'),
                providerDrivers: sink.getSetting<Record<string, DriverId>>('drivers.providers', {}),
              },
            }]);
            for (const active of toStop) {
              await active.session.stop().catch(() => {});
            }
          }
          return archived ? { ...report, archived } : report;
        },
      });
      ctx.registerRpc({
        method: 'daemon.update.status',
        riskClass: 'read',
        description: 'Return auto-updater state, rejected version, and update/rollback receipts',
        inputSchema: z.object({}).optional(),
        handler: async () => ({
          ...autoUpdater.getStatus(),
          receipts: bootRollback.getReceipts(),
        }),
      });
      ctx.registerRpc({
        method: 'daemon.update.check',
        riskClass: 'admin',
        description: 'Trigger an immediate daemon update check against the configured release feed',
        inputSchema: z.object({}).optional(),
        handler: async () => autoUpdater.checkNow(),
      });
      ctx.registerRpc({
        method: 'daemon.boot.status',
        riskClass: 'read',
        description: 'Inspect crash-loop rollback lifecycle marker and boot receipts',
        inputSchema: z.object({}).optional(),
        handler: async () => bootRollback.readMarker(),
      });
      ctx.registerRpc({
        method: 'daemon.outbox.deadLetters',
        riskClass: 'read',
        description: 'List dead-lettered outbox side effects for operator inspection',
        inputSchema: z.object({ limit: z.number().int().min(1).max(200).optional() }).optional(),
        handler: async (p) => ({ rows: sink.listDeadLetterOutbox(p?.limit ?? 50) }),
      });
      ctx.registerRpc({
        method: 'daemon.outbox.requeue',
        riskClass: 'admin',
        description: 'Requeue a dead-lettered outbox side effect and trigger the EffectWorker',
        inputSchema: z.object({ id: z.number().int().positive() }),
        handler: async (p) => {
          const requeued = sink.requeueDeadLetterOutbox(p.id);
          if (requeued) void engine.drainOutbox();
          return { ok: requeued };
        },
      });
      ctx.registerRpc({
        method: 'daemon.transport.metrics',
        riskClass: 'read',
        description: 'Inspect WebSocket fanout memoization, SSE stream count, and EffectWorker concurrency metrics',
        inputSchema: z.object({}).optional(),
        handler: async () => ({
          ws: hubRef?.getMetrics() ?? {
            connectedClients: 0,
            subscribedClients: 0,
            memoizedSerializationHits: 0,
            memoizedSerializationMisses: 0,
            broadcastDeliveries: 0,
          },
          sseClients: activeSseClients.size,
          wsOutboxes: activeWsOutboxes.size,
          wsEventsDropped,
          outboxWorker: engine.getOutboxWorkerStats(),
        }),
      });
      ctx.registerRpc({
        method: 'providers.health',
        riskClass: 'read',
        description: 'Inspect live provider health holds (rate limits, auth errors, transient outages)',
        inputSchema: z.object({}).optional(),
        handler: async () => ({ health: nativeDriver?.providerHealth.readHealth() ?? {} }),
      });
      ctx.registerRpc({
        method: 'providers.contextWindows',
        riskClass: 'read',
        description: 'Inspect learned, overridden, and resolved model context windows',
        inputSchema: z.object({ model: z.string().min(1).optional() }).optional(),
        handler: async (p) => ({
          ...(p?.model && nativeDriver ? { resolved: nativeDriver.contextWindows.resolve(p.model) } : {}),
          registry: nativeDriver?.contextWindows.snapshot() ?? { overrides: {}, observed: {}, accepted: {} },
        }),
      });
      ctx.registerRpc({
        method: 'providers.contextWindows.setOverride',
        riskClass: 'admin',
        description: 'Set or clear a user context window override for a model',
        inputSchema: z.object({ model: z.string().min(1), tokens: z.number().int().nullable() }),
        handler: async (p) => {
          if (!nativeDriver) throw new Error('Native driver is not active');
          nativeDriver.contextWindows.setOverride(p.model, p.tokens);
          return { ok: true, resolved: nativeDriver.contextWindows.resolve(p.model) };
        },
      });
      ctx.registerRpc({
        method: 'session.compact',
        riskClass: 'write',
        description: 'Manually compact an idle session transcript and save a pre-compaction snapshot',
        inputSchema: z.object({
          sessionId: z.string().min(1),
          maxChars: z.number().int().min(200).max(500_000).optional(),
        }),
        handler: async (p) => {
          const sess = sink.getSession(p.sessionId);
          if (!sess) throw new Error(`Session not found: ${p.sessionId}`);
          if (sess.status !== 'idle') {
            throw new Error(`Cannot compact session "${p.sessionId}" while status is ${sess.status}`);
          }
          sink.flushStreamingDeltas();
          const stored = sink.listMessages(p.sessionId);
          const cwd = resolveSessionCwd(p.sessionId);
          if (hooksEngine) {
            const preRes = await hooksEngine.dispatchAsync('pre-compact', 'manual', {
              cwd,
              sessionId: p.sessionId,
              summary: `Manual compaction requested (${stored.length} messages)`,
              input: { strategy: 'manual', trigger: 'manual', messageCount: stored.length },
              eventPath: 'pre:compact:manual',
            });
            if (!preRes.allowed) {
              throw new Error(
                `Compaction denied by hook${preRes.deniedBy ? ` "${preRes.deniedBy}"` : ''}: ${preRes.reason ?? 'blocked by pre-compact hook'}`,
              );
            }
          }
          const sourceMsgs = stored.map((m) => ({
            role: m.role as 'user' | 'assistant' | 'system',
            content: m.content,
          }));
          const maxChars = p.maxChars ?? 16_000;
          const compacted = compactConversationHistory(sourceMsgs, maxChars);
          const now = Date.now();
          let snapshotId: string | undefined;
          if (compacted.length < sourceMsgs.length) {
            if (nativeDriver) {
              const snap = nativeDriver.compactionSnapshots.save({
                sessionId: p.sessionId,
                timestamp: now,
                trigger: 'manual',
                strategy: 'autocompact',
                messagesBefore: sourceMsgs.length,
                messagesAfter: compacted.length,
                tokensBeforeEstimate: estimateConversationTokens(sourceMsgs),
                tokensAfterEstimate: estimateConversationTokens(compacted),
                before: sourceMsgs,
                lineage: {
                  originalTask: sourceMsgs.find((m) => m.role === 'user')?.content.slice(0, 200) ?? null,
                  entries: [],
                },
              });
              snapshotId = snap.snapshotId;
            }
            const secretVals = secretValuesProvider();
            const compactedRecords: MessageRecord[] = compacted.map((m, idx) => ({
              id: `cmp_${now}_${idx}`,
              sessionId: p.sessionId,
              role: m.role === 'assistant' ? 'assistant' : 'user',
              content: redactLocalText(m.content, secretVals),
              deliveryState: 'sent',
              createdAt: now + idx,
              updatedAt: now + idx,
            }));
            const batch: Array<{ readonly sessionId: string; readonly event: SessionEvent }> = [
              {
                sessionId: p.sessionId,
                event: {
                  type: 'session.rewound',
                  sessionId: p.sessionId,
                  clearAll: true,
                  removedCount: stored.length,
                },
              },
              ...compactedRecords.map((message) => ({
                sessionId: p.sessionId,
                event: { type: 'message.upserted' as const, message },
              })),
              {
                sessionId: p.sessionId,
                event: {
                  type: 'session.updated',
                  session: { ...sess, updatedAt: now },
                },
              },
            ];
            sink.commit(batch);
            const active = activeDriverSessions.get(p.sessionId);
            if (active) {
              activeDriverSessions.delete(p.sessionId);
              await active.session.stop().catch(() => {});
            }
          }
          if (hooksEngine) {
            await hooksEngine.dispatchAsync('post-compact', 'manual', {
              cwd,
              sessionId: p.sessionId,
              summary: `Manual compaction finished (${sourceMsgs.length} -> ${compacted.length} messages)`,
              input: {
                strategy: 'manual',
                trigger: 'manual',
                messagesBefore: sourceMsgs.length,
                messagesAfter: compacted.length,
                ...(snapshotId ? { snapshotId } : {}),
              },
              eventPath: 'post:compact:manual',
            }).catch(() => {});
          }
          return {
            ok: true,
            messagesBefore: sourceMsgs.length,
            messagesAfter: compacted.length,
            compacted: compacted.length < sourceMsgs.length,
            ...(snapshotId ? { snapshotId } : {}),
          };
        },
      });
      ctx.registerRpc({
        method: 'compaction.snapshots',
        riskClass: 'read',
        description: 'List pre-compaction conversation snapshots (optionally filtered by sessionId)',
        inputSchema: z.object({ sessionId: z.string().min(1).optional() }).optional(),
        handler: async (p) => ({
          snapshots: (nativeDriver?.compactionSnapshots.list(p?.sessionId) ?? []).map((s) => ({
            snapshotId: s.snapshotId,
            sessionId: s.sessionId,
            timestamp: s.timestamp,
            trigger: s.trigger,
            strategy: s.strategy,
            messagesBefore: s.messagesBefore,
            messagesAfter: s.messagesAfter,
            tokensBeforeEstimate: s.tokensBeforeEstimate,
            tokensAfterEstimate: s.tokensAfterEstimate,
            lineage: s.lineage,
          })),
        }),
      });
      ctx.registerRpc({
        method: 'compaction.restore',
        riskClass: 'write',
        description: 'Inspect and restore a saved pre-compaction snapshot back into a session transcript',
        inputSchema: z.object({ sessionId: z.string().min(1), snapshotRef: z.string().min(1) }),
        handler: async (p) => {
          if (!nativeDriver) throw new Error('Native driver is not active');
          const sess = sink.getSession(p.sessionId);
          if (!sess) throw new Error(`Session not found: ${p.sessionId}`);
          if (sess.status !== 'idle') {
            throw new Error(`Cannot restore compaction snapshot while session "${p.sessionId}" is ${sess.status}`);
          }
          const snap = nativeDriver.compactionSnapshots.get(p.snapshotRef, p.sessionId);
          if (!snap) throw new Error(`Compaction snapshot not found: ${p.snapshotRef}`);
          sink.flushStreamingDeltas();
          const prevCount = sink.listMessages(p.sessionId).length;
          const secretVals = secretValuesProvider();
          const now = Date.now();
          let restoredCount = 0;
          // Index tool results by toolCallId so assistant toolCalls reconstruct tools faithfully (never forging role:'user' rows)
          const toolResultsByCallId = new Map<string, string>();
          for (const m of snap.before) {
            if (m.role === 'tool' && m.toolCallId) {
              toolResultsByCallId.set(m.toolCallId, m.content);
            }
          }
          const restoredMessages: MessageRecord[] = [];
          for (const m of snap.before) {
            if (m.role === 'system' || m.role === 'tool') continue;
            const ts = now + restoredCount;
            const toolsList: ToolActivitySummary[] | undefined = m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0
              ? m.toolCalls.map((tc) => {
                  const out = toolResultsByCallId.get(tc.id);
                  const safeDetail = out !== undefined ? redactLocalText(out, secretVals).slice(0, 240) : undefined;
                  return {
                    callId: tc.id,
                    toolName: tc.name,
                    status: 'done' as const,
                    label: redactLocalText(tc.name, secretVals),
                    ...(safeDetail ? { detail: safeDetail } : {}),
                    startedAt: ts,
                    finishedAt: ts,
                  };
                })
              : undefined;
            restoredMessages.push({
              id: `restored_${snap.snapshotId}_${restoredCount}`,
              sessionId: p.sessionId,
              role: m.role,
              content: redactLocalText(m.content, secretVals),
              deliveryState: 'sent',
              ...(toolsList ? { tools: toolsList } : {}),
              createdAt: ts,
              updatedAt: ts,
            });
            restoredCount += 1;
          }
          const batch: Array<{ readonly sessionId: string; readonly event: SessionEvent }> = [
            {
              sessionId: p.sessionId,
              event: {
                type: 'session.rewound',
                sessionId: p.sessionId,
                clearAll: true,
                removedCount: prevCount,
              },
            },
            ...restoredMessages.map((message) => ({
              sessionId: p.sessionId,
              event: {
                type: 'message.upserted' as const,
                message,
              },
            })),
            {
              sessionId: p.sessionId,
              event: {
                type: 'session.updated',
                session: { ...sess, updatedAt: now },
              },
            },
          ];
          sink.commit(batch);
          const active = activeDriverSessions.get(p.sessionId);
          if (active) {
            activeDriverSessions.delete(p.sessionId);
            await active.session.stop().catch(() => {});
          }
          return { ok: true, snapshotId: snap.snapshotId, restoredMessages: restoredCount };
        },
      });
      ctx.registerRpc({
        method: 'cache.metrics',
        riskClass: 'read',
        description: 'Return prompt-cache hit-rate and token savings telemetry across native turns',
        inputSchema: z.object({}).optional(),
        handler: async () => ({
          metrics: nativeDriver?.cacheHits.getMetrics() ?? {
            turnsRecorded: 0,
            totalFreshInputTokens: 0,
            totalCacheReadTokens: 0,
            totalCacheWriteTokens: 0,
            totalCacheWriteLongTokens: 0,
            hitRate: 0,
          },
        }),
      });
    },
  });

  await registry.register(coreModule);
  await registry.register(createSecretsModule(secrets, {
    onChange: () => {
      policy.setJevEvaluator(buildJevEvaluator());
      policy.setTaintPort(currentJudgmentPort);
      nativeDriver?.providerHealth.clearAll();
    },
  }));
  await registry.register(
    wrapModuleWithWorkspaceContainment(
      createVcsGitModule({
        rollbackDriverForSession: async (sessionId, turns) => {
          const ds = activeDriverSessions.get(sessionId);
          if (!ds?.session.rollback) return false;
          return ds.session.rollback(turns);
        },
      }),
      (method) => method.startsWith('git.'),
    ),
  );
  await registry.register(
    wrapModuleWithWorkspaceContainment(
      createForgeGitHubModule(github),
      (method) => method === 'github.commit' || method === 'github.push',
    ),
  );
  await registry.register(
    wrapModuleWithWorkspaceContainment(
      createPtyModule(pty),
      () => true,
    ),
  );
  await registry.register(createPreviewModule(preview));
  await registry.register(createFleetModule(fleet));

  // Auto-load previously enabled opt-in modules (wrapped with workspace containment for non-admin devices)
  for (const modId of getEnabledModules()) {
    const entry = optInMap.get(modId);
    if (entry && !registry.has(modId)) {
      await registry.register(createContainedOptInModule(entry));
    }
  }

  // Reconnect persisted MCP servers cleanly on startup (reading encrypted headers/env from EncryptedSecretsStore)
  const savedMcpRows = sink.db.query<
    {
      id: string;
      transport: string;
      command_json: string | null;
      url: string | null;
      cwd: string;
      use_bubblewrap: number;
      boundary: string | null;
      isolate_network: number;
      expected_digest: string | null;
    },
    []
  >('SELECT id, transport, command_json, url, cwd, use_bubblewrap, boundary, isolate_network, expected_digest FROM mcp_servers').all();
  for (const row of savedMcpRows) {
    try {
      const encHeaders = secrets.get(`mcp.${row.id}.headers`);
      const encEnv = secrets.get(`mcp.${row.id}.env`);
      const boundary: 'host-allowed' | 'required' | undefined =
        row.boundary === 'required' || row.boundary === 'host-allowed' ? row.boundary : undefined;
      await connectAndPersistMcpServer({
        id: row.id,
        transport: row.transport === 'sse' ? 'sse' : row.transport === 'http' ? 'http' : 'stdio',
        command: row.command_json ? (JSON.parse(row.command_json) as string[]) : undefined,
        url: row.url ?? undefined,
        headers: encHeaders ? (JSON.parse(encHeaders) as Record<string, string>) : undefined,
        env: encEnv ? (JSON.parse(encEnv) as Record<string, string>) : undefined,
        cwd: row.cwd,
        useBubblewrap: row.use_bubblewrap !== 0,
        boundary,
        isolateNetwork: row.isolate_network === 1,
        expectedToolsDigest: row.expected_digest ?? undefined,
        persist: false,
      });
    } catch {
      // Leave persisted row intact if external MCP server is temporarily offline
    }
  }

  const hub = new KernelWsHub(sink, registry);
  hubRef = hub;
  hubCleanupRef = hub;

  const tokenBuf = Buffer.from(token, 'utf8');
  const resolveTokenPrincipal = (candidate: string | null): AuthPrincipal | null => {
    if (!candidate) return null;
    const candBuf = Buffer.from(candidate, 'utf8');
    if (candBuf.length === tokenBuf.length && timingSafeEqual(candBuf, tokenBuf)) {
      return { kind: 'owner' };
    }
    if (remoteAccessService && candidate.startsWith('gvdev_')) {
      const verified = remoteAccessService.verifyAnyDeviceToken(candidate);
      if (verified.valid && verified.deviceId) {
        return { kind: 'device', deviceId: verified.deviceId, scopes: verified.scopes ?? [] };
      }
    }
    if (peerLinksStore && candidate.startsWith('gvpeer_')) {
      const hostCeiling = PermissionModeSchema.safeParse(sink.getSetting<unknown>('permissions.mode', 'jev-decides'));
      const verified = peerLinksStore.verifyAnyToken(candidate, hostCeiling.success ? hostCeiling.data : 'ask');
      if (verified.valid && verified.linkId && verified.effectiveCeiling) {
        const scopes = verified.effectiveCeiling === 'plan'
          ? ['session:read']
          : ['session:read', 'session:write'];
        return { kind: 'device', deviceId: verified.linkId, scopes, peerCeiling: verified.effectiveCeiling };
      }
    }
    return null;
  };

  const sweepExpiredBrowserSessions = (): void => {
    if (daemonStopped) return;
    const now = clockNow();
    for (const [cookieId, entry] of [...browserSessions.entries()]) {
      if (now > entry.expiresAt || !resolveTokenPrincipal(entry.rawToken)) {
        browserSessions.delete(cookieId);
        revokeCookieConnections(cookieId);
      }
    }
    for (const [ticketKey, ticketVal] of [...wsTickets.entries()]) {
      if (now > ticketVal.expiresAt) {
        wsTickets.delete(ticketKey);
      }
    }
    if (remoteAccessService) {
      const revokedPairingCodes = remoteAccessService.revokeExpiredPairingRelayCodes();
      const hasTrackedRelayStreams = activeRelayCodeWsEntries.size > 0
        || [...activeSseClients].some((c) => Boolean(c.relayCode))
        || Boolean(relayReachabilityController && relayReachabilityController.activePipes > 0);
      if (revokedPairingCodes > 0 || hasTrackedRelayStreams) {
        severRevokedRelayPipes('pairing-expired');
      }
    }
  };
  const browserSessionSweepIntervalMs = options.browserSessionSweepIntervalMs ?? 60_000;
  const browserSessionSweepTimer = setInterval(sweepExpiredBrowserSessions, browserSessionSweepIntervalMs);
  (browserSessionSweepTimer as unknown as { unref?: () => void }).unref?.();
  browserSessionSweepCleanupRef = browserSessionSweepTimer;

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

  type ResolvedRequestAuth = {
    readonly principal: AuthPrincipal;
    readonly viaCookie: boolean;
    readonly rawToken: string;
    readonly cookieId?: string | undefined;
  };

  const hasExplicitBearerAuth = (headers: Headers): boolean => {
    const auth = headers.get('authorization');
    return auth !== null && /^bearer(?:\s+|$)/i.test(auth.trim());
  };

  const resolveAuthFromHeaders = (headers: Headers): ResolvedRequestAuth | null => {
    const auth = headers.get('authorization');
    if (auth !== null) {
      const trimmedAuth = auth.trim();
      if (/^bearer(?:\s+|$)/i.test(trimmedAuth)) {
        // Explicit Bearer header MUST fail closed — NEVER fall through to Cookie: gv_session
        if (!/^bearer\s+/i.test(trimmedAuth)) return null;
        const rawToken = trimmedAuth.replace(/^bearer\s+/i, '');
        const p = resolveTokenPrincipal(rawToken);
        return p ? { principal: p, viaCookie: false, rawToken } : null;
      }
    }
    const cookieId = readCookieValueFromHeaders(headers, 'gv_session');
    if (cookieId) {
      const entry = browserSessions.get(cookieId);
      if (entry) {
        if (clockNow() > entry.expiresAt) {
          browserSessions.delete(cookieId);
          revokeCookieConnections(cookieId);
          return null;
        }
        // Re-validate the underlying credential LIVE so revoked devices & disabled modules lose access immediately
        const livePrincipal = resolveTokenPrincipal(entry.rawToken);
        if (!livePrincipal) {
          browserSessions.delete(cookieId);
          revokeCookieConnections(cookieId);
          return null;
        }
        return { principal: livePrincipal, viaCookie: true, rawToken: entry.rawToken, cookieId };
      }
    }
    return null;
  };
  resolveHeadersAuthRef = resolveAuthFromHeaders;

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

  const resolveRequestPrincipal = (req: Request, _allowQueryToken = false): AuthPrincipal | null =>
    resolveRequestAuth(req)?.principal ?? null;

  const isPresentedRelayCodeActive = (code: string | undefined): boolean => {
    if (!code) return true;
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
    const raw = sink.getSetting<unknown>('remote.allowedOrigins', []);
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
    const bareBoundHost = host.trim().toLowerCase().replace(/^\[|\]$/g, '');
    if (bareBoundHost && bareBoundHost !== '0.0.0.0' && bareBoundHost !== '::' && hostname === bareBoundHost) {
      return true;
    }
    const boundPort = serverCleanupRef?.port ?? requestedPort;
    for (const ownOrigin of ownBrowserOrigins(boundPort, host)) {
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
    const boundPort = serverCleanupRef?.port ?? requestedPort;
    return isAllowedWsOrigin(originHeader, {
      boundPort,
      boundHost: host,
      allowedRemoteOrigins: readAllowedRemoteOrigins(),
      requireOrigin: false,
    });
  };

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
    isAllowedHost: isAllowedMcpHost,
    isAllowedOrigin: isAllowedMcpOrigin,
    get judgmentPort(): JudgmentPort | undefined {
      return currentJudgmentPort;
    },
    resolveOwnerKey: (req) => {
      const principal = resolveRequestPrincipal(req, false);
      if (!principal || principal.kind !== 'owner') return undefined;
      return 'owner';
    },
    isRequestStillAuthorized: (req) => {
      if (req.signal.aborted) return false;
      if (daemonStopped) return false;
      const liveAuth = resolveRequestAuth(req);
      if (!liveAuth || liveAuth.principal.kind !== 'owner') return false;
      if (!isCookieSessionAlive(liveAuth.cookieId)) return false;
      if (rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false }) !== null) return false;
      return true;
    },
    isStreamAlive: (req) => {
      const closeTrackedSse = (): false => {
        mcpSseClosers.get(req)?.();
        return false;
      };
      if (req.signal.aborted || daemonStopped) return closeTrackedSse();
      const liveAuth = resolveRequestAuth(req);
      if (!liveAuth || liveAuth.principal.kind !== 'owner') {
        return closeTrackedSse();
      }
      if (!isCookieSessionAlive(liveAuth.cookieId)) {
        return closeTrackedSse();
      }
      if (rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false }) !== null) {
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
      const dec = await policy.evaluate({
        sessionId: sid,
        workspaceRoot: process.cwd(),
        toolName: req.toolName,
        riskClass,
        summary: `HTTP MCP ${req.toolName}`,
        mode,
        goodvibesHomes: [dataDir],
        rawInput: argsRec,
        ...(cmd ? { command: cmd } : {}),
        ...(targetPaths.length > 0 ? { targetPaths } : {}),
      });
      return { allowed: dec.action === 'allow', reason: dec.reason };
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
        if (writtenRel) watchersRegistry?.noteOwnWrite(resolve(wsRoot, writtenRel));
      }
    },
  });
  universalHttpMcpCleanupRef = universalHttpMcp;

  // Sliding-window failed-attempt rate limiter for POST /api/pair/redeem (10 failures / 60s per client, bounded to 10k IPs)
  const pairFailTimestamps = new Map<string, number[]>();
  const MAX_PAIR_TRACKED_IPS = 10_000;
  const recordPairFailure = (clientKey: string, nowMs: number): void => {
    if (pairFailTimestamps.size >= MAX_PAIR_TRACKED_IPS && !pairFailTimestamps.has(clientKey)) {
      for (const [k, list] of pairFailTimestamps.entries()) {
        if (list.every((ts) => nowMs - ts >= 60_000)) pairFailTimestamps.delete(k);
        if (pairFailTimestamps.size < MAX_PAIR_TRACKED_IPS) break;
      }
      if (pairFailTimestamps.size >= MAX_PAIR_TRACKED_IPS) {
        const oldestKey = pairFailTimestamps.keys().next().value;
        if (oldestKey !== undefined) pairFailTimestamps.delete(oldestKey);
      }
    }
    const latestFails = (pairFailTimestamps.get(clientKey) ?? []).filter((ts) => nowMs - ts < 60_000);
    latestFails.push(nowMs);
    pairFailTimestamps.set(clientKey, latestFails);
  };
  const PairRedeemSchema = z.object({
    code: z.string().trim().min(4).max(128),
    deviceName: z.string().trim().min(1).max(120),
    principalId: z.string().trim().min(1).max(120),
  });

  const resolveStepUpWebAuthnExpectations = (
    boundPort: number,
    validatedOrigin: string | null | undefined,
  ): { readonly expectedOrigins: readonly string[]; readonly expectedRpId: string } => {
    const configuredAllowedOrigins = sink.getSetting<unknown>('remote.allowedOrigins', []);
    const exactAllowedOrigins = Array.isArray(configuredAllowedOrigins)
      ? configuredAllowedOrigins
          .filter((o): o is string => typeof o === 'string')
          .map((o) => o.trim().replace(/\/+$/, ''))
          .filter((o) => o.length > 0 && !o.includes('*'))
      : [];
    const expectedOrigins = new Set<string>();
    for (const own of ownBrowserOrigins(boundPort, host)) {
      expectedOrigins.add(own);
    }
    for (const exact of exactAllowedOrigins) {
      expectedOrigins.add(exact);
    }
    if (validatedOrigin) {
      expectedOrigins.add(validatedOrigin);
    }
    const bareBoundHost = host.trim().replace(/^\[|\]$/g, '');
    const boundIsLoopbackOrWildcard = isLoopbackHostName(bareBoundHost) || bareBoundHost === '0.0.0.0' || bareBoundHost === '::';
    if (boundIsLoopbackOrWildcard) {
      const portSuffix = boundPort > 0 ? `:${boundPort}` : '';
      expectedOrigins.add(`http://localhost${portSuffix}`);
      expectedOrigins.add(`http://127.0.0.1${portSuffix}`);
      expectedOrigins.add(`http://[::1]${portSuffix}`);
      expectedOrigins.add('http://localhost');
      expectedOrigins.add('https://localhost');
    }
    const configuredRpId = sink.getSetting<string | null>('remote.stepUpRpId', null);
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
  resolveStepUpExpectationsRef = resolveStepUpWebAuthnExpectations;

  const MAX_RPC_BODY_BYTES = 2 * 1024 * 1024;
  const handleHttpRequest = (
    req: Request,
    httpCtx: {
      readonly boundPort: number;
      readonly remoteAddress: string;
      readonly upgradeWs?: ((r: Request, opts: { readonly headers?: Record<string, string> | undefined; readonly data: WsData }) => boolean) | undefined;
    },
  ): Response | Promise<Response> | undefined => {
      if (daemonStopped || sink.isClosed()) {
        return new Response('Service Unavailable', { status: 503 });
      }
      const url = new URL(req.url);
      const allowedRemoteOrigins = sink.getSetting<unknown>('remote.allowedOrigins', []);
      const remoteOriginList = Array.isArray(allowedRemoteOrigins)
        ? allowedRemoteOrigins.filter((o): o is string => typeof o === 'string')
        : [];
      const trustProxy = sink.getSetting<unknown>('remote.trustProxy', false) === true;
      const isHttpsRequest = url.protocol === 'https:' || (trustProxy && req.headers.get('x-forwarded-proto')?.trim().toLowerCase() === 'https');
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
            'Access-Control-Allow-Methods': isMcpPathname ? 'GET, POST, DELETE, OPTIONS' : 'GET, POST, OPTIONS',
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
        if (daemonStopped || sink.isClosed()) {
          return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
        }
        let stepUpRequired = false;
        try {
          stepUpRequired = sink.getSetting<boolean>('remote.requireStepUpForMutations', false) === true;
        } catch {
          if (daemonStopped || sink.isClosed()) {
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
        if (!remoteAccessService) {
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
        const { expectedOrigins, expectedRpId } = resolveStepUpWebAuthnExpectations(input.boundPort, input.validatedOrigin);
        const principalId = input.principal.kind === 'owner' ? 'owner' : input.principal.deviceId;
        const activeRid = relayReachabilityController?.rendezvousId ?? undefined;
        let decision: Awaited<ReturnType<RemoteAccessService['stepUp']['evaluateStepUp']>>;
        try {
          decision = await remoteAccessService.stepUp.evaluateStepUp({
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
          if (daemonStopped || sink.isClosed()) {
            return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
          }
          return {
            ok: false,
            code: 'STEP_UP_REQUIRED',
            message: 'Step-up verification failed.',
            status: 428,
          };
        }
        if (daemonStopped || sink.isClosed()) {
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
          if (daemonStopped || sink.isClosed()) {
            return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
          }
          stillRequired = sink.getSetting<boolean>('remote.requireStepUpForMutations', false) === true;
        } catch {
          if (daemonStopped || sink.isClosed()) {
            return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
          }
          stillRequired = true;
        }
        if (!remoteAccessService && stillRequired) {
          return {
            ok: false,
            code: 'STEP_UP_REQUIRED',
            refusalCode: 'no-credentials-registered',
            ...describeStepUpRefusal('no-credentials-registered'),
            message: 'Step-up is required for relayed mutations, but mod-remote-access is disabled.',
            status: 428,
          };
        }
        const postRid = relayReachabilityController?.rendezvousId ?? undefined;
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
        if (daemonStopped || sink.isClosed()) {
          return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
        }
        let stepUpRequired = false;
        try {
          stepUpRequired = sink.getSetting<boolean>('remote.requireStepUpForMutations', false) === true;
        } catch {
          if (daemonStopped || sink.isClosed()) {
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
        const authzDenied = authorizeDaemonRpc(input.principal, input.methodName, riskClass);
        if (authzDenied) {
          return { ok: false, code: 'FORBIDDEN', message: authzDenied, status: 403 };
        }
        if (!remoteAccessService) {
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
        const { expectedOrigins, expectedRpId } = resolveStepUpWebAuthnExpectations(input.boundPort, input.validatedOrigin);
        const paramsObj = input.params && typeof input.params === 'object' && !Array.isArray(input.params)
          ? (input.params as Record<string, unknown>)
          : undefined;
        const paramSessionId = typeof paramsObj?.['sessionId'] === 'string' && paramsObj['sessionId'].trim()
          ? paramsObj['sessionId'].trim()
          : undefined;
        const principalId = input.principal.kind === 'owner' ? 'owner' : input.principal.deviceId;
        const activeRid = relayReachabilityController?.rendezvousId ?? undefined;
        let decision: Awaited<ReturnType<RemoteAccessService['stepUp']['evaluateStepUp']>>;
        try {
          decision = await remoteAccessService.stepUp.evaluateStepUp({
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
          if (daemonStopped || sink.isClosed()) {
            return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
          }
          return {
            ok: false,
            code: 'STEP_UP_REQUIRED',
            message: 'Step-up verification failed.',
            status: 428,
          };
        }
        if (daemonStopped || sink.isClosed()) {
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
          if (daemonStopped || sink.isClosed()) {
            return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
          }
          stillRequired = sink.getSetting<boolean>('remote.requireStepUpForMutations', false) === true;
        } catch {
          if (daemonStopped || sink.isClosed()) {
            return { ok: false, code: 'SERVICE_UNAVAILABLE', message: 'Service Unavailable', status: 503 };
          }
          stillRequired = true;
        }
        if (!remoteAccessService && stillRequired) {
          return {
            ok: false,
            code: 'STEP_UP_REQUIRED',
            refusalCode: 'no-credentials-registered',
            ...describeStepUpRefusal('no-credentials-registered'),
            message: 'Step-up is required for relayed mutations, but mod-remote-access is disabled.',
            status: 428,
          };
        }
        const postRid = relayReachabilityController?.rendezvousId ?? undefined;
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
        const authRes = resolveRequestAuth(req);
        if (!authRes) return withCors(Response.json({ ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 }));
        if (!isAllowedForRequest(authRes.viaCookie)) {
          return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 }));
        }
        const badRelayCode = rejectInvalidPresentedRelayCode(req.headers);
        if (badRelayCode) return withCors(badRelayCode);
        const reqTransport = classifyRequestTransport(authRes);
        const reqIsRelayed = isRelayedHttpRequest(req.headers, reqTransport);
        return (async () => {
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
            if (daemonStopped || sink.isClosed()) {
              return withCors(new Response('Service Unavailable', { status: 503 }));
            }
            if (stepUpBlock) {
              return withCors(Response.json(stepUpBlock, { status: stepUpBlock.status }));
            }
            const postStepUpAuth = resolveRequestAuth(req);
            if (!isSameAuthContinuity(authRes, postStepUpAuth)) {
              return withCors(Response.json({ ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 }));
            }
            const postStepUpBadRelay = rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
            if (postStepUpBadRelay) return withCors(postStepUpBadRelay);
            liveAuth = postStepUpAuth;
          }
          const nowMs = clockNow();
          const principalKey = toPrincipalKey(liveAuth.principal);
          if (!makeRoomForSessionEntry(wsTickets, principalKey, MAX_WS_TICKETS, MAX_WS_TICKETS_PER_DEVICE, nowMs)) {
            return withCors(
              Response.json(
                { ok: false, error: 'Too many active sessions', message: 'Too many active sessions', code: 'RATE_LIMITED' },
                { status: 429, headers: { 'cache-control': 'no-store', ...securityHeaders() } },
              ),
            );
          }
          const ticket = randomBytes(24).toString('base64url');
          const expiresAt = nowMs + WS_TICKET_TTL_MS;
          wsTickets.set(ticket, {
            rawToken: liveAuth.rawToken,
            origin: reqOrigin,
            expiresAt,
            principalKey,
            ...(liveAuth.cookieId ? { cookieId: liveAuth.cookieId } : {}),
          });
          return withCors(
            Response.json(
              { ok: true, ticket, expiresAt },
              { status: 200, headers: { 'cache-control': 'no-store', ...securityHeaders() } },
            ),
          );
        })();
      }
      if (url.pathname === '/api/logout' && req.method === 'POST') {
        const authRes = resolveRequestAuth(req);
        const cookieId = readCookieValue(req, 'gv_session');
        if (!isAllowedForRequest(Boolean(cookieId))) {
          return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 }));
        }
        const badRelayCode = rejectInvalidPresentedRelayCode(req.headers);
        if (badRelayCode) return withCors(badRelayCode);
        if (cookieId) {
          browserSessions.delete(cookieId);
          revokeCookieConnections(cookieId);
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
        const rawAddr = httpCtx.remoteAddress;
        const hasForwardingHeader = FORWARDING_HEADERS.some((h) => req.headers.has(h));
        const isRelayed = requestRelayedStorage.getStore() === true || hasRelayedHeader(req.headers);
        const hostHeader = req.headers.get('host');
        const reqOrigin = req.headers.get('origin');
        const secFetchSite = req.headers.get('sec-fetch-site');
        const ct = (req.headers.get('content-type') ?? '').toLowerCase();
        let originMatchesSelfLoopback = false;
        if (reqOrigin && hostHeader) {
          try {
            const parsedOrigin = new URL(reqOrigin);
            const originPort = parsedOrigin.port || (parsedOrigin.protocol === 'https:' ? '443' : '80');
            originMatchesSelfLoopback =
              (parsedOrigin.protocol === 'http:' || parsedOrigin.protocol === 'https:')
              && isLoopbackHostName(parsedOrigin.hostname)
              && originPort === String(httpCtx.boundPort)
              && isLoopbackHostName(parseHostHeaderHostname(hostHeader));
          } catch {
            originMatchesSelfLoopback = false;
          }
        }
        if (
          !isLoopbackHostName(host)
          || !isLoopbackAddress(rawAddr)
          || hasForwardingHeader
          || isRelayed
          || !originMatchesSelfLoopback
          || secFetchSite !== 'same-origin'
          || !ct.startsWith('application/json')
        ) {
          return withCors(Response.json({ ok: false, code: 'FORBIDDEN', message: 'Local loopback same-origin session bootstrap refused' }, { status: 403 }));
        }
        const nowMs = clockNow();
        const principal: AuthPrincipal = { kind: 'owner' };
        const principalKey = toPrincipalKey(principal);
        if (
          !makeRoomForSessionEntry(
            browserSessions,
            principalKey,
            MAX_BROWSER_SESSIONS,
            MAX_BROWSER_SESSIONS_PER_DEVICE,
            nowMs,
            revokeCookieConnections,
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
        browserSessions.set(sessionCookie, {
          rawToken: token,
          principalKey,
          expiresAt: nowMs + BROWSER_SESSION_TTL_MS,
        });
        const secureAttr = isHttpsRequest ? '; Secure' : '';
        return withCors(
          Response.json(
            { ok: true, principalKind: 'owner', expiresAt: nowMs + BROWSER_SESSION_TTL_MS },
            {
              status: 200,
              headers: {
                'cache-control': 'no-store',
                'set-cookie': `gv_session=${sessionCookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(BROWSER_SESSION_TTL_MS / 1000)}${secureAttr}`,
                ...securityHeaders(),
              },
            },
          ),
        );
      }
      if (url.pathname === '/api/browser-session' && req.method === 'POST') {
        const authRes = resolveRequestAuth(req);
        if (!authRes) return withCors(Response.json({ ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 }));
        if (!isAllowedForRequest(authRes.viaCookie)) {
          return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 }));
        }
        const badRelayCode = rejectInvalidPresentedRelayCode(req.headers);
        if (badRelayCode) return withCors(badRelayCode);
        const reqTransport = classifyRequestTransport(authRes);
        const reqIsRelayed = isRelayedHttpRequest(req.headers, reqTransport);
        return (async () => {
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
            if (daemonStopped || sink.isClosed()) {
              return withCors(new Response('Service Unavailable', { status: 503 }));
            }
            if (stepUpBlock) {
              return withCors(Response.json(stepUpBlock, { status: stepUpBlock.status }));
            }
            const postStepUpAuth = resolveRequestAuth(req);
            if (!isSameAuthContinuity(authRes, postStepUpAuth)) {
              return withCors(Response.json({ ok: false, code: 'UNAUTHORIZED', message: 'Unauthorized' }, { status: 401 }));
            }
            const postStepUpBadRelay = rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
            if (postStepUpBadRelay) return withCors(postStepUpBadRelay);
            liveAuth = postStepUpAuth;
          }
          const { principal, rawToken } = liveAuth;
          const nowMs = clockNow();
          const principalKey = toPrincipalKey(principal);
          if (
            !makeRoomForSessionEntry(
              browserSessions,
              principalKey,
              MAX_BROWSER_SESSIONS,
              MAX_BROWSER_SESSIONS_PER_DEVICE,
              nowMs,
              revokeCookieConnections,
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
          browserSessions.set(sessionCookie, {
            rawToken,
            principalKey,
            ...(principal.kind === 'device' ? { deviceId: principal.deviceId } : {}),
            expiresAt: nowMs + BROWSER_SESSION_TTL_MS,
          });
          const secureAttr = isHttpsRequest ? '; Secure' : '';
          return withCors(
            Response.json(
              { ok: true, principalKind: principal.kind, expiresAt: nowMs + BROWSER_SESSION_TTL_MS },
              {
                status: 200,
                headers: {
                  'cache-control': 'no-store',
                  'set-cookie': `gv_session=${sessionCookie}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${Math.floor(BROWSER_SESSION_TTL_MS / 1000)}${secureAttr}`,
                  ...securityHeaders(),
                },
              },
            ),
          );
        })();
      }
      if (url.pathname === '/api/pair/redeem' && req.method === 'POST') {
        if (!remoteAccessService) {
          return withCors(Response.json({ ok: false, code: 'MODULE_DISABLED', message: 'Remote access module is not enabled' }, { status: 404 }));
        }
        if (!isAllowedWsOrigin(req.headers.get('origin'), originCheckOpts)) {
          return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 }));
        }
        const badRelayCode = rejectInvalidPresentedRelayCode(req.headers);
        if (badRelayCode) return withCors(badRelayCode);
        const ct = (req.headers.get('content-type') ?? '').toLowerCase();
        if (!ct.startsWith('application/json')) {
          return withCors(Response.json({ ok: false, code: 'UNSUPPORTED_MEDIA_TYPE', message: 'Content-Type must be application/json' }, { status: 415 }));
        }
        const rawIp = httpCtx.remoteAddress || 'unknown';
        // When behind a trusted reverse proxy, use the RIGHTMOST X-Forwarded-For entry (appended by the proxy, not spoofable by the client)
        const xffParts = trustProxy
          ? (req.headers.get('x-forwarded-for') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
          : [];
        const forwardedFor = xffParts.length > 0 ? xffParts[xffParts.length - 1] : undefined;
        const clientIp = forwardedFor || rawIp;
        const nowMs = Date.now();
        const initialFails = (pairFailTimestamps.get(clientIp) ?? []).filter((ts) => nowMs - ts < 60_000);
        if (initialFails.length >= 10) {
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
            if (daemonStopped) {
              return withCors(new Response('Service Unavailable', { status: 503 }));
            }
            if (!remoteAccessService) {
              return withCors(Response.json({ ok: false, code: 'MODULE_DISABLED', message: 'Remote access module is not enabled' }, { status: 404 }));
            }
            const postBodyBadRelay = rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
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
            const preRedeemBadRelay = rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
            if (preRedeemBadRelay) return withCors(preRedeemBadRelay);
            try {
              const redeemed = remoteAccessService.redeemPairingCode(validated.data);
              pairFailTimestamps.delete(clientIp);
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
        let authRes = resolveRequestAuth(req);
        const protoHeader = req.headers.get('sec-websocket-protocol') ?? '';
        const protos = protoHeader.split(',').map((s) => s.trim()).filter(Boolean);
        const ticketProto = protos.find((p) => p.startsWith('gv-ticket.'));
        let ticketEntry: { readonly rawToken: string; readonly expiresAt: number; readonly origin: string | null; readonly cookieId?: string | undefined } | undefined;
        if (ticketProto) {
          const ticketVal = ticketProto.slice('gv-ticket.'.length);
          ticketEntry = wsTickets.get(ticketVal);
          wsTickets.delete(ticketVal); // Strictly single-use even when cookie/Bearer auth is also present
        }
        if (!authRes && !hasExplicitBearerAuth(req.headers) && ticketEntry && ticketEntry.expiresAt > clockNow() && ticketEntry.origin === reqOrigin) {
          const cookieStillValid = !ticketEntry.cookieId
            || (() => {
              const s = browserSessions.get(ticketEntry.cookieId);
              return Boolean(s && clockNow() <= s.expiresAt);
            })();
          const p = cookieStillValid ? resolveTokenPrincipal(ticketEntry.rawToken) : null;
          if (p) {
            authRes = {
              principal: p,
              viaCookie: Boolean(ticketEntry.cookieId),
              rawToken: ticketEntry.rawToken,
              ...(ticketEntry.cookieId ? { cookieId: ticketEntry.cookieId } : {}),
            };
          }
        }
        if (!authRes) return new Response('Unauthorized', { status: 401 });
        if (!isAllowedForRequest(authRes.viaCookie)) {
          return new Response('Forbidden Origin', { status: 403 });
        }
        const badRelayCode = rejectInvalidPresentedRelayCode(req.headers);
        if (badRelayCode) return badRelayCode;
        const presentedRelayCode = req.headers.get(RELAY_CODE_HEADER)?.trim() || undefined;
        const negotiatedSubprotocol = protos.includes('goodvibes-v4') ? 'goodvibes-v4' : undefined;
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
            ...(authRes.cookieId ? { cookieId: authRes.cookieId } : {}),
            ...(presentedRelayCode ? { presentedRelayCode } : {}),
            transport: wsTransport,
            isRelayed: wsIsRelayed,
            ...(allowedCorsOrigin ? { allowedOrigin: allowedCorsOrigin } : {}),
            boundPort: httpCtx.boundPort,
          },
        });
        return upgraded ? undefined : new Response('WebSocket upgrade failed', { status: 400 });
      }
      if (url.pathname === '/api/events' && req.method === 'GET') {
        const authRes = resolveRequestAuth(req);
        if (!authRes) return withCors(new Response('Unauthorized', { status: 401 }));
        if (!isAllowedForRequest(authRes.viaCookie, true)) {
          return withCors(new Response('Forbidden Origin', { status: 403 }));
        }
        const badRelayCode = rejectInvalidPresentedRelayCode(req.headers);
        if (badRelayCode) return withCors(badRelayCode);
        const ssePresentedRelayCode = req.headers.get(RELAY_CODE_HEADER)?.trim() || undefined;
        const principal = authRes.principal;
        const denied = authorizeDaemonRpc(principal, 'shell.snapshot', 'read');
        if (denied) return withCors(new Response(denied, { status: 403 }));

        const sessionFilter = url.searchParams.get('sessionId')?.trim() || undefined;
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
            const sendEvent = (env: EventEnvelope): boolean => {
              if (!isCookieSessionAlive(authRes.cookieId)) {
                clientHandle.close();
                return false;
              }
              if (ssePresentedRelayCode && !isPresentedRelayCodeActive(ssePresentedRelayCode)) {
                clientHandle.close();
                return false;
              }
              if (isPeerSse && PEER_DENIED_EVENT_DOMAINS.has(getEventDomain(env.event))) return false;
              if (sessionFilter && env.sessionId && env.sessionId !== sessionFilter) return false;
              if (domainFilter && !domainFilter.has(getEventDomain(env.event))) return false;
              const idLine = env.seq > 0 ? `id: ${env.seq}\n` : '';
              enqueueText(`event: event\n${idLine}data: ${JSON.stringify(env)}\n\n`);
              return !closed;
            };

            const clientHandle = {
              ...(principal.kind === 'device'
                ? { deviceId: principal.deviceId, authKind: (isPeerSse ? 'peer' : 'device') as DeviceAuthKind }
                : {}),
              ...(authRes.cookieId ? { cookieId: authRes.cookieId } : {}),
              ...(ssePresentedRelayCode ? { relayCode: ssePresentedRelayCode } : {}),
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
              activeSseClients.delete(clientHandle);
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

            activeSseClients.add(clientHandle);
            req.signal.addEventListener('abort', onAbort, { once: true });

            if (!isCookieSessionAlive(authRes.cookieId)) {
              clientHandle.close();
              return;
            }
            if (ssePresentedRelayCode) {
              if (!remoteAccessService) {
                clientHandle.close();
                return;
              }
              remoteAccessService.revokeExpiredPairingRelayCodes();
              if (!remoteAccessService.relayCodes.isCodeActive(ssePresentedRelayCode)) {
                clientHandle.close();
                return;
              }
            }

            if (sinceSeq <= 0) {
              const snap = sanitizeSnapshotForPrincipal(sink.getShellSnapshot(), principal);
              enqueueText(`event: snapshot\nid: ${snap.cursor}\ndata: ${JSON.stringify(snap)}\n\n`);
            } else {
              const replay = sink.readEventsSince(sinceSeq, sessionFilter);
              if (replay.gap) {
                enqueueText(`event: gap\ndata: ${JSON.stringify({ expectedSeq: sinceSeq + 1, currentSeq: sink.getCurrentSeq() })}\n\n`);
                const snap = sanitizeSnapshotForPrincipal(sink.getShellSnapshot(), principal);
                enqueueText(`event: snapshot\nid: ${snap.cursor}\ndata: ${JSON.stringify(snap)}\n\n`);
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
                const entry = browserSessions.get(authRes.cookieId);
                if (!entry || clockNow() > entry.expiresAt || !resolveTokenPrincipal(entry.rawToken)) {
                  if (entry) browserSessions.delete(authRes.cookieId);
                  revokeCookieConnections(authRes.cookieId);
                  clientHandle.close();
                  return;
                }
              } else if (!resolveTokenPrincipal(authRes.rawToken)) {
                clientHandle.close();
                return;
              }
              if (ssePresentedRelayCode) {
                if (!remoteAccessService) {
                  clientHandle.close();
                  return;
                }
                remoteAccessService.revokeExpiredPairingRelayCodes();
                if (!remoteAccessService.relayCodes.isCodeActive(ssePresentedRelayCode)) {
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
      }
      if (isMcpPathname) {
        const authRes = resolveRequestAuth(req);
        if (!authRes) return withCors(new Response('Unauthorized', { status: 401 }));
        if (!isAllowedForRequest(authRes.viaCookie, req.method === 'GET')) {
          return withCors(new Response('Forbidden Origin', { status: 403 }));
        }
        const principal = authRes.principal;
        if (principal.kind !== 'owner') {
          return withCors(new Response('Forbidden: MCP operator endpoint requires owner authentication', { status: 403 }));
        }
        const badRelayCode = rejectInvalidPresentedRelayCode(req.headers);
        if (badRelayCode) return withCors(badRelayCode);
        const presentedRelayCode = req.headers.get(RELAY_CODE_HEADER)?.trim() || undefined;
        const reqTransport = classifyRequestTransport(authRes);
        const reqIsRelayed = isRelayedHttpRequest(req.headers, reqTransport);
        return (async () => {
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
            if (daemonStopped || sink.isClosed()) {
              return withCors(new Response('Service Unavailable', { status: 503 }));
            }
            if (stepUpBlock) {
              return withCors(Response.json(stepUpBlock, { status: stepUpBlock.status }));
            }
            const postStepUpAuth = resolveRequestAuth(req);
            if (!isSameAuthContinuity(authRes, postStepUpAuth) || postStepUpAuth.principal.kind !== 'owner') {
              return withCors(new Response('Unauthorized', { status: 401 }));
            }
            const postStepUpBadRelay = rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
            if (postStepUpBadRelay) return withCors(postStepUpBadRelay);
            liveAuth = postStepUpAuth;
          }
          const livePrincipal = liveAuth.principal;
          if (req.method === 'GET') {
            const streamAbort = new AbortController();
            const combinedSignal = AbortSignal.any([req.signal, streamAbort.signal]);
            const mcpReq = new Request(req, { signal: combinedSignal });
            let cleaned = false;
            const cleanupMcpSse = (): void => {
              if (cleaned) return;
              cleaned = true;
              mcpSseClosers.delete(mcpReq);
              mcpSseCleanups.delete(mcpReq);
              activeSseClients.delete(mcpSseClient);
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
            activeSseClients.add(mcpSseClient);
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
                  ? !isPresentedRelayCodeActive(presentedRelayCode)
                  : false;
                if (!isCookieSessionAlive(liveAuth.cookieId) || relayCodeRevoked) {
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
        const authRes = resolveRequestAuth(req);
        if (!authRes) return withCors(new Response('Unauthorized', { status: 401 }));
        if (!isAllowedForRequest(authRes.viaCookie)) {
          return withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 }));
        }
        const badRelayCode = rejectInvalidPresentedRelayCode(req.headers);
        if (badRelayCode) return withCors(badRelayCode);
        const cl = Number.parseInt(req.headers.get('content-length') ?? '0', 10);
        if (Number.isFinite(cl) && cl > MAX_RPC_BODY_BYTES) {
          return withCors(Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: 'RPC body exceeds limit' }, { status: 413 }));
        }
        const headerIdempotencyKey = req.headers.get('x-idempotency-key') ?? undefined;
        if (req.signal.aborted) {
          return withCors(new Response('Client Closed Request', { status: 499 }));
        }
        return req.text().then(
          async (rawText) => {
            if (req.signal.aborted) {
              return withCors(new Response('Client Closed Request', { status: 499 }));
            }
            if (daemonStopped) {
              return withCors(new Response('Service Unavailable', { status: 503 }));
            }
            const postBodyAuth = resolveRequestAuth(req);
            if (!isSameAuthContinuity(authRes, postBodyAuth)) {
              return withCors(new Response('Unauthorized', { status: 401 }));
            }
            let liveAuth = postBodyAuth;
            const postBodyBadRelay = rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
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
            let reqTransport = classifyRequestTransport(liveAuth);
            let reqIsRelayed = isRelayedHttpRequest(req.headers, reqTransport);
            if (reqIsRelayed && relayStepUpVerifiedStorage.getStore() !== true) {
              const assertionHeader = req.headers.get(STEP_UP_ASSERTION_HEADER)
                ?? req.headers.get('x-goodvibes-step-up-assertion')
                ?? (typeof rec['stepUpAssertion'] === 'string' ? rec['stepUpAssertion'] : undefined);
              const stepUpBlock = await evaluateDaemonStepUp({
                principal: liveAuth.principal,
                methodName,
                params: rec['params'],
                bindingMethod: 'POST',
                bindingPath: `/api/rpc/${methodName}`,
                assertionHeader,
                validatedOrigin: allowedCorsOrigin,
                boundPort: httpCtx.boundPort,
              });
              if (req.signal.aborted) {
                return withCors(new Response('Client Closed Request', { status: 499 }));
              }
              if (daemonStopped || sink.isClosed()) {
                return withCors(new Response('Service Unavailable', { status: 503 }));
              }
              if (stepUpBlock) {
                return withCors(Response.json(stepUpBlock, { status: stepUpBlock.status }));
              }
              const postStepUpAuth = resolveRequestAuth(req);
              if (!isSameAuthContinuity(authRes, postStepUpAuth)) {
                return withCors(new Response('Unauthorized', { status: 401 }));
              }
              const postStepUpBadRelay = rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
              if (postStepUpBadRelay) return withCors(postStepUpBadRelay);
              liveAuth = postStepUpAuth;
              reqTransport = classifyRequestTransport(liveAuth);
              reqIsRelayed = isRelayedHttpRequest(req.headers, reqTransport);
            }
            const livePrincipal = liveAuth.principal;
            const res = await requestPrincipalStorage.run(livePrincipal, () =>
              requestTransportStorage.run(reqTransport, () =>
                requestRelayedStorage.run(reqIsRelayed, () =>
                  requestOriginStorage.run(allowedCorsOrigin, () =>
                    registry.invoke(
                      methodName,
                      rec['params'],
                      idempotencyKey,
                      (method, riskClass) => authorizeDaemonRpc(livePrincipal, method, riskClass),
                      livePrincipal.kind === 'device' ? `device:${livePrincipal.deviceId}` : 'owner',
                    ),
                  ),
                ),
              ),
            );
            return withCors(Response.json(res, { status: res.ok ? 200 : res.status }));
          },
          () => {
            if (req.signal.aborted) {
              return withCors(new Response('Client Closed Request', { status: 499 }));
            }
            return withCors(Response.json({ ok: false, code: 'INVALID_BODY', message: 'Failed to read request body' }, { status: 400 }));
          },
        );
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
  localHttpDispatchRef = async (req: Request): Promise<Response> => {
    const out = await handleHttpRequest(req, {
      boundPort: serverCleanupRef?.port ?? requestedPort,
      remoteAddress: '127.0.0.1',
    });
    return out ?? new Response('Bad Request', { status: 400 });
  };

  const server = Bun.serve<WsData>({
    hostname: host,
    port: requestedPort,
    maxRequestBodySize: MAX_RPC_BODY_BYTES,
    fetch(req, srv) {
      return handleHttpRequest(req, {
        boundPort: srv.port ?? requestedPort,
        remoteAddress: srv.requestIP(req)?.address ?? '',
        upgradeWs: (r, opts) => srv.upgrade(r, {
          data: opts.data,
          ...(opts.headers ? { headers: opts.headers } : {}),
        }),
      });
    },
    websocket: {
      maxPayloadLength: 32 * 1024 * 1024,
      open(ws) {
        if (daemonStopped) {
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
          const handlers = ws.data.handlers;
          ws.data.handlers = undefined;
          handlers?.onClose();
          if (ws.data.deviceWsEntry) {
            activeDeviceWsEntries.delete(ws.data.deviceWsEntry);
            ws.data.deviceWsEntry = undefined;
          }
          if (ws.data.relayCodeEntry) {
            activeRelayCodeWsEntries.delete(ws.data.relayCodeEntry);
            ws.data.relayCodeEntry = undefined;
          }
          if (ws.data.cookieId && ws.data.cookieCloser) {
            const set = activeCookieWsClosers.get(ws.data.cookieId);
            if (set) {
              set.delete(ws.data.cookieCloser);
              if (set.size === 0) activeCookieWsClosers.delete(ws.data.cookieId);
            }
            ws.data.cookieCloser = undefined;
          }
          if (ws.data.outbox) {
            const existingOutbox = ws.data.outbox;
            ws.data.outbox = undefined;
            activeWsOutboxes.delete(existingOutbox);
            existingOutbox.close();
          }
          closeSocket(code, reason);
        };
        ws.data.closeSocket = detachAndClose;
        if (!isCookieSessionAlive(ws.data.cookieId)) {
          detachAndClose(4001, 'Session expired or logged out');
          return;
        }
        if (ws.data.presentedRelayCode) {
          if (!remoteAccessService) {
            detachAndClose(4001, 'Relay code revoked');
            return;
          }
          remoteAccessService.revokeExpiredPairingRelayCodes();
          if (!remoteAccessService.relayCodes.isCodeActive(ws.data.presentedRelayCode)) {
            detachAndClose(4001, 'Relay code revoked');
            return;
          }
          const relayCodeEntry = {
            relayCode: ws.data.presentedRelayCode,
            close: () => detachAndClose(4001, 'Relay code revoked'),
          };
          ws.data.relayCodeEntry = relayCodeEntry;
          activeRelayCodeWsEntries.add(relayCodeEntry);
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
          wsEventsDropped += count;
        });
        ws.data.outbox = outbox;
        activeWsOutboxes.add(outbox);
        if (ws.data.cookieId) {
          let set = activeCookieWsClosers.get(ws.data.cookieId);
          if (!set) {
            set = new Set<() => void>();
            activeCookieWsClosers.set(ws.data.cookieId, set);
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
          activeDeviceWsEntries.add(deviceWsEntry);
        }
        const checkWsSessionAndRelayAlive = (): { readonly code: string; readonly message: string; readonly status: number } | null => {
          if (daemonStopped || sink.isClosed()) {
            detachAndClose(1001, 'Daemon shutting down');
            return { code: 'SERVICE_UNAVAILABLE', message: 'Daemon shutting down', status: 503 };
          }
          if (!isCookieSessionAlive(ws.data.cookieId)) {
            detachAndClose(4001, 'Session expired or logged out');
            return { code: 'UNAUTHORIZED', message: 'Session expired or logged out', status: 401 };
          }
          if (ws.data.presentedRelayCode) {
            if (!remoteAccessService) {
              detachAndClose(4001, 'Relay code revoked');
              return { code: 'RELAY_CODE_REVOKED', message: 'Presented relay code is missing, unknown, or revoked.', status: 401 };
            }
            remoteAccessService.revokeExpiredPairingRelayCodes();
            if (!remoteAccessService.relayCodes.isCodeActive(ws.data.presentedRelayCode)) {
              detachAndClose(4001, 'Relay code revoked');
              return { code: 'RELAY_CODE_REVOKED', message: 'Presented relay code is missing, unknown, or revoked.', status: 401 };
            }
          }
          const liveNow = ws.data.rawToken ? resolveTokenPrincipal(ws.data.rawToken) : ws.data.principal;
          if (!liveNow) {
            detachAndClose(4001, 'Unauthorized');
            return { code: 'UNAUTHORIZED', message: 'Unauthorized', status: 401 };
          }
          ws.data.principal = liveNow;
          return null;
        };
        ws.data.handlers = hub.attach({
          send: (frame) => {
            if (!isCookieSessionAlive(ws.data.cookieId)) {
              detachAndClose(4001, 'Session expired or logged out');
              return;
            }
            if (ws.data.presentedRelayCode && !isPresentedRelayCodeActive(ws.data.presentedRelayCode)) {
              detachAndClose(4001, 'Relay code revoked');
              return;
            }
            if (isPeerPrincipal(ws.data.principal)) {
              if (frame.kind === 'event' && PEER_DENIED_EVENT_DOMAINS.has(getEventDomain(frame.envelope.event))) {
                return;
              }
              if (frame.kind === 'snapshot') {
                outbox.send(JSON.stringify({
                  ...frame,
                  snapshot: sanitizeSnapshotForPrincipal(frame.snapshot, ws.data.principal),
                }));
                return;
              }
            }
            outbox.send(JSON.stringify(frame));
          },
          ...(!peerWs
            ? {
                sendRaw: (serialized: string) => {
                  if (!isCookieSessionAlive(ws.data.cookieId)) {
                    detachAndClose(4001, 'Session expired or logged out');
                    return;
                  }
                  if (ws.data.presentedRelayCode && !isPresentedRelayCodeActive(ws.data.presentedRelayCode)) {
                    detachAndClose(4001, 'Relay code revoked');
                    return;
                  }
                  outbox.send(serialized);
                },
              }
            : {}),
          close: () => {
            detachAndClose(4003, 'Device revoked');
          },
          ...(principal.kind === 'device' ? { deviceId: principal.deviceId } : {}),
          authorize: (method, riskClass) => {
            const live = ws.data.principal;
            if (!live) return 'Unauthorized';
            return authorizeDaemonRpc(live, method, riskClass);
          },
          authorizeSubscribe: (domains) => {
            const live = ws.data.principal;
            if (!live) return 'Unauthorized';
            if (isPeerPrincipal(live) && domains?.some((d) => PEER_DENIED_EVENT_DOMAINS.has(d))) {
              return 'Peer links cannot subscribe to restricted event domains';
            }
            return null;
          },
          beforeRpc: async (frame, rawAssembled) => {
            const preCheckFailure = checkWsSessionAndRelayAlive();
            if (preCheckFailure) {
              return preCheckFailure;
            }
            if (ws.data.isRelayed !== true) {
              return null;
            }
            let stepUpRequired = false;
            try {
              if (daemonStopped || sink.isClosed()) {
                detachAndClose(1001, 'Daemon shutting down');
                return { code: 'SERVICE_UNAVAILABLE', message: 'Daemon shutting down', status: 503 };
              }
              stepUpRequired = sink.getSetting<boolean>('remote.requireStepUpForMutations', false) === true;
            } catch {
              if (daemonStopped || sink.isClosed()) {
                detachAndClose(1001, 'Daemon shutting down');
                return { code: 'SERVICE_UNAVAILABLE', message: 'Daemon shutting down', status: 503 };
              }
              stepUpRequired = true;
            }
            if (!stepUpRequired) {
              return null;
            }
            const live = ws.data.principal;
            if (!live) {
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
            const authzDenied = authorizeDaemonRpc(live, methodName, riskClass);
            if (authzDenied) {
              return { code: 'FORBIDDEN', message: authzDenied, status: 403 };
            }
            if (!remoteAccessService) {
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
            const wsBoundPort = ws.data.boundPort ?? serverCleanupRef?.port ?? requestedPort;
            const { expectedOrigins, expectedRpId } = resolveStepUpWebAuthnExpectations(wsBoundPort, ws.data.allowedOrigin);
            const paramSessionId = typeof paramsObj?.['sessionId'] === 'string' && paramsObj['sessionId'].trim()
              ? paramsObj['sessionId'].trim()
              : undefined;
            const principalId = live.kind === 'owner' ? 'owner' : live.deviceId;
            const activeRid = relayReachabilityController?.rendezvousId ?? undefined;
            let decision: Awaited<ReturnType<RemoteAccessService['stepUp']['evaluateStepUp']>>;
            try {
              decision = await remoteAccessService.stepUp.evaluateStepUp({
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
              if (daemonStopped || sink.isClosed()) {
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
              if (daemonStopped || sink.isClosed()) {
                detachAndClose(1001, 'Daemon shutting down');
                return { code: 'SERVICE_UNAVAILABLE', message: 'Daemon shutting down', status: 503 };
              }
              stillRequired = sink.getSetting<boolean>('remote.requireStepUpForMutations', false) === true;
            } catch {
              if (daemonStopped || sink.isClosed()) {
                detachAndClose(1001, 'Daemon shutting down');
                return { code: 'SERVICE_UNAVAILABLE', message: 'Daemon shutting down', status: 503 };
              }
              stillRequired = true;
            }
            if (!remoteAccessService && stillRequired) {
              return {
                code: 'STEP_UP_REQUIRED',
                refusalCode: 'no-credentials-registered',
                ...describeStepUpRefusal('no-credentials-registered'),
                message: 'Step-up is required for relayed mutations, but mod-remote-access is disabled.',
                status: 428,
              };
            }
            const postRid = relayReachabilityController?.rendezvousId ?? undefined;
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
                requestRelayedStorage.run(ws.data.isRelayed === true, () =>
                  requestOriginStorage.run(ws.data.allowedOrigin ?? null, fn),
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
        if (daemonStopped) {
          closeNow(1001, 'Daemon shutting down');
          return;
        }
        // Re-validate cookie session & live token principal on EVERY incoming WS message so
        // logout, device revocation, expiry, and live permissions.mode peer-ceiling tightening take effect immediately!
        if (!isCookieSessionAlive(ws.data.cookieId)) {
          closeNow(4001, 'Session expired or logged out');
          return;
        }
        if (ws.data.presentedRelayCode) {
          if (!remoteAccessService) {
            closeNow(4001, 'Relay code revoked');
            return;
          }
          remoteAccessService.revokeExpiredPairingRelayCodes();
          if (!remoteAccessService.relayCodes.isCodeActive(ws.data.presentedRelayCode)) {
            closeNow(4001, 'Relay code revoked');
            return;
          }
        }
        const livePrincipal = ws.data.rawToken ? resolveTokenPrincipal(ws.data.rawToken) : ws.data.principal;
        if (!livePrincipal) {
          closeNow(4001, 'Unauthorized');
          return;
        }
        ws.data.principal = livePrincipal;
        const transport: RequestTransportKind = livePrincipal.kind === 'device'
          ? 'paired-channel'
          : ws.data.isRelayed === true
            ? (ws.data.transport === 'paired-channel' ? 'paired-channel' : 'remote-unpaired')
            : (ws.data.transport ?? 'remote-unpaired');
        const raw = typeof message === 'string' ? message : Buffer.from(message).toString('utf8');
        void requestPrincipalStorage.run(livePrincipal, () =>
          requestTransportStorage.run(transport, () =>
            requestRelayedStorage.run(ws.data.isRelayed === true, () =>
              requestOriginStorage.run(ws.data.allowedOrigin ?? null, () =>
                ws.data.handlers?.onMessage(raw) ?? Promise.resolve(),
              ),
            ),
          ),
        );
      },
      drain(ws) {
        ws.data.outbox?.notifyDrain();
      },
      close(ws) {
        ws.data.handlers?.onClose();
        ws.data.handlers = undefined;
        if (ws.data.deviceWsEntry) {
          activeDeviceWsEntries.delete(ws.data.deviceWsEntry);
          ws.data.deviceWsEntry = undefined;
        }
        if (ws.data.relayCodeEntry) {
          activeRelayCodeWsEntries.delete(ws.data.relayCodeEntry);
          ws.data.relayCodeEntry = undefined;
        }
        if (ws.data.cookieId) {
          const set = activeCookieWsClosers.get(ws.data.cookieId);
          if (set) {
            if (ws.data.cookieCloser) {
              set.delete(ws.data.cookieCloser);
              ws.data.cookieCloser = undefined;
            }
            if (set.size === 0) activeCookieWsClosers.delete(ws.data.cookieId);
          }
        }
        if (ws.data.outbox) {
          activeWsOutboxes.delete(ws.data.outbox);
          ws.data.outbox.close();
          ws.data.outbox = undefined;
        }
      },
    },
  });
  serverCleanupRef = server;

  if (remoteAccessService && sink.getSetting<boolean>('remote.relayEnabled', false) === true) {
    await reconcileRelayReachability();
  }

  if (dbPath !== ':memory:') {
    bootRollback.markBootHealthy();
    if (nativeDriver && process.env['GOODVIBES_TEST_ISOLATED'] !== '1') {
      void nativeDriver.modelCatalog.refresh({ force: false }).catch(() => {});
    }
  }
  autoUpdater.start();

  const actualPort = server.port ?? requestedPort;
  const connectableHost = host === '0.0.0.0'
    ? '127.0.0.1'
    : host === '::' || host === '[::]'
      ? '[::1]'
      : host.includes(':') && !host.startsWith('[')
        ? `[${host}]`
        : host;
  const httpUrl = `http://${connectableHost}:${actualPort}`;
  const wsUrl = `ws://${connectableHost}:${actualPort}/ws`;
  const discoveryPath = join(dataDir, 'daemon.json');

  if (options.writeDiscoveryFile !== false) {
    writeFileAtomic(
      discoveryPath,
      JSON.stringify({ pid: process.pid, host, port: actualPort, url: httpUrl, wsUrl, token, startedAt: Date.now() }, null, 2),
      { mode: 0o600, ensurePrivateParent: true },
    );
  }

  let stopPromise: Promise<void> | null = null;
  const stopDaemon = (): Promise<void> => {
    if (stopPromise) return stopPromise;
    daemonStopped = true;
    daemonShutdownAbort.abort();
    stopPromise = (async () => {
      try {
        relayReachabilityController?.dispose();
        setRelayReachabilityController(null);
      } catch { /* ignore */ }
      try { settingSubscribers.clear(); } catch { /* ignore */ }
      try {
        clearInterval(browserSessionSweepTimer);
        browserSessionSweepCleanupRef = null;
      } catch { /* ignore */ }
      try { browserSessions.clear(); } catch { /* ignore */ }
      try { wsTickets.clear(); } catch { /* ignore */ }
      try { activeCookieWsClosers.clear(); } catch { /* ignore */ }
      try { activeDeviceWsEntries.clear(); } catch { /* ignore */ }
      try { activeRelayCodeWsEntries.clear(); } catch { /* ignore */ }
      try { autoUpdater.stop(); } catch { /* ignore */ }
      try { unsubRuntimeEvents(); } catch { /* ignore */ }
      for (const sse of [...activeSseClients]) {
        try { sse.close(); } catch { /* ignore */ }
      }
      activeSseClients.clear();
      for (const outbox of [...activeWsOutboxes]) {
        try { outbox.close(); } catch { /* ignore */ }
      }
      activeWsOutboxes.clear();
      try { engine.dispose(); } catch { /* ignore */ }
      for (const ds of [...activeDriverSessions.values()]) {
        try { await ds.session.stop(); } catch { /* ignore */ }
      }
      activeDriverSessions.clear();
      for (const fid of [...activeSubscriptionFlows.keys()]) {
        try { cleanupSubscriptionFlow(fid); } catch { /* ignore */ }
      }
      activeSubscriptionFlows.clear();
      try { nativeDriver?.dispose(); } catch { /* ignore */ }
      try { claudeDriver?.dispose(); } catch { /* ignore */ }
      for (const d of drivers.list()) {
        if (d === nativeDriver || d === claudeDriver) continue;
        try { d.dispose?.(); } catch { /* ignore */ }
      }
      for (const entry of [...mcpClients.values()]) {
        try { await entry.client.stop(); } catch { /* ignore */ }
      }
      mcpClients.clear();
      for (const sched of [...codeIndexSchedulers.values()]) {
        try { sched.dispose(); } catch { /* ignore */ }
      }
      codeIndexSchedulers.clear();
      for (const codeIdx of [...codeIndexStores.values()]) {
        try { codeIdx.close(); } catch { /* ignore */ }
      }
      codeIndexStores.clear();
      try { universalHttpMcp.close(); } catch { /* ignore */ }
      try { stopAllBackgroundProcesses(); } catch { /* ignore */ }
      try { hub.dispose(); } catch { /* ignore */ }
      try { await registry.disposeAll(); } catch { /* ignore */ }
      try { server.stop(true); } catch { /* ignore */ }
      try { decisionLog[Symbol.dispose](); } catch { /* ignore */ }
      decisionLogCleanupRef = null;
      try { sink.close(); } catch { /* ignore */ }
      try { homeLock?.release(); } catch { /* ignore */ }
      if (options.writeDiscoveryFile !== false && existsSync(discoveryPath)) {
        try {
          const parsed = JSON.parse(readFileSync(discoveryPath, 'utf8')) as { pid?: number };
          if (parsed.pid === process.pid) {
            rmSync(discoveryPath, { force: true });
          }
        } catch { /* ignore */ }
      }
    })();
    return stopPromise;
  };
  stopDaemonRef = stopDaemon;

  return {
    port: actualPort,
    host,
    url: httpUrl,
    wsUrl,
    token,
    dataDir,
    sink,
    engine,
    registry,
    drivers,
    tools,
    fleet,
    pty,
    preview,
    bootRollback,
    autoUpdater,
    cardRedactor: sharedCardRedactor,
    getRelayReachability: () => relayReachabilityController,
    dispatchHttp: (req) => localHttpDispatchRef!(req),
    stop: stopDaemon,
  };
  } catch (startupErr) {
    try { daemonShutdownAbort.abort(); } catch { /* ignore */ }
    try {
      relayReachabilityCleanupRef.current?.dispose();
      relayReachabilityCleanupRef.current = null;
    } catch { /* ignore */ }
    try { settingSubscribersCleanupRef?.clear(); } catch { /* ignore */ }
    try {
      if (browserSessionSweepCleanupRef) {
        clearInterval(browserSessionSweepCleanupRef);
        browserSessionSweepCleanupRef = null;
      }
    } catch { /* ignore */ }
    try { autoUpdaterCleanupRef?.stop(); } catch { /* ignore */ }
    try { unsubRuntimeCleanupRef?.(); } catch { /* ignore */ }
    try { engineRef?.dispose(); } catch { /* ignore */ }
    try { nativeDriverCleanupRef?.dispose(); } catch { /* ignore */ }
    try { claudeDriverCleanupRef?.dispose(); } catch { /* ignore */ }
    if (driversCleanupRef) {
      for (const d of driversCleanupRef.list()) {
        if (d === nativeDriverCleanupRef || d === claudeDriverCleanupRef) continue;
        try { d.dispose?.(); } catch { /* ignore */ }
      }
    }
    if (mcpClientsCleanupRef) {
      for (const entry of [...mcpClientsCleanupRef.values()]) {
        try { await entry.client.stop(); } catch { /* ignore */ }
      }
      mcpClientsCleanupRef.clear();
    }
    try { universalHttpMcpCleanupRef?.close(); } catch { /* ignore */ }
    try { hubCleanupRef?.dispose(); } catch { /* ignore */ }
    try { await registryCleanupRef?.disposeAll(); } catch { /* ignore */ }
    try { serverCleanupRef?.stop(true); } catch { /* ignore */ }
    try { decisionLogCleanupRef?.[Symbol.dispose](); } catch { /* ignore */ }
    try { sinkCleanupRef?.close(); } catch { /* ignore */ }
    try { homeLock?.release(); } catch { /* ignore */ }
    throw startupErr;
  }
}
