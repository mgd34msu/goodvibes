/**
 * MCP client connection lifecycle: connect attempts, sandbox containment
 * resolution, isolation restarts, graceful disconnects, drop handling, and
 * lifecycle-managed reconnects.
 */
import { createHash } from 'node:crypto';
import { prepareExternalExecution } from '../permissions/external-execution.js';
import { executePolicyCheck } from '../gate/execute-policy-check.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import {
  hostIsApproved,
  parseApprovedHosts,
  PRIVATE_DELIVERY_HOSTS_SETTING,
} from '../runtime/network/destination.js';
import { McpClient } from './client.js';
import type { McpProcessSpec } from './client.js';
import { parseElicitationParams } from './elicitation.js';
import type { McpHttpAuthError } from './http-connection.js';
import {
  buildMcpOAuthPkceAuthorization,
  discoverMcpOAuth,
  exchangeMcpOAuthCode,
  loadMcpOAuthTokens,
  oauthTokenMatchesServerUrl,
  refreshMcpOAuthTokens,
  registerMcpOAuthClient,
  storeMcpOAuthTokens,
  validateClientIdMetadataUrl,
  type McpOAuthDiscoveryOptions,
  type McpOAuthDiscoveryResult,
  type McpOAuthTokenEndpointAuthMethod,
  type McpOAuthTokenRecord,
} from './oauth-discovery.js';
import { createOAuthLocalListener } from '../config/oauth-local-listener.js';
import { createOAuthState, parseOAuthScopes } from '../runtime/auth/oauth-core.js';
import type { McpServerConfig } from './config.js';
import type { HookEvent } from '../hooks/types.js';
import { emitMcpConfigured, emitMcpDisconnected } from '../runtime/emitters/mcp.js';
import { getSandboxConfigSnapshot } from '../runtime/sandbox/manager.js';
import type { SandboxSessionRegistry } from '../runtime/sandbox/session-registry.js';
import { probeSandboxBackends, sandboxCommandWrapper } from '../runtime/sandbox/backend.js';
import {
  SHUTDOWN_SESSION_END_MS,
  compactEnv,
  handleClientNotification,
  handleClientServerRequest,
  handleClientUnhandledResponse,
  mcpAuthRefusal,
  sameServerConfig,
} from './registry-types.js';
import type { McpRegistryState, McpSecretsStore, PendingMcpConnection } from './registry-types.js';
import { invalidatePolicyLifetime, policyProfile, toolOverridesFor } from './registry-policy.js';

const MAX_OAUTH_STEP_UP_ATTEMPTS = 2;
const OAUTH_REFRESH_LEEWAY_MS = 60_000;

function hasAuthorizationHeader(headers: Readonly<Record<string, string>> | undefined): boolean {
  if (!headers) return false;
  return Object.keys(headers).some((key) => key.toLowerCase() === 'authorization');
}

function privateDeliveryHostsOf(state: McpRegistryState): readonly string[] {
  return parseApprovedHosts(state.sandboxConfigManager?.get(PRIVATE_DELIVERY_HOSTS_SETTING));
}

function mergeApprovedHosts(
  first: readonly string[] | undefined,
  second: readonly string[] | undefined,
): readonly string[] {
  const merged = new Set<string>();
  for (const h of first ?? []) if (h.trim()) merged.add(h.trim());
  for (const h of second ?? []) if (h.trim()) merged.add(h.trim());
  return [...merged];
}

function mergeScopes(...lists: ReadonlyArray<readonly string[] | undefined>): readonly string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const list of lists) {
    if (!list) continue;
    for (const scope of list) {
      const trimmed = scope.trim();
      if (trimmed && !seen.has(trimmed)) {
        seen.add(trimmed);
        out.push(trimmed);
      }
    }
  }
  return out;
}

/** True when an HTTP 403 carries an RFC 6750 / RFC 9728 `Bearer error="insufficient_scope"` step-up challenge. */
export function isInsufficientScopeAuthError(auth: McpHttpAuthError): boolean {
  return auth.status === 403 && auth.oauthChallenge?.error === 'insufficient_scope';
}

function allowHttpForApprovedTarget(targetUrl: string, approvedHosts: readonly string[]): boolean {
  try {
    const parsed = new URL(targetUrl);
    return parsed.protocol === 'http:' && hostIsApproved(parsed.hostname, approvedHosts);
  } catch {
    return false;
  }
}

/** Options for proactive or reactive mid-session OAuth token refresh. */
export interface RefreshServerOAuthHeaderOptions {
  /** Force a refresh-token exchange even when the stored access token is not yet within expiry leeway (e.g. reactive 401). */
  readonly force?: boolean | undefined;
  readonly signal?: AbortSignal | undefined;
  /** Optional connected client whose live `Authorization` header is updated in place. */
  readonly client?: McpClient | undefined;
}

/**
 * Load stored OAuth tokens for an HTTP/SSE MCP server, refresh via
 * `refreshMcpOAuthTokens()` when near expiry (or when `force` is true on a
 * mid-session 401), persist the updated tokens to `SecretStore`, and apply
 * the refreshed `Authorization` header to `options.client` if provided.
 */
