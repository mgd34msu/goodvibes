/**
 * Shared types, constants, pure helpers, state container, and event dispatchers
 * for McpRegistry. Leaf module: imports nothing from other registry-* modules.
 */
import { logger } from '../utils/logger.js';
import { fileChangeStamp } from '../utils/file-change-stamp.js';
import { summarizeError } from '../utils/error-display.js';
import { getMcpConfigLocations } from './config.js';
import type { McpConfigRoots, McpServerConfig } from './config.js';
import type {
  McpClient,
  McpClientNotification,
  McpClientServerRequest,
  McpClientUnhandledResponse,
  McpRemoteStdioSpawner,
} from './client.js';
import type { McpElicitationHandler } from './elicitation.js';
import { McpHttpAuthError } from './http-connection.js';
import type { McpOAuthChallenge, McpOAuthDiscoveryResult } from './oauth-discovery.js';
import type { McpToolPinDrift } from './tool-pinning.js';
import type { HookDispatcher } from '../hooks/dispatcher.js';
import type { HookEvent } from '../hooks/types.js';
import type { RepositoryFileGate } from '../runtime/workspace-trust.js';
import { McpPermissionManager } from '../runtime/mcp/permissions.js';
import { McpSchemaFreshnessTracker } from '../runtime/mcp/schema-freshness.js';
import { McpLifecycleManager } from '../runtime/mcp/manager.js';
import type { McpServerRole, McpTrustMode } from '../runtime/mcp/types.js';
import type { McpEvent } from '../../events/mcp.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import {
  emitMcpAuthRequired,
  emitMcpConnected,
  emitMcpConnecting,
  emitMcpDegraded,
  emitMcpDisconnected,
  emitMcpReconnecting,
} from '../runtime/emitters/mcp.js';
import type { ConfigManager } from '../config/manager.js';
import type { SecretsManager } from '../config/secrets.js';
import type { SandboxSessionRegistry } from '../runtime/sandbox/session-registry.js';
import type { ExternalPermissionHost } from '../permissions/external-request.js';

/** Minimal SecretStore surface used by McpRegistry to persist and load MCP OAuth tokens. */
export type McpSecretsStore = Pick<SecretsManager, 'get' | 'set'>;

export interface RegisteredTool {
  /** Fully-qualified tool name: mcp:<server>:<tool> */
  qualifiedName: string;
  serverName: string;
  toolName: string;
  description: string;
}

export interface McpReloadServerResult {
  readonly name: string;
  readonly action: 'added' | 'changed' | 'removed' | 'unchanged';
  readonly connected: boolean;
  /** Why a configured server is not connected; absent when it is connected or was removed. */
  readonly error?: string;
}

/** What a change to `sandbox.mcpIsolation` did to the running stdio servers. */
export interface McpIsolationChange {
  readonly mode: 'disabled' | 'auto' | 'contained';
  /** Restarted now under the new isolation. */
  readonly restarted: readonly string[];
  /** In the middle of a call: restarted as soon as that call ends. */
  readonly afterCall: readonly string[];
}

export interface McpReloadResult {
  readonly added: number;
  readonly changed: number;
  readonly removed: number;
  readonly unchanged: number;
  readonly servers: readonly McpReloadServerResult[];
}

/** Health of one server: whether it answered a short probe, and how long it took. */
export interface McpServerHealth {
  readonly name: string;
  readonly responsive: boolean;
  readonly elapsedMs: number;
}

export interface PendingMcpConnection {
  readonly lifetime: AbortController;
  done: Promise<void>;
  readonly cleanupErrors: unknown[];
}

export interface ClientExecutionHandle {
  assertCurrent: () => void;
  close: () => void;
}

export interface SessionPolicyEntry {
  trustMode?: McpTrustMode;
  role?: McpServerRole;
  launch: string;
}

