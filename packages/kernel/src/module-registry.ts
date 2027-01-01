import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import type { ZodIssue } from 'zod';
import type {
  CallFate,
  ChangingList,
  EventDomain,
  EventEnvelope,
  GoodVibesModule,
  ModuleEventFilter,
  ModuleHttpAuthMode,
  ModuleHttpMethod,
  ModuleHttpRouteRegistration,
  ModuleManifest,
  ModuleOutboxHandler,
  ModuleOutboxHandlerOptions,
  ModuleToolRegistration,
  OutboxReplayClass,
  RiskClass,
  RpcAuthPolicy,
  RpcCall,
  RpcMethodRegistration,
  RpcOutcome,
  ShellSnapshot,
  WsClientFrame,
  WsServerFrame,
} from '@goodvibes/contracts';
import {
  eventWithFilesUpTo,
  getEventDomain,
  MAY_ONLY,
  MODULE_HTTP_AUTH_MODES,
  MODULE_HTTP_METHODS,
  MODULE_HTTP_SCOPE_PATTERN,
  OUTBOX_REPLAY_CLASSES,
  RefusedError,
  RPC_PARTS_PATH,
  RPC_RESEND_WITHIN_MS,
  SOCKET_FILES_CHARS,
  STOPPED_CODE,
  StoppedError,
  unrefTimer,
  WEBSOCKET_MAX_MESSAGE_CHARS,
  WsClientFrameSchema,
} from '@goodvibes/contracts';
import { jsonOf } from '@goodvibes/contracts/large-json';
import { doInSteps, isLongJson, parseLongJson, rest, STEP_MS, withReason } from '@goodvibes/sandbox';
import { CallBook, DONE_ALREADY } from './rpc-call-dedup.ts';
import { ChangeNotice, LIST_TOLD_EVERY_MS } from './change-notice.ts';
import { EventFeed } from './event-feed.ts';
import type { EventSink } from './event-sink.ts';
import {
  buildModuleStorageNamespace,
  claimModuleStorageNamespace,
  createModuleStorageOwnershipRegistry,
} from './module-storage-namespace.ts';
import { ClientLiveDeltaTracker } from './delta-coalescer.ts';
import { RpcLatencyTracker, type RpcLatencySnapshot } from './rpc-latency.ts';
import { lengthOf, NoRoomForMessageError, WebSocketMessageAssembler } from './ws-transport.ts';

const IDEMPOTENCY_DENIED_METHOD_PREFIXES: readonly string[] = [
  'remote.',
  'pairing.',
  'auth.',
  'stepup.',
  'secrets.',
  'secret.',
  'secretprompt.',
  'onepassword.',
  'op.',
  'oauth.',
  'cluster.',
  'peer.',
  'peers.',
  'cloudflare.',
  'mcp.servers.',
];

const IDEMPOTENCY_DENIED_METHOD_SEGMENT_RE =
  /(?:^|[._-])(?:pair|pairing|mint|token|secret|secrets|credential|credentials|password|oauth|auth|redeem|rotate|revoke|key|code|snapshot)(?:$|[._-])/i;

const IDEMPOTENCY_SENSITIVE_VALUE_RE =
  /\bgv(?:dev|cont|pair|tok|sess)?_[A-Za-z0-9_-]{8,}|"(?:token|accessToken|refreshToken|deviceToken|companionToken|continuationToken|sessionToken|pairingCode|oneTimeCode|code|secret|password|apiKey|privateKey|authorization|cookie|credential|credentials)"\s*:/i;

const MAX_IDEMPOTENCY_RESPONSE_BYTES = 64 * 1024;

/** What is wrong with a call, for the person who filled in the fields. */
const problemsIn = (issues: readonly ZodIssue[]): string => issues.map((issue) => {
  const name = issue.path.join('.') || 'root';
  const isTooLong = issue.code === 'too_big' && issue.type === 'string' && issue.message.startsWith('String must');
  return isTooLong ? `"${name}" can have ${issue.maximum} characters at most` : `${name}: ${issue.message}`;
}).join('; ');

/** Whether a call with a key is done only once. The others take in or give out secrets, and nothing is kept of them. */
function isDoneOncePerKey(method: string): boolean {
  const lower = method.toLowerCase();
  if (IDEMPOTENCY_DENIED_METHOD_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
    return false;
  }
  if (IDEMPOTENCY_DENIED_METHOD_SEGMENT_RE.test(lower)) {
    return false;
  }
  return true;
}

/** An answer as JSON, or '' for one that is not written down: it is large, or may hold a secret. */
function answerToSave(result: unknown, riskClass: RiskClass): string {
  if (riskClass === 'admin') return '';
  const serialized = JSON.stringify(result ?? null);
  return Buffer.byteLength(serialized, 'utf8') > MAX_IDEMPOTENCY_RESPONSE_BYTES || IDEMPOTENCY_SENSITIVE_VALUE_RE.test(serialized)
    ? ''
    : serialized;
}

/** What tells the params of one call from those of another. With a very long text in them it is worked out in steps. */
function digestOf(params: unknown): string | Generator<void, string> {
  const json = jsonOf(params ?? null);
  const hash = createHash('sha256');
  if (typeof json === 'string') return hash.update(json).digest('hex');
  return (function* () {
    for (const piece of json) {
      hash.update(piece);
      yield;
    }
    return hash.digest('hex');
  })();
}

export interface ModuleToolBridge {
  readonly hasTool: (name: string) => boolean;
  readonly registerTool: (tool: ModuleToolRegistration) => void;
  readonly unregisterTool: (name: string) => void;
}

export interface RegisteredOutboxHandler {
  readonly moduleId: string;
  readonly kind: string;
  readonly replayClass: OutboxReplayClass;
  readonly handler: ModuleOutboxHandler;
}

export interface ModuleOutboxBridge {
  readonly hasHandler: (kind: string) => boolean;
  readonly registerHandler: (
    kind: string,
    handler: ModuleOutboxHandler,
    opts?: ModuleOutboxHandlerOptions,
  ) => void;
  readonly unregisterHandler: (kind: string) => void;
  readonly enqueueEffect?: ((
    kind: string,
    payload: Record<string, unknown>,
    opts?: {
      readonly sessionId?: string | undefined;
      readonly replayClass?: OutboxReplayClass | undefined;
      readonly maxAttempts?: number | undefined;
    },
  ) => number) | undefined;
}

export interface RegisteredHttpRoute {
  readonly moduleId: string;
  readonly method: ModuleHttpMethod;
  readonly path: string;
  readonly auth: ModuleHttpAuthMode;
  readonly requiredScopes: readonly string[];
  readonly description?: string | undefined;
  readonly handler: ModuleHttpRouteRegistration['handler'];
}

export type RegisteredModuleHttpRoute = RegisteredHttpRoute;

export interface MatchedHttpRoute extends RegisteredHttpRoute {
  readonly params: Readonly<Record<string, string>>;
}

export interface ModuleHttpRouteBridge {
  readonly hasRoute?: ((method: ModuleHttpMethod, path: string) => boolean) | undefined;
  readonly registerRoute: (route: RegisteredHttpRoute) => void;
  readonly unregisterRoute: (method: ModuleHttpMethod, path: string) => void;
}

export interface ModuleRegistryBridges {
  readonly toolBridge?: ModuleToolBridge | undefined;
  readonly outboxBridge?: ModuleOutboxBridge | undefined;
  readonly httpRouteBridge?: ModuleHttpRouteBridge | undefined;
  readonly onListChanged?: ((list: ChangingList) => void) | undefined;
  /** Why no module that runs has this method, when one that doesn't run has it. */
  readonly whyMissing?: ((method: string) => string | undefined) | undefined;
  /** Does what a call asks for and comes back once the keys that it stored are in their file. */
  readonly untilKept?: (<T>(run: () => Promise<T>) => Promise<T>) | undefined;
  /**
   * Whether a call is done somewhere else, or here with other parameters. `key` is what its client has named it with, the
   * same one when it calls again. Undefined for one that is done here as it is.
   */
  readonly placeOf?: ((method: string, params: unknown, call: RpcCall, key: string | undefined) => PlaceOfCall | undefined) | undefined;
}

export type PlaceOfCall = { readonly answer: Promise<unknown> } | { readonly params: unknown };

type RouteSegment =
  | { readonly kind: 'static'; readonly value: string }
  | { readonly kind: 'param'; readonly name: string };

interface InternalHttpRouteEntry {
  readonly route: RegisteredHttpRoute;
  readonly segments: readonly RouteSegment[];
  readonly hasParams: boolean;
}