export async function refreshServerOAuthHeader(
  state: McpRegistryState,
  serverName: string,
  serverConfig: McpServerConfig,
  options: RefreshServerOAuthHeaderOptions = {},
): Promise<{ readonly authorizationHeader: string; readonly tokens: McpOAuthTokenRecord } | null> {
  if (!serverConfig.url || !state.secretsManager || hasAuthorizationHeader(serverConfig.headers)) {
    return null;
  }
  const approvedPrivateHosts = privateDeliveryHostsOf(state);
  try {
    const storedTokens = await loadMcpOAuthTokens(state.secretsManager, serverName);
    if (!storedTokens?.accessToken) return null;
    if (!storedTokens.resource || !oauthTokenMatchesServerUrl(storedTokens.resource, serverConfig.url)) {
      return null;
    }
    const isNearExpiry = storedTokens.expiresAt !== undefined
      && storedTokens.expiresAt <= Date.now() + OAUTH_REFRESH_LEEWAY_MS;
    if (!options.force && !isNearExpiry) return null;
    if (!storedTokens.refreshToken || !storedTokens.tokenEndpoint) return null;

    const refreshed = await refreshMcpOAuthTokens(storedTokens, {
      secrets: state.secretsManager,
      serverName,
      serverUrl: serverConfig.url,
      expectedIssuer: storedTokens.issuer,
      ...(approvedPrivateHosts.length > 0 ? { approvedPrivateHosts } : {}),
      ...(allowHttpForApprovedTarget(storedTokens.tokenEndpoint, approvedPrivateHosts) ? { allowHttp: true } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });
    const authorizationHeader = `${refreshed.tokenType || 'Bearer'} ${refreshed.accessToken}`;
    options.client?.setAuthorizationHeader(authorizationHeader);
    return { authorizationHeader, tokens: refreshed };
  } catch (refreshErr) {
    logger.debug('McpRegistry: mid-session OAuth token refresh failed', {
      server: serverName,
      force: options.force === true,
      err: summarizeError(refreshErr),
    });
    return null;
  }
}

/**
 * Record OAuth discovery metadata (and union step-up scopes) when an HTTP MCP
 * server returns 401 or 403 `error="insufficient_scope"`.
 */
export async function recordOAuthAuthChallenge(
  state: McpRegistryState,
  serverName: string,
  serverConfig: McpServerConfig,
  auth: McpHttpAuthError,
): Promise<McpOAuthDiscoveryResult | null> {
  if (!serverConfig.url) return null;
  const isStepUp = isInsufficientScopeAuthError(auth);
  if (auth.status !== 401 && !isStepUp) return null;

  if (auth.oauthChallenge && state.serverConfigs.get(serverName) === serverConfig) {
    state.oauthChallengeByServer.set(serverName, auth.oauthChallenge);
  }

  const cached = state.oauthDiscoveryByServer.get(serverName);
  let storedScopes: readonly string[] | undefined;
  if (state.secretsManager) {
    try {
      const stored = await loadMcpOAuthTokens(state.secretsManager, serverName);
      if (stored && oauthTokenMatchesServerUrl(stored.resource, serverConfig.url)) {
        storedScopes = stored.scopes;
      }
    } catch {
      // Best-effort scope lookup.
    }
  }

  const challengeScopes = parseOAuthScopes(auth.oauthChallenge?.scope);

  const approvedHosts = privateDeliveryHostsOf(state);
  const resourceTarget = auth.resourceUrl ?? serverConfig.url;
  try {
    const discovered = await discoverMcpOAuth(resourceTarget, auth.challenge, {
      timeoutMs: 5_000,
      ...(approvedHosts.length > 0 ? { approvedPrivateHosts: approvedHosts } : {}),
      ...(allowHttpForApprovedTarget(auth.oauthChallenge?.resourceMetadataUrl ?? resourceTarget, approvedHosts)
        ? { allowHttp: true }
        : {}),
    });
    const mergedScopes = isStepUp
      ? mergeScopes(storedScopes, cached?.scopes, discovered.scopes, challengeScopes)
      : mergeScopes(discovered.scopes, challengeScopes);
    const enriched: McpOAuthDiscoveryResult = {
      ...discovered,
      ...(auth.oauthChallenge ? { challenge: auth.oauthChallenge } : {}),
      scopes: mergedScopes,
    };
    if (state.serverConfigs.get(serverName) === serverConfig) {
      state.oauthDiscoveryByServer.set(serverName, enriched);
      logger.info('McpRegistry: discovered OAuth metadata for MCP server auth challenge', {
        server: serverName,
        status: auth.status,
        stepUp: isStepUp,
        issuer: enriched.authorizationServer.issuer,
        authorizationEndpoint: enriched.authorizationServer.authorization_endpoint,
        supportsDcr: enriched.supportsDynamicClientRegistration,
      });
    }
    return enriched;
  } catch (discoveryErr) {
    if (isStepUp && cached && state.serverConfigs.get(serverName) === serverConfig) {
      const mergedScopes = mergeScopes(storedScopes, cached.scopes, challengeScopes);
      const updated: McpOAuthDiscoveryResult = {
        ...cached,
        ...(auth.oauthChallenge ? { challenge: auth.oauthChallenge } : {}),
        scopes: mergedScopes,
      };
      state.oauthDiscoveryByServer.set(serverName, updated);
      return updated;
    }
    logger.debug('McpRegistry: OAuth metadata discovery unavailable for MCP server auth challenge', {
      server: serverName,
      status: auth.status,
      err: summarizeError(discoveryErr),
    });
    return null;
  }
}

function isServerSandboxOptedOut(config: McpServerConfig): boolean {
  return config.sandbox === false
    || (typeof config.sandbox === 'object' && config.sandbox !== null && config.sandbox.enabled === false);
}

function serverRequiresContainment(config: McpServerConfig): boolean {
  return config.sandbox === true
    || (typeof config.sandbox === 'object' && config.sandbox !== null
      && (config.sandbox.enabled === true || config.sandbox.network === 'off'));
}

/**
 * Restart every running stdio server started under the other isolation: at
 * once when it has no call in progress, else as soon as its calls end.
 */
export function applyMcpIsolation(state: McpRegistryState): void {
  const configManager = state.sandboxConfigManager;
  if (!configManager) return;
  const mode = getSandboxConfigSnapshot(configManager).mcpIsolation;
  const hostHasBoundary = probeSandboxBackends().resolvedBackend !== 'host';
  const restarted: string[] = [];
  const afterCall: string[] = [];
  for (const [name, config] of state.serverConfigs) {
    if (!config.command || state.remoteStdioSpawner !== null) continue;
    const optedOut = isServerSandboxOptedOut(config);
    const requiresContainment = serverRequiresContainment(config);
    const wantsContained = !optedOut && (requiresContainment || mode === 'contained' || (mode === 'auto' && hostHasBoundary));
    const client = state.clients.get(name);
    const starting = state.pendingConnections.has(name);
    // A server that previously failed strict containment is restarted once disabled or auto (with host fallback) allows it.
    const failedForIsolation = !client && !starting && !requiresContainment && mode !== 'contained' && state.failedForIsolation.has(name);
    if (!starting && !failedForIsolation && (!client || state.startedIsolated.get(client) === wantsContained)) continue;
    if (!starting && (state.callsInFlight.get(name) ?? 0) > 0) {
      state.restartAfterCall.add(name);
      afterCall.push(name);
      continue;
    }
    state.restartAfterCall.delete(name);
    restarted.push(name);
    restartUnderIsolation(state, name);
  }
  state.isolationChange = Object.freeze({ mode, restarted, afterCall });
}

/** Stop one server and start it again from its configuration, so it runs under the isolation in force now. */
export function restartUnderIsolation(state: McpRegistryState, name: string): void {
  const config = state.serverConfigs.get(name);
  if (!config) return;
  // A shutdown (disconnectAll) that lands meanwhile wins: nothing is started after it.
  const shutdowns = state.shutdowns;
  void disconnectServer(state, name, 'sandbox-isolation-changed')
    .then(() => (state.serverConfigs.get(name) === config && state.shutdowns === shutdowns ? connectServerAttempt(state, config) : undefined))
    .catch((error: unknown) => {
      logger.warn('McpRegistry: a server was not restarted under the new sandbox isolation', { server: name, error: summarizeError(error) });
    });
}

/**
 * Stop all connected MCP server processes. This is the
 * shutdown path: the process usually exits right after, so it also waits,
 * together and briefly, for the HTTP session ends it started to leave, so a
 * stateful server is told to release its session instead of holding it until
 * its own expiry. A single reconnect or reload never waits on them.
 */
export async function disconnectAll(state: McpRegistryState): Promise<void> {
  state.shutdowns++;
  state.restartAfterCall.clear();
  // A server waiting for a reconnect has no client or pending connect to stop; its timer is ended here.
  state.lifecycle.stopAll('the MCP servers were disconnected');
  const names = new Set([...state.clients.keys(), ...state.pendingConnections.keys()]);
  const closing = [...state.clients.values()];
  // Each disconnect synchronously revokes admission, then owns both the
  // published transport and any still-negotiating transport until cleanup.
  const outcomes = await Promise.allSettled([...names].map((name) => disconnectServer(state, name)));
  let bound: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    Promise.allSettled(closing.map((client) => client.sessionEnded())),
    new Promise<void>((resolve) => { bound = setTimeout(resolve, SHUTDOWN_SESSION_END_MS); bound.unref?.(); }),
  ]);
  clearTimeout(bound);
  const errors = outcomes.flatMap((outcome) => outcome.status === 'rejected' ? [outcome.reason] : []);
  if (errors.length) throw new AggregateError(errors, 'MCP connection cleanup failed');
}

