/**
 * McpRegistry, manages all connected MCP servers.
 *
 * Tool catalog: connect loads no tool data; each client loads its one catalog
 * (names, descriptions and schemas from one paged tools/list) on first use.
 *
 * One call is governed by one signal composed from the owners of the facts it
 * depends on: the connection's life, the server's policy lifetime (ended by
 * every trust, role, quarantine or host change), configuration invalidation,
 * the caller and a default deadline. It is checked before admission and
 * immediately before the request is sent; the abort reason says what changed.
 *
 * Connection state: one McpLifecycleManager owns it. A server whose connect
 * fails or whose process exits is reconnected with exponential back-off
 * (bounded attempts, then a refusal naming why it stopped) while the
 * `runtime.mcpLifecycle` setting is on; a reload starts a fresh cycle.
 *
 * Tool namespace: mcp:<server-name>:<tool-name>
 */
import type { ExternalPermissionHost } from '../permissions/external-request.js';
import { loadMcpEffectiveConfig } from './config.js';
import type {
  McpConfigRoots,
  McpConfigScope,
  McpEffectiveConfig,
  McpServerConfig,
  McpServerConfigEntry,
  McpToolRule,
} from './config.js';
import type { McpClient, McpToolSchema } from './client.js';
import type { McpClientPhase, McpExcludedTool, McpRemoteStdioSpawner, McpToolCallOptions } from './client-types.js';
import type { McpElicitationHandler } from './elicitation.js';
import type { HookDispatcher } from '../hooks/dispatcher.js';
import type { RepositoryFileGate } from '../runtime/workspace-trust.js';
import type {
  McpDecisionRecord,
  McpReconnectStatus,
  McpServerRole,
  McpToolRuleRecord,
  McpTrustMode,
  QuarantineReason,
  SchemaFreshness,
} from '../runtime/mcp/types.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import type { ConfigManager } from '../config/manager.js';
import type { SandboxSessionRegistry } from '../runtime/sandbox/session-registry.js';
import { createMcpRegistryState } from './registry-types.js';
import type {
  McpIsolationChange,
  McpRegistryState,
  McpReloadResult,
  McpSecretsStore,
  McpServerHealth,
  RegisteredTool,
} from './registry-types.js';
import {
  approveSchemaQuarantine,
  clearServerSessionPolicy,
  clearServerToolDenial,
  denyServerTool,
  getServerNames,
  invalidatePolicyLifetime,
  listServerSandboxBindings,
  listServerSecurity,
  listServers,
  quarantineSchema,
  setServerRole,
  setServerTrustMode,
  storeServerPolicy,
  storeServerToolRule,
} from './registry-policy.js';
import {
  applyMcpIsolation,
  authenticateServerOAuth,
  disconnectAll,
  disconnectServer,
  reconnectServer,
  type McpOAuthAuthenticateOptions,
  type McpOAuthAuthenticateResult,
} from './registry-connection.js';
import {
  applyConfig,
  bindRepositoryTrust,
  connectConfigured,
  connectServer,
  heldForWorkspaceTrust,
  reloadConfig,
  removeServer,
  removeServerConfig,
  startConfigured,
  upsertServerConfig,
} from './registry-config.js';
import {
  callTool,
  captureToolCatalog,
  checkServerHealth,
  getDriftedTools,
  getToolSchema,
  isToolReadOnly,
  listAllTools,
  repinServerTools,
} from './registry-invocation.js';
import type { McpOAuthDiscoveryResult } from './oauth-discovery.js';
import type { McpServerToolPins, McpToolPinDrift } from './tool-pinning.js';

export type {
  McpIsolationChange,
  McpReloadResult,
  McpReloadServerResult,
  McpSecretsStore,
  McpServerHealth,
  RegisteredTool,
} from './registry-types.js';
export type {
  McpOAuthAuthenticateOptions,
  McpOAuthAuthenticateResult,
} from './registry-connection.js';

export class McpRegistry {
  readonly #state: McpRegistryState;