const ROUTE_PARAM_NAME_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_]*$/;
const ROUTE_INVALID_CHAR_PATTERN = /[\u0000-\u001f\u007f\s?#\\%*]/;
const LOOKUP_INVALID_CHAR_PATTERN = /[\u0000-\u001f\u007f\s\\]/;

const RESERVED_CORE_EXACT_PATHS = new Set<string>([
  '/', '/health', '/ws', '/events', '/api', '/api/rpc', RPC_PARTS_PATH, '/api/events',
  '/api/local-session', '/api/browser-session', '/api/ws-ticket', '/api/logout',
  '/api/pair', '/api/auth', '/api/share', '/api/handoff', '/api/backup',
  '/api/plugins/channels', '/api/plugins/panel-html',
  '/api/preview', '/api/preview/http', '/api/preview/tunnel', '/api/preview/pipes', '/api/webhooks/github',
  '/mcp', '/mcp/sse', '/mcp/messages', '/mcp/up',
  '/api/mcp', '/api/mcp/sse', '/api/mcp/messages', '/api/mcp/apps',
  '/v1', '/a2a', '/.well-known', '/.well-known/agent.json',
]);
const RESERVED_CORE_PREFIXES = [
  '/ws/', '/events/', '/api/rpc/', '/api/pair/', '/api/auth/', '/api/share/', '/api/handoff/',
  '/api/backup/', '/api/preview/', '/api/plugins/channels/', '/api/plugins/panel-html/',
  '/mcp/', '/mcp/up/', '/api/mcp/', '/api/mcp/apps/', '/v1/', '/a2a/', '/.well-known/',
] as const;
const RESERVED_CORE_PREFIX_SEGMENTS: readonly (readonly string[])[] = RESERVED_CORE_PREFIXES.map((prefix) =>
  prefix.replace(/^\/+|\/+$/g, '').toLowerCase().split('/'),
);
const RESERVED_CORE_PROBE_PATHS = [
  '/', '/health', '/ws', '/ws/stream', '/events', '/events/stream',
  '/api', '/api/rpc', '/api/rpc/call', RPC_PARTS_PATH, '/api/events', '/api/local-session', '/api/browser-session',
  '/api/ws-ticket', '/api/logout', '/api/pair', '/api/pair/redeem',
  '/api/auth', '/api/auth/oidc/status', '/api/auth/oidc/start', '/api/auth/oidc/callback', '/api/auth/oidc/logout',
  '/api/share', '/api/share/redeem', '/api/handoff', '/api/handoff/upload',
  '/api/backup', '/api/backup/export', '/api/backup/import',
  '/api/plugins/channels', '/api/plugins/channels/hook', '/api/plugins/panel-html', '/api/plugins/panel-html/view',
  '/api/preview', '/api/preview/http', '/api/preview/tunnel', '/api/preview/pipes', '/api/webhooks/github',
  '/mcp', '/mcp/sse', '/mcp/messages', '/mcp/up', '/mcp/up/server',
  '/api/mcp', '/api/mcp/sse', '/api/mcp/messages', '/api/mcp/apps', '/api/mcp/apps/res',
  '/v1', '/v1/chat/completions', '/v1/runs', '/v1/runs/run_1',
  '/a2a', '/a2a/tasks', '/.well-known', '/.well-known/agent.json', '/.well-known/openid-configuration',
] as const;

export { buildModuleStorageNamespace };

function isReservedCorePath(normalizedPath: string): boolean {
  const lower = normalizedPath.toLowerCase();
  if (RESERVED_CORE_EXACT_PATHS.has(lower)) return true;
  return RESERVED_CORE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function matchesReservedCorePrefixSegments(segments: readonly RouteSegment[]): boolean {
  for (const prefixSegs of RESERVED_CORE_PREFIX_SEGMENTS) {
    if (segments.length < prefixSegs.length) continue;
    let overlaps = true;
    for (let i = 0; i < prefixSegs.length; i += 1) {
      const seg = segments[i]!;
      if (seg.kind === 'static' && seg.value.toLowerCase() !== prefixSegs[i]!) {
        overlaps = false;
        break;
      }
    }
    if (overlaps) return true;
  }
  return false;
}

function matchesSegmentsCaseInsensitive(segments: readonly RouteSegment[], candidatePath: string): boolean {
  const candidateSegs = candidatePath === '/' ? [] : candidatePath.slice(1).split('/');
  if (candidateSegs.length !== segments.length) return false;
  for (let i = 0; i < segments.length; i += 1) {
    const patternSeg = segments[i]!;
    const candSeg = candidateSegs[i]!;
    if (patternSeg.kind === 'static' && patternSeg.value.toLowerCase() !== candSeg.toLowerCase()) {
      return false;
    }
  }
  return true;
}

function parseAndNormalizeRoutePattern(rawPath: string): {
  readonly normalizedPath: string;
  readonly canonicalPath: string;
  readonly segments: readonly RouteSegment[];
  readonly hasParams: boolean;
} {
  if (typeof rawPath !== 'string' || rawPath.length === 0 || !rawPath.startsWith('/')) {
    throw new Error(`Invalid HTTP route path "${String(rawPath)}": must start with "/"`);
  }
  if (ROUTE_INVALID_CHAR_PATTERN.test(rawPath)) {
    throw new Error(`Invalid HTTP route path "${rawPath}": contains forbidden characters`);
  }
  const collapsed = rawPath.replace(/\/+/g, '/');
  const normalizedPath = collapsed.length > 1 && collapsed.endsWith('/') ? collapsed.slice(0, -1) : collapsed;
  const rawSegments = normalizedPath === '/' ? [] : normalizedPath.slice(1).split('/');
  const segments: RouteSegment[] = [];
  const seenParams = new Set<string>();
  let hasParams = false;

  for (const seg of rawSegments) {
    if (seg === '.' || seg === '..') {
      throw new Error(`Invalid HTTP route path "${rawPath}": dot segments are forbidden`);
    }
    if (seg.startsWith(':')) {
      const name = seg.slice(1);
      if (!ROUTE_PARAM_NAME_PATTERN.test(name)) {
        throw new Error(`Invalid HTTP route parameter "${seg}" in path "${rawPath}"`);
      }
      if (seenParams.has(name)) {
        throw new Error(`Duplicate HTTP route parameter ":${name}" in path "${rawPath}"`);
      }
      seenParams.add(name);
      hasParams = true;
      segments.push({ kind: 'param', name });
    } else {
      segments.push({ kind: 'static', value: seg });
    }
  }

  if (
    isReservedCorePath(normalizedPath)
    || RESERVED_CORE_PROBE_PATHS.some((probe) => matchesSegmentsCaseInsensitive(segments, probe))
    || matchesReservedCorePrefixSegments(segments)
  ) {
    throw new Error(`Cannot register reserved core HTTP path: ${normalizedPath}`);
  }

  const canonicalPath = segments.length === 0
    ? '/'
    : `/${segments.map((s) => (s.kind === 'param' ? ':' : s.value)).join('/')}`;

  return { normalizedPath, canonicalPath, segments, hasParams };
}

function parameterizedRoutesOverlap(a: readonly RouteSegment[], b: readonly RouteSegment[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const segA = a[i]!;
    const segB = b[i]!;
    if (segA.kind === 'static' && segB.kind === 'static' && segA.value !== segB.value) {
      return false;
    }
  }
  return true;
}

function normalizeLookupPath(rawPath: string): {
  readonly decodedPath: string;
  readonly decodedSegments: readonly string[];
} | null {
  if (typeof rawPath !== 'string') return null;
  const pathOnly = rawPath.split(/[?#]/, 1)[0] ?? '';
  if (!pathOnly.startsWith('/') || LOOKUP_INVALID_CHAR_PATTERN.test(pathOnly)) {
    return null;
  }
  const collapsed = pathOnly.replace(/\/+/g, '/');
  const normalized = collapsed.length > 1 && collapsed.endsWith('/') ? collapsed.slice(0, -1) : collapsed;
  const segs = normalized === '/' ? [] : normalized.slice(1).split('/');
  const decodedSegments: string[] = [];
  for (const seg of segs) {
    if (seg === '.' || seg === '..') return null;
    let decoded: string;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      return null;
    }
    if (
      decoded.length === 0
      || decoded === '.'
      || decoded === '..'
      || decoded.includes('/')
      || decoded.includes('\\')
      || /[\u0000-\u001f\u007f]/.test(decoded)
    ) {
      return null;
    }
    decodedSegments.push(decoded);
  }
  return {
    decodedPath: decodedSegments.length === 0 ? '/' : `/${decodedSegments.join('/')}`,
    decodedSegments,
  };
}

const EMPTY_HTTP_ROUTE_SCOPES: readonly string[] = Object.freeze([]);

function normalizeHttpRouteRequiredScopes(
  auth: ModuleHttpAuthMode,
  rawScopes: readonly string[] | undefined,
  method: ModuleHttpMethod,
  path: string,
): readonly string[] {
  if (auth !== 'device') {
    if (rawScopes === undefined || (Array.isArray(rawScopes) && rawScopes.length === 0)) return EMPTY_HTTP_ROUTE_SCOPES;
    throw new Error(`HTTP route ${method} ${path} with auth="${auth}" must not declare requiredScopes`);
  }
  if (!Array.isArray(rawScopes) || rawScopes.length === 0) {
    throw new Error(`Device-authenticated HTTP route ${method} ${path} requires non-empty requiredScopes`);
  }
  const seen = new Set<string>();
  for (const raw of rawScopes) {
    const scope = typeof raw === 'string' ? raw.trim() : '';
    if (!MODULE_HTTP_SCOPE_PATTERN.test(scope)) throw new Error(`Invalid HTTP route requiredScope "${String(raw)}" on ${method} ${path}`);
    seen.add(scope);
  }
  return Object.freeze([...seen]);
}

/** Said to a call of a method that no module of this GoodVibes has, also none that is switched off. */
const NOT_KNOWN_HERE = 'This GoodVibes can\'t do what was asked of it. It may be older than the app that asks.';

function isModuleToolBridge(value: ModuleToolBridge | ModuleRegistryBridges): value is ModuleToolBridge {
  return 'registerTool' in value && typeof value.registerTool === 'function';
}

export class ModuleRegistry {
  private readonly modules = new Map<string, GoodVibesModule>();
  private readonly pendingRegistrations = new Map<string, Promise<void>>();
  private readonly pendingUnregistrations = new Map<string, Promise<void>>();
  private readonly moduleCleanups = new Map<string, () => void>();
  private readonly rpcMethods = new Map<string, RpcMethodRegistration>();
  private readonly outboxHandlers = new Map<string, RegisteredOutboxHandler>();
  private readonly moduleHttpRoutes = new Map<string, InternalHttpRouteEntry>();
  private readonly storageOwnership = createModuleStorageOwnershipRegistry();
  /** Calls with a key that are under way, and for a while those whose answer is not written down. */
  private readonly keyedCalls = new Map<string, Promise<RpcOutcome>>();
  private readonly calls = new CallBook();
  private readonly rpcLatency = new RpcLatencyTracker();
  private readonly sink: EventSink;
  private readonly toolBridge?: ModuleToolBridge | undefined;
  private readonly outboxBridge?: ModuleOutboxBridge | undefined;
  private readonly httpRouteBridge?: ModuleHttpRouteBridge | undefined;
  private readonly onListChanged?: ((list: ChangingList) => void) | undefined;
  private readonly whyMissing?: ((method: string) => string | undefined) | undefined;
  private readonly untilKept?: ModuleRegistryBridges['untilKept'];
  private readonly placeOf?: ModuleRegistryBridges['placeOf'];
  private readonly listNotices = new Map<ChangingList, ChangeNotice>();

  constructor(
    sink: EventSink,
    toolBridge?: ModuleToolBridge | undefined,
    outboxBridge?: ModuleOutboxBridge | undefined,
    httpRouteBridge?: ModuleHttpRouteBridge | undefined,
  );
  constructor(sink: EventSink, bridges: ModuleRegistryBridges);
  constructor(
    sink: EventSink,
    toolBridgeOrBridges?: ModuleToolBridge | ModuleRegistryBridges | undefined,
    outboxBridge?: ModuleOutboxBridge | undefined,
    httpRouteBridge?: ModuleHttpRouteBridge | undefined,
  ) {
    this.sink = sink;
    if (toolBridgeOrBridges !== undefined && !isModuleToolBridge(toolBridgeOrBridges)) {
      this.toolBridge = toolBridgeOrBridges.toolBridge;
      this.outboxBridge = toolBridgeOrBridges.outboxBridge;
      this.httpRouteBridge = toolBridgeOrBridges.httpRouteBridge;
      this.onListChanged = toolBridgeOrBridges.onListChanged;
      this.whyMissing = toolBridgeOrBridges.whyMissing;
      this.untilKept = toolBridgeOrBridges.untilKept;
      this.placeOf = toolBridgeOrBridges.placeOf;
    } else {
      this.toolBridge = toolBridgeOrBridges;
      this.outboxBridge = outboxBridge;
      this.httpRouteBridge = httpRouteBridge;
    }
  }

  has(moduleId: string): boolean {
    return this.modules.has(moduleId);
  }

  /** Tells the screens that something in a list is different now. For what doesn't come from a module; those have it in their context. */
  listChanged(list: ChangingList): void {
    if (!this.onListChanged) return;
    let notice = this.listNotices.get(list);
    if (!notice) {
      notice = new ChangeNotice(() => this.onListChanged?.(list), LIST_TOLD_EVERY_MS);
      this.listNotices.set(list, notice);
    }
    notice.changed();
  }

  /** Idempotent concurrency-safe registration: concurrent callers await any in-flight unregister/register. */
  async ensureRegistered(moduleId: string, factory: () => GoodVibesModule): Promise<void> {
    while (true) {
      const inflightUnreg = this.pendingUnregistrations.get(moduleId);
      if (inflightUnreg) {
        await inflightUnreg;
        continue;
      }
      const inflightReg = this.pendingRegistrations.get(moduleId);
      if (inflightReg) {
        await inflightReg;
        if (this.modules.has(moduleId) && !this.pendingUnregistrations.has(moduleId)) return;
        continue;
      }
      if (this.modules.has(moduleId)) return;
      await this.register(factory());
      return;
    }
  }

  async register(mod: GoodVibesModule): Promise<void> {
    const id = mod.manifest.id;
    while (this.pendingUnregistrations.has(id)) {
      await this.pendingUnregistrations.get(id);
    }
    if (this.modules.has(id) || this.pendingRegistrations.has(id)) {
      throw new Error(`Duplicate module id: ${id}`);
    }
    const ownedMethods: string[] = [];
    const ownedTools: string[] = [];
    const ownedEventUnsubs = new Set<() => void>();
    const ownedOutboxKinds: string[] = [];
    const ownedHttpRouteKeys: string[] = [];
    const ownedStorageTables: string[] = [];
    let ownedStoragePrefix: string | undefined;
    let cachedStorageNamespace: ReturnType<typeof claimModuleStorageNamespace> | undefined;
    let active = true;

    const assertActive = (operation: string): void => {
      if (!active) {
        throw new Error(`Module "${id}" is no longer active; cannot call ${operation}`);
      }
    };

    const cleanup = (): void => {
      active = false;
      for (const method of ownedMethods) {
        this.rpcMethods.delete(method);
      }
      ownedMethods.length = 0;

      for (const toolName of ownedTools) {
        try {
          this.toolBridge?.unregisterTool(toolName);
        } catch {
          // continue tearing down remaining resources
        }
      }
      ownedTools.length = 0;

      for (const unsub of [...ownedEventUnsubs]) {
        try {
          unsub();
        } catch {
          // continue tearing down remaining resources
        }
      }
      ownedEventUnsubs.clear();

      for (const kind of ownedOutboxKinds) {
        this.outboxHandlers.delete(kind);
        try {
          this.outboxBridge?.unregisterHandler(kind);
        } catch {
          // continue tearing down remaining resources
        }
      }
      ownedOutboxKinds.length = 0;

      for (const routeKey of ownedHttpRouteKeys) {
        const entry = this.moduleHttpRoutes.get(routeKey);
        this.moduleHttpRoutes.delete(routeKey);
        if (entry) {
          try {
            this.httpRouteBridge?.unregisterRoute(entry.route.method, entry.route.path);
          } catch {
            // continue tearing down remaining resources
          }
        }
      }
      ownedHttpRouteKeys.length = 0;

      if (ownedStoragePrefix !== undefined) {
        if (this.storageOwnership.prefixOwners.get(ownedStoragePrefix) === id) {
          this.storageOwnership.prefixOwners.delete(ownedStoragePrefix);
        }
        ownedStoragePrefix = undefined;
      }
      for (const table of ownedStorageTables) {
        if (this.storageOwnership.tableOwners.get(table) === id) {
          this.storageOwnership.tableOwners.delete(table);
        }
      }
      ownedStorageTables.length = 0;
    };

    const run = Promise.resolve().then(async () => {
      try {
        await mod.setup({
          registerRpc: (reg) => {
            assertActive('registerRpc');
            if (this.rpcMethods.has(reg.method)) {
              throw new Error(`Duplicate RPC method: ${reg.method}`);
            }
            this.rpcMethods.set(reg.method, reg as RpcMethodRegistration);
            ownedMethods.push(reg.method);
          },
          registerTool: (tool) => {
            assertActive('registerTool');
            if (this.toolBridge) {
              if (this.toolBridge.hasTool(tool.name)) {
                throw new Error(`Duplicate tool name: ${tool.name}`);
              }
              this.toolBridge.registerTool(tool);
              ownedTools.push(tool.name);
            }
          },
          publishEvent: (event, sessionId) => {
            assertActive('publishEvent');
            return this.sink.commit([{ event, sessionId }])[0]!;
          },
          subscribeEvents: (handler: (envelope: EventEnvelope) => void, filter?: ModuleEventFilter) => {
            assertActive('subscribeEvents');
            const domainSet = filter?.domains && filter.domains.length > 0
              ? new Set<EventDomain>(filter.domains)
              : undefined;
            const sessionFilter = filter?.sessionId;
            const sinkUnsub = this.sink.subscribe((envelope) => {
              if (!active) return;
              if (sessionFilter !== undefined && envelope.sessionId !== sessionFilter) {
                return;
              }
              if (domainSet && !domainSet.has(getEventDomain(envelope.event))) {
                return;
              }
              handler(envelope);
            });
            let unsubscribed = false;
            const unsub = (): void => {
              if (unsubscribed) return;
              unsubscribed = true;
              ownedEventUnsubs.delete(unsub);
              sinkUnsub();
            };
            ownedEventUnsubs.add(unsub);
            return unsub;
          },
          registerOutboxHandler: (
            kind: string,
            handler: ModuleOutboxHandler,
            opts?: ModuleOutboxHandlerOptions,
          ) => {
            assertActive('registerOutboxHandler');
            const normalizedKind = typeof kind === 'string' ? kind.trim() : '';
            if (!normalizedKind) {
              throw new Error('Outbox handler kind must be non-empty');
            }
            const replayClass: OutboxReplayClass = opts?.replayClass ?? 'process_bound';
            if (!(OUTBOX_REPLAY_CLASSES as readonly string[]).includes(replayClass)) {
              throw new Error(`Invalid outbox replayClass: ${String(replayClass)}`);
            }
            if (this.outboxHandlers.has(normalizedKind) || this.outboxBridge?.hasHandler(normalizedKind)) {
              throw new Error(`Duplicate outbox handler kind: ${normalizedKind}`);
            }
            this.outboxBridge?.registerHandler(normalizedKind, handler, { replayClass });
            this.outboxHandlers.set(normalizedKind, {
              moduleId: id,
              kind: normalizedKind,
              replayClass,
              handler,
            });
            ownedOutboxKinds.push(normalizedKind);
          },
          enqueueOutbox: (kind, payload, idempotencyKeyOrOpts) => {
            assertActive('enqueueOutbox');
            const normalizedKind = typeof kind === 'string' ? kind.trim() : '';
            if (!normalizedKind) {
              throw new Error('Outbox effect kind must be non-empty');
            }
            if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
              throw new Error('Outbox effect payload must be a plain object');
            }
            const opts = typeof idempotencyKeyOrOpts === 'string'
              ? { idempotencyKey: idempotencyKeyOrOpts }
              : idempotencyKeyOrOpts;
            const idempotencyKey = typeof opts?.idempotencyKey === 'string' && opts.idempotencyKey.trim()
              ? opts.idempotencyKey.trim()
              : undefined;
            const payloadCopy: Record<string, unknown> = {
              ...payload,
              ...(idempotencyKey !== undefined && payload['idempotencyKey'] === undefined
                ? { idempotencyKey }
                : {}),
            };
            const registeredReplayClass = this.outboxHandlers.get(normalizedKind)?.replayClass;
            const replayClass: OutboxReplayClass = opts?.replayClass ?? registeredReplayClass ?? 'process_bound';
            if (!(OUTBOX_REPLAY_CLASSES as readonly string[]).includes(replayClass)) {
              throw new Error(`Invalid outbox replayClass: ${String(replayClass)}`);
            }
            if (this.outboxBridge?.enqueueEffect) {
              const rowId = this.outboxBridge.enqueueEffect(normalizedKind, payloadCopy, {
                ...(opts?.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
                replayClass,
                ...(opts?.maxAttempts !== undefined ? { maxAttempts: opts.maxAttempts } : {}),
              });
              return String(rowId);
            }
            const rowId = this.sink.enqueueOutboxEffect({
              kind: normalizedKind,
              payload: payloadCopy,
              ...(opts?.sessionId !== undefined ? { sessionId: opts.sessionId } : {}),
              replayClass,
              ...(opts?.maxAttempts !== undefined ? { maxAttempts: opts.maxAttempts } : {}),
            });
            return String(rowId);
          },
          registerHttpRoute: (route: ModuleHttpRouteRegistration) => {
            assertActive('registerHttpRoute');
            const rawMethod = typeof route.method === 'string' ? route.method.trim().toUpperCase() : '';
            if (!(MODULE_HTTP_METHODS as readonly string[]).includes(rawMethod)) {
              throw new Error(`Unsupported HTTP route method: ${String(route.method)}`);
            }
            const method = rawMethod as ModuleHttpMethod;
            const auth: ModuleHttpAuthMode = route.auth ?? 'owner';
            if (!(MODULE_HTTP_AUTH_MODES as readonly string[]).includes(auth)) {
              throw new Error(`Invalid HTTP route auth mode: ${String(auth)}`);
            }
            const parsed = parseAndNormalizeRoutePattern(route.path);
            const requiredScopes = normalizeHttpRouteRequiredScopes(auth, route.requiredScopes, method, parsed.normalizedPath);
            const canonicalKey = `${method} ${parsed.canonicalPath}`;
            if (
              this.moduleHttpRoutes.has(canonicalKey)
              || this.httpRouteBridge?.hasRoute?.(method, parsed.normalizedPath)
            ) {
              throw new Error(`Duplicate HTTP route: ${method} ${parsed.normalizedPath}`);
            }
            if (parsed.hasParams) {
              for (const existing of this.moduleHttpRoutes.values()) {
                if (!existing.hasParams || existing.route.method !== method) continue;
                if (parameterizedRoutesOverlap(existing.segments, parsed.segments)) {
                  throw new Error(
                    `Overlapping parameterized HTTP route: ${method} ${parsed.normalizedPath} conflicts with ${method} ${existing.route.path}`,
                  );
                }
              }
            }
            const registered: RegisteredHttpRoute = {
              moduleId: id,
              method,
              path: parsed.normalizedPath,
              auth,
              requiredScopes,
              ...(route.description !== undefined ? { description: route.description } : {}),
              handler: route.handler,
            };
            this.httpRouteBridge?.registerRoute(registered);
            this.moduleHttpRoutes.set(canonicalKey, {
              route: registered,
              segments: parsed.segments,
              hasParams: parsed.hasParams,
            });
            ownedHttpRouteKeys.push(canonicalKey);
          },
          getStorageNamespace: () => {
            assertActive('getStorageNamespace');
            cachedStorageNamespace ??= claimModuleStorageNamespace(
              this.storageOwnership, id, assertActive,
              (prefix) => { ownedStoragePrefix = prefix; },
              (table) => { ownedStorageTables.push(table); },
            );
            return cachedStorageNamespace;
          },
          listChanged: (list) => { if (active) this.listChanged(list); },
        });
        this.modules.set(id, mod);
        this.moduleCleanups.set(id, cleanup);
        this.listChanged('modules');
      } catch (err) {
        cleanup();
        throw err;
      } finally {
        this.pendingRegistrations.delete(id);
      }
    });
    this.pendingRegistrations.set(id, run);
    await run;
  }

  async unregister(moduleId: string): Promise<boolean> {
    const existingUnreg = this.pendingUnregistrations.get(moduleId);
    if (existingUnreg) {
      await existingUnreg;
      return false;
    }
    let didUnregister = false;
    const run = Promise.resolve().then(async () => {
      try {
        const inflightReg = this.pendingRegistrations.get(moduleId);
        if (inflightReg) {
          try {
            await inflightReg;
          } catch {
            // Registration failed and rolled itself back; nothing to dispose.
          }
        }
        const mod = this.modules.get(moduleId);
        if (!mod) return;
        // Tear down routes, RPCs, tools, outbox handlers, and event subscriptions BEFORE
        // awaiting mod.dispose() so no traffic reaches a module mid-teardown.
        const cleanup = this.moduleCleanups.get(moduleId);
        this.moduleCleanups.delete(moduleId);
        this.modules.delete(moduleId);
        cleanup?.();
        // It can tell nothing itself any more.
        this.listChanged('modules');
        didUnregister = true;
        if (mod.dispose) await mod.dispose();
      } finally {
        this.pendingUnregistrations.delete(moduleId);
      }
    });
    this.pendingUnregistrations.set(moduleId, run);
    await run;
    return didUnregister;
  }

  listManifests(): ModuleManifest[] {
    return [...this.modules.values()].map((m) => m.manifest);
  }

  onlyReads(method: string): boolean {
    return this.rpcMethods.get(method)?.riskClass === 'read';
  }

  /** Who may call a method, where it was registered with that. */
  policyOf(method: string): RpcAuthPolicy | undefined {
    return this.rpcMethods.get(method)?.authPolicy;
  }

  listMethods(): Array<{ readonly method: string; readonly riskClass: string; readonly description: string }> {
    return [...this.rpcMethods.values()].map((m) => ({
      method: m.method,
      riskClass: m.riskClass,
      description: m.description,
    }));
  }

  getOutboxHandler(kind: string): RegisteredOutboxHandler | undefined {
    return this.outboxHandlers.get(kind);
  }

  listOutboxKinds(): string[] {
    return [...this.outboxHandlers.keys()];
  }

  async dispatchOutbox(kind: string, payload: unknown): Promise<boolean> {
    const entry = this.outboxHandlers.get(kind);
    if (!entry) return false;
    await entry.handler(payload);
    return true;
  }

  matchHttpRoute(method: string, path: string): MatchedHttpRoute | undefined {
    const rawMethod = typeof method === 'string' ? method.trim().toUpperCase() : '';
    if (!(MODULE_HTTP_METHODS as readonly string[]).includes(rawMethod)) {
      return undefined;
    }
    const normalized = normalizeLookupPath(path);
    if (normalized === null) return undefined;

    const exactKey = `${rawMethod} ${normalized.decodedPath}`;
    const exact = this.moduleHttpRoutes.get(exactKey);
    if (exact && !exact.hasParams) {
      return {
        ...exact.route,
        params: Object.freeze({}),
      };
    }

    const reqSegments = normalized.decodedSegments;
    for (const entry of this.moduleHttpRoutes.values()) {
      if (!entry.hasParams || entry.route.method !== rawMethod) continue;
      if (entry.segments.length !== reqSegments.length) continue;
      const params: Record<string, string> = {};
      let matched = true;
      for (let i = 0; i < entry.segments.length; i += 1) {
        const patternSeg = entry.segments[i]!;
        const reqSeg = reqSegments[i]!;
        if (patternSeg.kind === 'static') {
          if (patternSeg.value !== reqSeg) {
            matched = false;
            break;
          }
        } else {
          params[patternSeg.name] = reqSeg;
        }
      }
      if (matched) {
        return {
          ...entry.route,
          params: Object.freeze(params),
        };
      }
    }
    return undefined;
  }

  listHttpRoutes(): Array<{
    readonly moduleId: string;
    readonly method: ModuleHttpMethod;
    readonly path: string;
    readonly auth: ModuleHttpAuthMode;
    readonly requiredScopes: readonly string[];
    readonly description?: string | undefined;
  }> {
    return [...this.moduleHttpRoutes.values()].map(({ route }) => ({
      moduleId: route.moduleId,
      method: route.method,
      path: route.path,
      auth: route.auth,
      requiredScopes: route.requiredScopes,
      ...(route.description !== undefined ? { description: route.description } : {}),
    }));
  }

  getRpcLatencyMetrics(): RpcLatencySnapshot {
    return this.rpcLatency.getSnapshot();
  }

  async invoke(
    method: string,
    rawParams: unknown,
    idempotencyKey?: string,
    authorize?: (method: string, riskClass: RiskClass) => string | null,
    principalScope = 'owner',
    callId?: string,
  ): Promise<RpcOutcome> {
    const startedAt = performance.now();
    let isError = true;
    try {
      const outcome = await this.invokeInternal(method, rawParams, idempotencyKey, authorize, principalScope, callId);
      isError = !outcome.ok;
      return outcome;
    } finally {
      // How long somebody waited for another call says nothing about the service
      if (method !== 'calls.follow') this.rpcLatency.record(method, performance.now() - startedAt, isError);
    }
  }

  /** What became of a call that a client gave an id. Waits for its end up to `waitMs`. */
  followCall(principalScope: string, callId: string, method: string, waitMs: number): Promise<CallFate> {
    return this.calls.follow(principalScope, callId, this.rpcMethods.get(method), waitMs);
  }

  /** For `followCall`: whether a call under way waits for an answer of the user here. */
  tellAsking(principalScope: string, callId: string, isAsking: boolean): void {
    this.calls.tellAsking(principalScope, callId, isAsking);
  }

  /** Keeps the answer of a call under way until its client asks for it, which it does once `onEnd` has told it of the end. False when it has ended. */
  letGoOfCall(principalScope: string, callId: string, onEnd: () => void): boolean {
    return this.calls.letGo(principalScope, callId, onEnd);
  }

  /** Stops a call that a client gave an id, also one that isn't here yet. False when its method can't be stopped, or it has ended. */
  stopCall(principalScope: string, callId: string): boolean {
    return this.calls.stop(principalScope, callId);
  }

  private async invokeInternal(
    method: string,
    rawParams: unknown,
    idempotencyKey?: string,
    authorize?: (method: string, riskClass: RiskClass) => string | null,
    principalScope = 'owner',
    callId?: string,
  ): Promise<RpcOutcome> {
    const reg = this.rpcMethods.get(method);
    if (!reg) {
      return { ok: false, code: 'METHOD_NOT_FOUND', message: this.whyMissing?.(method) ?? NOT_KNOWN_HERE, status: 404 };
    }
    if (authorize) {
      const deniedMsg = authorize(reg.method, reg.riskClass);
      if (deniedMsg) {
        return { ok: false, code: 'FORBIDDEN', message: deniedMsg, status: 403 };
      }
    }
    const parsed = reg.inputSchema.safeParse(rawParams ?? {});
    if (!parsed.success) {
      return {
        ok: false,
        code: 'INVALID_PARAMS',
        message: problemsIn(parsed.error.issues),
        status: 400,
      };
    }
    const nameOfKey = idempotencyKey && isDoneOncePerKey(reg.method) ? { principalScope, idempotencyKey } : undefined;
    return this.calls.run(principalScope, callId, reg, (call) => this.handle(reg, parsed.data, call, nameOfKey));
  }

  /** What a call that failed answers. Of a full disk SQLite says neither where it is nor how much is free. */
  private whyItFailed(error: unknown): string {
    if ((error as { readonly code?: unknown } | null | undefined)?.code === 'SQLITE_FULL') {
      return withReason('That could not be saved', error, dirname(this.sink.db.filename));
    }
    return error instanceof Error ? error.message : String(error);
  }

  private async handle(
    reg: RpcMethodRegistration,
    params: unknown,
    call: RpcCall,
    nameOfKey: { readonly principalScope: string; readonly idempotencyKey: string } | undefined,
  ): Promise<RpcOutcome> {
    const { method } = reg;
    let scopedIdemKey: string | undefined;
    if (nameOfKey) {
      const digest = digestOf(params);
      const hash = typeof digest === 'string' ? digest : await doInSteps(digest);
      scopedIdemKey = `${nameOfKey.principalScope}:${hash.slice(0, 16)}:${nameOfKey.idempotencyKey}`;
      const here = this.keyedCalls.get(`${method}\0${scopedIdemKey}`);
      if (here) return here;
      try {
        const saved = this.sink.getIdempotentResponse(scopedIdemKey, method);
        if (saved === '') return DONE_ALREADY;
        if (saved !== undefined) return { ok: true, result: JSON.parse(saved) as unknown };
      } catch (error) {
        return {
          ok: false,
          code: 'INTERNAL_ERROR',
          message: this.whyItFailed(error),
          status: 500,
        };
      }
    }
    let isSaved = true;
    const run = (async (): Promise<RpcOutcome> => {
      try {
        const run = async (): Promise<unknown> => {
          const place = this.placeOf?.(method, params, call, nameOfKey?.idempotencyKey);
          if (place && 'answer' in place) return place.answer;
          return reg.handler(place ? place.params : params, call);
        };
        const result = await (this.untilKept?.(run) ?? run());
        if (scopedIdemKey) isSaved = this.saveAnswer(scopedIdemKey, reg, result);
        return { ok: true, result };
      } catch (error) {
        return {
          ok: false,
          code: error instanceof StoppedError ? STOPPED_CODE : error instanceof RefusedError ? error.code : 'INTERNAL_ERROR',
          message: this.whyItFailed(error),
          status: 500,
        };
      }
    })();
    if (scopedIdemKey) {
      const callKey = `${method}\0${scopedIdemKey}`;
      this.keyedCalls.set(callKey, run);
      const forget = (): void => { this.keyedCalls.delete(callKey); };
      void run.finally(() => {
        if (isSaved) forget();
        else unrefTimer(setTimeout(forget, RPC_RESEND_WITHIN_MS));
      });
    }
    return run;
  }

  /** Keeps the answer for a client that did not get it and calls again. False when only the fact could be written down. */
  private saveAnswer(key: string, { method, riskClass }: RpcMethodRegistration, result: unknown): boolean {
    try {
      const answer = answerToSave(result, riskClass);
      this.sink.saveIdempotentResponse(key, method, answer);
      return answer !== '';
    } catch {
      // What was asked for is done all the same
      return false;
    }
  }

  async disposeAll(): Promise<void> {
    let firstError: unknown;
    let hasError = false;
    const seen = new Set<string>();
    while (true) {
      const pendingIds = [...this.modules.keys(), ...this.pendingRegistrations.keys()].filter((id) => !seen.has(id));
      if (pendingIds.length === 0) break;
      for (const id of pendingIds) {
        seen.add(id);
        try {
          await this.unregister(id);
        } catch (err) {
          if (!hasError) {
            firstError = err;
            hasError = true;
          }
        }
      }
    }
    for (const unreg of [...this.pendingUnregistrations.values()]) {
      try {
        await unreg;
      } catch (err) {
        if (!hasError) {
          firstError = err;
          hasError = true;
        }
      }
    }
    if (hasError) {
      throw firstError;
    }
  }
}

export interface WsRpcRejection {
  readonly code: string;
  readonly message: string;
  readonly status?: number | undefined;
  readonly refusalCode?: string | undefined;
  readonly nextAction?: string | undefined;
  readonly next?: readonly string[] | undefined;
}

/** What an adapter returns for a frame that no message can hold (`WEBSOCKET_MAX_MESSAGE_CHARS`). Nothing was sent. */
export const WS_FRAME_TOO_LARGE = 'too-large';

export interface WsConnectionAdapter {
  /**
   * Send a frame to the client. Returning `false` signals a revoked/closed client and detaches it immediately, and
   * `WS_FRAME_TOO_LARGE` that something else has to go out in its place. `of` is the event that the frame was made of, for
   * others who want it too.
   */
  send(frame: WsServerFrame, of?: EventEnvelope): unknown;
  /** Optional pre-serialized frame delivery path used for WeakMap-memoized fanout and outbox backpressure. Returning `false` signals a revoked/closed client and detaches it immediately. */
  sendRaw?: ((serializedFrame: string) => unknown) | undefined;
  /** Whether the client has read nearly all it was sent. Until then it gets no events: later it gets them from the log. */
  readonly hasRoom?: (() => boolean) | undefined;
  /** The state as the client may know it, or undefined when it may know nothing any more. */
  readonly snapshotFor?: ((snapshot: ShellSnapshot) => Promise<ShellSnapshot | undefined>) | undefined;
  /** Waits while so many answers wait for the client that nothing more is read for it. */
  readonly untilAnswersRead?: (() => Promise<void> | undefined) | undefined;
  /** The client can tell how much it has read (`readReports`). */
  readonly goByReads?: (() => void) | undefined;
  /** Ends the connection: the client may not have it any more, or with `'failed'` the service couldn't go on with it. */
  close?: ((why?: 'failed') => void) | undefined;
  /** The client said that it loads large files by itself (`session.file`). All others get them with their message. */
  readonly loadsFilesLater?: boolean | undefined;
  /** The event with the contents of files that are kept beside its message (`keptBeside`): all, or as many as fit into `room` characters. */
  readonly withContents?: ((envelope: EventEnvelope, room?: number) => EventEnvelope) | undefined;
  /** The client said that it keeps the texts it gets piece by piece (`texts=once`). It gets long pieces in parts. */
  readonly keepsTexts?: boolean | undefined;
  readonly deviceId?: string | undefined;
  /** Optional session ID when this WS connection is scoped to a single session (e.g. `gvcont_` continuation token). */
  readonly sessionId?: string | undefined;
  /** Optional dynamic principal-scope resolver used to partition RPC idempotency keys (e.g. `device:<id>:session:<sid>`). */
  readonly getPrincipalScope?: (() => string) | undefined;
  readonly authorize?: ((method: string, riskClass: RiskClass) => string | null) | undefined;
  readonly authorizeSubscribe?: ((domains?: readonly EventDomain[]) => string | null) | undefined;
  readonly beforeRpc?: ((
    frame: Extract<WsClientFrame, { readonly kind: 'rpc.request' }>,
    rawAssembled: Record<string, unknown>,
  ) => Promise<WsRpcRejection | null> | WsRpcRejection | null) | undefined;
  readonly runRpc?: (<T>(fn: () => Promise<T>) => Promise<T>) | undefined;
}

interface ClientSubState {
  readonly adapter: WsConnectionAdapter;
  readonly assembler: WebSocketMessageAssembler;
  readonly liveDeltas: ClientLiveDeltaTracker;
  sessionFilter?: string | undefined;
  domainFilter?: ReadonlySet<EventDomain> | undefined;
  /** What it gets once it has subscribed. */
  feed?: EventFeed | undefined;
  /** It knows an event that is older than an answer it has, so answers don't have to wait for the events before them. */
  sortsAnswers?: boolean | undefined;
  /** The session it loaded or sent a message in last, which is the one it shows. */
  openSessionId?: string | undefined;
  /** How long the answers are that wait until it has read the events before them. */
  charsHeld: number;
}

/** So much may wait for a client in memory. With more, a call that only reads is worked on later. */
const MOST_CHARS_HELD = 4 * 1024 * 1024;

export interface KernelWsHubMetrics {
  readonly connectedClients: number;
  readonly subscribedClients: number;
  readonly memoizedSerializationHits: number;
  readonly memoizedSerializationMisses: number;
  readonly broadcastDeliveries: number;
}

/**
 * Unified WebSocket RPC + cursor-resumable delta hub.
 * Every connected WebUI, Tauri Desktop, and CLI client speaks this exact protocol.
 * Memoizes serialized event frames per `EventEnvelope` in a `WeakMap` so multi-client
 * fanout serializes each envelope at most once.
 */
export class KernelWsHub {
  private readonly clients = new Set<ClientSubState>();
  private readonly serializedFrameCache = new WeakMap<EventEnvelope, string | null>();
  /** The same without the files that `loadsFilesLater` clients load by themselves, for the events that differ there. */
  private readonly lightFrameCache = new WeakMap<EventEnvelope, string | null>();
  private readonly unsubSink: () => void;
  private readonly unsubLiveDelta: () => void;
  private memoHits = 0;
  private memoMisses = 0;
  private broadcastDeliveries = 0;

  constructor(
    private readonly sink: EventSink,
    private readonly registry: ModuleRegistry,
  ) {
    this.unsubSink = this.sink.subscribe((envelope) => {
      for (const client of this.clients) client.feed?.stored(envelope);
    });
    this.unsubLiveDelta = this.sink.subscribeLiveDelta((envelope) => {
      for (const client of this.clients) client.feed?.live(envelope);
    });
  }

  private wants(client: ClientSubState, envelope: EventEnvelope): boolean {
    const boundSessionId = client.adapter.sessionId?.trim() || undefined;
    if (boundSessionId) {
      if (envelope.sessionId !== boundSessionId) return false;
    } else if (client.sessionFilter && envelope.sessionId && envelope.sessionId !== client.sessionFilter) {
      return false;
    }
    return !client.domainFilter || client.domainFilter.has(getEventDomain(envelope.event));
  }

  /** Gives a client an event that it wants. */
  /** False when only a part of it went out, and the event is to be given once more for the rest. */
  private giveEvent(client: ClientSubState, envelope: EventEnvelope): boolean {
    if (!this.wants(client, envelope)) return true;
    const { sent, isLast } = client.adapter.keepsTexts
      ? client.liveDeltas.partInPlaceOf(envelope)
      : { sent: client.liveDeltas.inPlaceOf(envelope), isLast: true };
    if (sent && this.deliverEvent(client, sent)) client.liveDeltas.given(isLast ? envelope : sent);
    return isLast;
  }

  /**
   * `sent` is `envelope`, or what goes out of it to a client by whether that loads large files by itself (`isLight`). Null
   * for one with a very long text, which each client is sent in pieces.
   */
  private getSerializedEventFrame(envelope: EventEnvelope, sent: EventEnvelope, isLight: boolean): string | null {
    const frames = isLight && sent !== envelope ? this.lightFrameCache : this.serializedFrameCache;
    const cached = frames.get(envelope);
    if (cached !== undefined) {
      this.memoHits += 1;
      return cached;
    }
    this.memoMisses += 1;
    const json = jsonOf({ kind: 'event', envelope: sent } satisfies WsServerFrame);
    const serialized = typeof json === 'string' ? json : null;
    frames.set(envelope, serialized);
    return serialized;
  }

  private dropClient(client: ClientSubState, why?: 'failed'): void {
    this.forget(client);
    try { client.adapter.close?.(why); } catch { /* already closed */ }
  }

  private forget(client: ClientSubState): void {
    client.feed?.end();
    client.assembler.reset();
    client.liveDeltas.clear();
    this.clients.delete(client);
  }

  private sendFrame(client: ClientSubState, frame: WsServerFrame): boolean {
    if (!this.clients.has(client)) return false;
    try {
      const result = client.adapter.send(frame);
      if (result === WS_FRAME_TOO_LARGE && frame.kind === 'rpc.response' && frame.ok) {
        // Without an answer the client would ask the same again on the next connection
        return this.sendFrame(client, {
          kind: 'rpc.response',
          requestId: frame.requestId,
          ok: false,
          error: { code: 'RESPONSE_TOO_LARGE', message: 'The answer is too large to be sent', status: 413 },
        });
      }
      if (result !== false && result !== WS_FRAME_TOO_LARGE) return true;
      this.dropClient(client, result === false ? undefined : 'failed');
    } catch {
      this.dropClient(client, 'failed');
    }
    return false;
  }

  private deliverEvent(client: ClientSubState, envelope: EventEnvelope): boolean {
    if (!this.clients.has(client)) return false;
    try {
      const delivered = this.sendEvent(client, envelope);
      if (delivered === WS_FRAME_TOO_LARGE) {
        this.startOver(client, envelope.seq);
        return false;
      }
      if (delivered === false) {
        this.dropClient(client);
        return false;
      }
      this.broadcastDeliveries += 1;
      return true;
    } catch {
      this.dropClient(client, 'failed');
      return false;
    }
  }

  private sendEvent({ adapter }: ClientSubState, envelope: EventEnvelope): unknown {
    const isLight = adapter.loadsFilesLater === true;
    const whole = adapter.withContents?.(envelope, isLight ? SOCKET_FILES_CHARS : undefined) ?? envelope;
    const sent = isLight ? eventWithFilesUpTo(whole, SOCKET_FILES_CHARS) : whole;
    const serialized = adapter.sendRaw ? this.getSerializedEventFrame(envelope, sent, isLight) : null;
    if (!adapter.sendRaw || serialized === null) return adapter.send({ kind: 'event', envelope: sent }, envelope);
    return serialized.length > WEBSOCKET_MAX_MESSAGE_CHARS ? WS_FRAME_TOO_LARGE : adapter.sendRaw(serialized);
  }

  /** An event can't be sent: the client starts over behind it, and loads the conversation that it shows anew. */
  private startOver(client: ClientSubState, seq: number): void {
    // Live pieces have no number, and what they are of comes from the log
    if (seq === 0) return;
    if (!this.sendFrame(client, { kind: 'gap', expectedSeq: seq, currentSeq: this.sink.getCurrentSeq() })) return;
    void this.handleFrame(client, {
      kind: 'subscribe',
      ...(client.sessionFilter ? { sessionId: client.sessionFilter } : {}),
      ...(client.domainFilter ? { domains: [...client.domainFilter] } : {}),
    }, {}).catch(() => this.dropClient(client, 'failed'));
  }

  /** What is stored has changed without an event: every client loads what it shows anew. */
  startAllOver(): void {
    for (const client of [...this.clients]) {
      if (client.feed) this.startOver(client, this.sink.getCurrentSeq());
    }
  }

  getMetrics(): KernelWsHubMetrics {
    let subscribedClients = 0;
    for (const c of this.clients) {
      if (c.feed) subscribedClients += 1;
    }
    return {
      connectedClients: this.clients.size,
      subscribedClients,
      memoizedSerializationHits: this.memoHits,
      memoizedSerializationMisses: this.memoMisses,
      broadcastDeliveries: this.broadcastDeliveries,
    };
  }

  /** Whether a connected client shows the session. */
  isSessionOpen(sessionId: string): boolean {
    for (const client of this.clients) {
      if (client.openSessionId === sessionId) return true;
    }
    return false;
  }

  /** Immediately disconnect any active WS connections authenticated as `deviceId` (or all paired devices if omitted). */
  disconnectDevice(deviceId?: string): void {
    for (const client of [...this.clients]) {
      if (!client.adapter.deviceId) continue;
      if (deviceId === undefined || client.adapter.deviceId === deviceId) {
        this.dropClient(client);
      }
    }
  }

  attach(adapter: WsConnectionAdapter): {
    readonly onMessage: (raw: string) => Promise<void>;
    /** Call it when `hasRoom` of the adapter is true again. */
    readonly onRoom: () => void;
    /** Call it when the client is given a session as it is after the event `cursor`, to keep in place of what it has of it. */
    readonly onLoads: (sessionId: string, cursor: number) => void;
    readonly onClose: () => void;
  } {
    const state: ClientSubState = {
      adapter,
      assembler: new WebSocketMessageAssembler(),
      liveDeltas: new ClientLiveDeltaTracker(),
      charsHeld: 0,
    };
    this.clients.add(state);

    /** How long it took to read what came since everything else had its turn, and when that was read. */
    let busyMs = 0;
    let readAt = 0;
    /** What came before is still being read. What comes now is read behind it. */
    let reading: Promise<unknown> | undefined;
    const read = (raw: string): unknown => {
      const from = performance.now();
      try {
        return this.readFrame(state, raw);
      } finally {
        readAt = performance.now();
        busyMs += readAt - from;
      }
    };
    const onMessage = async (raw: string): Promise<void> => {
      if (performance.now() - readAt >= STEP_MS) busyMs = 0;
      let assembled: unknown;
      if (reading || busyMs >= STEP_MS) {
        // The chunks of a long message come one right after the other, and nothing else would go on until they end
        assembled = (reading ?? Promise.resolve()).then(async () => {
          if (busyMs >= STEP_MS) {
            await rest();
            busyMs = 0;
          }
          return read(raw);
        });
      } else {
        assembled = read(raw);
      }
      if (assembled instanceof Promise) {
        const mine: Promise<unknown> = assembled;
        reading = mine;
        assembled = await mine;
        if (reading === mine) reading = undefined;
      }
      if (assembled === undefined || !this.clients.has(state)) return;
      const parsed = WsClientFrameSchema.safeParse(assembled);
      if (!parsed.success) {
        this.sendFrame(state, { kind: 'error', code: 'INVALID_PARAMS', message: parsed.error.issues.map((i) => `${i.path.join('.') || 'frame'}: ${i.message}`).join('; ') });
        return;
      }
      const rawAssembled: Record<string, unknown> = assembled && typeof assembled === 'object' && !Array.isArray(assembled)
        ? (assembled as Record<string, unknown>)
        : {};
      await this.handleFrame(state, parsed.data, rawAssembled);
    };

    return {
      onMessage,
      onRoom: () => { state.feed?.readOn().catch(() => this.dropClient(state, 'failed')); },
      onLoads: (sessionId, cursor) => state.liveDeltas.loads(sessionId, cursor),
      onClose: () => this.forget(state),
    };
  }

  /** The message that a frame is, or that is whole with it. Undefined when none is yet, or it was refused. */
  private readFrame(client: ClientSubState, raw: string): unknown {
    if (!this.clients.has(client)) return undefined;
    const refuse = (err: unknown): undefined => {
      const message = err instanceof Error ? err.message : 'Invalid WebSocket chunk frame';
      if (err instanceof NoRoomForMessageError && err.requestId !== undefined) {
        this.sendFrame(client, { kind: 'rpc.response', requestId: err.requestId, ok: false, error: { code: 'PAYLOAD_TOO_LARGE', message, status: 413 } });
      } else {
        this.sendFrame(client, { kind: 'error', code: 'INVALID_FRAME', message });
      }
    };
    const accept = (frame: unknown): unknown => {
      try {
        const message = client.assembler.accept(frame);
        return message instanceof Promise ? message.catch(refuse) : message;
      } catch (err) {
        client.assembler.reset();
        return refuse(err);
      }
    };
    const isNoJson = (): undefined => { client.assembler.reset(); };
    if (isLongJson(raw)) return parseLongJson(raw).then(accept, isNoJson);
    let frame: unknown;
    try {
      frame = JSON.parse(raw);
    } catch {
      return isNoJson();
    }
    return accept(frame);
  }

  private async buildSnapshotForClientAsync(client: ClientSubState): Promise<ShellSnapshot | undefined> {
    const snapshot = this.snapshotOfItsSession(client, await this.sink.getShellSnapshotAsync());
    return client.adapter.snapshotFor ? await client.adapter.snapshotFor(snapshot) : snapshot;
  }

  private snapshotOfItsSession(client: ClientSubState, snapshot: ShellSnapshot): ShellSnapshot {
    const boundSessionId = client.adapter.sessionId?.trim() || undefined;
    if (!boundSessionId) return snapshot;
    const allowedSessions = snapshot.sessions.filter((s) => s.id === boundSessionId);
    const allowedProjectIds = new Set(allowedSessions.map((s) => s.projectId));
    return {
      ...snapshot,
      projects: snapshot.projects.filter((p) => allowedProjectIds.has(p.id)),
      sessions: allowedSessions,
      approvals: snapshot.approvals.filter((a) => a.sessionId === boundSessionId),
      fleet: snapshot.fleet.filter((f) => f.sessionId === boundSessionId),
      previews: [],
    };
  }

  private async handleFrame(
    client: ClientSubState,
    frame: WsClientFrame,
    rawAssembled: Record<string, unknown>,
  ): Promise<void> {
    switch (frame.kind) {
      case 'ping':
        this.sendFrame(client, { kind: 'pong', ts: frame.ts, now: Date.now() });
        break;
      case 'subscribe': {
        const readDenied = client.adapter.authorize?.('shell.snapshot', 'read');
        if (readDenied) {
          this.sendFrame(client, { kind: 'error', code: 'FORBIDDEN', message: readDenied });
          return;
        }
        const normalizedDomains = frame.domains && frame.domains.length > 0
          ? frame.domains
          : undefined;
        const subDenied = client.adapter.authorizeSubscribe?.(normalizedDomains);
        if (subDenied) {
          this.sendFrame(client, { kind: 'error', code: 'FORBIDDEN', message: subDenied });
          return;
        }
        const boundSessionId = client.adapter.sessionId?.trim() || undefined;
        if (boundSessionId && frame.sessionId !== undefined && frame.sessionId !== boundSessionId) {
          this.sendFrame(client, { kind: 'error', code: 'FORBIDDEN', message: MAY_ONLY.oneChat });
          return;
        }
        if (frame.readReports) {
          client.sortsAnswers = true;
          client.adapter.goByReads?.();
        }
        client.feed?.end();
        client.liveDeltas.clear();
        client.sessionFilter = boundSessionId ?? frame.sessionId;
        client.domainFilter = normalizedDomains ? new Set<EventDomain>(normalizedDomains) : undefined;
        const feed: EventFeed = new EventFeed(this.sink, {
          sessionId: client.sessionFilter,
          hasRoom: () => client.adapter.hasRoom?.() ?? true,
          give: (envelope) => this.giveEvent(client, envelope),
          giveState: async (after) => {
            if (after !== undefined && !this.sendFrame(client, { kind: 'gap', expectedSeq: after + 1, currentSeq: this.sink.getCurrentSeq() })) return undefined;
            const snapshot = await this.buildSnapshotForClientAsync(client);
            return snapshot && client.feed === feed && this.sendFrame(client, { kind: 'snapshot', snapshot }) ? snapshot.cursor : undefined;
          },
        }, frame.sinceSeq);
        client.feed = feed;
        await feed.readOn();
        break;
      }
      case 'unsubscribe':
        if (!frame.sessionId || client.sessionFilter === frame.sessionId) {
          client.feed?.end();
          client.feed = undefined;
          client.sessionFilter = undefined;
          client.domainFilter = undefined;
          client.liveDeltas.clear();
        }
        break;
      case 'rpc.request': {
        if (client.adapter.beforeRpc) {
          let rejected: WsRpcRejection | null;
          try {
            rejected = await client.adapter.beforeRpc(frame, rawAssembled);
          } catch (error) {
            rejected = {
              code: 'INTERNAL_ERROR',
              message: error instanceof Error ? error.message : String(error),
              status: 500,
            };
          }
          if (!this.clients.has(client)) break;
          if (rejected) {
            const errorPayload: WsRpcRejection = {
              code: rejected.code,
              message: rejected.message,
              ...(rejected.status !== undefined ? { status: rejected.status } : {}),
              ...(rejected.refusalCode !== undefined ? { refusalCode: rejected.refusalCode } : {}),
              ...(rejected.nextAction !== undefined ? { nextAction: rejected.nextAction } : {}),
              ...(rejected.next !== undefined ? { next: rejected.next } : {}),
            };
            this.sendFrame(client, {
              kind: 'rpc.response',
              requestId: frame.requestId,
              ok: false,
              error: errorPayload,
            });
            break;
          }
        }
        let rpcParams: unknown = frame.params;
        if (
          rpcParams
          && typeof rpcParams === 'object'
          && !Array.isArray(rpcParams)
          && Object.prototype.hasOwnProperty.call(rpcParams, '_stepUpAssertion')
        ) {
          const { _stepUpAssertion: _omitted, ...cleaned } = rpcParams as Record<string, unknown>;
          rpcParams = cleaned;
        }
        const resolvePrincipalScope = (): string => {
          const custom = client.adapter.getPrincipalScope?.();
          if (custom && custom.trim().length > 0) return custom;
          const base = client.adapter.deviceId ? `device:${client.adapter.deviceId}` : 'owner';
          return client.adapter.sessionId ? `${base}:session:${client.adapter.sessionId}` : base;
        };
        if (this.registry.onlyReads(frame.method)) {
          if (client.charsHeld > MOST_CHARS_HELD) await client.feed?.givenAll();
          await client.adapter.untilAnswersRead?.();
          if (!this.clients.has(client)) break;
        }
        const invokeRpc = () => this.registry.invoke(
          frame.method,
          rpcParams,
          frame.idempotencyKey,
          client.adapter.authorize,
          resolvePrincipalScope(),
          frame.callId,
        );
        let res: RpcOutcome;
        try {
          res = client.adapter.runRpc
            ? await client.adapter.runRpc(invokeRpc)
            : await invokeRpc();
        } catch (error) {
          res = {
            ok: false,
            code: 'INTERNAL_ERROR',
            message: error instanceof Error ? error.message : String(error),
            status: 500,
          };
        }
        // In an app up to 4.4.0, an answer that is newer than events still to come would be undone by them
        const givenAll = client.sortsAnswers ? undefined : client.feed?.givenAll();
        if (givenAll) {
          const chars = res.ok ? lengthOf(jsonOf(res.result ?? null)) : 0;
          client.charsHeld += chars;
          await givenAll;
          client.charsHeld -= chars;
        }
        if (!this.clients.has(client)) break;
        if (res.ok) {
          if (frame.method === 'session.detail' || frame.method === 'turn.send' || frame.method === 'turn.resend') {
            const opened = rpcParams && typeof rpcParams === 'object' ? (rpcParams as Record<string, unknown>)['sessionId'] : undefined;
            if (typeof opened === 'string') client.openSessionId = opened;
          }
          this.sendFrame(client, {
            kind: 'rpc.response',
            requestId: frame.requestId,
            ok: true,
            result: res.result,
          });
        } else {
          this.sendFrame(client, {
            kind: 'rpc.response',
            requestId: frame.requestId,
            ok: false,
            error: { code: res.code, message: res.message, status: res.status },
          });
        }
        break;
      }
    }
  }

  dispose(): void {
    this.unsubSink();
    this.unsubLiveDelta();
    for (const client of [...this.clients]) this.forget(client);
  }
}