export async function disconnectServer(state: McpRegistryState, serverName: string, reason = 'manual'): Promise<boolean> {
  const pending = state.pendingConnections.get(serverName);
  const client = state.clients.get(serverName);
  state.lifecycle.stop(serverName, reason);
  invalidatePolicyLifetime(state, serverName, 'it was disconnected');
  const outcomes = await Promise.allSettled([
    pending?.done.catch(() => {}),
    client ? disconnectClient(state, serverName, client, reason) : undefined,
  ]);
  const errors = [...(pending?.cleanupErrors ?? []), ...outcomes.flatMap((outcome) => outcome.status === 'rejected' ? [outcome.reason] : [])];
  if (errors.length) throw new AggregateError(errors, 'MCP server cleanup failed');
  return !!pending || !!client;
}

/** A removed server leaves nothing behind, so one later added under the same name starts clean. */
export function forgetServer(state: McpRegistryState, name: string): void {
  if (state.serverConfigs.has(name) || state.clients.has(name) || state.pendingConnections.has(name)) return;
  state.permissions.removeServer(name);
  state.lifecycle.forget(name);
  state.sessionPolicy.delete(name);
  state.sessionToolDenials.delete(name);
  state.freshness.removeServer(name);
  state.connectFailures.delete(name);
  state.policyLifetimes.delete(name);
  state.failedForIsolation.delete(name);
  state.oauthDiscoveryByServer.delete(name);
  state.oauthChallengeByServer.delete(name);
  state.oauthStepUpAttemptsByServer.delete(name);
  state.driftedToolsByServer.delete(name);
}

export async function disconnectClient(state: McpRegistryState, serverName: string, client: McpClient, reason: string): Promise<void> {
  const sessionId = state.sandboxSessionByServer.get(serverName);
  state.executionByClient.get(client)?.close();
  await client.disconnect();
  releaseClient(state, serverName, client, reason, sessionId);
  if (state.runtimeBus) {
    emitMcpDisconnected(state.runtimeBus, {
      sessionId: 'mcp-registry',
      traceId: `mcp-registry:${serverName}:disconnected`,
      source: 'mcp-registry',
    }, { serverId: serverName, reason, willRetry: reason === 'reconnect' });
  }
}

/**
 * What a client leaves behind once it is gone: its registration, its
 * sandbox session and the `Lifecycle:mcp:disconnected` hook. Runs once per
 * client, from a deliberate disconnect or from the server dropping it.
 */
export function releaseClient(
  state: McpRegistryState,
  serverName: string,
  client: McpClient,
  reason: string,
  sessionId: string | undefined,
): void {
  if (state.clients.get(serverName) === client) {
    state.clients.delete(serverName);
    state.revision++;
  }
  if (sessionId) {
    state.sandboxSessions.stop(sessionId);
    if (state.sandboxSessionByServer.get(serverName) === sessionId) state.sandboxSessionByServer.delete(serverName);
  }
  const disconnectedEvent: HookEvent = {
    path: 'Lifecycle:mcp:disconnected',
    phase: 'Lifecycle',
    category: 'mcp',
    specific: 'disconnected',
    sessionId: '',
    timestamp: Date.now(),
    payload: { server: serverName, reason },
  };
  state.hookDispatcher.fire(disconnectedEvent).catch((err: unknown) => {
    logger.warn('Lifecycle:mcp:disconnected hook error', { error: summarizeError(err) });
  });
}

/** One connect attempt. `reconnect` marks an attempt the lifecycle owner scheduled, which continues its cycle instead of starting a new one. */
export function connectServerAttempt(state: McpRegistryState, serverConfig: McpServerConfig, reconnect = false): Promise<void> {
  if (state.serverConfigs.get(serverConfig.name) !== serverConfig) return Promise.reject(new Error('MCP configuration intent changed'));
  if (!reconnect) state.lifecycle.requested(serverConfig.name);
  const previous = state.pendingConnections.get(serverConfig.name);
  previous?.lifetime.abort();
  const pending: PendingMcpConnection = { lifetime: new AbortController(), done: Promise.resolve(), cleanupErrors: [] };
  state.pendingConnections.set(serverConfig.name, pending);
  pending.done = Promise.resolve().then(async () => {
    await previous?.done.catch(() => {});
    if (previous?.cleanupErrors.length) {
      pending.cleanupErrors.push(...previous.cleanupErrors);
      throw new AggregateError(previous.cleanupErrors, 'Previous MCP connection cleanup failed');
    }
    await connectAttempt(state, serverConfig, pending);
  }).finally(() => {
    // A failed cleanup remains owned and blocks replacement; later close
    // must report it even when the original registration caller is gone.
    if (!pending.cleanupErrors.length && state.pendingConnections.get(serverConfig.name) === pending) {
      state.pendingConnections.delete(serverConfig.name);
    }
  });
  return pending.done;
}

/** The lifecycle owner's attempt: connect a configured server again, unless something else already is. */
export async function reconnectServer(state: McpRegistryState, name: string): Promise<boolean> {
  const serverConfig = state.serverConfigs.get(name);
  if (!serverConfig) return false;
  if (state.clients.get(name)?.isConnected) {
    state.lifecycle.connected(name);
    return true;
  }
  const pending = state.pendingConnections.get(name);
  if (pending) {
    await pending.done.catch(() => {});
    return true;
  }
  await connectServerAttempt(state, serverConfig, true);
  return true;
}