  constructor(options: {
    readonly hookDispatcher: Pick<HookDispatcher, 'fire'>;
    readonly sandboxSessions: SandboxSessionRegistry;
    readonly secretsManager?: McpSecretsStore | null | undefined;
  }) {
    this.#state = createMcpRegistryState({
      hookDispatcher: options.hookDispatcher,
      sandboxSessions: options.sandboxSessions,
      connector: (name) => reconnectServer(this.#state, name),
      ...(options.secretsManager !== undefined ? { secretsManager: options.secretsManager } : {}),
    });
  }

  /** Attach or replace the SecretStore used to automatically load and persist MCP OAuth tokens. */
  setSecretsManager(secretsManager: McpSecretsStore | null): void {
    this.#state.secretsManager = secretsManager;
  }

  /** Attach or clear a remote stdio MCP spawner (e.g. SSH transport) for stdio MCP servers. */
  setRemoteStdioSpawner(spawner: McpRemoteStdioSpawner | null): void {
    this.#state.remoteStdioSpawner = spawner;
  }

  setPermissionHost(host: ExternalPermissionHost): void {
    for (const pending of this.#state.pendingConnections.values()) pending.lifetime.abort();
    for (const [name, client] of this.#state.clients) {
      this.#state.executionByClient.get(client)?.close();
      invalidatePolicyLifetime(this.#state, name, 'the permission owner was replaced');
    }
    this.#state.permissionHost = host;
    // A revoked owner ends every scheduled reconnect; a replaced one no longer speaks for this registry.
    const revoked = () => {
      if (this.#state.permissionHost === host) this.#state.lifecycle.stopAll('the MCP connection owner was revoked');
    };
    // The owner's signal outlives a project's registry (the daemon's): the listener goes when the owner is replaced or
    // the registry is let go (`release`), so a let-go registry is not kept by it.
    this.#state.forgetHost?.();
    this.#state.forgetHost = undefined;
    if (host.signal.aborted) revoked();
    else {
      host.signal.addEventListener('abort', revoked, { once: true });
      this.#state.forgetHost = () => { host.signal.removeEventListener('abort', revoked); };
    }
  }

  /**
   * Stops every server (disconnectAll) and lets go of what this registry hung on the host's own long-lived things (its
   * permission owner's signal, the sandbox setting's subscription): a project's registry is let go with its project.
   */
  async release(): Promise<void> {
    this.#state.forgetHost?.();
    this.#state.forgetHost = undefined;
    this.#state.unsubscribeIsolation?.();
    this.#state.unsubscribeIsolation = undefined;
    await this.disconnectAll();
  }

  setRuntimeBus(runtimeBus: RuntimeEventBus | null): void {
    this.#state.runtimeBus = runtimeBus;
  }

  /**
   * Wire the resolver for MCP `elicitation/create` requests. When set, connected
   * clients advertise the elicitation capability and route incoming elicitation
   * requests through this handler (the approval broker) instead of rejecting
   * them. Set once at composition; applies to servers connected afterwards.
   */
  setElicitationHandler(handler: McpElicitationHandler | null): void {
    for (const pending of this.#state.pendingConnections.values()) pending.lifetime.abort();
    for (const name of this.#state.clients.keys()) invalidatePolicyLifetime(this.#state, name, 'its input handler was replaced');
    this.#state.elicitationHandler = handler;
  }

  setSandboxRuntime(configManager: ConfigManager, sessions: SandboxSessionRegistry): void {
    this.#state.unsubscribeIsolation?.();
    this.#state.sandboxConfigManager = configManager;
    this.#state.sandboxSessions = sessions;
    // A change to sandbox.mcpIsolation restarts the running stdio servers under it.
    this.#state.unsubscribeIsolation = configManager.subscribe('sandbox.mcpIsolation', () => {
      applyMcpIsolation(this.#state);
    });
  }

  /** What the last change to sandbox.mcpIsolation did to the running servers; null before any change. */
  mcpIsolationChange(): McpIsolationChange | null {
    return this.#state.isolationChange;
  }

  /**
   * connectAll, Load config from .goodvibes/mcp.json and connect to all servers.
   * Errors on individual servers are logged but do not abort the whole startup.
   */
  async connectAll(roots: McpConfigRoots): Promise<void> {
    await this.reload(roots);
  }

  /**
   * connectServer, Connect a single MCP server by config.
   * Exposed for programmatic use (testing, dynamic registration).
   */
  async connectServer(serverConfig: McpServerConfig): Promise<void> {
    return connectServer(this.#state, serverConfig);
  }

  /**
   * removeServer, Disconnect a server added with connectServer and drop its
   * config, so its tools leave the tool surface and a reload does not bring it
   * back. Leaves the name alone, and answers false, when it now holds another
   * config; otherwise answers whether a connection was closed.
   */
  async removeServer(serverConfig: McpServerConfig): Promise<boolean> {
    return removeServer(this.#state, serverConfig);
  }

  /**
   * Start no server a project file names, and let none of them stand in for an
   * owner's server of the same name, until the owner trusts the workspace; start
   * them the moment the owner does, and stop them the moment the workspace is
   * restricted again (here or in another process). Returns the unbinding.
   */
  bindRepositoryTrust(gate: RepositoryFileGate): () => void {
    return bindRepositoryTrust(this.#state, gate);
  }

  /**
   * Name the workspace the servers start from, without starting any: a change
   * kept in a server's MCP config before anything started them (a trust mode,
   * a per-tool rule) writes there and starts them on that first use.
   */
  setWorkspaceRoots(roots: McpConfigRoots): void {
    this.#state.workspaceRoots = roots;
  }

  /** The servers a project file names that wait on the owner's trust of the workspace; empty when none wait. */
  async heldForWorkspaceTrust(roots: McpConfigRoots): Promise<readonly string[]> {
    return heldForWorkspaceTrust(this.#state, roots);
  }

  async reload(roots: McpConfigRoots): Promise<McpReloadResult> {
    return reloadConfig(this.#state, roots);
  }

  getEffectiveConfig(roots: McpConfigRoots): McpEffectiveConfig {
    return loadMcpEffectiveConfig(roots);
  }

  /**
   * Write a server's entry and bring the running servers in line. `byOwner`:
   * the owner added it with their own command or form, so a project file's entry
   * is their request and starts without the workspace trust question
   * (mcp/owner-added.ts); a model's or a script's write is not.
   */
  async upsertServerConfig(
    roots: McpConfigRoots,
    scope: McpConfigScope,
    serverConfig: McpServerConfig,
    options: { readonly byOwner?: boolean | undefined } = {},
  ): Promise<{ readonly path: string; readonly reload: McpReloadResult }> {
    return upsertServerConfig(this.#state, roots, scope, serverConfig, options);
  }

  async removeServerConfig(
    roots: McpConfigRoots,
    scope: McpConfigScope,
    serverName: string,
  ): Promise<{ readonly path: string; readonly removed: boolean; readonly reload: McpReloadResult }> {
    return removeServerConfig(this.#state, roots, scope, serverName);
  }

  async applyConfig(entries: readonly McpServerConfigEntry[]): Promise<McpReloadResult> {
    return applyConfig(this.#state, entries);
  }

  /**
   * Connect one configured server on first use and leave the others alone.
   * A server already connected or connecting is not started again; a name with
   * no configuration is left for the call to report.
   */
  async connectConfigured(roots: McpConfigRoots, serverName: string): Promise<void> {
    return connectConfigured(this.#state, roots, serverName);
  }

  /** Start every configured server that is not connected or connecting, without waiting; each reports `starting` meanwhile. */
  startConfigured(roots: McpConfigRoots, onSettled?: (name: string, error?: unknown) => void): void {
    startConfigured(this.#state, roots, onSettled);
  }

  /**
   * The tool catalog as one read: `listAllTools` lists every server connected
   * at the capture at once, and `assertCurrent` refuses once anything the
   * listing depended on changed (one of those servers dropped, was replaced or
   * changed its tools, a policy or quarantine change, a configuration change),
   * so a caller never acts on a mixed view. A server that finishes starting
   * after the capture is not part of it and does not refuse it: its tools are
   * listed by the next read, and the caller reports it as still starting.
   */
  captureToolCatalog(options?: McpToolCallOptions): { readonly listAllTools: () => Promise<readonly RegisteredTool[]>; readonly assertCurrent: () => void } {
    return captureToolCatalog(this.#state, options);
  }

  /**
   * listAllTools, Return all registered tools (name + description) from all connected servers.
   * A server that fails to list is skipped and logged, so the list can be partial;
   * `captureToolCatalog` is the all-or-nothing variant for callers that must not act on a partial catalog.
   */
  async listAllTools(): Promise<RegisteredTool[]> {
    return listAllTools(this.#state);
  }

  /**
   * Whether the connected server marks this tool read-only (`readOnlyHint`),
   * from the catalog already loaded: no request. False when the catalog is not
   * loaded, the server is not connected or is quarantined. Says how the call
   * may run beside others; never a permission grant.
   */
  isToolReadOnly(qualifiedName: string): boolean {
    return isToolReadOnly(this.#state, qualifiedName);
  }

  /**
   * getToolSchema, Fetch full JSON schema for a qualified tool name.
   * Reads the server's tool catalog, loading it on first use.
   */
  async getToolSchema(qualifiedName: string, options?: McpToolCallOptions): Promise<McpToolSchema | null> {
    return getToolSchema(this.#state, qualifiedName, options);
  }

  /** Probe one connected server with a short ping; null when there is no such server. */
  async checkServerHealth(serverName: string, signal?: AbortSignal): Promise<McpServerHealth | null> {
    return checkServerHealth(this.#state, serverName, signal);
  }

  /**
   * callTool, Execute a tool by its qualified name.
   * Loads the server's tool catalog on first use.
   */
  async callTool(qualifiedName: string, args: Record<string, unknown>, options?: McpToolCallOptions): Promise<unknown> {
    return callTool(this.#state, qualifiedName, args, options);
  }

  /**
   * disconnectAll, Stop all connected MCP server processes. This is the
   * shutdown path: the process usually exits right after, so it also waits,
   * together and briefly, for the HTTP session ends it started to leave, so a
   * stateful server is told to release its session instead of holding it until
   * its own expiry. A single reconnect or reload never waits on them.
   */
  async disconnectAll(): Promise<void> {
    return disconnectAll(this.#state);
  }

  async disconnectServer(serverName: string, reason = 'manual'): Promise<boolean> {
    return disconnectServer(this.#state, serverName, reason);
  }

  /**
   * getClient, Get the McpClient for a given server name (for advanced use).
   */
  getClient(serverName: string): McpClient | undefined {
    return this.#state.clients.get(serverName);
  }

  /** Connected server names. */
  get serverNames(): string[] {
    return getServerNames(this.#state);
  }

  /**
   * listServers, Return status info for all known servers (connected or not).
   * Includes the negotiated protocol (era + version) and transport so
   * diagnostics surfaces show what each server is actually speaking.
   */
  listServers(): Array<{
    name: string;
    connected: boolean;
    transport?: 'stdio' | 'http' | undefined;
    protocolVersion?: string | undefined;
    protocolEra?: 'modern' | 'legacy' | undefined;
    phase: McpClientPhase;
    lastError?: string | undefined;
    reconnect?: McpReconnectStatus | undefined;
    excludedTools?: readonly McpExcludedTool[] | undefined;
  }> {
    return listServers(this.#state);
  }

  listServerSecurity(): Array<{
    name: string;
    connected: boolean;
    transport?: 'stdio' | 'http' | undefined;
    protocolVersion?: string | undefined;
    protocolEra?: 'modern' | 'legacy' | undefined;
    role: import('../runtime/mcp/types.js').McpServerRole;
    trustMode: import('../runtime/mcp/types.js').McpTrustMode;
    allowedPaths: string[];
    allowedHosts: string[];
    schemaFreshness: SchemaFreshness;
    quarantineReason?: QuarantineReason | undefined;
    quarantineDetail?: string | undefined;
    quarantineApprovedBy?: string | undefined;
    sessionTrustMode?: McpTrustMode | undefined;
    sessionRole?: McpServerRole | undefined;
    toolRules?: McpToolRuleRecord[] | undefined;
    configuredTrustMode: McpTrustMode;
    configuredRole: McpServerRole;
    phase: McpClientPhase;
    lastError?: string | undefined;
    reconnect?: McpReconnectStatus | undefined;
    driftedToolCount?: number | undefined;
    driftedTools?: readonly string[] | undefined;
  }> {
    return listServerSecurity(this.#state);
  }

  listServerSandboxBindings(): Array<{
    name: string;
    sessionId?: string | undefined;
    profileId?: 'mcp-server' | undefined;
    state?: import('../runtime/sandbox/types.js').SandboxSessionState | undefined;
    backend?: import('../runtime/sandbox/types.js').SandboxResolvedBackend | undefined;
    startupStatus?: 'verified' | 'planned' | 'failed' | undefined;
  }> {
    return listServerSandboxBindings(this.#state);
  }

  setServerTrustMode(serverName: string, mode: McpTrustMode): void {
    setServerTrustMode(this.#state, serverName, mode);
  }

  setServerRole(serverName: string, role: McpServerRole): void {
    setServerRole(this.#state, serverName, role);
  }

  /**
   * Refuse one of a server's tools for this session, whatever its trust mode,
   * scope and a kept allow say. The deny outlives reconnects and config
   * reloads, like a session trust mode, and ends with the process, the
   * server's removal or {@link clearServerToolDenial}. A call to the tool not
   * yet sent is refused. {@link storeServerToolRule} keeps one past a restart.
   */
  denyServerTool(serverName: string, toolName: string): void {
    denyServerTool(this.#state, serverName, toolName);
  }

  /**
   * End this session's deny of one tool; false when it had none. A deny kept
   * in the server's config still applies; otherwise its trust mode and scope
   * (or a kept allow) decide the tool again.
   */
  clearServerToolDenial(serverName: string, toolName: string): boolean {
    return clearServerToolDenial(this.#state, serverName, toolName);
  }

  /**
   * Keep one tool's rule with the server's entry in its MCP config file, then
   * apply it: `block` refuses every call to the tool, `exempt` lets it past the
   * server's path and host scope, `unblock` and `unexempt` drop a kept block or
   * exemption (only that kind). The entry must be
   * in a file this program writes (the owner's global file or the project's
   * `.goodvibes/mcp.json`); an exemption only in the global one. The roots are the
   * workspace the servers were started from unless given.
   *
   * An exemption loosens what a server may do: every caller that reaches this
   * method for one is the owner's own act (Settings, the owner's own command,
   * an owner-only operator method), never a model's.
   */
  async storeServerToolRule(
    serverName: string,
    toolName: string,
    rule: McpToolRule,
    workspace?: McpConfigRoots,
  ): Promise<{ readonly scope: McpConfigScope; readonly path: string; readonly changed: boolean; readonly reload: McpReloadResult }> {
    return storeServerToolRule(this.#state, (roots) => this.reload(roots), serverName, toolName, rule, workspace);
  }

  /**
   * Keep a server's trust mode or role with its entry in its MCP config file,
   * then apply it: this session's value for that field ends and the kept one
   * decides, after a restart too. The entry must be in a file this program
   * writes (the owner's global file or the project's `.goodvibes/mcp.json`);
   * `allow-all` only in the global one. The roots are the workspace the
   * servers were started from unless given.
   *
   * A looser trust mode loosens what a server may do: every caller that
   * reaches this method for one is the owner's own act (Settings, their own
   * command, which asks once when a model runs it), never a model's tool.
   */
  async storeServerPolicy(
    serverName: string,
    policy: { readonly trustMode: NonNullable<McpServerConfig['trustMode']> } | { readonly role: NonNullable<McpServerConfig['role']> },
    workspace?: McpConfigRoots,
  ): Promise<{ readonly scope: McpConfigScope; readonly path: string; readonly changed: boolean; readonly reload: McpReloadResult }> {
    return storeServerPolicy(this.#state, (roots) => this.reload(roots), serverName, policy, workspace);
  }

  /**
   * End this session's trust mode or role for a server, so it runs under its
   * configured value again. False when the server had no such session value.
   */
  clearServerSessionPolicy(serverName: string, field: 'trustMode' | 'role'): boolean {
    return clearServerSessionPolicy(this.#state, serverName, field);
  }

  listRecentSecurityDecisions(limit = 8): McpDecisionRecord[] {
    return this.#state.permissions.listRecentDecisions(limit);
  }

  /** Be told whenever a security decision is recorded; read `listRecentSecurityDecisions` again. Returns the unsubscribe. */
  subscribeSecurityDecisions(listener: () => void): () => void {
    return this.#state.permissions.subscribeDecisions(listener);
  }

  quarantineSchema(serverName: string, reason: QuarantineReason, detail?: string): void {
    quarantineSchema(this.#state, serverName, reason, detail);
  }

  approveSchemaQuarantine(serverName: string, operatorId: string): void {
    approveSchemaQuarantine(this.#state, serverName, operatorId);
  }

  /**
   * Explicitly re-pin all currently listed tools for a connected server after
   * reviewing drifted schemas/descriptions.
   */
  async repinServerTools(serverName: string): Promise<McpServerToolPins> {
    return repinServerTools(this.#state, serverName);
  }

  /** Active rug-pull tool-schema drift findings across all servers or one server. */
  getDriftedTools(serverName?: string): readonly McpToolPinDrift[] {
    return getDriftedTools(this.#state, serverName);
  }

  /** Structured OAuth 2.1 discovery metadata recorded for a 401 HTTP MCP server, if available. */
  getServerOAuthDiscovery(serverName: string): McpOAuthDiscoveryResult | null {
    return this.#state.oauthDiscoveryByServer.get(serverName) ?? null;
  }

  /**
   * Perform OAuth 2.1 sign-in (RFC 9728/8414 discovery, optional RFC 7591 DCR,
   * PKCE + local loopback callback, SecretStore persistence, and reconnect) for
   * an HTTP/SSE MCP server. Intended for UI menus and settings screens.
   */
  async authenticateServerOAuth(
    serverName: string,
    options?: McpOAuthAuthenticateOptions,
  ): Promise<McpOAuthAuthenticateResult> {
    return authenticateServerOAuth(this.#state, serverName, options);
  }

  /** Override the persistence path for MCP tool-schema pins (defaults to `<workspace>/.goodvibes/mcp-tool-pins.json`). */
  setToolPinsPath(filePath: string | null): void {
    this.#state.toolPinsPathOverride = filePath;
  }
}
