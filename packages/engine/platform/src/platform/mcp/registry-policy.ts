/**
 * MCP server policy management, per-tool rules, schema quarantine,
 * policy lifetimes, and server/security/sandbox inspection views.
 */
import { logger } from '../utils/logger.js';
import {
  MCP_DEFAULT_TRUST_MODE,
  loadMcpEffectiveConfig,
  setMcpServerPolicy,
  setMcpServerToolRule,
  withMcpConfigLock,
} from './config.js';
import type { McpConfigRoots, McpConfigScope, McpServerConfig, McpToolRule } from './config.js';
import type { McpClientPhase, McpExcludedTool } from './client-types.js';
import { MCP_CREDENTIALS_REFUSED } from '../runtime/mcp/manager.js';
import type {
  McpReconnectStatus,
  McpServerRole,
  McpToolPermission,
  McpToolRuleRecord,
  McpTrustMode,
  QuarantineReason,
  SchemaFreshness,
} from '../runtime/mcp/types.js';
import type { SandboxResolvedBackend, SandboxSessionState } from '../runtime/sandbox/types.js';
import {
  emitMcpPolicyUpdated,
  emitMcpSchemaQuarantineApproved,
  emitMcpSchemaQuarantined,
} from '../runtime/emitters/mcp.js';
import { TOOL_RULE_NOTES, launchIdentity } from './registry-types.js';
import type {
  McpRegistryState,
  McpReloadResult,
  McpServerPolicyProfile,
  SessionPolicyEntry,
} from './registry-types.js';

/** The policy a server runs under: what the owner set this session, else its config, else the defaults. */
export function policyProfile(state: McpRegistryState, name: string, config: McpServerConfig | undefined): McpServerPolicyProfile {
  const session = state.sessionPolicy.get(name);
  return {
    role: session?.role ?? config?.role ?? 'general',
    mode: session?.trustMode ?? config?.trustMode ?? MCP_DEFAULT_TRUST_MODE,
    allowedPaths: config?.allowedPaths ?? [],
    allowedHosts: config?.allowedHosts ?? [],
  };
}

export function policyLifetime(state: McpRegistryState, serverName: string): AbortController {
  let lifetime = state.policyLifetimes.get(serverName);
  if (!lifetime) {
    lifetime = new AbortController();
    state.policyLifetimes.set(serverName, lifetime);
  }
  return lifetime;
}

/** Ends every call admitted under the server's current policy, with a reason the caller can act on. */
export function invalidatePolicyLifetime(state: McpRegistryState, serverName: string, change: string): void {
  state.revision++;
  state.pendingConnections.get(serverName)?.lifetime.abort();
  state.policyLifetimes.get(serverName)?.abort(new Error(`MCP server '${serverName}': ${change} while the call was in progress, so nothing more was sent. Call the tool again.`));
  state.policyLifetimes.set(serverName, new AbortController());
}

/** Connected and configured server names, sorted. */
export function getServerNames(state: McpRegistryState): string[] {
  return Array.from(new Set([...state.serverConfigs.keys(), ...state.clients.keys()])).sort();
}

export function serverPhase(state: McpRegistryState, name: string): McpClientPhase {
  const client = state.clients.get(name);
  if (client?.isConnected) return client.phase;
  // A reconnect scheduled by the lifecycle owner comes back on its own, like a client restart.
  if (state.lifecycle.isReconnecting(name)) return 'restart-wait';
  if (state.pendingConnections.has(name)) return 'starting';
  if (client) return client.phase;
  return state.connectFailures.has(name) ? 'gave-up' : 'idle';
}

export function serverLastError(state: McpRegistryState, name: string): string | undefined {
  const client = state.clients.get(name);
  if (client?.isConnected) return client.lastError ?? undefined;
  return state.lifecycle.getServer(name)?.lastError ?? client?.lastError ?? state.connectFailures.get(name);
}