/** A registered client's server stopped without being asked; its calls already ended with its connection. */
export function handleClientDropped(state: McpRegistryState, name: string, client: McpClient, reason: string): void {
  if (state.clients.get(name) !== client) return;
  // Retired here, once: its sandbox session stops and hook authors hear of it now, whether or
  // not a reconnect follows, and a reconnect finds no client left to disconnect again. The
  // lifecycle owner's MCP_DISCONNECTED is the one event this drop publishes.
  state.executionByClient.get(client)?.close();
  state.connectFailures.set(name, reason);
  releaseClient(state, name, client, reason, state.sandboxSessionByServer.get(name));
  void client.disconnect().catch((error: unknown) => {
    logger.debug('McpRegistry: releasing a dropped client failed', { name, error: summarizeError(error) });
  });
  state.lifecycle.failed(name, reason);
}

async function connectAttempt(state: McpRegistryState, serverConfig: McpServerConfig, pending: PendingMcpConnection): Promise<void> {
  const host = state.permissionHost;
  const configuration = new AbortController();
  let releaseConfiguration = host?.config.onDidInvalidate(() => configuration.abort()) ?? (() => {});
  const signal = AbortSignal.any([pending.lifetime.signal, configuration.signal, ...(host ? [host.signal] : [])]);
  // Once connected, a configuration write no longer ends the connection: each
  // call already carries its own configuration fence. Only disconnect, owner
  // revocation and workspace changes end it.
  const closed = new AbortController();
  const connectionSignal = AbortSignal.any([pending.lifetime.signal, closed.signal, ...(host ? [host.signal] : [])]);
  let established = false;
  try {
    const assertHostCurrent = (): void => {
      signal.throwIfAborted();
      if (state.permissionHost !== host) throw new Error('MCP connection owner changed');
      if (state.serverConfigs.get(serverConfig.name) !== serverConfig || state.pendingConnections.get(serverConfig.name) !== pending) {
        throw new Error('MCP configuration intent changed');
      }
    };
    assertHostCurrent();
    const { name } = serverConfig;
    // Whether this attempt still speaks for the configuration; a cancelled attempt reports no outcome.
    const stillWanted = (): boolean => !signal.aborted && state.permissionHost === host
      && state.serverConfigs.get(name) === serverConfig && state.pendingConnections.get(name) === pending;
    const existing = state.clients.get(name);
    if (existing?.isConnected) {
      logger.info('McpRegistry: server already registered', { name });
      state.lifecycle.connected(name);
      return;
    }
    if (existing) {
      try { await disconnectClient(state, name, existing, 'reconnect'); }
      catch (error) { pending.cleanupErrors.push(error); throw error; }
      assertHostCurrent();
    }
    let sandboxSessionId: string | null = null;
    let processSpec: McpProcessSpec | undefined;
    let assertExecutionCurrent: (() => void) | undefined;
    const isRemoteStdio = state.remoteStdioSpawner !== null && Boolean(serverConfig.command);
    if (!isRemoteStdio) {
      const serverSandboxOptOut = isServerSandboxOptedOut(serverConfig);
      const requiresContainment = serverRequiresContainment(serverConfig);
      const mcpIsolationMode = state.sandboxConfigManager
        ? getSandboxConfigSnapshot(state.sandboxConfigManager).mcpIsolation
        : 'disabled';
      const hostHasBoundary = probeSandboxBackends().resolvedBackend !== 'host';
      // Only mark as isolated when containment will actually apply (per-server requirement, strict 'contained', or 'auto' on a sandbox-capable host).
      const isolated = !!serverConfig.command && !serverSandboxOptOut
        && (requiresContainment || mcpIsolationMode === 'contained' || (mcpIsolationMode === 'auto' && hostHasBoundary));
      // A server from the person's own files in their home folder (not contained) starts there, in their home context: it is
      // not the workspace's, so the workspace's trust does not decide whether it starts (a daemon serving a restricted
      // folder still starts a server added for all your projects). Its tool calls are gated as every call is.
      const home = state.startedRoots?.homeDirectory;
      const userContext = !!serverConfig.command && !isolated && state.userContextServers.has(serverConfig.name) && !!home;
      // A project's server starts in the workspace its files were read from (a daemon serves many projects from one
      // process, so its own working folder is no project's); a program's workspace is its own folder, as before.
      const processCwd = userContext ? home! : host && isolated ? state.sandboxSessions.getWorkspaceRoot() : state.startedRoots?.workingDirectory ?? process.cwd();
      if (userContext) processSpec = { command: serverConfig.command!, args: [...(serverConfig.args ?? [])], cwd: processCwd };
      // A host process started for a workspace that is not this process's folder starts in that workspace.
      else if (serverConfig.command && !isolated && processCwd !== process.cwd()) processSpec = { command: serverConfig.command, args: [...(serverConfig.args ?? [])], cwd: processCwd };
      if (host && serverConfig.command && !userContext) {
        assertExecutionCurrent = await prepareExternalExecution(host, processCwd, signal);
        assertHostCurrent();
        assertExecutionCurrent();
      }
      if (state.sandboxConfigManager || (serverConfig.command && !serverSandboxOptOut && requiresContainment)) {
        let resolved: { sessionId: string; processSpec: McpProcessSpec } | null;
        try { resolved = await resolveSandboxProcessSpec(state, serverConfig, assertExecutionCurrent); }
        catch (error) {
          // A server that asked for a boundary this host cannot give is not started; say so where its status is read.
          if (state.serverConfigs.get(name) === serverConfig) {
            state.failedForIsolation.add(name);
            state.freshness.markFailed(name, summarizeError(error));
            state.connectFailures.set(name, summarizeError(error));
            if (stillWanted()) state.lifecycle.failed(name, summarizeError(error));
          }
          throw error;
        }
        sandboxSessionId = resolved?.sessionId ?? null;
        processSpec = resolved?.processSpec ?? processSpec;
        // If auto mode fell back to host execution (no sandbox session), ensure host CWD is preserved.
        if (serverConfig.command && sandboxSessionId === null && !processSpec) {
          const fallbackUserContext = state.userContextServers.has(serverConfig.name) && !!home;
          const fallbackCwd = fallbackUserContext ? home! : state.startedRoots?.workingDirectory ?? process.cwd();
          if (fallbackUserContext || fallbackCwd !== process.cwd()) {
            processSpec = { command: serverConfig.command, args: [...(serverConfig.args ?? [])], cwd: fallbackCwd };
          }
        }
        try { assertHostCurrent(); }
        catch (error) {
          if (sandboxSessionId) {
            try { state.sandboxSessions.stop(sandboxSessionId); }
            catch (cleanupError) { pending.cleanupErrors.push(cleanupError); }
          }
          throw error;
        }
      }
      if (host && serverConfig.command && processSpec?.cwd && processSpec.cwd !== processCwd) {
        try {
          assertExecutionCurrent = await prepareExternalExecution(host, processSpec.cwd, signal);
          assertHostCurrent();
        } catch (error) {
          if (sandboxSessionId) {
            try { state.sandboxSessions.stop(sandboxSessionId); }
            catch (cleanupError) { pending.cleanupErrors.push(cleanupError); }
          }
          throw error;
        }
      }
    }
    const assertProcessCurrent = () => {
      (established ? connectionSignal : signal).throwIfAborted();
      assertExecutionCurrent?.();
      if (state.permissionHost !== host || !sameServerConfig(state.serverConfigs.get(name), serverConfig)) {
        throw new Error('MCP process owner or configuration changed');
      }
    };
    let effectiveServerConfig = serverConfig;
    let activeStoredTokens: McpOAuthTokenRecord | null = null;
    const approvedPrivateHosts = privateDeliveryHostsOf(state);
    if (serverConfig.url && state.secretsManager && !hasAuthorizationHeader(serverConfig.headers)) {
      try {
        let storedTokens = await loadMcpOAuthTokens(state.secretsManager, name);
        assertHostCurrent();
        if (storedTokens?.accessToken) {
          if (storedTokens.resource && oauthTokenMatchesServerUrl(storedTokens.resource, serverConfig.url)) {
            const isNearExpiry = storedTokens.expiresAt !== undefined
              && storedTokens.expiresAt <= Date.now() + OAUTH_REFRESH_LEEWAY_MS;
            if (isNearExpiry && storedTokens.refreshToken && storedTokens.tokenEndpoint) {
              try {
                storedTokens = await refreshMcpOAuthTokens(storedTokens, {
                  secrets: state.secretsManager,
                  serverName: name,
                  serverUrl: serverConfig.url,
                  expectedIssuer: storedTokens.issuer,
                  ...(approvedPrivateHosts.length > 0 ? { approvedPrivateHosts } : {}),
                  ...(allowHttpForApprovedTarget(storedTokens.tokenEndpoint, approvedPrivateHosts) ? { allowHttp: true } : {}),
                  signal,
                });
                assertHostCurrent();
              } catch (refreshErr) {
                assertHostCurrent();
                logger.debug('McpRegistry: proactive OAuth token refresh failed before connect', {
                  server: name,
                  err: summarizeError(refreshErr),
                });
              }
            }
            activeStoredTokens = storedTokens;
            const scheme = storedTokens.tokenType || 'Bearer';
            effectiveServerConfig = {
              ...serverConfig,
              headers: {
                ...(serverConfig.headers ?? {}),
                Authorization: `${scheme} ${storedTokens.accessToken}`,
              },
            };
          } else {
            logger.warn('McpRegistry: stored OAuth token resource does not match server URL; skipping token injection', {
              server: name,
            });
          }
        }
      } catch (tokenErr) {
        assertHostCurrent();
        logger.debug('McpRegistry: could not read stored OAuth token before connect', {
          server: name,
          err: summarizeError(tokenErr),
        });
      }
    }
    const elicitationHandler = state.elicitationHandler;
    const createClientForConfig = (cfg: McpServerConfig): McpClient => {
      const nextClient: McpClient = new McpClient(cfg, {
        ...(processSpec ? { processSpec } : {}),
        ...(state.remoteStdioSpawner && cfg.command ? { remoteStdioSpawn: state.remoteStdioSpawner } : {}),
        ...(approvedPrivateHosts.length > 0 ? { approvedPrivateHosts } : {}),
        onUnexpectedExit: (reason) => handleClientDropped(state, name, nextClient, reason),
        ...(host && serverConfig.command ? { beforeProcessStart: assertProcessCurrent } : {}),
        onNotification: (notification) => handleClientNotification(state.hookDispatcher, notification),
        onServerRequest: (request) => handleClientServerRequest(state.hookDispatcher, request),
        onUnhandledResponse: (response) => handleClientUnhandledResponse(state.hookDispatcher, response),
        ...(elicitationHandler
          ? {
              onElicitation: (input) => {
                const currentHandler = state.elicitationHandler;
                if (!currentHandler) return Promise.resolve({ action: 'cancel' as const });
                const scope = input.context?.scope;
                const context = scope && input.context
                  ? {
                      ...input.context,
                      scope: {
                        ...scope,
                        assertCurrent: () => {
                          scope.assertCurrent();
                          if (state.elicitationHandler !== currentHandler) throw new Error('MCP input resolver changed');
                        },
                      },
                    }
                  : input.context;
                return currentHandler(parseElicitationParams(input.serverName, input.params, input.id), context);
              },
            }
          : {}),
      });
      return nextClient;
    };
    let client: McpClient = createClientForConfig(effectiveServerConfig);
    state.freshness.registerServer(name);
    try {
      assertHostCurrent();
      try {
        await executePolicyCheck(() => client.connect(), signal);
      } catch (firstErr) {
        const firstAuth = mcpAuthRefusal(firstErr);
        if (
          firstAuth?.status === 401
          && serverConfig.url
          && state.secretsManager
          && !hasAuthorizationHeader(serverConfig.headers)
          && activeStoredTokens?.refreshToken
          && activeStoredTokens.tokenEndpoint
        ) {
          let refreshed: McpOAuthTokenRecord | null = null;
          try {
            refreshed = await refreshMcpOAuthTokens(activeStoredTokens, {
              secrets: state.secretsManager,
              serverName: name,
              serverUrl: serverConfig.url,
              expectedIssuer: activeStoredTokens.issuer,
              ...(approvedPrivateHosts.length > 0 ? { approvedPrivateHosts } : {}),
              ...(allowHttpForApprovedTarget(activeStoredTokens.tokenEndpoint, approvedPrivateHosts) ? { allowHttp: true } : {}),
              signal,
            });
          } catch (refreshErr) {
            logger.debug('McpRegistry: OAuth token refresh after 401 failed', {
              server: name,
              err: summarizeError(refreshErr),
            });
          }
          if (refreshed) {
            await client.disconnect().catch(() => undefined);
            assertHostCurrent();
            const scheme = refreshed.tokenType || 'Bearer';
            client = createClientForConfig({
              ...serverConfig,
              headers: {
                ...(serverConfig.headers ?? {}),
                Authorization: `${scheme} ${refreshed.accessToken}`,
              },
            });
            await executePolicyCheck(() => client.connect(), signal);
          } else {
            throw firstErr;
          }
        } else {
          throw firstErr;
        }
      }
      assertHostCurrent();
      assertProcessCurrent();
      state.permissions.registerServer(name, policyProfile(state, name, serverConfig));
      state.permissions.replaceToolOverrides(name, toolOverridesFor(state, name));
      // A server that finishes starting does not change a catalog captured
      // before it: that read listed the servers connected then, and the client
      // it would replace is checked by identity there.
      state.clients.set(name, client);
      if (serverConfig.command) state.startedIsolated.set(client, processSpec?.sandboxSessionId !== undefined);
      state.failedForIsolation.delete(name);
      state.connectFailures.delete(name);
      state.oauthDiscoveryByServer.delete(name);
      state.oauthChallengeByServer.delete(name);
      established = true;
      releaseConfiguration();
      releaseConfiguration = () => {};
      if (host && serverConfig.command) {
        state.executionByClient.set(client, { assertCurrent: assertProcessCurrent, close: () => closed.abort() });
      }
      if (sandboxSessionId) {
        state.sandboxSessionByServer.set(name, sandboxSessionId);
      }
      state.freshness.markFresh(name);
      logger.info('McpRegistry: server connected', { name });
      if (state.runtimeBus) {
        const policy = policyProfile(state, name, serverConfig);
        emitMcpConfigured(state.runtimeBus, {
          sessionId: 'mcp-registry',
          traceId: `mcp-registry:${name}:configured`,
          source: 'mcp-registry',
        }, {
          serverId: name,
          transport: client.protocolInfo?.transport ?? (serverConfig.url ? 'http' : 'stdio'),
          ...(serverConfig.url ? { url: serverConfig.url } : {}),
          role: policy.role,
          trustMode: policy.mode,
          allowedPaths: policy.allowedPaths,
          allowedHosts: policy.allowedHosts,
        });
      }
      state.lifecycle.connected(name);
      // A process that exited between the handshake and registration was reported to no one.
      if (!client.isConnected) handleClientDropped(state, name, client, client.lastError ?? 'the server process exited unexpectedly');
      // Lifecycle:mcp:connected hook (fire-and-forget)
      const connectedEvent: HookEvent = {
        path: 'Lifecycle:mcp:connected',
        phase: 'Lifecycle',
        category: 'mcp',
        specific: 'connected',
        sessionId: '',
        timestamp: Date.now(),
        payload: { server: name },
      };
      state.hookDispatcher.fire(connectedEvent).catch((err: unknown) => {
        logger.warn('Lifecycle:mcp:connected hook error', { error: summarizeError(err) });
      });
    } catch (err) {
      // Kill any half-started process so a failed handshake does not leak an
      // orphan server. intentionalClose (set inside disconnect) keeps the
      // client from reporting this exit as unexpected, so the lifecycle owner
      // does not schedule a reconnect for it.
      await client.disconnect().catch((e: unknown) => {
        pending.cleanupErrors.push(e);
        logger.warn('McpRegistry: failed to clean up half-connected client', { name, err: summarizeError(e) });
      });
      if (sandboxSessionId) {
        try { state.sandboxSessions.stop(sandboxSessionId); }
        catch (error) { pending.cleanupErrors.push(error); }
        if (state.sandboxSessionByServer.get(name) === sandboxSessionId) state.sandboxSessionByServer.delete(name);
      }
      if (state.serverConfigs.get(name) === serverConfig) {
        // A start inside the boundary that failed is one the next isolation change starts again.
        if (sandboxSessionId !== null) state.failedForIsolation.add(name);
        state.freshness.markFailed(name, summarizeError(err));
        state.connectFailures.set(name, summarizeError(err));
        if (stillWanted()) {
          // A credential refusal is not retried: the same connect would be refused again.
          const auth = mcpAuthRefusal(err);
          if (auth) {
            if (serverConfig.url && (auth.status === 401 || isInsufficientScopeAuthError(auth))) {
              await recordOAuthAuthChallenge(state, name, serverConfig, auth);
            }
            state.lifecycle.authRequired(name, summarizeError(err), auth.authType);
          } else {
            state.lifecycle.failed(name, summarizeError(err));
          }
        }
      }
      logger.error('McpRegistry: failed to connect server', { name, err: summarizeError(err) });
      if (pending.cleanupErrors.length) throw new AggregateError([err, ...pending.cleanupErrors], 'MCP connection cleanup failed');
      // Don't register the client, it's not usable. A revoked owner is an
      // explicit cancellation, not a successful registration with an empty row.
      assertHostCurrent();
      assertProcessCurrent();
    }
  } finally {
    releaseConfiguration();
  }
}