export interface McpServerPolicyProfile {
  role: McpServerRole;
  mode: McpTrustMode;
  allowedPaths: string[];
  allowedHosts: string[];
}

export interface McpRegistryState {
  /** Bumped on every change to what the catalog can list: servers configured, connected or dropped, a policy or quarantine change. */
  revision: number;
  readonly clients: Map<string, McpClient>;
  readonly executionByClient: WeakMap<McpClient, ClientExecutionHandle>;
  serverConfigs: Map<string, McpServerConfig>;
  /** Holds back a project MCP file until the owner trusts the workspace; null when the product binds none. */
  repositoryGate: RepositoryFileGate | null;
  /** The roots the configured servers were last started from, so trusting the workspace starts the ones it held. */
  startedRoots: McpConfigRoots | null;
  readonly pendingConnections: Map<string, PendingMcpConnection>;
  /** Why a configured server's last connect attempt failed; a failed client is not kept, so this is the only record. */
  readonly connectFailures: Map<string, string>;
  readonly permissions: McpPermissionManager;
  /**
   * Trust and role the owner set this session, each bound to the program it
   * was set for (`launch`, from launchIdentity). They outlive a reconnect or a
   * reload that keeps that program, and end with the process, the server's
   * removal, or a reload that puts a different program (another file, command,
   * address or environment) behind the name.
   */
  readonly sessionPolicy: Map<string, SessionPolicyEntry>;
  /** The file each configured server was read from, as the last reload found it. */
  serverSources: Map<string, string>;
  /**
   * The servers the last reload read from the person's own files in their home folder (added for all their projects, or
   * read from another program's file there), not from the workspace. Such a server is theirs, not the folder's: it
   * starts in their home folder, and the workspace's trust (a restricted daemon folder) does not hold it back.
   */
  userContextServers: Set<string>;
  /** Tools the owner denied this session, by server. Like the session trust mode, they outlive a reconnect or reload. */
  readonly sessionToolDenials: Map<string, Set<string>>;
  readonly policyLifetimes: Map<string, AbortController>;
  readonly freshness: McpSchemaFreshnessTracker;
  /**
   * The one owner of each server's connection state and of reconnecting a
   * server that dropped: every connect outcome is reported to it, and its
   * attempts come back through connectServerAttempt, so a reconnect passes the same
   * checks as the first connect. Whether to reconnect is the
   * `runtime.mcpLifecycle` setting, read when a server drops.
   */
  readonly lifecycle: McpLifecycleManager;
  runtimeBus: RuntimeEventBus | null;
  sandboxConfigManager: ConfigManager | null;
  sandboxSessions: SandboxSessionRegistry;
  readonly sandboxSessionByServer: Map<string, string>;
  readonly hookDispatcher: Pick<HookDispatcher, 'fire'>;
  permissionHost: ExternalPermissionHost | undefined;
  forgetHost: (() => void) | undefined;
  elicitationHandler: McpElicitationHandler | null;
  unsubscribeIsolation: (() => void) | undefined;
  /** Whether each stdio client was started inside the sandbox boundary. */
  readonly startedIsolated: WeakMap<McpClient, boolean>;
  /** Tool calls in progress, by server, so an isolation restart waits for the call to end. */
  readonly callsInFlight: Map<string, number>;
  /** Servers to restart under the current isolation as soon as their calls in progress end. */
  readonly restartAfterCall: Set<string>;
  isolationChange: McpIsolationChange | null;
  /** Servers that were not started because this host could not give them the boundary `contained` asks for. */
  readonly failedForIsolation: Set<string>;
  /** Counts disconnectAll calls, so an isolation restart in flight starts nothing after a shutdown. */
  shutdowns: number;
  /** The MCP config files' modification times and sizes when they were last read; null before any read. */
  configStamp: string | null;
  configRereading: Promise<unknown> | null;
  /** The workspace the servers start from on first use, for a product that starts none at launch. */
  workspaceRoots: McpConfigRoots | null;
  /** Structured RFC 9728 / RFC 8414 OAuth discovery metadata captured after a 401/403 from an HTTP MCP server. */
  readonly oauthDiscoveryByServer: Map<string, McpOAuthDiscoveryResult>;
  /** Most recent OAuth `WWW-Authenticate` Bearer challenge (401 or 403 insufficient_scope) per server. */
  readonly oauthChallengeByServer: Map<string, McpOAuthChallenge>;
  /** Bounded step-up OAuth scope retry counts per server (capped at 2 to prevent infinite step-up loops). */
  readonly oauthStepUpAttemptsByServer: Map<string, number>;
  /** Drifted tool schemas detected by rug-pull hash pinning, keyed by serverName -> toolName. */
  readonly driftedToolsByServer: Map<string, Map<string, McpToolPinDrift>>;
  /** Most recent client catalogRevision verified against persisted tool pins. */
  readonly verifiedCatalogRevision: WeakMap<McpClient, number>;
  /** Optional explicit file path for persisted tool pins (defaults to `<workspace>/.goodvibes/mcp-tool-pins.json`). */
  toolPinsPathOverride: string | null;
  /** Optional SecretStore backing automatic MCP OAuth token loading and persistence. */
  secretsManager: McpSecretsStore | null;
  /** Optional remote stdio channel spawner (e.g. SSH transport) passed to stdio McpClients. */
  remoteStdioSpawner: McpRemoteStdioSpawner | null;
}

