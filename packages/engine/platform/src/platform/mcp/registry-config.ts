/**
 * MCP server configuration loading, workspace trust gating, hand-edit change
 * detection, config diffing/reconciliation, and programmatic server mutations.
 */
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import {
  loadMcpEffectiveConfig,
  removeMcpServerConfig,
  upsertMcpServerConfig,
  withMcpConfigLock,
} from './config.js';
import type {
  McpConfigRoots,
  McpConfigScope,
  McpEffectiveConfig,
  McpServerConfig,
  McpServerConfigEntry,
} from './config.js';
import { forgetOwnerAddedServer, ownerAddedServers, recordOwnerAddedServer } from './owner-added.js';
import type { RepositoryFileGate } from '../runtime/workspace-trust.js';
import {
  MCP_CONNECT_CONCURRENCY,
  USER_CONTEXT_KINDS,
  mcpConfigStamp,
  sameServerConfig,
  sameToolRules,
} from './registry-types.js';
import type { McpRegistryState, McpReloadResult, McpReloadServerResult } from './registry-types.js';
import { pruneInvalidatedSessionPolicies, syncToolRules } from './registry-policy.js';
import { connectServerAttempt, disconnectServer, forgetServer } from './registry-connection.js';

/**
 * Connect a single MCP server by config.
 * Exposed for programmatic use (testing, dynamic registration).
 */
export async function connectServer(state: McpRegistryState, serverConfig: McpServerConfig): Promise<void> {
  state.permissionHost?.signal.throwIfAborted();
  serverConfig = structuredClone(serverConfig);
  // Added by a program, not read from the person's own files: the workspace's trust applies to it.
  state.userContextServers.delete(serverConfig.name);
  const previous = state.serverConfigs.get(serverConfig.name);
  state.serverConfigs.set(serverConfig.name, serverConfig);
  state.revision++;
  syncToolRules(state, serverConfig.name);
  if (previous && !sameServerConfig(previous, serverConfig)) {
    state.oauthStepUpAttemptsByServer.delete(serverConfig.name);
    await disconnectServer(state, serverConfig.name, 'config-changed');
  }
  await connectServerAttempt(state, serverConfig);
}

/**
 * Disconnect a server added with connectServer and drop its
 * config, so its tools leave the tool surface and a reload does not bring it
 * back. Leaves the name alone, and answers false, when it now holds another
 * config; otherwise answers whether a connection was closed.
 */
export async function removeServer(state: McpRegistryState, serverConfig: McpServerConfig): Promise<boolean> {
  if (!sameServerConfig(state.serverConfigs.get(serverConfig.name), serverConfig)) return false;
  state.serverConfigs.delete(serverConfig.name);
  state.revision++;
  try {
    return await disconnectServer(state, serverConfig.name, 'config-removed');
  } finally {
    forgetServer(state, serverConfig.name);
  }
}

/**
 * Start no server a project file names, and let none of them stand in for an
 * owner's server of the same name, until the owner trusts the workspace; start
 * them the moment the owner does, and stop them the moment the workspace is
 * restricted again (here or in another process). Returns the unbinding.
 */
export function bindRepositoryTrust(state: McpRegistryState, gate: RepositoryFileGate): () => void {
  state.repositoryGate = gate;
  const unsubscribe = gate.onLevelChanged((level) => {
    const roots = state.startedRoots;
    if (roots === null || state.permissionHost?.signal.aborted === true) return;
    reloadConfig(state, roots).catch((error: unknown) => {
      logger.warn('McpRegistry: the workspace\'s MCP servers were not brought in line with its trust after it changed', { level, error: summarizeError(error) });
    });
  });
  return () => {
    unsubscribe();
    if (state.repositoryGate === gate) state.repositoryGate = null;
  };
}

/**
 * Before an MCP call: when an MCP config file was edited (by hand) since it
 * was last read, read the configuration again first, so a changed entry is
 * reconnected and a removed one dropped (the same reload `/mcp reload` runs;
 * unchanged servers are left alone). One stat per config file; no watcher.
 */
export async function rereadConfigIfChanged(state: McpRegistryState): Promise<void> {
  const roots = state.startedRoots;
  if (roots === null || state.configStamp === null || mcpConfigStamp(roots) === state.configStamp) return;
  state.configRereading ??= reloadConfig(state, roots).catch((error: unknown) => {
    logger.warn('McpRegistry: an MCP config file changed, but it could not be read again', { error: summarizeError(error) });
  }).finally(() => {
    state.configRereading = null;
  });
  await state.configRereading;
}