/**
 * Resolve the OS sandbox launch wrapper for a stdio MCP server.
 *
 * - `disabled` (or per-server `sandbox: false` / `{ enabled: false }`): runs directly on the host.
 * - `auto` (default): runs inside Linux bubblewrap or macOS Seatbelt when available;
 *   falls back cleanly to host execution where no OS sandbox exists (native Windows or
 *   Linux without bubblewrap/user namespaces).
 * - `contained`: fail-closed strict containment — refuses to start if no OS sandbox exists.
 */
async function resolveSandboxProcessSpec(
  state: McpRegistryState,
  serverConfig: McpServerConfig,
  assertCurrent?: () => void,
): Promise<{ sessionId: string; processSpec: McpProcessSpec } | null> {
  // HTTP servers are remote endpoints, there is no local process to sandbox.
  if (!serverConfig.command) return null;
  const serverSandbox = serverConfig.sandbox;
  if (isServerSandboxOptedOut(serverConfig)) {
    return null;
  }
  const requiresContainment = serverRequiresContainment(serverConfig);
  const configManager = state.sandboxConfigManager;
  if (!configManager && !requiresContainment) return null;
  const effectiveConfig = configManager ?? { get: () => undefined };
  const mode = configManager ? getSandboxConfigSnapshot(configManager).mcpIsolation : 'contained';
  if (mode === 'disabled' && !requiresContainment) return null;

  assertCurrent?.();
  let session: Awaited<ReturnType<SandboxSessionRegistry['start']>>;
  try { session = await state.sandboxSessions.start('mcp-server', `${serverConfig.name} MCP`, effectiveConfig); }
  catch (error) {
    if (mode === 'auto' && !requiresContainment) {
      logger.info('McpRegistry: OS sandbox unavailable in auto mode; starting stdio server on host', {
        server: serverConfig.name,
        reason: summarizeError(error),
      });
      return null;
    }
    throw new Error(
      `MCP server '${serverConfig.name}' was not started: containment is required (${requiresContainment ? 'per-server sandbox policy' : "sandbox.mcpIsolation is 'contained'"}) `
      + `but this host cannot contain it (${summarizeError(error)}). Install bubblewrap (Linux) or use macOS Seatbelt, or relax the sandbox setting.`,
      { cause: error },
    );
  }
  const plan = session.launchPlan;
  if (!plan || (plan.backend !== 'bubblewrap' && plan.backend !== 'seatbelt')) {
    state.sandboxSessions.stop(session.id);
    if (mode === 'auto' && !requiresContainment) {
      logger.info('McpRegistry: no OS sandbox backend in auto mode; starting stdio server on host', {
        server: serverConfig.name,
      });
      return null;
    }
    throw new Error(
      `MCP server '${serverConfig.name}' was not started: containment is required (${requiresContainment ? 'per-server sandbox policy' : "sandbox.mcpIsolation is 'contained'"}) `
      + `but this host has no boundary (${plan?.summary ?? 'no launch plan'}). Install bubblewrap (Linux) or use macOS Seatbelt, or relax the sandbox setting.`,
    );
  }
  const args = [...(serverConfig.args ?? [])];
  const sandboxOpts = typeof serverSandbox === 'object' && serverSandbox !== null ? serverSandbox : undefined;
  const wrapper = sandboxCommandWrapper(plan, serverConfig.command, args, undefined, sandboxOpts
    ? {
        ...(sandboxOpts.writable ? { extraWritable: sandboxOpts.writable } : {}),
        ...(sandboxOpts.readOnly ? { extraReadOnly: sandboxOpts.readOnly } : {}),
        ...(sandboxOpts.network ? { network: sandboxOpts.network === 'off' ? 'disabled' : 'enabled' } : {}),
      }
    : undefined);
  return {
    sessionId: session.id,
    processSpec: {
      command: serverConfig.command,
      args,
      env: compactEnv(serverConfig.env ?? {}),
      cwd: plan.workspaceRoot,
      summary: plan.summary,
      sandboxSessionId: session.id,
      wrapper,
    },
  };
}

