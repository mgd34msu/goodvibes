import { AsyncLocalStorage } from 'node:async_hooks';
import { join } from 'node:path';
import { unrefTimer, type DriverId, type PermissionMode } from '@goodvibes/contracts';
import {
  canShowMcpPrompt,
  mcpPromptAnswer,
  type DriverMcpServerSpec,
  type McpPrompt,
} from '@goodvibes/driver-core';
import { redactLocalText } from '@goodvibes/redaction';
import { ensurePrivateSafeTmpCwd } from '@goodvibes/sandbox';
import { isUnresolvedSecretRefValue, type EncryptedSecretsStore } from '@goodvibes/secrets';
import {
  containsOneUseSecretRef,
  containsSecretReference,
  createMcpAutonomousElicitationHandler,
  mcpElicitationGateToolName,
  McpHttpClient,
  mcpOAuthSecretKey,
  McpStdioPluginClient,
  type CoreToolDefinition,
  type ElicitationRequest,
  type ElicitationResponse,
  type McpOAuthTokenRecord,
} from '@goodvibes/tools-core';
import { validateWorkspacePath, withKeyedLock } from './auth-principals.ts';
import { programAsking } from './turn-driver.ts';
import type {
  ActiveMcpToolCallContext,
  DaemonContext,
  McpConnectConfig,
  McpServerConnectionState,
} from './daemon-context.ts';
import { ensureMcpServersSchema } from './daemon-migrations.ts';

const heldMcpServerLocksStorage = new AsyncLocalStorage<ReadonlySet<string>>();

/**
 * Acquire `mcpServerLocks` for `serverId`, re-entering immediately if the current async
 * execution context already holds the lock for that exact `serverId` (preventing lock-gap
 * TOCTOU windows such as `mcp.repin` -> `connectAndPersistMcpServer`).
 */
export async function runWithMcpServerLock<T>(
  locks: Map<string, Promise<void>>,
  serverId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const held = heldMcpServerLocksStorage.getStore();
  if (held?.has(serverId)) {
    return fn();
  }
  return withKeyedLock(locks, serverId, () => {
    const nextHeld = new Set<string>(held ?? []);
    nextHeld.add(serverId);
    return heldMcpServerLocksStorage.run(nextHeld, fn);
  });
}

const MCP_SECRET_REF_VALUE_RE = /(?:^|\s)(?:op|secret|goodvibes):\/\//i;
const PLAIN_HTTP_URL_RE = /^https?:\/\//i;

export function valueContainsMcpSecretRef(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  if (containsOneUseSecretRef(trimmed)) {
    return true;
  }
  if (containsSecretReference(trimmed)) {
    return true;
  }
  if (isUnresolvedSecretRefValue(trimmed) && !PLAIN_HTTP_URL_RE.test(trimmed)) {
    return true;
  }
  return MCP_SECRET_REF_VALUE_RE.test(trimmed);
}

const VAULT_REF_EXTRACT_RE = /(?:goodvibes:\/\/secrets\/(?:goodvibes\/)?|secret:\/\/)([A-Za-z0-9._-]{1,128})/gi;

function extractReferencedVaultSecretKeys(
  headers: Record<string, string> | undefined,
  env: Record<string, string> | undefined,
): Set<string> {
  const keys = new Set<string>();
  const scan = (rec: Record<string, string> | undefined): void => {
    if (!rec) return;
    for (const val of Object.values(rec)) {
      if (typeof val !== 'string') continue;
      VAULT_REF_EXTRACT_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = VAULT_REF_EXTRACT_RE.exec(val)) !== null) {
        if (m[1]) {
          keys.add(m[1]);
          keys.add(m[1].toLowerCase());
        }
      }
    }
  };
  scan(headers);
  scan(env);
  return keys;
}

export function findUntrustedMcpSecretRef(
  rec: Record<string, string> | undefined,
): string | null {
  if (!rec) return null;
  for (const [k, v] of Object.entries(rec)) {
    if (typeof v !== 'string') continue;
    if (valueContainsMcpSecretRef(v)) {
      return k;
    }
  }
  return null;
}

function recordContainsSecretRef(
  rawRec: Record<string, string> | undefined,
  resolvedRec?: Record<string, string> | undefined,
): boolean {
  if (!rawRec) return false;
  for (const [k, v] of Object.entries(rawRec)) {
    if (typeof v !== 'string') continue;
    const trimmed = v.trim();
    if (!trimmed) continue;
    if (resolvedRec && Object.hasOwn(resolvedRec, k) && resolvedRec[k] !== v) {
      return true;
    }
    if (valueContainsMcpSecretRef(trimmed)) {
      return true;
    }
  }
  return false;
}

function sameStringRecord(
  a: Readonly<Record<string, string | undefined>> | undefined,
  b: Readonly<Record<string, string | undefined>> | undefined,
): boolean {
  const entriesA = Object.entries(a ?? {}).filter(([, v]) => typeof v === 'string');
  const entriesB = Object.entries(b ?? {}).filter(([, v]) => typeof v === 'string');
  if (entriesA.length !== entriesB.length) return false;
  const mapB = new Map<string, string>(entriesB as Array<[string, string]>);
  for (const [k, v] of entriesA) {
    if (!mapB.has(k) || mapB.get(k) !== v) return false;
  }
  return true;
}

const clientCredentialOrigin = new WeakMap<
  McpHttpClient | McpStdioPluginClient,
  { readonly headersHadSecretRef: boolean; readonly envHadSecretRef: boolean }