/** A refusal that names the state, why, and what gets the server back. */
export function notConnectedMessage(state: McpRegistryState, name: string): string {
  const phase = serverPhase(state, name);
  const why = serverLastError(state, name);
  const reconnect = state.lifecycle.reconnectStatus(name);
  let next: string;
  if (phase === 'restart-wait' && reconnect?.nextAttemptAt !== undefined) {
    const seconds = Math.max(1, Math.ceil((reconnect.nextAttemptAt - Date.now()) / 1000));
    next = `reconnect attempt ${reconnect.attempt} of ${reconnect.maxAttempts} starts in ${seconds} s; call the tool again after that`;
  } else if (phase === 'restart-wait' || phase === 'starting' || phase === 'negotiating') {
    next = 'it is being restarted; retry in a few seconds';
  } else if (state.lifecycle.getState(name) === 'auth_required') {
    next = MCP_CREDENTIALS_REFUSED;
  } else {
    next = `${reconnect?.stoppedReason ? `${reconnect.stoppedReason}; ` : ''}fix the server or its entry in mcp.json, then run /mcp reload (or reload the MCP configuration) to reconnect it`;
  }
  return `McpRegistry: server '${name}' is not connected (${phase}${why ? `: ${why}` : ''}); ${next}`;
}

/** Why a server's tools cannot be used now, naming the state and what lifts it. */
export function quarantineMessage(state: McpRegistryState, qualifiedName: string, serverName: string): string {
  const record = state.freshness.getRecord(serverName);
  const detail = record?.quarantine?.detail ? `: ${record.quarantine.detail}` : '';
  return `MCP call '${qualifiedName}' refused: server '${serverName}' is quarantined (${record?.quarantine?.reason ?? 'unknown'})${detail}. `
    + 'Approve it with the mcp tool (mode approve-quarantine) or reload the MCP configuration to reconnect it.';
}

/**
 * Return status info for all known servers (connected or not).
 * Includes the negotiated protocol (era + version) and transport so
 * diagnostics surfaces show what each server is actually speaking.
 */
export function listServers(state: McpRegistryState): Array<{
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
  return getServerNames(state).map((name) => {
    const client = state.clients.get(name);
    const negotiated = client?.protocolInfo ?? null;
    const excludedTools = client?.excludedTools ?? [];
    const reconnect = state.lifecycle.reconnectStatus(name);
    return {
      name,
      connected: client?.isConnected ?? false,
      transport: negotiated?.transport ?? (state.serverConfigs.get(name)?.url ? 'http' as const : 'stdio' as const),
      protocolVersion: negotiated?.version,
      protocolEra: negotiated?.era,
      phase: serverPhase(state, name),
      lastError: serverLastError(state, name),
      ...(reconnect ? { reconnect } : {}),
      ...(excludedTools.length > 0 ? { excludedTools } : {}),
    };
  });
}