export interface McpOAuthAuthenticateOptions {
  /** Override SecretStore used to persist the exchanged OAuth tokens (defaults to registry's configured secretsManager). */
  readonly secretsManager?: McpSecretsStore | undefined;
  /** Override target HTTP/SSE MCP server URL when authenticating before config is loaded into the registry. */
  readonly serverUrl?: string | undefined;
  /** Optional pre-registered OAuth client_id when the server does not advertise RFC 7591 Dynamic Client Registration. */
  readonly clientId?: string | undefined;
  /** Optional pre-registered OAuth client_secret paired with `clientId`. */
  readonly clientSecret?: string | undefined;
  /** Optional MCP 2025-11-25+ Client ID Metadata Document (CIMD) HTTPS URL. */
  readonly clientMetadataUrl?: string | undefined;
  /** Client display name sent during RFC 7591 Dynamic Client Registration (defaults to `'GoodVibes'`). */
  readonly clientName?: string | undefined;
  /** Optional explicit OAuth scopes overriding discovered scopes. */
  readonly scopes?: readonly string[] | undefined;
  /** Local loopback callback host (defaults to `'127.0.0.1'`). */
  readonly callbackHost?: string | undefined;
  /** Optional local loopback callback port (defaults to ephemeral port `0`). */
  readonly callbackPort?: number | undefined;
  /** Local loopback callback path (defaults to a per-server RFC 9700 §4.4.2.2 path `/callback/<hash>`). */
  readonly callbackPath?: string | undefined;
  /** Timeout in milliseconds waiting for the browser OAuth callback (defaults to 180_000). */
  readonly timeoutMs?: number | undefined;
  /** Optional discovery/fetch safety options (e.g. custom `fetchImpl` or approved local test hosts). */
  readonly discoveryOptions?: McpOAuthDiscoveryOptions | undefined;
  /** Callback invoked once the authorization URL is ready so UI menus/settings can launch a browser or show the link. */
  readonly onAuthorizationUrl?: ((authorizationUrl: string, discovery: McpOAuthDiscoveryResult) => void | Promise<void>) | undefined;
  /** Reconnect the MCP server automatically after storing tokens (defaults to `true`). */
  readonly reconnect?: boolean | undefined;
}