/** The reason a refused call names for each kind of per-tool rule. */
export const TOOL_RULE_NOTES = {
  storedAllow: 'goes past the server\'s folder and site limits, kept in your MCP config (/mcp unexempt ends it)',
  storedDeny: 'blocked in the server\'s MCP config; /mcp unblock <server> <tool> lifts it',
  sessionDeny: 'blocked by the owner for this session only; /mcp unblock <server> <tool> lifts it',
} as const;

/** Servers connected at once while applying a configuration. */
export const MCP_CONNECT_CONCURRENCY = 4;

/** The MCP files in the person's home folder (config.ts getMcpConfigLocations): their own, never a workspace's. */
export const USER_CONTEXT_KINDS: ReadonlySet<string> = new Set(['global-xdg', 'global-dotdir', 'claude-desktop']);

/** How long a server may take to answer one tool call before the call is cancelled and the server told. */
export const DEFAULT_TOOL_CALL_DEADLINE_MS = 120_000;

/** How long a shutdown waits, for all servers together, on the HTTP session ends it sent. */
export const SHUTDOWN_SESSION_END_MS = 1_500;

export function createMcpRegistryState(options: {
  readonly hookDispatcher: Pick<HookDispatcher, 'fire'>;
  readonly sandboxSessions: SandboxSessionRegistry;
  readonly connector: (name: string) => Promise<boolean>;
  readonly secretsManager?: McpSecretsStore | null | undefined;
}): McpRegistryState {
  let currentState: McpRegistryState | undefined;
  const lifecycle = new McpLifecycleManager({
    connector: options.connector,
    enabled: () => currentState?.sandboxConfigManager?.get('runtime.mcpLifecycle') ?? true,
    onEvent: (event) => publishLifecycleEvent(currentState?.runtimeBus ?? null, event),
  });
  const state: McpRegistryState = {
    revision: 0,
    clients: new Map(),
    executionByClient: new WeakMap(),
    serverConfigs: new Map(),
    repositoryGate: null,
    startedRoots: null,
    pendingConnections: new Map(),
    connectFailures: new Map(),
    permissions: new McpPermissionManager(),
    sessionPolicy: new Map(),
    serverSources: new Map(),
    userContextServers: new Set(),
    sessionToolDenials: new Map(),
    policyLifetimes: new Map(),
    freshness: new McpSchemaFreshnessTracker(),
    lifecycle,
    runtimeBus: null,
    sandboxConfigManager: null,
    sandboxSessions: options.sandboxSessions,
    sandboxSessionByServer: new Map(),
    hookDispatcher: options.hookDispatcher,
    permissionHost: undefined,
    forgetHost: undefined,
    elicitationHandler: null,
    unsubscribeIsolation: undefined,
    startedIsolated: new WeakMap(),
    callsInFlight: new Map(),
    restartAfterCall: new Set(),
    isolationChange: null,
    failedForIsolation: new Set(),
    shutdowns: 0,
    configStamp: null,
    configRereading: null,
    workspaceRoots: null,
    oauthDiscoveryByServer: new Map(),
    oauthChallengeByServer: new Map(),
    oauthStepUpAttemptsByServer: new Map(),
    driftedToolsByServer: new Map(),
    verifiedCatalogRevision: new WeakMap(),
    toolPinsPathOverride: null,
    secretsManager: options.secretsManager ?? null,
    remoteStdioSpawner: null,
  };
  currentState = state;
  return state;
}