/** The configuration the start paths read: the files, with a project file the owner has not trusted held back. */
export async function startableConfig(state: McpRegistryState, roots: McpConfigRoots): Promise<McpEffectiveConfig> {
  state.startedRoots = roots;
  // Stamped before the read, so an edit that lands during it is read at the next call.
  state.configStamp = mcpConfigStamp(roots);
  const gate = state.repositoryGate;
  if (gate === null) return loadMcpEffectiveConfig(roots);
  await gate.load();
  return loadMcpEffectiveConfig(roots, { holdProjectFile: (path) => gate.holds(path), ownerAdded: ownerAddedServers(roots.homeDirectory) });
}

/** The servers a project file names that wait on the owner's trust of the workspace; empty when none wait. */
export async function heldForWorkspaceTrust(state: McpRegistryState, roots: McpConfigRoots): Promise<readonly string[]> {
  const gate = state.repositoryGate;
  if (gate === null) return [];
  await gate.load();
  return (loadMcpEffectiveConfig(roots, { holdProjectFile: (path) => gate.holds(path), ownerAdded: ownerAddedServers(roots.homeDirectory) }).held ?? []).map((entry) => entry.server.name);
}

export async function reloadConfig(state: McpRegistryState, roots: McpConfigRoots): Promise<McpReloadResult> {
  const effective = await startableConfig(state, roots);
  return applyConfig(state, effective.servers);
}

/**
 * Write a server's entry and bring the running servers in line. `byOwner`:
 * the owner added it with their own command or form, so a project file's entry
 * is their request and starts without the workspace trust question
 * (mcp/owner-added.ts); a model's or a script's write is not.
 */
export async function upsertServerConfig(
  state: McpRegistryState,
  roots: McpConfigRoots,
  scope: McpConfigScope,
  serverConfig: McpServerConfig,
  options: { readonly byOwner?: boolean | undefined } = {},
): Promise<{ readonly path: string; readonly reload: McpReloadResult }> {
  const written = await withMcpConfigLock(roots, scope, () => {
    const result = upsertMcpServerConfig(roots, scope, serverConfig);
    const entry = result.config.servers.find((server) => server.name === serverConfig.name);
    if (scope === 'project' && entry) {
      if (options.byOwner === true) recordOwnerAddedServer(roots.homeDirectory, result.path, entry);
      else forgetOwnerAddedServer(roots.homeDirectory, result.path, entry.name);
    }
    return result;
  });
  return { path: written.path, reload: await reloadConfig(state, roots) };
}

export async function removeServerConfig(
  state: McpRegistryState,
  roots: McpConfigRoots,
  scope: McpConfigScope,
  serverName: string,
): Promise<{ readonly path: string; readonly removed: boolean; readonly reload: McpReloadResult }> {
  const written = await withMcpConfigLock(roots, scope, () => {
    const result = removeMcpServerConfig(roots, scope, serverName);
    if (scope === 'project' && result.removed) forgetOwnerAddedServer(roots.homeDirectory, result.path, serverName);
    return result;
  });
  return { path: written.path, removed: written.removed, reload: await reloadConfig(state, roots) };
}