export function listServerSecurity(state: McpRegistryState): Array<{
  name: string;
  connected: boolean;
  transport?: 'stdio' | 'http' | undefined;
  protocolVersion?: string | undefined;
  protocolEra?: 'modern' | 'legacy' | undefined;
  role: McpServerRole;
  trustMode: McpTrustMode;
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
  return listServers(state).map((server) => {
    const permissions = state.permissions.getServerPermissions(server.name);
    const freshnessRecord = state.freshness.getRecord(server.name);
    const config = state.serverConfigs.get(server.name);
    const session = state.sessionPolicy.get(server.name);
    const toolRules = toolRuleRecords(state, server.name);
    const driftedMap = state.driftedToolsByServer.get(server.name);
    const driftedTools = driftedMap && driftedMap.size > 0 ? [...driftedMap.keys()].sort() : undefined;
    return {
      ...(session?.trustMode !== undefined ? { sessionTrustMode: session.trustMode } : {}),
      ...(session?.role !== undefined ? { sessionRole: session.role } : {}),
      ...(toolRules.length > 0 ? { toolRules } : {}),
      configuredTrustMode: config?.trustMode ?? MCP_DEFAULT_TRUST_MODE,
      configuredRole: config?.role ?? 'general',
      name: server.name,
      connected: server.connected,
      phase: server.phase,
      ...(server.lastError !== undefined ? { lastError: server.lastError } : {}),
      ...(server.reconnect ? { reconnect: server.reconnect } : {}),
      ...(driftedTools ? { driftedToolCount: driftedTools.length, driftedTools } : {}),
      transport: server.transport,
      protocolVersion: server.protocolVersion,
      protocolEra: server.protocolEra,
      role: permissions?.profile.role ?? policyProfile(state, server.name, state.serverConfigs.get(server.name)).role,
      trustMode: permissions?.profile.mode ?? policyProfile(state, server.name, state.serverConfigs.get(server.name)).mode,
      allowedPaths: permissions?.profile.allowedPaths ?? [],
      allowedHosts: permissions?.profile.allowedHosts ?? [],
      schemaFreshness: state.freshness.getFreshness(server.name),
      quarantineReason: freshnessRecord?.quarantine?.reason,
      quarantineDetail: freshnessRecord?.quarantine?.detail,
      quarantineApprovedBy: freshnessRecord?.quarantine?.overrideAcknowledgedBy,
    };
  });
}

export function listServerSandboxBindings(state: McpRegistryState): Array<{
  name: string;
  sessionId?: string | undefined;
  profileId?: 'mcp-server' | undefined;
  state?: SandboxSessionState | undefined;
  backend?: SandboxResolvedBackend | undefined;
  startupStatus?: 'verified' | 'planned' | 'failed' | undefined;
}> {
  return getServerNames(state).map((name) => {
    const sessionId = state.sandboxSessionByServer.get(name);
    const session = sessionId ? state.sandboxSessions.get(sessionId) : null;
    return {
      name,
      sessionId: sessionId ?? undefined,
      profileId: session?.profileId === 'mcp-server' ? session.profileId : undefined,
      state: session?.state,
      backend: session?.backend,
      startupStatus: session?.startupStatus,
    };
  });
}

/**
 * A policy change names a configured or connected server; an unknown name is
 * refused before anything in flight is cancelled. A configured server that
 * has not connected gets its policy record here, so it can be blocked or
 * given a role before it ever runs.
 */
export function ensurePolicyOwner(state: McpRegistryState, serverName: string, change: string): void {
  if (state.permissions.getServerPermissions(serverName)) return;
  const config = state.serverConfigs.get(serverName);
  if (!config) {
    throw new Error(`No MCP server named '${serverName}', so its ${change} was not changed. `
      + `Known servers: ${getServerNames(state).join(', ') || '(none)'}. Run /mcp servers to list them.`);
  }
  state.permissions.registerServer(serverName, policyProfile(state, serverName, config));
  state.permissions.replaceToolOverrides(serverName, toolOverridesFor(state, serverName));
}

/** This session's values for a server, bound to the program now configured under its name. */
export function sessionPolicyFor(state: McpRegistryState, serverName: string): SessionPolicyEntry {
  const config = state.serverConfigs.get(serverName);
  const launch = config ? launchIdentity(config, state.serverSources.get(serverName)) : '';
  const session = state.sessionPolicy.get(serverName);
  return session && session.launch === launch ? session : { launch };
}

/**
 * A trust mode or role set this session for a name now standing for a
 * different program no longer applies, before anything connects under it.
 */