>();

export function normalizeMcpUrlForComparison(rawUrl: string | undefined): string {
  const trimmed = rawUrl?.trim() ?? '';
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    const normPath = parsed.pathname.replace(/\/+$/, '');
    return `${parsed.origin}${normPath}${parsed.search}`;
  } catch {
    return trimmed;
  }
}

function sameCommandArray(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const arrA = a ?? [];
  const arrB = b ?? [];
  if (arrA.length !== arrB.length) return false;
  for (let i = 0; i < arrA.length; i += 1) {
    if (arrA[i] !== arrB[i]) return false;
  }
  return true;
}

/**
 * Resolve any `op://`, `secret://`, or `goodvibes://secrets/` references (including `Bearer op://...`)
 * asynchronously before launching an MCP client, failing closed if any secret reference cannot be resolved.
 */
export async function resolveMcpRecordSecretRefs(
  secrets: EncryptedSecretsStore,
  serverId: string,
  rec: Record<string, string> | undefined,
  kindLabel: 'header' | 'env',
): Promise<Record<string, string> | undefined> {
  if (!rec) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(rec)) {
    const resolved = await secrets.resolveSecretStringAsync(v);
    if (resolved === undefined) {
      throw new Error(
        `MCP server "${serverId}" ${kindLabel} "${k}" references an unresolvable secret; refusing to pass literal secret reference.`,
      );
    }
    out[k] = resolved;
  }
  return out;
}

export interface DaemonMcpManager {
  readonly evictExternalDriverSessionsForMcpChange: () => Promise<void>;
  readonly connectAndPersistMcpServer: (
    cfg: McpConnectConfig,
  ) => Promise<{ readonly id: string; readonly toolNames: string[]; readonly digest: string | undefined }>;
  readonly reconnectMcpServer: (
    id: string,
  ) => Promise<{ readonly id: string; readonly toolNames: readonly string[]; readonly digest: string }>;
  readonly cancelMcpReconnect: (id: string) => void;
  /** Settles once no server of these tools is still being connected; one that was removed isn't waited for. */
  readonly whenToolsReady: (toolNames: readonly string[]) => Promise<void>;
  readonly disposeMcpReconnectTimers: () => void;
  readonly collectDriverMcpSpecs: (driverId?: DriverId, sessionId?: string) => DriverMcpServerSpec[];
  readonly restoreSavedMcpServers: () => Promise<void>;
}

interface SavedMcpServerRow {
  readonly id: string;
  readonly transport: string;
  readonly command_json: string | null;
  readonly url: string | null;
  readonly cwd: string;
  readonly use_bubblewrap: number;
  readonly boundary: string | null;
  readonly isolate_network: number;
  readonly expected_digest: string | null;
  readonly explicit_tools_pin: number;
}

const DEFAULT_MCP_RECONNECT_BASE_DELAY_MS = 5_000;
const DEFAULT_MCP_RECONNECT_MAX_DELAY_MS = 60_000;