export async function applyConfig(state: McpRegistryState, entries: readonly McpServerConfigEntry[]): Promise<McpReloadResult> {
  state.permissionHost?.signal.throwIfAborted();
  const next = new Map(entries.map((entry) => [entry.server.name, structuredClone(entry.server)] as const));
  const previousConfigs = state.serverConfigs;
  // Publish the complete new intent before any drain. An older reload may
  // never delete or reconnect a destination installed while it was awaiting.
  state.serverConfigs = new Map(next);
  state.revision++;
  state.serverSources = new Map(entries.map((entry) => [entry.server.name, entry.source.path] as const));
  state.userContextServers = new Set(entries.filter((entry) => USER_CONTEXT_KINDS.has(entry.source.kind)).map((entry) => entry.server.name));
  pruneInvalidatedSessionPolicies(state, next);
  // A per-tool rule that changed applies now, before any drain: a call not yet sent to a newly denied tool ends here.
  for (const name of next.keys()) syncToolRules(state, name);
  const disconnecting: Promise<boolean>[] = [];
  for (const [name, previous] of previousConfigs) {
    if (!sameServerConfig(previous, next.get(name))) {
      state.oauthStepUpAttemptsByServer.delete(name);
      disconnecting.push(disconnectServer(state, name, next.has(name) ? 'config-changed' : 'config-removed'));
    }
  }
  // Revoke every changed/removed transport synchronously before waiting for
  // any one server's drain; no other old intent gets an admission window.
  for (const pending of state.pendingConnections.values()) pending.lifetime.abort();
  const disconnected = await Promise.allSettled(disconnecting);
  const cleanupErrors = disconnected.flatMap((outcome) => outcome.status === 'rejected' ? [outcome.reason] : []);
  if (cleanupErrors.length) throw new AggregateError(cleanupErrors, 'MCP configuration cleanup failed');
  const results: McpReloadServerResult[] = [];
  let added = 0;
  let changed = 0;
  let removed = 0;
  let unchanged = 0;

  for (const name of previousConfigs.keys()) {
    if (next.has(name)) continue;
    forgetServer(state, name);
    removed += 1;
    results.push({ name, action: 'removed', connected: false });
  }

  const plan: { readonly name: string; readonly serverConfig: McpServerConfig; readonly action: 'added' | 'changed' | 'unchanged'; readonly connect: boolean }[] = [];
  for (const [name, serverConfig] of next) {
    if (state.serverConfigs.get(name) !== serverConfig) throw new Error('MCP configuration intent changed');
    const previous = previousConfigs.get(name);
    if (previous && sameServerConfig(previous, serverConfig)) {
      // Only its per-tool rules changed (applied above, without a restart), or nothing did.
      const rulesChanged = !sameToolRules(previous, serverConfig);
      if (rulesChanged) changed += 1; else unchanged += 1;
      plan.push({ name, serverConfig, action: rulesChanged ? 'changed' : 'unchanged', connect: !state.clients.get(name)?.isConnected });
      continue;
    }
    if (previous) changed += 1; else added += 1;
    plan.push({ name, serverConfig, action: previous ? 'changed' : 'added', connect: true });
  }

  // A few at a time rather than one after another: a server that never
  // answers its handshake costs its own bound and no longer every server
  // configured after it. Reported in configuration order either way.
  const waiting = plan.filter((entry) => entry.connect);
  let failure: { readonly error: unknown } | null = null;
  const connectNext = async (): Promise<void> => {
    for (let entry = waiting.shift(); entry; entry = waiting.shift()) {
      try { await connectServerAttempt(state, entry.serverConfig); }
      catch (error) { failure ??= { error }; }
    }
  };
  await Promise.all(Array.from({ length: Math.min(MCP_CONNECT_CONCURRENCY, waiting.length) }, connectNext));
  if (failure) throw (failure as { readonly error: unknown }).error;
  for (const { name, action } of plan) {
    const connected = state.clients.get(name)?.isConnected ?? false;
    const error = connected ? undefined : (state.clients.get(name)?.lastError ?? state.connectFailures.get(name) ?? undefined);
    results.push({ name, action, connected, ...(error ? { error } : {}) });
  }

  return { added, changed, removed, unchanged, servers: results };
}

/**
 * Connect one configured server on first use and leave the others alone.
 * A server already connected or connecting is not started again; a name with
 * no configuration is left for the call to report.
 */
export async function connectConfigured(state: McpRegistryState, roots: McpConfigRoots, serverName: string): Promise<void> {
  if (state.clients.get(serverName)?.isConnected) return;
  const pending = state.pendingConnections.get(serverName);
  if (pending) { await pending.done; return; }
  const effective = await startableConfig(state, roots);
  const entry = effective.servers.find((candidate) => candidate.server.name === serverName);
  if (!entry) {
    const held = effective.held?.find((candidate) => candidate.server.name === serverName);
    if (held) throw new Error(`it is named in ${held.source.path}, a file in this workspace, which you have not trusted, so it is not started. "Trust this folder" in Permissions and safety, This folder, starts it.`);
    return;
  }
  await connectServer(state, entry.server);
}

/** Start every configured server that is not connected or connecting, without waiting; each reports `starting` meanwhile. */
export function startConfigured(state: McpRegistryState, roots: McpConfigRoots, onSettled?: (name: string, error?: unknown) => void): void {
  startableConfig(state, roots).then((effective) => {
    for (const { server } of effective.servers) {
      if (state.clients.get(server.name)?.isConnected || state.pendingConnections.has(server.name)) continue;
      connectServer(state, server).then(
        () => onSettled?.(server.name),
        (error: unknown) => {
          logger.info('McpRegistry: background connect failed', { server: server.name, err: summarizeError(error) });
          onSettled?.(server.name, error);
        },
      );
    }
  }, (error: unknown) => {
    logger.info('McpRegistry: the configured servers could not be read', { err: summarizeError(error) });
  });
}