export function pruneInvalidatedSessionPolicies(state: McpRegistryState, next: ReadonlyMap<string, McpServerConfig>): void {
  for (const [name, session] of [...state.sessionPolicy]) {
    const serverConfig = next.get(name);
    if (!serverConfig || launchIdentity(serverConfig, state.serverSources.get(name)) === session.launch) continue;
    state.sessionPolicy.delete(name);
    logger.info('MCP server changed behind its name; the trust mode and role set for it this session no longer apply', { server: name });
    if (state.permissions.getServerPermissions(name)) {
      const profile = policyProfile(state, name, serverConfig);
      invalidatePolicyLifetime(state, name, 'the server behind its name changed, so the trust mode and role set for it this session no longer apply');
      state.permissions.setTrustMode(name, profile.mode);
      state.permissions.setServerRole(name, profile.role);
      emitPolicyUpdate(state, name);
    }
  }
}

export function setServerTrustMode(state: McpRegistryState, serverName: string, mode: McpTrustMode): void {
  ensurePolicyOwner(state, serverName, 'trust mode');
  invalidatePolicyLifetime(state, serverName, 'its trust mode was changed');
  state.permissions.setTrustMode(serverName, mode);
  state.sessionPolicy.set(serverName, { ...sessionPolicyFor(state, serverName), trustMode: mode });
  emitPolicyUpdate(state, serverName);
}

export function setServerRole(state: McpRegistryState, serverName: string, role: McpServerRole): void {
  ensurePolicyOwner(state, serverName, 'role');
  invalidatePolicyLifetime(state, serverName, 'its role was changed');
  state.permissions.setServerRole(serverName, role);
  state.sessionPolicy.set(serverName, { ...sessionPolicyFor(state, serverName), role });
  emitPolicyUpdate(state, serverName);
}

export function denyServerTool(state: McpRegistryState, serverName: string, toolName: string): void {
  ensurePolicyOwner(state, serverName, `tool '${toolName}'`);
  const denied = state.sessionToolDenials.get(serverName) ?? new Set<string>();
  denied.add(toolName);
  state.sessionToolDenials.set(serverName, denied);
  syncToolRules(state, serverName);
}

export function clearServerToolDenial(state: McpRegistryState, serverName: string, toolName: string): boolean {
  const denied = state.sessionToolDenials.get(serverName);
  if (!denied?.delete(toolName)) return false;
  if (denied.size === 0) state.sessionToolDenials.delete(serverName);
  syncToolRules(state, serverName);
  return true;
}

export async function storeServerToolRule(
  state: McpRegistryState,
  reload: (roots: McpConfigRoots) => Promise<McpReloadResult>,
  serverName: string,
  toolName: string,
  rule: McpToolRule,
  workspace?: McpConfigRoots,
): Promise<{ readonly scope: McpConfigScope; readonly path: string; readonly changed: boolean; readonly reload: McpReloadResult }> {
  const roots = workspace ?? state.startedRoots ?? state.workspaceRoots;
  if (!roots) throw new Error(`This program names no workspace for its MCP servers, so no rule for ${serverName} tool '${toolName}' was kept.`);
  const entry = loadMcpEffectiveConfig(roots).servers.find((candidate) => candidate.server.name === serverName);
  if (!entry) {
    throw new Error(`No MCP server named '${serverName}' is configured, so no rule for its tool '${toolName}' was kept. `
      + `Known servers: ${getServerNames(state).join(', ') || '(none)'}. Run /mcp servers to list them.`);
  }
  const source = entry.source;
  if (!source.writable || source.scope === 'external') {
    throw new Error(`${serverName} is configured in ${source.path}, a file another program owns, so no rule for its tool '${toolName}' can be kept there. `
      + `Add ${serverName} to your own MCP config (/mcp add with --scope global) to keep per-tool rules, or block it for this session only: /mcp block ${serverName} ${toolName}.`);
  }
  const scope = source.scope;
  const written = await withMcpConfigLock(roots, scope, () => setMcpServerToolRule(roots, scope, serverName, toolName, rule));
  return { scope, path: written.path, changed: written.changed, reload: await reload(roots) };
}