/** Every MCP config file's change stamp, in one string: what tells a hand edit since the last read. */
export function mcpConfigStamp(roots: McpConfigRoots): string {
  return getMcpConfigLocations(roots).map((location) => `${location.path}=${fileChangeStamp(location.path)}`).join('\n');
}

export function compactEnv(env: NodeJS.ProcessEnv | Record<string, string>): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
  );
}

export function withoutToolRules(config: McpServerConfig | undefined): McpServerConfig | null {
  if (!config) return null;
  const copy = { ...config };
  delete copy.deniedTools;
  delete copy.allowedTools;
  return copy;
}

/**
 * The same server to run: every field but the per-tool rules, which the
 * registry applies in place, so changing one neither restarts the server nor
 * ends a call already sent.
 */
export function sameServerConfig(a: McpServerConfig | undefined, b: McpServerConfig | undefined): boolean {
  return JSON.stringify(withoutToolRules(a)) === JSON.stringify(withoutToolRules(b));
}

/**
 * The program a server name stands for: the file that defines it and how it is
 * started or reached. A trust mode or role set this session belongs to this,
 * not to the name; its own trust, role and scope fields are left out so a
 * config edit to those does not end a session value that still applies.
 */
export function launchIdentity(config: McpServerConfig, source: string | undefined): string {
  return JSON.stringify([
    source ?? null,
    config.command ?? null,
    config.args ?? [],
    config.env ?? {},
    config.url ?? null,
    config.transport ?? null,
    config.headers ?? {},
    config.sandbox ?? null,
  ]);
}

export function sameToolRules(a: McpServerConfig, b: McpServerConfig): boolean {
  return JSON.stringify([a.deniedTools ?? [], a.allowedTools ?? []]) === JSON.stringify([b.deniedTools ?? [], b.allowedTools ?? []]);
}

/** The credential refusal behind a failed connect, if that is what it was (also inside a cause or an aggregate). */
export function mcpAuthRefusal(error: unknown, depth = 0): McpHttpAuthError | undefined {
  if (error instanceof McpHttpAuthError) return error;
  if (depth >= 4 || !(error instanceof Error)) return undefined;
  if (error instanceof AggregateError) {
    for (const inner of error.errors) {
      const found = mcpAuthRefusal(inner, depth + 1);
      if (found) return found;
    }
  }
  return mcpAuthRefusal(error.cause, depth + 1);
}

export function isAbortLike(error: unknown): boolean {
  return error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError');
}

/**
 * Parse mcp:<server>:<tool> qualified name.
 * Returns null if the name doesn't match the expected format.
 */
export function parseQualifiedMcpToolName(qualifiedName: string): { serverName: string; toolName: string } | null {
  const parts = qualifiedName.split(':');
  if (parts.length < 3 || parts[0]! !== 'mcp') return null;
  // serverName is parts[1], toolName is the rest joined (tools can have colons)
  const serverName = parts[1]!;
  const toolName = parts.slice(2).join(':');
  if (!serverName || !toolName) return null;
  return { serverName, toolName };
}