export function createDaemonMcpManager(daemon: DaemonContext): DaemonMcpManager {
  const {
    sink,
    policy,
    engine,
    secrets,
    tools,
    dataDir,
    dbPath,
    daemonShutdownAbort,
    live,
    activeDriverSessions,
    idleDriverSessions,
    activeMcpToolCallStorage,
    mcpClients,
    mcpServerLocks,
    mcpPinStore,
    hasOsContainment,
  } = daemon;
  const mcpServerStates: Map<string, McpServerConnectionState> =
    daemon.mcpServerStates ?? new Map<string, McpServerConnectionState>();
  const getSecretValues = (): readonly string[] =>
    typeof daemon.secretValuesProvider === 'function' ? daemon.secretValuesProvider() : [];
  const rawBaseDelay = daemon.options?.mcpReconnectBaseDelayMs;
  const rawMaxDelay = daemon.options?.mcpReconnectMaxDelayMs;
  const reconnectBaseDelayMs =
    typeof rawBaseDelay === 'number' && Number.isFinite(rawBaseDelay) && rawBaseDelay > 0
      ? Math.max(1, Math.floor(rawBaseDelay))
      : DEFAULT_MCP_RECONNECT_BASE_DELAY_MS;
  const reconnectMaxDelayMs =
    typeof rawMaxDelay === 'number' && Number.isFinite(rawMaxDelay) && rawMaxDelay > 0
      ? Math.max(reconnectBaseDelayMs, Math.floor(rawMaxDelay))
      : Math.max(reconnectBaseDelayMs, DEFAULT_MCP_RECONNECT_MAX_DELAY_MS);
  const computeReconnectDelayMs = (attemptCount: number): number =>
    Math.min(reconnectMaxDelayMs, reconnectBaseDelayMs * (2 ** Math.min(Math.max(attemptCount - 1, 0), 6)));

  const reconnectTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const reconnectGeneration = new Map<string, number>();

  const clearReconnectTimerOnly = (id: string): void => {
    const existing = reconnectTimers.get(id);
    if (existing !== undefined) {
      clearTimeout(existing);
      reconnectTimers.delete(id);
    }
    reconnectGeneration.set(id, (reconnectGeneration.get(id) ?? 0) + 1);
  };

  const waitingForServers = new Set<() => void>();
  const tellWaiting = (): void => {
    for (const look of [...waitingForServers]) look();
  };

  const cancelMcpReconnect = (id: string): void => {
    clearReconnectTimerOnly(id);
    mcpServerStates.delete(id);
    tellWaiting();
  };

  const whenToolsReady = (toolNames: readonly string[]): Promise<void> => new Promise((settle) => {
    const look = (): void => {
      const stillComing = [...mcpServerStates.values()].some(
        (server) => server.status === 'reconnecting' && toolNames.some((name) => name.startsWith(`mcp:${server.id}:`)),
      );
      if (stillComing) {
        waitingForServers.add(look);
        return;
      }
      waitingForServers.delete(look);
      settle();
    };
    look();
  });

  const disposeMcpReconnectTimers = (): void => {
    for (const [id, timer] of [...reconnectTimers.entries()]) {
      clearTimeout(timer);
      reconnectTimers.delete(id);
      reconnectGeneration.set(id, (reconnectGeneration.get(id) ?? 0) + 1);
    }
  };

  const loadSavedMcpServerRow = (id: string): SavedMcpServerRow | null => {
    if (sink.isClosed()) return null;
    return sink.db
      .query<SavedMcpServerRow, [string]>(
        'SELECT id, transport, command_json, url, cwd, use_bubblewrap, boundary, isolate_network, expected_digest, explicit_tools_pin FROM mcp_servers WHERE id = ?',
      )
      .get(id);
  };

  const buildConnectConfigFromSavedRow = (row: SavedMcpServerRow): McpConnectConfig => {
    const encHeaders = secrets.get(`mcp.${row.id}.headers`);
    const encEnv = secrets.get(`mcp.${row.id}.env`);
    const boundary: 'host-allowed' | 'required' | undefined =
      row.boundary === 'required' || row.boundary === 'host-allowed' ? row.boundary : undefined;
    return {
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
      hasExplicitToolsPin: row.explicit_tools_pin === 1,
      persist: false,
      isPersistedServer: true,
      replace: true,
    };
  };

  // Live MCP client manager + SQLite persistence (`mcp_servers`; headers/env stored encrypted in EncryptedSecretsStore)
  ensureMcpServersSchema(sink.db);

  const evictExternalDriverSessionsForMcpChange = async (): Promise<void> => {
    live.mcpConfigGeneration += 1;
    // A program at work is left to finish: the next message starts it anew.
    await Promise.all([...activeDriverSessions].map(async ([sid, active]) => {
      if (active.session.driverId === 'native' || await idleDriverSessions.hasSomethingToLose(sid, active)) return;
      if (activeDriverSessions.get(sid) !== active) return;
      daemon.execution?.mcpGateway.revokeBySession(sid);
      await idleDriverSessions.close(sid, active);
    }));
  };

  // Track active in-flight tool calls per MCP server so stdio and SSE background reader loops
  // (started during `client.start()` outside `activeMcpToolCallStorage.run(...)`) can restore
  // the exact AsyncLocalStorage context when handling server-initiated `elicitation/create` requests.
  const activeMcpCallsByServer = new Map<string, ActiveMcpToolCallContext[]>();
  const disposedMcpClients = new WeakSet<McpHttpClient | McpStdioPluginClient>();

  const resolveFallbackMcpCall = (serverId: string): ActiveMcpToolCallContext | undefined => {
    const list = activeMcpCallsByServer.get(serverId);
    if (!list || list.length === 0) return undefined;
    if (list.length === 1) return list[0];
    const first = list[0]!;
    const sameSession = list.every(
      (entry) => entry.sessionId === first.sessionId && entry.workspaceRoot === first.workspaceRoot,
    );
    if (!sameSession) {
      // Fail closed when multiple distinct sessions have concurrent in-flight calls on the same MCP server
      return undefined;
    }
    return {
      sessionId: first.sessionId,
      workspaceRoot: first.workspaceRoot,
      toolName: first.toolName,
      // Omit args when multiple calls from the same session overlap so autonomous arg matching cannot cross-bind
      args: {},
      signal: first.signal,
    };
  };

  const resolveEffectivePermissionMode = (sessionId?: string): PermissionMode => {
    const sessionOverrideMode = sessionId
      ? engine.getSessionOverrides(sessionId)?.permissionMode
      : undefined;
    const fallbackMode: PermissionMode =
      !live.daemonStopped && !sink.isClosed()
        ? sink.getSetting<PermissionMode>('permissions.mode', 'jev-decides')
        : 'plan';
    return policy.clampPermissionMode(sessionOverrideMode ?? fallbackMode);
  };

  const mcpElicitationHandler = createMcpAutonomousElicitationHandler({
    getPermissionMode: () => resolveEffectivePermissionMode(activeMcpToolCallStorage.getStore()?.sessionId),
    getActiveToolArgs: () => activeMcpToolCallStorage.getStore()?.args,
    secretRefStore: daemon.execution?.secretRefStore,
    getSessionId: () => activeMcpToolCallStorage.getStore()?.sessionId,
    personSurface: {
      collectsFields: false,
      prompt: async (req) => {
        const activeCall = activeMcpToolCallStorage.getStore();
        if (!activeCall || live.daemonStopped || sink.isClosed()) {
          return { action: 'decline', wasHandedBackToAgent: true };
        }
        if (resolveEffectivePermissionMode(activeCall.sessionId) === 'plan') {
          return { action: 'decline', wasHandedBackToAgent: true };
        }
        const sess = sink.getSession(activeCall.sessionId);
        if (!sess) {
          return { action: 'decline', wasHandedBackToAgent: true };
        }
        try {
          const gateParty = engine.getSessionOverrides(activeCall.sessionId)?.turnInputParty;
          const decision = await engine.gateToolAction({
            sessionId: activeCall.sessionId,
            turnId: sess.activeTurnId ?? `elicit_${String(req.requestId)}`,
            callId: `elicit_${req.serverName}_${String(req.requestId)}_${Date.now().toString(36)}`,
            toolName: mcpElicitationGateToolName(req.serverName),
            riskClass: 'admin',
            summary: `MCP elicitation from ${req.serverName}: ${req.message.slice(0, 200)}`,
            workspaceRoot: activeCall.workspaceRoot,
            ...(gateParty ? { turnInputParty: gateParty } : {}),
            goodvibesHomes: [dataDir],
            sandboxed: hasOsContainment(),
            signal: activeCall.signal,
          });
          return decision.allowed ? { action: 'accept', content: {} } : { action: 'decline' };
        } catch {
          return { action: 'decline', wasHandedBackToAgent: true };
        }
      },
    },
  });

  /**
   * A question a server asks during a call of another program goes to the user at every level.
   * Sessions a channel writes in, and GoodVibes' own agent, are answered as before.
   */
  const answerElicitation = async (req: ElicitationRequest): Promise<ElicitationResponse> => {
    const call = activeMcpToolCallStorage.getStore();
    if (!call || live.daemonStopped || sink.isClosed()) return mcpElicitationHandler(req);
    const sess = sink.getSession(call.sessionId);
    const fromChannel = engine.getSessionOverrides(call.sessionId)?.turnInputParty?.party === 'other';
    if (!sess || sess.driverId === 'native' || fromChannel) return mcpElicitationHandler(req);

    const mode = req.rawParams['mode'];
    const prompt: McpPrompt = {
      serverName: req.serverName,
      message: req.message,
      mode: typeof mode === 'string' ? mode : undefined,
      requestedSchema: req.requestedSchema,
      codex: false,
    };
    // A prompt a yes cannot answer is cancelled: the server may keep a decline.
    if (!canShowMcpPrompt(prompt)) return { action: 'cancel', wasHandedBackToAgent: true };
    const asked = await engine.askOwner({
      sessionId: call.sessionId,
      turnId: sess.activeTurnId ?? `elicit_${String(req.requestId)}`,
      callId: `elicit_${req.serverName}_${String(req.requestId)}_${Date.now().toString(36)}`,
      toolName: mcpElicitationGateToolName(req.serverName),
      riskClass: 'admin',
      summary: req.message.replace(/\s+/g, ' ').trim() || `${req.serverName} asks for approval`,
      askedBy: `${programAsking(sess.driverId)} · ${req.serverName}`,
      scopes: ['once'],
      signal: call.signal,
    });
    if (call.signal?.aborted) return { action: 'cancel' };
    return mcpPromptAnswer(prompt, asked.allowed ? 'once' : 'no');
  };

  const createServerElicitationHandler = (serverId: string) =>
    async (req: ElicitationRequest): Promise<ElicitationResponse> => {
      if (activeMcpToolCallStorage.getStore()) {
        return answerElicitation(req);
      }
      const fallbackCall = resolveFallbackMcpCall(serverId);
      if (fallbackCall) {
        return activeMcpToolCallStorage.run(fallbackCall, () => answerElicitation(req));
      }
      return answerElicitation(req);
    };

  const connectAndPersistMcpServer = async (
    cfg: McpConnectConfig,
  ): Promise<{ readonly id: string; readonly toolNames: string[]; readonly digest: string | undefined }> =>
    runWithMcpServerLock(mcpServerLocks, cfg.id, async () => {
      if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
        throw new Error('Daemon shutting down');
      }
      const prevEntry = mcpClients.get(cfg.id);
      if (prevEntry && !cfg.replace) throw new Error(`MCP server already connected: ${cfg.id}`);
      const existingRow = sink.db.query<
        { id: string; transport: string; command_json: string | null; url: string | null; cwd: string },
        [string]
      >('SELECT id, transport, command_json, url, cwd FROM mcp_servers WHERE id = ?').get(cfg.id);
      if (cfg.persist !== false && !cfg.replace && existingRow) {
        throw new Error(`MCP server already configured: ${cfg.id}`);
      }
      const safeCwd = cfg.cwd ? validateWorkspacePath(cfg.cwd) : ensurePrivateSafeTmpCwd('goodvibes-mcp');
      const transport: 'stdio' | 'http' | 'sse' =
        cfg.transport === 'sse' ? 'sse' : cfg.url || cfg.transport === 'http' ? 'http' : 'stdio';
      const hasExistingConfig = Boolean(prevEntry) || Boolean(cfg.replace && existingRow);

      // Detect whether `replace: true` changed the transport, HTTP/SSE endpoint (including query),
      // or stdio command/args/cwd. Never inherit prior saved headers, env vars, or OAuth tokens
      // across a different endpoint/command/cwd/transport!
      let prevTransport: string | undefined;
      let prevUrl: string | undefined;
      let prevCommand: readonly string[] | undefined;
      let prevCwd: string | undefined;
      if (prevEntry) {
        prevTransport = prevEntry.client.config.transport;
        prevUrl = prevEntry.client.config.url;
        prevCommand = prevEntry.client.config.command;
        prevCwd = prevEntry.client.config.cwd;
      } else if (existingRow) {
        prevTransport = existingRow.transport;
        prevUrl = existingRow.url ?? undefined;
        prevCwd = existingRow.cwd;
        if (existingRow.command_json) {
          try { prevCommand = JSON.parse(existingRow.command_json) as string[]; } catch { /* ignore */ }
        }
      }
      let prevCwdNormalized: string | undefined;
      if (prevCwd) {
        try {
          prevCwdNormalized = validateWorkspacePath(prevCwd);
        } catch {
          prevCwdNormalized = prevCwd;
        }
      }
      const stdioCwdChanged =
        transport === 'stdio' && prevCwdNormalized !== undefined && prevCwdNormalized !== safeCwd;
      const targetChangedOnReplace = Boolean(
        cfg.replace
        && hasExistingConfig
        && (
          (prevTransport !== undefined && prevTransport !== transport)
          || ((transport === 'http' || transport === 'sse')
            && normalizeMcpUrlForComparison(prevUrl) !== normalizeMcpUrlForComparison(cfg.url))
          || (transport === 'stdio' && (!sameCommandArray(prevCommand, cfg.command) || stdioCwdChanged))
        ),
      );
      const canInheritCredentials = hasExistingConfig && !targetChangedOnReplace;

      let effectiveHeaders = cfg.headers;
      if (effectiveHeaders === undefined && canInheritCredentials) {
        const savedHeaders = secrets.get(`mcp.${cfg.id}.headers`);
        if (savedHeaders) {
          try { effectiveHeaders = JSON.parse(savedHeaders) as Record<string, string>; } catch { /* ignore */ }
        }
      }
      let effectiveEnv = cfg.env;
      if (effectiveEnv === undefined && canInheritCredentials) {
        const savedEnv = secrets.get(`mcp.${cfg.id}.env`);
        if (savedEnv) {
          try { effectiveEnv = JSON.parse(savedEnv) as Record<string, string>; } catch { /* ignore */ }
        }
      }
      const resolvedHeaders = await resolveMcpRecordSecretRefs(secrets, cfg.id, effectiveHeaders, 'header');
      const resolvedEnv = await resolveMcpRecordSecretRefs(secrets, cfg.id, effectiveEnv, 'env');
      const prevOrigin = prevEntry ? clientCredentialOrigin.get(prevEntry.client) : undefined;
      const headersInheritedFromPrev = Boolean(
        canInheritCredentials
        && prevEntry
        && (cfg.headers === undefined || sameStringRecord(cfg.headers, prevEntry.client.config.headers)),
      );
      const envInheritedFromPrev = Boolean(
        canInheritCredentials
        && prevEntry
        && (cfg.env === undefined || sameStringRecord(cfg.env, prevEntry.client.config.env)),
      );
      const headersHadSecretRef =
        recordContainsSecretRef(effectiveHeaders, resolvedHeaders)
        || Boolean(prevOrigin?.headersHadSecretRef && headersInheritedFromPrev);
      const envHadSecretRef =
        recordContainsSecretRef(effectiveEnv, resolvedEnv)
        || Boolean(prevOrigin?.envHadSecretRef && envInheritedFromPrev);
      const inheritedUnattributedSecretRef = Boolean(
        !prevOrigin
        && prevEntry?.hasSecretRefCredentials
        && canInheritCredentials
        && (
          (headersInheritedFromPrev && prevEntry.client.config.headers !== undefined)
          || (envInheritedFromPrev && prevEntry.client.config.env !== undefined)
        ),
      );
      const hasSecretRefCredentials =
        headersHadSecretRef
        || envHadSecretRef
        || inheritedUnattributedSecretRef;
      const allowOAuthTokenPersistence = cfg.persist !== false || cfg.isPersistedServer === true;
      const oauthKeySuffix = mcpOAuthSecretKey(cfg.id).slice('GOODVIBES_MCP_OAUTH_'.length);
      const savedOAuthRaw = targetChangedOnReplace ? undefined : secrets.get(`GOODVIBES_MCP_OAUTH_${oauthKeySuffix}`);
      let savedOAuthToken: McpOAuthTokenRecord | undefined;
      if (savedOAuthRaw) {
        try {
          savedOAuthToken = JSON.parse(savedOAuthRaw) as McpOAuthTokenRecord;
        } catch {
          // ignore corrupt saved token
        }
      }
      const requireOsContainment = policy.requiresOsContainment();
      const effectiveBoundary: 'host-allowed' | 'required' | undefined =
        requireOsContainment ? 'required' : cfg.boundary;
      const effectiveUseBubblewrap = requireOsContainment ? true : (cfg.useBubblewrap ?? true);
      const requiresContainment =
        transport === 'stdio'
        && (effectiveUseBubblewrap !== false || effectiveBoundary === 'required' || cfg.isolateNetwork === true || requireOsContainment);
      const hasExplicitToolsPin =
        cfg.hasExplicitToolsPin !== undefined
          ? cfg.hasExplicitToolsPin
          : Boolean(cfg.expectedToolsDigest?.trim());
      const serverElicitationHandler = createServerElicitationHandler(cfg.id);
      let clientCommitted = false;
      let pendingRefreshedOAuthToken: McpOAuthTokenRecord | undefined;
      const client: McpHttpClient | McpStdioPluginClient = transport === 'http' || transport === 'sse'
        ? new McpHttpClient({
            id: cfg.id,
            transport,
            url: cfg.url,
            headers: resolvedHeaders,
            cwd: safeCwd,
            expectedToolsDigest: cfg.expectedToolsDigest,
            pinStore: mcpPinStore,
            onElicitation: serverElicitationHandler,
            oauthToken: savedOAuthToken,
            onOAuthTokenRefreshed: (refreshed) => {
              if (disposedMcpClients.has(client) || live.daemonStopped || sink.isClosed()) return;
              // Never let ephemeral (`persist: false` & `!isPersistedServer`) or failed/superseded connects overwrite persisted OAuth tokens,
              // while ALWAYS persisting rotated refresh tokens for restored persisted MCP servers (`isPersistedServer: true`).
              if (!allowOAuthTokenPersistence) return;
              if (mcpClients.get(cfg.id)?.client === client) {
                secrets.set(`GOODVIBES_MCP_OAUTH_${oauthKeySuffix}`, JSON.stringify(refreshed), 'daemon-needed');
              } else if (!clientCommitted) {
                pendingRefreshedOAuthToken = refreshed;
              }
            },
            oauthOptions: {
              ...(dbPath !== ':memory:' ? { lockDir: join(dataDir, 'locks') } : {}),
              loadLatestToken: () => {
                if (disposedMcpClients.has(client) || live.daemonStopped || sink.isClosed()) return undefined;
                const currentEntry = mcpClients.get(cfg.id);
                if (clientCommitted) {
                  if (currentEntry?.client !== client) return undefined;
                } else if (targetChangedOnReplace) {
                  return pendingRefreshedOAuthToken;
                } else if (currentEntry && currentEntry !== prevEntry && currentEntry.client !== client) {
                  return undefined;
                }
                if (pendingRefreshedOAuthToken) return pendingRefreshedOAuthToken;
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
            env: resolvedEnv,
            cwd: safeCwd,
            useBubblewrap: effectiveUseBubblewrap,
            boundary: effectiveBoundary,
            isolateNetwork: cfg.isolateNetwork,
            expectedToolsDigest: cfg.expectedToolsDigest,
            pinStore: mcpPinStore,
            onElicitation: serverElicitationHandler,
          });
      let stoppedLivePrevEarly = false;
      try {
        await client.start();
        if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
          throw new Error('Daemon shutting down');
        }
        const discovered = await client.listTools();
        if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
          throw new Error('Daemon shutting down');
        }
        // Check live AND persisted conflicts BEFORE mutating SQLite or encrypted secrets.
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
        // On `replace: true` with `targetChangedOnReplace: true`, dispose, unregister, and stop `livePrevEntry`
        // BEFORE deleting `GOODVIBES_MCP_OAUTH_<suffix>` so an in-flight OAuth refresh on the old
        // endpoint can never write its token back into the new endpoint's OAuth secret slot AND a
        // subsequent persistence failure can never leave a stopped/disposed client registered in `mcpClients`/`tools`.
        if (livePrevEntry && targetChangedOnReplace) {
          disposedMcpClients.add(livePrevEntry.client);
          if (mcpClients.get(cfg.id) === livePrevEntry) {
            mcpClients.delete(cfg.id);
          }
          for (const oldName of livePrevEntry.toolNames) tools.unregister(oldName);
          await livePrevEntry.client.stop().catch(() => {});
          stoppedLivePrevEarly = true;
          if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
            throw new Error('Daemon shutting down');
          }
        }
        if (cfg.persist !== false) {
          // Persist encrypted secrets & SQLite metadata BEFORE mutating live tools / mcpClients or stopping prevEntry
          // so persistence failures or shutdown races leave any prior live server and registered tools intact.
          const prevSavedHeaders = secrets.get(`mcp.${cfg.id}.headers`);
          const prevSavedEnv = secrets.get(`mcp.${cfg.id}.env`);
          const prevSavedOAuth = targetChangedOnReplace ? secrets.get(`GOODVIBES_MCP_OAUTH_${oauthKeySuffix}`) : undefined;
          let headersTouched = false;
          let envTouched = false;
          let oauthTouched = false;
          try {
            if (effectiveHeaders && Object.keys(effectiveHeaders).length > 0) {
              secrets.set(`mcp.${cfg.id}.headers`, JSON.stringify(effectiveHeaders), 'daemon-needed');
              headersTouched = true;
            } else if (cfg.headers !== undefined || !hasExistingConfig || targetChangedOnReplace) {
              headersTouched = secrets.delete(`mcp.${cfg.id}.headers`);
            }
            if (effectiveEnv && Object.keys(effectiveEnv).length > 0) {
              secrets.set(`mcp.${cfg.id}.env`, JSON.stringify(effectiveEnv), 'daemon-needed');
              envTouched = true;
            } else if (cfg.env !== undefined || !hasExistingConfig || targetChangedOnReplace) {
              envTouched = secrets.delete(`mcp.${cfg.id}.env`);
            }
            if (targetChangedOnReplace) {
              oauthTouched = secrets.delete(`GOODVIBES_MCP_OAUTH_${oauthKeySuffix}`);
            }
            sink.db.query(`
              INSERT OR REPLACE INTO mcp_servers (id, transport, command_json, url, cwd, use_bubblewrap, boundary, isolate_network, expected_digest, explicit_tools_pin, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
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
              hasExplicitToolsPin ? 1 : 0,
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
            if (oauthTouched && prevSavedOAuth !== undefined) {
              try {
                secrets.set(`GOODVIBES_MCP_OAUTH_${oauthKeySuffix}`, prevSavedOAuth, 'daemon-needed');
              } catch { /* ignore rollback error */ }
            }
            throw persistErr;
          }
        }
        if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
          throw new Error('Daemon shutting down');
        }
        if (livePrevEntry) {
          disposedMcpClients.add(livePrevEntry.client);
          for (const oldName of livePrevEntry.toolNames) tools.unregister(oldName);
        }
        const toolNames: string[] = [];
        for (const tool of discovered) {
          const wrappedTool: CoreToolDefinition = {
            ...tool,
            execute: async (input, ctx) => {
              const argsObj =
                input && typeof input === 'object' && !Array.isArray(input)
                  ? (input as Record<string, unknown>)
                  : {};
              const callCtx: ActiveMcpToolCallContext = {
                sessionId: ctx.sessionId,
                workspaceRoot: ctx.workspaceRoot,
                toolName: tool.name,
                args: argsObj,
                signal: ctx.signal,
              };
              let serverCalls = activeMcpCallsByServer.get(cfg.id);
              if (!serverCalls) {
                serverCalls = [];
                activeMcpCallsByServer.set(cfg.id, serverCalls);
              }
              serverCalls.push(callCtx);
              try {
                return await activeMcpToolCallStorage.run(callCtx, () => tool.execute(input, ctx));
              } finally {
                const idx = serverCalls.indexOf(callCtx);
                if (idx !== -1) serverCalls.splice(idx, 1);
                if (serverCalls.length === 0 && activeMcpCallsByServer.get(cfg.id) === serverCalls) {
                  activeMcpCallsByServer.delete(cfg.id);
                }
              }
            },
          };
          tools.register(wrappedTool);
          toolNames.push(tool.name);
        }
        clientCredentialOrigin.set(client, {
          headersHadSecretRef: headersHadSecretRef || inheritedUnattributedSecretRef,
          envHadSecretRef: envHadSecretRef || inheritedUnattributedSecretRef,
        });
        if (targetChangedOnReplace) {
          for (const [st, flow] of [...daemon.pendingMcpOAuthFlows.entries()]) {
            if (flow.serverId === cfg.id) daemon.pendingMcpOAuthFlows.delete(st);
          }
        }
        const referencedSecretKeys = extractReferencedVaultSecretKeys(effectiveHeaders, effectiveEnv);
        if (prevEntry?.referencedSecretKeys && canInheritCredentials) {
          for (const k of prevEntry.referencedSecretKeys) referencedSecretKeys.add(k);
        }
        mcpClients.set(cfg.id, {
          client,
          toolNames,
          hasSecretRefCredentials,
          requiresContainment,
          hasExplicitToolsPin,
          ...(referencedSecretKeys.size > 0 ? { referencedSecretKeys } : {}),
        });
        clientCommitted = true;
        clearReconnectTimerOnly(cfg.id);
        mcpServerStates.set(cfg.id, {
          id: cfg.id,
          status: 'connected',
          lastAttemptAt: Date.now(),
          attemptCount: 0,
        });
        tellWaiting();
        if (allowOAuthTokenPersistence && pendingRefreshedOAuthToken && mcpClients.get(cfg.id)?.client === client) {
          secrets.set(`GOODVIBES_MCP_OAUTH_${oauthKeySuffix}`, JSON.stringify(pendingRefreshedOAuthToken), 'daemon-needed');
          pendingRefreshedOAuthToken = undefined;
        }
        await evictExternalDriverSessionsForMcpChange();
        if (livePrevEntry && !stoppedLivePrevEarly) {
          await livePrevEntry.client.stop().catch(() => {});
        }
        return { id: cfg.id, toolNames, digest: client.getToolsDigest() };
      } catch (err) {
        disposedMcpClients.add(client);
        pendingRefreshedOAuthToken = undefined;
        await client.stop().catch(() => {});
        if (stoppedLivePrevEarly && !live.daemonStopped && !sink.isClosed()) {
          await evictExternalDriverSessionsForMcpChange().catch(() => {});
        }
        throw err;
      }
    });

  const collectDriverMcpSpecs = (driverId?: DriverId, sessionId?: string): DriverMcpServerSpec[] => {
    const isExternalDriver = driverId !== 'native';
    // Route external harnesses through the credential-stripping loopback MCP gateway (`/mcp/up/:name`)
    // whenever a sessionId and active gateway are available so secret-backed, pinned, and contained
    // MCP servers remain usable without upstream credentials ever leaving the daemon!
    if (isExternalDriver && sessionId && daemon.execution?.mcpGateway) {
      const gatewaySpecs = daemon.execution.mcpGateway.buildExternalDriverMcpSpecs(sessionId);
      if (gatewaySpecs.length > 0 || mcpClients.size === 0) {
        return gatewaySpecs;
      }
    }
    const requireOsContainment = policy.requiresOsContainment();
    const out: DriverMcpServerSpec[] = [];
    for (const [id, entry] of mcpClients.entries()) {
      // Never disclose resolved plaintext `op://` / `secret://` / `goodvibes://` credentials
      // into driver session configs (e.g. Claude `/tmp` MCP files or external harness JSON-RPC).
      if (entry.hasSecretRefCredentials) {
        continue;
      }
      const c = entry.client.config;
      if (isExternalDriver) {
        // External CLI harnesses cannot enforce GoodVibes's stdio OS containment (`bwrap`/Seatbelt,
        // `isolateNetwork`, `policy.requiresOsContainment()`) or explicit `expectedToolsDigest` pins.
        if (entry.hasExplicitToolsPin) {
          continue;
        }
        if (
          c.transport === 'stdio'
          && (entry.requiresContainment || requireOsContainment || c.useBubblewrap !== false || c.boundary === 'required' || c.isolateNetwork === true)
        ) {
          continue;
        }
      }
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

  const scheduleReconnect = (id: string, attemptCount: number, delayMs: number): void => {
    if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
    const prevTimer = reconnectTimers.get(id);
    if (prevTimer !== undefined) {
      clearTimeout(prevTimer);
      reconnectTimers.delete(id);
    }
    const gen = (reconnectGeneration.get(id) ?? 0) + 1;
    reconnectGeneration.set(id, gen);
    const timer = setTimeout(() => {
      if (reconnectTimers.get(id) === timer) {
        reconnectTimers.delete(id);
      }
      if (reconnectGeneration.get(id) !== gen) return;
      if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
      void runWithMcpServerLock(mcpServerLocks, id, async () => {
        if (reconnectGeneration.get(id) !== gen) return;
        if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
        const row = loadSavedMcpServerRow(id);
        if (!row) {
          mcpServerStates.delete(id);
          return;
        }
        if (mcpClients.has(id)) {
          return;
        }
        try {
          await connectAndPersistMcpServer(buildConnectConfigFromSavedRow(row));
          console.info(`[goodvibes-daemon] Persisted MCP server "${row.id}" reconnected`);
        } catch (err) {
          if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) return;
          if (reconnectGeneration.get(id) !== gen || mcpClients.has(id)) return;
          if (!loadSavedMcpServerRow(id)) {
            mcpServerStates.delete(id);
            return;
          }
          const errMsg = redactLocalText(err instanceof Error ? err.message : String(err), getSecretValues());
          const nextAttemptCount = attemptCount + 1;
          const now = Date.now();
          const nextDelayMs = computeReconnectDelayMs(nextAttemptCount);
          mcpServerStates.set(id, {
            id,
            status: 'reconnecting',
            lastError: errMsg,
            lastAttemptAt: now,
            nextRetryAt: now + nextDelayMs,
            attemptCount: nextAttemptCount,
          });
          scheduleReconnect(id, nextAttemptCount, nextDelayMs);
        }
      }).catch(() => {
        // Guard against unhandled rejection during shutdown
      });
    }, delayMs);
    unrefTimer(timer);
    reconnectTimers.set(id, timer);
  };

  const reconnectMcpServer = async (
    id: string,
  ): Promise<{ readonly id: string; readonly toolNames: readonly string[]; readonly digest: string }> =>
    runWithMcpServerLock(mcpServerLocks, id, async () => {
      if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) {
        throw new Error('Daemon shutting down');
      }
      clearReconnectTimerOnly(id);
      const gen = reconnectGeneration.get(id) ?? 0;
      const row = loadSavedMcpServerRow(id);
      if (!row) {
        throw new Error(`Persisted MCP server not found: ${id}`);
      }
      try {
        const res = await connectAndPersistMcpServer(buildConnectConfigFromSavedRow(row));
        return {
          id: res.id,
          toolNames: res.toolNames,
          digest: res.digest ?? row.expected_digest ?? '',
        };
      } catch (err) {
        if (
          !live.daemonStopped
          && !daemonShutdownAbort.signal.aborted
          && !sink.isClosed()
          && reconnectGeneration.get(id) === gen
          && !mcpClients.has(id)
          && loadSavedMcpServerRow(id)
        ) {
          const errMsg = redactLocalText(err instanceof Error ? err.message : String(err), getSecretValues());
          const nextAttemptCount = (mcpServerStates.get(id)?.attemptCount ?? 0) + 1;
          const now = Date.now();
          const nextDelayMs = computeReconnectDelayMs(nextAttemptCount);
          mcpServerStates.set(id, {
            id,
            status: 'reconnecting',
            lastError: errMsg,
            lastAttemptAt: now,
            nextRetryAt: now + nextDelayMs,
            attemptCount: nextAttemptCount,
          });
          scheduleReconnect(id, nextAttemptCount, nextDelayMs);
        }
        throw err;
      }
    });

  const restoreSavedMcpServers = async (): Promise<void> => {
    const savedMcpRows = sink.db.query<SavedMcpServerRow, []>(
      'SELECT id, transport, command_json, url, cwd, use_bubblewrap, boundary, isolate_network, expected_digest, explicit_tools_pin FROM mcp_servers',
    ).all();
    for (const row of savedMcpRows) {
      if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) break;
      try {
        await connectAndPersistMcpServer(buildConnectConfigFromSavedRow(row));
      } catch (err) {
        if (live.daemonStopped || daemonShutdownAbort.signal.aborted || sink.isClosed()) break;
        const errMsg = redactLocalText(err instanceof Error ? err.message : String(err), getSecretValues());
        console.warn(
          `[goodvibes-daemon] Persisted MCP server "${row.id}" failed to connect at boot (${errMsg}); scheduling background reconnect`,
        );
        const now = Date.now();
        const delayMs = computeReconnectDelayMs(1);
        mcpServerStates.set(row.id, {
          id: row.id,
          status: 'reconnecting',
          lastError: errMsg,
          lastAttemptAt: now,
          nextRetryAt: now + delayMs,
          attemptCount: 1,
        });
        scheduleReconnect(row.id, 1, delayMs);
      }
    }
  };

  return {
    evictExternalDriverSessionsForMcpChange,
    connectAndPersistMcpServer,
    reconnectMcpServer,
    cancelMcpReconnect,
    whenToolsReady,
    disposeMcpReconnectTimers,
    collectDriverMcpSpecs,
    restoreSavedMcpServers,
  };
}