export async function storeServerPolicy(
  state: McpRegistryState,
  reload: (roots: McpConfigRoots) => Promise<McpReloadResult>,
  serverName: string,
  policy: { readonly trustMode: NonNullable<McpServerConfig['trustMode']> } | { readonly role: NonNullable<McpServerConfig['role']> },
  workspace?: McpConfigRoots,
): Promise<{ readonly scope: McpConfigScope; readonly path: string; readonly changed: boolean; readonly reload: McpReloadResult }> {
  const what = 'trustMode' in policy ? 'trust mode' : 'role';
  const roots = workspace ?? state.startedRoots ?? state.workspaceRoots;
  if (!roots) throw new Error(`This program names no workspace for its MCP servers, so the ${what} of ${serverName} was not kept.`);
  const entry = loadMcpEffectiveConfig(roots).servers.find((candidate) => candidate.server.name === serverName);
  if (!entry) {
    throw new Error(`No MCP server named '${serverName}' is configured, so its ${what} was not kept. `
      + `Known servers: ${getServerNames(state).join(', ') || '(none)'}. Run /mcp servers to list them.`);
  }
  const source = entry.source;
  if (!source.writable || source.scope === 'external') {
    throw new Error(`${serverName} is configured in ${source.path}, a file another program owns, so its ${what} cannot be kept there. `
      + `Add ${serverName} to your own MCP config (/mcp add with --scope global) to keep it.`);
  }
  const scope = source.scope;
  const written = await withMcpConfigLock(roots, scope, () => setMcpServerPolicy(roots, scope, serverName, policy));
  // The kept value decides from now on: this session's value for the field ends.
  clearServerSessionPolicy(state, serverName, 'trustMode' in policy ? 'trustMode' : 'role');
  return { scope, path: written.path, changed: written.changed, reload: await reload(roots) };
}

/** The per-tool overrides in force: kept allows, then kept denials, then this session's denials; a deny wins. */
export function toolOverridesFor(state: McpRegistryState, serverName: string): McpToolPermission[] {
  const config = state.serverConfigs.get(serverName);
  const overrides = new Map<string, McpToolPermission>();
  for (const toolName of config?.allowedTools ?? []) overrides.set(toolName, { toolName, verdict: 'allow', note: TOOL_RULE_NOTES.storedAllow });
  for (const toolName of config?.deniedTools ?? []) overrides.set(toolName, { toolName, verdict: 'deny', note: TOOL_RULE_NOTES.storedDeny });
  for (const toolName of state.sessionToolDenials.get(serverName) ?? []) {
    if (overrides.get(toolName)?.verdict !== 'deny') overrides.set(toolName, { toolName, verdict: 'deny', note: TOOL_RULE_NOTES.sessionDeny });
  }
  return [...overrides.values()];
}

/** Every per-tool rule on a server, each with where it came from, for the surfaces that show them. */
export function toolRuleRecords(state: McpRegistryState, serverName: string): McpToolRuleRecord[] {
  const config = state.serverConfigs.get(serverName);
  const session = state.sessionToolDenials.get(serverName) ?? new Set<string>();
  const denied = new Set([...(config?.deniedTools ?? []), ...session]);
  return [
    ...(config?.deniedTools ?? []).map((toolName): McpToolRuleRecord => ({ toolName, rule: 'deny', source: 'stored', inEffect: true })),
    ...[...session].map((toolName): McpToolRuleRecord => ({ toolName, rule: 'deny', source: 'session', inEffect: true })),
    ...(config?.allowedTools ?? []).map((toolName): McpToolRuleRecord => ({ toolName, rule: 'allow', source: 'stored', inEffect: !denied.has(toolName) })),
  ];
}

/**
 * Bring a registered server's per-tool overrides in line with its config and
 * this session's denials. When they change, calls not yet sent end (the
 * policy lifetime) and the policy update is emitted. A server with no policy
 * record yet gets its overrides when it registers.
 */