export interface McpOAuthAuthenticateResult {
  readonly serverName: string;
  readonly secretKey: string;
  readonly issuer: string;
  readonly resource: string;
  readonly connected: boolean;
  readonly tokens: McpOAuthTokenRecord;
}

/**
 * Run interactive OAuth 2.1 sign-in for an HTTP/SSE MCP server:
 * RFC 9728/8414 discovery -> optional RFC 7591 Dynamic Client Registration ->
 * PKCE S256 authorization URL + local loopback callback listener ->
 * authorization code exchange -> daemon-scoped SecretStore persistence ->
 * optional automatic server reconnect.
 */
export async function authenticateServerOAuth(
  state: McpRegistryState,
  serverName: string,
  options: McpOAuthAuthenticateOptions = {},
): Promise<McpOAuthAuthenticateResult> {
  const secrets = options.secretsManager ?? state.secretsManager;
  if (!secrets) {
    throw new Error(
      `Cannot authenticate MCP server '${serverName}': no SecretStore is attached to McpRegistry.`,
    );
  }
  const configured = state.serverConfigs.get(serverName);
  const cachedDiscovery = state.oauthDiscoveryByServer.get(serverName);
  const latestChallenge = state.oauthChallengeByServer.get(serverName) ?? cachedDiscovery?.challenge;
  const serverUrl = options.serverUrl ?? configured?.url ?? cachedDiscovery?.resourceUrl;
  if (!serverUrl) {
    throw new Error(
      `Cannot authenticate MCP server '${serverName}': no HTTP/SSE server URL is configured (stdio servers do not use OAuth).`,
    );
  }

  const isStepUpChallenge = latestChallenge?.error === 'insufficient_scope';
  const stepUpAttempts = state.oauthStepUpAttemptsByServer.get(serverName) ?? 0;
  if (isStepUpChallenge) {
    if (stepUpAttempts >= MAX_OAUTH_STEP_UP_ATTEMPTS) {
      throw new Error(
        `Cannot complete OAuth step-up for MCP server '${serverName}': exceeded maximum step-up retry limit (${MAX_OAUTH_STEP_UP_ATTEMPTS}).`,
      );
    }
    state.oauthStepUpAttemptsByServer.set(serverName, stepUpAttempts + 1);
  }

  const effectiveApprovedHosts = mergeApprovedHosts(
    privateDeliveryHostsOf(state),
    options.discoveryOptions?.approvedPrivateHosts,
  );
  const discoveryOptions: McpOAuthDiscoveryOptions = {
    timeoutMs: 10_000,
    ...(allowHttpForApprovedTarget(serverUrl, effectiveApprovedHosts) ? { allowHttp: true } : {}),
    ...(options.discoveryOptions ?? {}),
    ...(effectiveApprovedHosts.length > 0 ? { approvedPrivateHosts: effectiveApprovedHosts } : {}),
  };

  let storedScopes: readonly string[] | undefined;
  try {
    const prior = await loadMcpOAuthTokens(secrets, serverName);
    if (prior && oauthTokenMatchesServerUrl(prior.resource, serverUrl)) {
      storedScopes = prior.scopes;
    }
  } catch {
    // Best-effort existing scope lookup for step-up scope union.
  }

  const cachedStepUpScopes = parseOAuthScopes(latestChallenge?.scope);
  let discovery = cachedDiscovery;
  if (!discovery || isStepUpChallenge) {
    try {
      const fresh = await discoverMcpOAuth(
        serverUrl,
        latestChallenge?.raw ?? null,
        discoveryOptions,
      );
      const merged = isStepUpChallenge
        ? mergeScopes(storedScopes, cachedDiscovery?.scopes, fresh.scopes, cachedStepUpScopes)
        : mergeScopes(fresh.scopes, cachedStepUpScopes);
      discovery = {
        ...fresh,
        ...(latestChallenge ? { challenge: latestChallenge } : {}),
        scopes: merged,
      };
    } catch (error) {
      if (!discovery) {
        throw new Error(
          `OAuth discovery failed for MCP server '${serverName}' (${serverUrl}): ${summarizeError(error)}. `
          + 'Ensure the server advertises RFC 9728 /.well-known/oauth-protected-resource metadata or configure an explicit Authorization header.',
          { cause: error },
        );
      }
      // Keep existing discovery enriched with step-up scope union.
      discovery = {
        ...discovery,
        ...(latestChallenge ? { challenge: latestChallenge } : {}),
        scopes: mergeScopes(storedScopes, discovery.scopes, cachedStepUpScopes),
      };
    }
    state.oauthDiscoveryByServer.set(serverName, discovery);
  }

  if (!discovery.pkceSupported) {
    throw new Error(
      `MCP server '${serverName}' authorization server '${discovery.authorizationServer.issuer}' does not advertise PKCE S256 support.`,
    );
  }

  const effectiveScopes = options.scopes
    ? (isStepUpChallenge ? mergeScopes(storedScopes, options.scopes, cachedStepUpScopes) : [...options.scopes])
    : mergeScopes(storedScopes, discovery.scopes, cachedStepUpScopes);

  const serverCallbackSuffix = createHash('sha256')
    .update(`${serverName}|${discovery.authorizationServer.issuer}`)
    .digest('hex')
    .slice(0, 16);
  const callbackPath = options.callbackPath ?? `/callback/${serverCallbackSuffix}`;
  const requireIssuer = discovery.authorizationServer.authorization_response_iss_parameter_supported === true;

  const stateToken = createOAuthState();
  const listener = await createOAuthLocalListener({
    expectedState: stateToken,
    expectedIssuer: discovery.authorizationServer.issuer,
    requireIssuer,
    exactIssuer: true,
    host: options.callbackHost ?? '127.0.0.1',
    ...(options.callbackPort !== undefined ? { port: options.callbackPort } : {}),
    path: callbackPath,
    timeoutMs: options.timeoutMs ?? 180_000,
    deferResponse: true,
  });

  let tokens: McpOAuthTokenRecord;
  let secretKey: string;
  try {
    // MCP 2025-11-25 client registration precedence:
    // 1. Pre-registered clientId -> 2. CIMD (when advertised) -> 3. RFC 7591 DCR -> 4. Fail.
    let clientId = options.clientId?.trim() || undefined;
    let clientSecret = options.clientSecret?.trim() || undefined;
    let clientSecretExpiresAt: number | undefined;
    let tokenEndpointAuthMethod: McpOAuthTokenEndpointAuthMethod | undefined = clientSecret
      ? 'client_secret_basic'
      : 'none';

    const effectiveClientMetadataUrl = options.clientMetadataUrl?.trim() || configured?.clientMetadataUrl?.trim() || undefined;
    if (!clientId && effectiveClientMetadataUrl) {
      const validatedCimd = validateClientIdMetadataUrl(effectiveClientMetadataUrl);
      if (discovery.authorizationServer.client_id_metadata_document_supported === true) {
        clientId = validatedCimd;
        clientSecret = undefined;
        tokenEndpointAuthMethod = 'none';
      }
    }

    if (!clientId) {
      if (!discovery.supportsDynamicClientRegistration) {
        throw new Error(
          `MCP server '${serverName}' (${discovery.authorizationServer.issuer}) does not support RFC 7591 Dynamic Client Registration`
          + (discovery.authorizationServer.client_id_metadata_document_supported
            ? ' (it advertises CIMD: provide clientMetadataUrl or a pre-registered clientId).'
            : '. Provide a pre-registered clientId or configure an Authorization header.'),
        );
      }
      const registration = await registerMcpOAuthClient(
        discovery,
        {
          client_name: options.clientName ?? 'GoodVibes',
          redirect_uris: [listener.redirectUri],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          ...(effectiveScopes.length > 0 ? { scope: effectiveScopes.join(' ') } : {}),
        },
        discoveryOptions,
      );
      clientId = registration.client_id;
      clientSecret = registration.client_secret;
      clientSecretExpiresAt = registration.client_secret_expires_at;
      tokenEndpointAuthMethod = registration.token_endpoint_auth_method;
    }

    const pkce = await buildMcpOAuthPkceAuthorization(discovery, {
      clientId,
      redirectUri: listener.redirectUri,
      state: stateToken,
      ...(effectiveScopes.length > 0 ? { scopes: effectiveScopes } : {}),
    });

    await options.onAuthorizationUrl?.(pkce.authorizationUrl, discovery);
    const callback = await listener.waitForCode();
    try {
      tokens = await exchangeMcpOAuthCode(
        discovery,
        {
          clientId,
          ...(clientSecret ? { clientSecret } : {}),
          ...(clientSecretExpiresAt !== undefined ? { clientSecretExpiresAt } : {}),
          ...(tokenEndpointAuthMethod ? { tokenEndpointAuthMethod } : {}),
          code: callback.code,
          verifier: pkce.verifier,
          redirectUri: listener.redirectUri,
          ...(callback.iss !== undefined ? { callbackIss: callback.iss } : {}),
        },
        discoveryOptions,
      );
      secretKey = await storeMcpOAuthTokens(secrets, serverName, tokens);
      callback.respond({ ok: true, message: `Signed in to MCP server ${serverName}.` });
    } catch (exchangeErr) {
      callback.respond({ ok: false, status: 500, message: summarizeError(exchangeErr) });
      throw exchangeErr;
    }
  } finally {
    listener.close();
  }

  let connected = state.clients.get(serverName)?.isConnected ?? false;
  if (options.reconnect !== false) {
    const latestConfig = state.serverConfigs.get(serverName);
    if (latestConfig) {
      await disconnectServer(state, serverName, 'oauth-signin').catch(() => {});
      await connectServerAttempt(state, latestConfig);
      connected = state.clients.get(serverName)?.isConnected ?? false;
    }
  }

  return {
    serverName,
    secretKey,
    issuer: discovery.authorizationServer.issuer,
    resource: discovery.resourceMetadata.resource,
    connected,
    tokens,
  };
}