export function schemaChangedMessage(qualifiedName: string): string {
  return `The definition of MCP tool '${qualifiedName}' changed after it was read; nothing was sent. Read its schema again, then call it.`;
}

export function publishLifecycleEvent(bus: RuntimeEventBus | null, event: McpEvent): void {
  if (!bus) return;
  const ctx = { sessionId: 'mcp-registry', traceId: `mcp-registry:${event.serverId}:${event.type.toLowerCase()}`, source: 'mcp-registry' };
  switch (event.type) {
    case 'MCP_CONNECTING': emitMcpConnecting(bus, ctx, { serverId: event.serverId }); return;
    case 'MCP_CONNECTED': emitMcpConnected(bus, ctx, { serverId: event.serverId, toolCount: event.toolCount, resourceCount: event.resourceCount }); return;
    case 'MCP_DEGRADED': emitMcpDegraded(bus, ctx, { serverId: event.serverId, reason: event.reason, availableTools: event.availableTools }); return;
    case 'MCP_RECONNECTING': emitMcpReconnecting(bus, ctx, { serverId: event.serverId, attempt: event.attempt, maxAttempts: event.maxAttempts }); return;
    case 'MCP_AUTH_REQUIRED': emitMcpAuthRequired(bus, ctx, { serverId: event.serverId, authType: event.authType }); return;
    case 'MCP_DISCONNECTED':
      emitMcpDisconnected(bus, ctx, { serverId: event.serverId, willRetry: event.willRetry, ...(event.reason !== undefined ? { reason: event.reason } : {}) });
      return;
    default: return;
  }
}

export function handleClientNotification(hookDispatcher: Pick<HookDispatcher, 'fire'>, notification: McpClientNotification): void {
  const event: HookEvent = {
    path: 'Lifecycle:mcp:notification',
    phase: 'Lifecycle',
    category: 'mcp',
    specific: 'notification',
    sessionId: '',
    timestamp: Date.now(),
    payload: {
      server: notification.serverName,
      method: notification.method,
      ...(notification.params !== undefined ? { params: notification.params } : {}),
    },
  };
  hookDispatcher.fire(event).catch((err: unknown) => {
    logger.warn('Lifecycle:mcp:notification hook error', { error: summarizeError(err) });
  });
}

export function handleClientServerRequest(hookDispatcher: Pick<HookDispatcher, 'fire'>, request: McpClientServerRequest): void {
  const event: HookEvent = {
    path: 'Lifecycle:mcp:server_request',
    phase: 'Lifecycle',
    category: 'mcp',
    specific: 'server_request',
    sessionId: '',
    timestamp: Date.now(),
    payload: {
      server: request.serverName,
      id: request.id,
      method: request.method,
      ...(request.params !== undefined ? { params: request.params } : {}),
    },
  };
  hookDispatcher.fire(event).catch((err: unknown) => {
    logger.warn('Lifecycle:mcp:server_request hook error', { error: summarizeError(err) });
  });
}

export function handleClientUnhandledResponse(hookDispatcher: Pick<HookDispatcher, 'fire'>, response: McpClientUnhandledResponse): void {
  const event: HookEvent = {
    path: 'Lifecycle:mcp:unmatched_response',
    phase: 'Lifecycle',
    category: 'mcp',
    specific: 'unmatched_response',
    sessionId: '',
    timestamp: Date.now(),
    payload: {
      server: response.serverName,
      id: response.id,
      hasError: response.hasError,
      ...(response.error ? { error: response.error } : {}),
    },
  };
  hookDispatcher.fire(event).catch((err: unknown) => {
    logger.warn('Lifecycle:mcp:unmatched_response hook error', { error: summarizeError(err) });
  });
}