export function syncToolRules(state: McpRegistryState, serverName: string): void {
  const record = state.permissions.getServerPermissions(serverName);
  if (!record) return;
  const next = toolOverridesFor(state, serverName);
  const same = next.length === record.toolOverrides.size && next.every((override) => {
    const current = record.toolOverrides.get(override.toolName);
    return current?.verdict === override.verdict && current.note === override.note;
  });
  if (same) return;
  invalidatePolicyLifetime(state, serverName, 'its per-tool allows or denials changed');
  state.permissions.replaceToolOverrides(serverName, next);
  emitPolicyUpdate(state, serverName);
}

/**
 * End this session's trust mode or role for a server, so it runs under its
 * configured value again. False when the server had no such session value.
 */
export function clearServerSessionPolicy(state: McpRegistryState, serverName: string, field: 'trustMode' | 'role'): boolean {
  const session = state.sessionPolicy.get(serverName);
  if (session?.[field] === undefined) return false;
  const rest = { ...session };
  delete rest[field];
  if (rest.trustMode === undefined && rest.role === undefined) state.sessionPolicy.delete(serverName);
  else state.sessionPolicy.set(serverName, rest);
  const profile = policyProfile(state, serverName, state.serverConfigs.get(serverName));
  if (state.permissions.getServerPermissions(serverName)) {
    invalidatePolicyLifetime(state, serverName, field === 'trustMode' ? 'its trust mode was changed' : 'its role was changed');
    if (field === 'trustMode') state.permissions.setTrustMode(serverName, profile.mode);
    else state.permissions.setServerRole(serverName, profile.role);
    emitPolicyUpdate(state, serverName);
  }
  return true;
}

export function quarantineSchema(state: McpRegistryState, serverName: string, reason: QuarantineReason, detail?: string): void {
  invalidatePolicyLifetime(state, serverName, 'it was quarantined');
  state.freshness.markQuarantined(serverName, reason, detail);
  if (state.runtimeBus) {
    emitMcpSchemaQuarantined(state.runtimeBus, {
      sessionId: 'mcp-registry',
      traceId: `mcp-registry:${serverName}:schema-quarantined`,
      source: 'mcp-registry',
    }, { serverId: serverName, reason, ...(detail ? { detail } : {}) });
  }
}

export function approveSchemaQuarantine(state: McpRegistryState, serverName: string, operatorId: string): void {
  invalidatePolicyLifetime(state, serverName, 'its quarantine was approved');
  state.freshness.approveQuarantine(serverName, operatorId);
  // Accepting a server's changed tools reads them again: the next listing asks the server, not the held catalog.
  state.clients.get(serverName)?.forgetToolCatalog();
  if (state.runtimeBus) {
    emitMcpSchemaQuarantineApproved(state.runtimeBus, {
      sessionId: 'mcp-registry',
      traceId: `mcp-registry:${serverName}:schema-approved`,
      source: 'mcp-registry',
    }, { serverId: serverName, operatorId });
  }
}

export function emitPolicyUpdate(state: McpRegistryState, serverName: string): void {
  if (!state.runtimeBus) return;
  const permissions = state.permissions.getServerPermissions(serverName);
  if (!permissions) return;
  emitMcpPolicyUpdated(state.runtimeBus, {
    sessionId: 'mcp-registry',
    traceId: `mcp-registry:${serverName}:policy`,
    source: 'mcp-registry',
  }, {
    serverId: serverName,
    role: permissions.profile.role,
    trustMode: permissions.profile.mode,
    allowedPaths: [...permissions.profile.allowedPaths],
    allowedHosts: [...permissions.profile.allowedHosts],
    deniedTools: [...permissions.toolOverrides.values()].filter((override) => override.verdict === 'deny').map((override) => override.toolName),
    allowedTools: [...permissions.toolOverrides.values()].filter((override) => override.verdict === 'allow').map((override) => override.toolName),
  });
}
