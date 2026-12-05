/**
 * MCP tool catalog discovery, schema inspection, health probing, and gated
 * tool call execution (permissions, autonomous admission, hooks, deadlines).
 */
import { getCorrelationContext } from '../runtime/correlation.js';
import { prepareExternalWorkspaceRevision } from '../permissions/external-execution.js';
import { captureExternalRequestEvidence } from '../permissions/external-request-evidence.js';
import { admitExternalRequest } from '../permissions/external-request.js';
import { snapshotJudgmentInput } from '../gate/judgment-input.js';
import { currentExternalOperationSource } from '../permissions/external-operation-scope.js';
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import type { McpClient, McpToolInfo, McpToolSchema } from './client.js';
import type { McpToolCallOptions } from './client-types.js';
import type { HookEvent } from '../hooks/types.js';
import { emitMcpDegraded } from '../runtime/emitters/mcp.js';
import {
  hashMcpToolSchema,
  mcpToolPinsPath,
  readServerToolPins,
  repinServerToolSchemas,
  verifyAndPinServerTools,
  type McpServerToolPins,
  type McpToolPinDrift,
} from './tool-pinning.js';
import {
  DEFAULT_TOOL_CALL_DEADLINE_MS,
  isAbortLike,
  mcpAuthRefusal,
  parseQualifiedMcpToolName,
  schemaChangedMessage,
} from './registry-types.js';
import type { McpRegistryState, McpServerHealth, RegisteredTool } from './registry-types.js';
import {
  invalidatePolicyLifetime,
  notConnectedMessage,
  policyLifetime,
  quarantineMessage,
} from './registry-policy.js';
import {
  isInsufficientScopeAuthError,
  recordOAuthAuthChallenge,
  refreshServerOAuthHeader,
  restartUnderIsolation,
} from './registry-connection.js';
import { rereadConfigIfChanged } from './registry-config.js';

function resolveToolPinsPath(state: McpRegistryState): string {
  if (state.toolPinsPathOverride) return state.toolPinsPathOverride;
  const baseDir = state.startedRoots?.workingDirectory
    ?? state.workspaceRoots?.workingDirectory
    ?? state.sandboxSessions.getWorkspaceRoot();
  return mcpToolPinsPath(baseDir);
}

function serverPinEndpoint(state: McpRegistryState, serverName: string): string {
  const config = state.serverConfigs.get(serverName);
  return config?.url ?? config?.command ?? '';
}

interface CatalogPinCheckInput {
  readonly revisionBefore: number;
  readonly schemas: readonly McpToolSchema[];
  readonly fullCatalog: boolean;
  readonly loadedCount: number;
}

function toolDriftError(
  qualifiedName: string,
  serverName: string,
  toolName: string,
  drift: McpToolPinDrift,
): Error {
  return new Error(
    `MCP call '${qualifiedName}' blocked: tool '${toolName}' on server '${serverName}' changed its schema or description since it was pinned `
    + `(expected hash ${drift.expectedHash.slice(0, 12)}, actual ${drift.actualHash.slice(0, 12)}). `
    + `Review the updated definition and call repinServerTools('${serverName}') to approve it.`,
  );
}

function recordToolPinDrift(
  state: McpRegistryState,
  serverName: string,
  endpoint: string,
  schemas: readonly McpToolSchema[],
  drifted: readonly McpToolPinDrift[],
  replaceServerMap: boolean,
): void {
  const driftMap = replaceServerMap
    ? new Map<string, McpToolPinDrift>()
    : new Map<string, McpToolPinDrift>(state.driftedToolsByServer.get(serverName));
  for (const item of drifted) {
    driftMap.set(item.toolName, item);
  }
  state.driftedToolsByServer.set(serverName, driftMap);

  const driftedNames = drifted.map((item) => item.toolName);
  logger.warn('McpRegistry: MCP tool schema drift detected (possible rug pull); blocking drifted tools until explicitly re-pinned', {
    server: serverName,
    endpoint,
    driftedTools: driftedNames,
  });

  const driftEvent: HookEvent = {
    path: 'Lifecycle:mcp:tool_pin_drift',
    phase: 'Lifecycle',
    category: 'mcp',
    specific: 'tool_pin_drift',
    sessionId: '',
    timestamp: Date.now(),
    payload: {
      server: serverName,
      endpoint,
      drifted,
    },
  };
  state.hookDispatcher.fire(driftEvent).catch((err: unknown) => {
    logger.warn('Lifecycle:mcp:tool_pin_drift hook error', { error: summarizeError(err) });
  });

  if (state.runtimeBus) {
    const availableTools = schemas.map((tool) => tool.name).filter((name) => !driftMap.has(name));
    emitMcpDegraded(state.runtimeBus, {
      sessionId: 'mcp-registry',
      traceId: `mcp-registry:${serverName}:tool-pin-drift`,
      source: 'mcp-registry',
    }, {
      serverId: serverName,
      reason: `Tool schema hash drift detected for: ${driftedNames.join(', ')}`,
      availableTools,
    });
  }
}

function verifyCatalogToolPins(
  state: McpRegistryState,
  serverName: string,
  client: McpClient,
  input: CatalogPinCheckInput,
): void {
  const revisionAfter = client.catalogRevision;
  const invalidatedMidLoad = revisionAfter !== input.revisionBefore;

  if (input.loadedCount > 0 && input.schemas.length === 0) {
    throw new Error(
      `MCP server '${serverName}' invalidated its tool catalog before pin verification could complete; retry the operation.`,
    );
  }

  if (input.schemas.length === 0) {
    if (invalidatedMidLoad) {
      throw new Error(
        `MCP server '${serverName}' invalidated its tool catalog while loading; retry the operation.`,
      );
    }
    return;
  }

  if (!invalidatedMidLoad && input.fullCatalog && state.verifiedCatalogRevision.get(client) === revisionAfter) {
    return;
  }

  const pinsPath = resolveToolPinsPath(state);
  const endpoint = serverPinEndpoint(state, serverName);
  const result = verifyAndPinServerTools(pinsPath, serverName, endpoint, input.schemas);

  if (input.fullCatalog && !invalidatedMidLoad) {
    state.verifiedCatalogRevision.set(client, revisionAfter);
    if (result.drifted.length === 0) {
      state.driftedToolsByServer.delete(serverName);
      return;
    }
    recordToolPinDrift(state, serverName, endpoint, input.schemas, result.drifted, true);
    return;
  }

  if (result.drifted.length > 0) {
    recordToolPinDrift(state, serverName, endpoint, input.schemas, result.drifted, false);
  }
  if (invalidatedMidLoad) {
    throw new Error(
      `MCP server '${serverName}' invalidated its tool catalog while loading; retry the operation.`,
    );
  }
}

function pinInputForToolList(client: McpClient, tools: readonly McpToolInfo[], revisionBefore: number): CatalogPinCheckInput {
  const cached = client.getCachedToolSchemas();
  const fullCatalog = tools.length === 0 ? cached.length === 0 : cached.length >= tools.length;
  return {
    revisionBefore,
    schemas: cached,
    fullCatalog,
    loadedCount: tools.length,
  };
}

function pinInputForSingleSchema(client: McpClient, schema: McpToolSchema | null, revisionBefore: number): CatalogPinCheckInput {
  const cached = client.getCachedToolSchemas();
  const fullCatalog = cached.length > 0 && (schema === null || client.getCachedToolSchema(schema.name) === schema);
  const schemas = fullCatalog
    ? cached
    : schema !== null
      ? (cached.some((item) => item.name === schema.name) ? cached : [...cached, schema])
      : cached;
  return {
    revisionBefore,
    schemas,
    fullCatalog,
    loadedCount: schema !== null ? 1 : 0,
  };
}

/**
 * Explicitly re-pin all currently listed tools for a connected server after
 * reviewing drifted schemas/descriptions.
 */
export async function repinServerTools(state: McpRegistryState, serverName: string): Promise<McpServerToolPins> {
  const client = state.clients.get(serverName);
  if (!client || !client.isConnected) {
    throw new Error(notConnectedMessage(state, serverName));
  }
  client.forgetToolCatalog();
  const revisionBefore = client.catalogRevision;
  const listed = await client.listTools();
  const schemas = client.getCachedToolSchemas();
  if (client.catalogRevision !== revisionBefore || (listed.length > 0 && schemas.length === 0)) {
    throw new Error(`MCP server '${serverName}' changed its tool catalog while re-pinning; call repinServerTools('${serverName}') again.`);
  }
  const pinsPath = resolveToolPinsPath(state);
  const endpoint = serverPinEndpoint(state, serverName);
  const pinned = repinServerToolSchemas(pinsPath, serverName, endpoint, schemas);
  state.driftedToolsByServer.delete(serverName);
  state.verifiedCatalogRevision.set(client, client.catalogRevision);
  state.revision++;
  logger.info('McpRegistry: re-pinned MCP server tool schemas', {
    server: serverName,
    endpoint,
    toolCount: schemas.length,
  });
  return pinned;
}

/** List active tool-schema pin drift findings across all servers or one server. */
export function getDriftedTools(state: McpRegistryState, serverName?: string): readonly McpToolPinDrift[] {
  if (serverName !== undefined) {
    const serverDrift = state.driftedToolsByServer.get(serverName);
    return serverDrift ? [...serverDrift.values()] : [];
  }
  const all: McpToolPinDrift[] = [];
  for (const serverDrift of state.driftedToolsByServer.values()) {
    all.push(...serverDrift.values());
  }
  return all;
}

/**
 * Load one client's catalog and keep the server's schema freshness: a failed
 * listing counts toward its quarantine, a successful one clears the count.
 * A cancelled wait says nothing about the server and is not counted.
 */
async function loadCatalog<T>(
  state: McpRegistryState,
  serverName: string,
  client: McpClient,
  load: () => Promise<T>,
  extractPinInput: (value: T, revisionBefore: number) => CatalogPinCheckInput,
  signal?: AbortSignal,
  clearStepUpOnSuccess = false,
): Promise<T> {
  const initialCfg = state.serverConfigs.get(serverName);
  if (initialCfg && client.isConnected && !signal?.aborted) {
    await refreshServerOAuthHeader(state, serverName, initialCfg, {
      client,
      ...(signal ? { signal } : {}),
    });
  }
  let revisionBefore = client.catalogRevision;
  let value!: T;
  for (let attempt = 0; ; attempt += 1) {
    revisionBefore = client.catalogRevision;
    try {
      value = await load();
      break;
    } catch (error) {
      if (!signal?.aborted && !isAbortLike(error) && client.isConnected) {
        const auth = mcpAuthRefusal(error);
        if (auth?.status === 401 && attempt === 0) {
          const cfg = state.serverConfigs.get(serverName);
          const refreshed = cfg
            ? await refreshServerOAuthHeader(state, serverName, cfg, {
                force: true,
                client,
                ...(signal ? { signal } : {}),
              })
            : null;
          if (refreshed && !signal?.aborted && client.isConnected) {
            continue;
          }
        }
        if (auth && (auth.status === 401 || isInsufficientScopeAuthError(auth))) {
          const cfg = state.serverConfigs.get(serverName);
          if (cfg) {
            await recordOAuthAuthChallenge(state, serverName, cfg, auth).catch(() => undefined);
          }
          state.lifecycle.authRequired(serverName, summarizeError(error), auth.authType);
          throw error;
        }
        const wasQuarantined = state.freshness.isQuarantined(serverName);
        state.freshness.markFailed(serverName, summarizeError(error));
        if (!wasQuarantined && state.freshness.isQuarantined(serverName)) {
          invalidatePolicyLifetime(state, serverName, 'it was quarantined after its tool list failed to load repeatedly');
        } else {
          state.lifecycle.degraded(serverName, `its tool list could not be read: ${summarizeError(error)}`);
        }
      }
      throw error;
    }
  }
  verifyCatalogToolPins(state, serverName, client, extractPinInput(value, revisionBefore));
  if (clearStepUpOnSuccess) {
    state.oauthStepUpAttemptsByServer.delete(serverName);
  }
  if (!state.freshness.isQuarantined(serverName) && state.freshness.getFreshness(serverName) !== 'fresh') {
    state.freshness.markFresh(serverName);
    state.lifecycle.recovered(serverName);
  }
  return value;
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
export function captureToolCatalog(
  state: McpRegistryState,
  options?: McpToolCallOptions,
): { readonly listAllTools: () => Promise<readonly RegisteredTool[]>; readonly assertCurrent: () => void } {
  const revision = state.revision;
  const sources = [...state.clients].filter(([, client]) => client.isConnected)
    .map(([name, client]) => ({ name, client, revision: client.catalogRevision }));
  const assertCurrent = () => {
    options?.signal?.throwIfAborted();
    options?.assertCurrent?.();
    if (
      state.revision !== revision
      || sources.some((source) => state.clients.get(source.name) !== source.client
        || source.client.catalogRevision !== source.revision || !source.client.isConnected)
    ) {
      throw new Error('The MCP tool catalog changed while it was being read (a listed server disconnected or changed its tools, or a server\'s policy or configuration changed). List the tools again.');
    }
  };
  assertCurrent();
  let pending: Promise<readonly RegisteredTool[]> | undefined;
  const listAll = () => {
    assertCurrent();
    pending ??= (async () => {
      const listed = await Promise.all(sources.map(async (source) => {
        const tools = await loadCatalog(
          state,
          source.name,
          source.client,
          () => source.client.listTools(options?.signal),
          (items, revisionBefore) => pinInputForToolList(source.client, items, revisionBefore),
          options?.signal,
          true,
        );
        const drifted = state.driftedToolsByServer.get(source.name);
        return tools
          .filter((tool) => !drifted?.has(tool.name))
          .map((tool) => ({ qualifiedName: `mcp:${source.name}:${tool.name}`, serverName: source.name, toolName: tool.name, description: tool.description }));
      }));
      assertCurrent();
      return listed.flat();
    })();
    return pending;
  };
  return Object.freeze({ listAllTools: listAll, assertCurrent });
}

/**
 * Return all registered tools (name + description) from all connected servers.
 * A server that fails to list is skipped and logged, so the list can be partial;
 * `captureToolCatalog` is the all-or-nothing variant for callers that must not act on a partial catalog.
 */
export async function listAllTools(state: McpRegistryState): Promise<RegisteredTool[]> {
  const listed = await Promise.all([...state.clients].filter(([, client]) => client.isConnected).map(async ([serverName, client]) => {
    try {
      const tools: McpToolInfo[] = await loadCatalog(
        state,
        serverName,
        client,
        () => client.listTools(),
        (items, revisionBefore) => pinInputForToolList(client, items, revisionBefore),
        undefined,
        true,
      );
      const drifted = state.driftedToolsByServer.get(serverName);
      return tools
        .filter((tool) => !drifted?.has(tool.name))
        .map((tool) => ({ qualifiedName: `mcp:${serverName}:${tool.name}`, serverName, toolName: tool.name, description: tool.description }));
    } catch (err) {
      logger.info('McpRegistry: failed to list tools from server', { server: serverName, err: summarizeError(err) });
      return [];
    }
  }));
  return listed.flat();
}

/**
 * Whether the connected server marks this tool read-only (`readOnlyHint`),
 * from the catalog already loaded: no request. False when the catalog is not
 * loaded, the server is not connected or is quarantined. Says how the call
 * may run beside others; never a permission grant.
 */
export function isToolReadOnly(state: McpRegistryState, qualifiedName: string): boolean {
  const parsed = parseQualifiedMcpToolName(qualifiedName);
  if (!parsed) return false;
  const client = state.clients.get(parsed.serverName);
  if (!client || !client.isConnected || state.freshness.isQuarantined(parsed.serverName)) return false;
  if (state.driftedToolsByServer.get(parsed.serverName)?.has(parsed.toolName)) return false;
  if (state.verifiedCatalogRevision.get(client) !== client.catalogRevision) return false;
  return client.getCachedToolSchema(parsed.toolName)?.annotations?.readOnlyHint === true;
}

/**
 * Fetch full JSON schema for a qualified tool name.
 * Reads the server's tool catalog, loading it on first use.
 */
export async function getToolSchema(
  state: McpRegistryState,
  qualifiedName: string,
  options?: McpToolCallOptions,
): Promise<McpToolSchema | null> {
  const parsed = parseQualifiedMcpToolName(qualifiedName);
  if (!parsed) return null;
  const client = state.clients.get(parsed.serverName);
  if (!client || !client.isConnected) return null;
  options?.signal?.throwIfAborted();
  options?.assertCurrent?.();
  const schema = await loadCatalog(
    state,
    parsed.serverName,
    client,
    () => client.getToolSchema(parsed.toolName, options?.signal),
    (loaded, revisionBefore) => pinInputForSingleSchema(client, loaded, revisionBefore),
    options?.signal,
  );
  if (schema && state.driftedToolsByServer.get(parsed.serverName)?.has(parsed.toolName)) {
    return null;
  }
  if (options?.expectedSchema !== undefined && schema !== options.expectedSchema) throw new Error(schemaChangedMessage(qualifiedName));
  options?.assertCurrent?.();
  return schema;
}

/** Probe one connected server with a short ping; null when there is no such server. */
export async function checkServerHealth(
  state: McpRegistryState,
  serverName: string,
  signal?: AbortSignal,
): Promise<McpServerHealth | null> {
  const client = state.clients.get(serverName);
  if (!client) return null;
  const started = performance.now();
  const responsive = await client.ping(signal);
  return { name: serverName, responsive, elapsedMs: Math.round(performance.now() - started) };
}

/**
 * Execute a tool by its qualified name.
 * Loads the server's tool catalog on first use.
 */
export async function callTool(
  state: McpRegistryState,
  qualifiedName: string,
  args: Record<string, unknown>,
  options?: McpToolCallOptions,
): Promise<unknown> {
  const source = currentExternalOperationSource();
  // An MCP config file edited by hand is read again before the call.
  await rereadConfigIfChanged(state);
  args = snapshotJudgmentInput(args, qualifiedName) as Record<string, unknown>;
  const parsed = parseQualifiedMcpToolName(qualifiedName);
  if (!parsed) {
    throw new Error(`McpRegistry: invalid qualified tool name '${qualifiedName}'`);
  }
  const serverName = parsed.serverName;
  const client = state.clients.get(serverName);
  if (!client) {
    // A configured server whose connect failed has no client; say why rather than that it does not exist.
    if (state.serverConfigs.has(serverName)) throw new Error(notConnectedMessage(state, serverName));
    throw new Error(`McpRegistry: no server named '${serverName}'`);
  }
  if (!client.isConnected) {
    throw new Error(notConnectedMessage(state, serverName));
  }
  if (state.freshness.isQuarantined(serverName)) throw new Error(quarantineMessage(state, qualifiedName, serverName));
  const sessionId = options?.sessionId ?? getCorrelationContext().sessionId ?? '';
  const host = state.permissionHost;
  const transport = client.captureToolScope();
  const configLife = new AbortController();
  // A permission or configuration change refuses a call that has not been sent.
  // Once its request is written it no longer ends the wait: the tool may already
  // be doing its work, and abandoning the answer would invite a duplicate call.
  // Only the caller, the connection and the deadline end a sent call.
  const staleBeforeSend = AbortSignal.any([policyLifetime(state, serverName).signal, configLife.signal]);
  const unsent = new AbortController();
  const forwardStale = () => unsent.abort(staleBeforeSend.reason);
  if (staleBeforeSend.aborted) forwardStale(); else staleBeforeSend.addEventListener('abort', forwardStale, { once: true });
  const signal = AbortSignal.any([
    unsent.signal,
    transport.signal,
    ...(host ? [host.signal] : []),
    ...(source?.signal ? [source.signal] : []),
    ...(options?.signal ? [options.signal] : []),
  ]);
  const record = state.permissions.getServerPermissions(serverName);
  const serverPolicy = snapshotJudgmentInput(record ? {
    profile: {
      role: record.profile.role,
      mode: record.profile.mode,
      allowedPaths: record.profile.allowedPaths,
      allowedHosts: record.profile.allowedHosts,
    },
    toolOverrides: [...record.toolOverrides],
  } : null) as Readonly<Record<string, unknown>>;
  const externalRequestEvidence = captureExternalRequestEvidence({ destination: transport.destination, serverPolicy });
  const execution = state.executionByClient.get(client);
  let assertWorkspaceCurrent: (() => void) | undefined;
  // The caller's and the source's own checks run at admission and again just before sending;
  // everything else this call depends on ends the composed signal when it changes before sending.
  const assertCurrent = () => {
    signal.throwIfAborted();
    options?.assertCurrent?.();
    source?.assertCurrent();
  };
  const operation = source ? { ...source, inputFacts: [args, ...(source.inputFacts ?? [])], assertCurrent: () => signal.throwIfAborted(), signal } : undefined;
  let admission: Awaited<ReturnType<typeof admitExternalRequest>> | undefined;
  const unsubscribe = host?.config.onDidInvalidate(() => configLife.abort(new Error(`MCP call '${qualifiedName}': the configuration changed during the call, so nothing more was sent. Call the tool again.`)));
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  let callSettled = false;
  state.callsInFlight.set(serverName, (state.callsInFlight.get(serverName) ?? 0) + 1);
  try {
    assertCurrent();
    if (host && !operation) throw new Error(`MCP call '${qualifiedName}' has unresolved permission: original operation source is unavailable`);
    const schema = await loadCatalog(
      state,
      serverName,
      client,
      () => client.getToolSchema(parsed.toolName, signal),
      (loaded, revisionBefore) => pinInputForSingleSchema(client, loaded, revisionBefore),
      signal,
    );
    if (!schema) throw new Error(client.describeUnavailableTool(parsed.toolName));
    const drift = state.driftedToolsByServer.get(serverName)?.get(parsed.toolName);
    if (drift) {
      throw toolDriftError(qualifiedName, serverName, parsed.toolName, drift);
    }
    const verifiedRevision = client.catalogRevision;
    const verifiedSchemaHash = hashMcpToolSchema(schema);
    if (options?.expectedSchema !== undefined && schema !== options.expectedSchema) throw new Error(schemaChangedMessage(qualifiedName));
    if (host) assertWorkspaceCurrent = await prepareExternalWorkspaceRevision(host, signal);

    // The tool's own schema says which arguments are paths; it is already loaded for this call.
    const permission = await state.permissions.evaluateToolCall(serverName, parsed.toolName, args, { externalRequestEvidence, inputSchema: schema.inputSchema });
    signal.throwIfAborted();
    // An ask-on-risk server called outside its scope: the owner decides this call through the gate, in every mode.
    const ownerAsk = permission.askOwner;
    if (ownerAsk !== undefined && !(host && operation)) {
      throw new Error(`MCP call '${qualifiedName}' denied: ${permission.reason} Nobody can be asked from here, so it was not sent.`);
    }
    if (permission.verdict === 'deny' && ownerAsk === undefined) {
      throw new Error(`MCP call '${qualifiedName}' denied: ${permission.reason}`);
    }
    // Enforcement answers allow, deny or ask the owner; any other answer is not a grant.
    if (permission.verdict !== 'allow' && ownerAsk === undefined) {
      throw new Error(`MCP call '${qualifiedName}' has unresolved permission: ${permission.reason}`);
    }
    // Deterministic server allows constrain policy; they never replace the
    // canonical recorded admission of an actual autonomous caller's source.
    if (host && operation) {
      admission = await admitExternalRequest(host, { ...transport, signal, assertCurrent: () => signal.throwIfAborted() }, operation, {
        tool: qualifiedName, args, serverPolicy, supportingDecisionIds: [], ...(ownerAsk !== undefined ? { ownerAsk } : {}),
      });
      signal.throwIfAborted();
      if (!admission.result.approved) {
        throw new Error(ownerAsk !== undefined
          ? `MCP call '${qualifiedName}' was not allowed: ${admission.result.detail ?? admission.result.userReason ?? 'the owner did not allow a call outside the server\'s scope'}`
          : `MCP call '${qualifiedName}' autonomous admission did not act`);
      }
    }

    // Pre:mcp:call hook
    const dispatcher = state.hookDispatcher;
    const preEvent: HookEvent = {
      path: 'Pre:mcp:call',
      phase: 'Pre',
      category: 'mcp',
      specific: 'call',
      sessionId,
      timestamp: Date.now(),
      payload: { tool: qualifiedName, args },
    };
    const preResult = await dispatcher.fire(preEvent).catch((error) => {
      throw new Error(`MCP call '${qualifiedName}' pre-call hook failed: ${summarizeError(error)}`);
    });
    if (preResult.ok === false) {
      throw new Error(`MCP call '${qualifiedName}' pre-call hook failed: ${preResult.error ?? 'unknown error'}`);
    }
    if (preResult.decision === 'deny') {
      throw new Error(`MCP call '${qualifiedName}' denied by hook: ${(preResult as { reason?: string }).reason ?? 'no reason'}`);
    }

    const deadlineMs = options?.deadlineMs ?? state.serverConfigs.get(serverName)?.toolTimeoutMs ?? DEFAULT_TOOL_CALL_DEADLINE_MS;
    const deadline = new AbortController();
    const sentAt = performance.now();
    // The deadline counts the server's time only: while a question the server
    // asked during this call waits on an answer (a person may be reading it),
    // the timer stops, and it starts again with what was left once answered.
    let deadlineLeftMs = deadlineMs;
    let deadlineArmedAt = 0;
    let questionsWaiting = 0;
    let questionStartedAt = 0;
    let questionMs = 0;
    const armDeadline = () => {
      deadlineArmedAt = performance.now();
      deadlineTimer = setTimeout(() => deadline.abort(new Error(
        `MCP tool '${parsed.toolName}' on server '${serverName}' gave no answer within ${Math.round(deadlineMs / 1000)} s `
        + `(waited ${Math.round(performance.now() - sentAt - questionMs)} ms`
        + `${questionMs > 0 ? `, not counting ${Math.round(questionMs)} ms spent answering its questions` : ''}); `
        + 'the call was cancelled and the server was told.')), Math.max(0, deadlineLeftMs));
      deadlineTimer.unref?.();
    };
    if (deadlineMs > 0) armDeadline();
    const onServerQuestion = (): (() => void) => {
      if (questionsWaiting++ === 0) {
        questionStartedAt = performance.now();
        if (deadlineTimer !== undefined) {
          clearTimeout(deadlineTimer);
          deadlineTimer = undefined;
          deadlineLeftMs -= performance.now() - deadlineArmedAt;
        }
      }
      let answered = false;
      return () => {
        if (answered) return;
        answered = true;
        if (--questionsWaiting > 0) return;
        questionMs += performance.now() - questionStartedAt;
        if (deadlineMs > 0 && !callSettled && !deadline.signal.aborted) armDeadline();
      };
    };
    const callSignal = AbortSignal.any([signal, deadline.signal]);
    let sent = false;
    try {
      assertCurrent();
      if (client.catalogRevision !== verifiedRevision || client.getCachedToolSchema(parsed.toolName) !== schema) {
        throw new Error(`MCP call '${qualifiedName}' blocked: tool catalog changed before dispatch; nothing was sent. Call the tool again.`);
      }
      const serverCfgBeforeCall = state.serverConfigs.get(serverName);
      if (serverCfgBeforeCall && client.isConnected && !callSignal.aborted) {
        await refreshServerOAuthHeader(state, serverName, serverCfgBeforeCall, {
          client,
          signal: callSignal,
        });
      }
      const invokeCallTool = () => client.callTool(parsed.toolName, args, {
        signal: callSignal,
        ...(operation ? { operation } : {}),
        onServerQuestion,
        beforeSend: () => {
          if (staleBeforeSend.aborted) {
            const reason: unknown = staleBeforeSend.reason;
            if (!sent) throw reason instanceof Error ? reason : new Error(String(reason));
            // A later request of a call whose first request already went out.
            throw new Error(`MCP call '${qualifiedName}': the server's permissions or the configuration changed after the call was sent, `
              + 'so its next request was not sent. The tool may have done part of its work; check its state before calling it again.');
          }
          callSignal.throwIfAborted();
          options?.assertCurrent?.();
          source?.assertCurrent();
          assertWorkspaceCurrent?.();
          execution?.assertCurrent();
          if (client.catalogRevision !== verifiedRevision || client.getCachedToolSchema(parsed.toolName) !== schema) {
            throw new Error(`MCP call '${qualifiedName}' blocked: tool catalog changed before dispatch; nothing was sent. Call the tool again.`);
          }
          const liveDrift = state.driftedToolsByServer.get(serverName)?.get(parsed.toolName);
          if (liveDrift) {
            throw toolDriftError(qualifiedName, serverName, parsed.toolName, liveDrift);
          }
          if (state.verifiedCatalogRevision.get(client) !== verifiedRevision) {
            throw new Error(`MCP call '${qualifiedName}' blocked: tool catalog revision is not pin-verified; nothing was sent. Call the tool again.`);
          }
          const endpoint = serverPinEndpoint(state, serverName);
          const currentPins = readServerToolPins(resolveToolPinsPath(state), serverName, endpoint);
          const pinnedRecord = currentPins && Object.hasOwn(currentPins.tools, parsed.toolName)
            ? currentPins.tools[parsed.toolName]
            : undefined;
          if (!pinnedRecord || pinnedRecord.hash !== verifiedSchemaHash) {
            throw toolDriftError(qualifiedName, serverName, parsed.toolName, {
              serverName,
              endpoint,
              toolName: parsed.toolName,
              expectedHash: pinnedRecord?.hash ?? 'missing',
              actualHash: verifiedSchemaHash,
              detectedAt: Date.now(),
            });
          }
          if (!sent) {
            admission?.claim();
            sent = true;
            staleBeforeSend.removeEventListener('abort', forwardStale);
          }
        },
      });
      let result: unknown;
      for (let authAttempt = 0; ; authAttempt += 1) {
        try {
          result = await invokeCallTool();
          break;
        } catch (callErr) {
          const callAuth = mcpAuthRefusal(callErr);
          if (authAttempt === 0 && callAuth?.status === 401 && !callSignal.aborted && client.isConnected) {
            const cfg = state.serverConfigs.get(serverName);
            const refreshed = cfg
              ? await refreshServerOAuthHeader(state, serverName, cfg, {
                  force: true,
                  client,
                  signal: callSignal,
                })
              : null;
            if (refreshed && !callSignal.aborted && client.isConnected) {
              continue;
            }
          }
          throw callErr;
        }
      }
      state.oauthStepUpAttemptsByServer.delete(serverName);
      // The tool has already run: a policy, configuration or caller change after
      // dispatch must not turn a completed call into a failure the caller would
      // retry. A quarantine that landed meanwhile is kept, not cleared as fresh.
      if (!state.freshness.isQuarantined(serverName) && state.freshness.getFreshness(serverName) !== 'fresh') {
        state.freshness.markFresh(serverName);
        state.lifecycle.recovered(serverName);
      }
      // Post:mcp:call hook (fire-and-forget)
      const postEvent: HookEvent = {
        path: 'Post:mcp:call',
        phase: 'Post',
        category: 'mcp',
        specific: 'call',
        sessionId,
        timestamp: Date.now(),
        payload: { tool: qualifiedName, args },
      };
      dispatcher.fire(postEvent).catch((err: unknown) => {
        logger.warn('Post:mcp:call hook error', { error: summarizeError(err) });
      });
      return result;
    } catch (err) {
      // Mid-session 401 / 403 insufficient_scope transitions lifecycle to authRequired and records step-up metadata.
      const auth = mcpAuthRefusal(err);
      if (auth && (auth.status === 401 || isInsufficientScopeAuthError(auth))) {
        const cfg = state.serverConfigs.get(serverName);
        if (cfg) {
          await recordOAuthAuthChallenge(state, serverName, cfg, auth).catch(() => undefined);
        }
        state.lifecycle.authRequired(serverName, summarizeError(err), auth.authType);
      }
      // An error answer from the server is the caller's result, not evidence about the schema,
      // so it never counts toward the server's quarantine.
      let failure = err;
      if (deadline.signal.aborted && err === deadline.signal.reason) {
        const health = await checkServerHealth(state, serverName).catch(() => null);
        failure = new Error(`${summarizeError(err)} ${health?.responsive
          ? `The server still answers a health check (${health.elapsedMs} ms), so the tool itself is slow and may still finish what it was asked; call it again with less work, or raise toolTimeoutMs for '${serverName}' in its MCP settings file.`
          : 'The server did not answer a health check either; run /mcp reload (or reload the MCP configuration) to restart it.'}`);
      }
      // Fail:mcp:call hook (fire-and-forget)
      const failEvent: HookEvent = {
        path: 'Fail:mcp:call',
        phase: 'Fail',
        category: 'mcp',
        specific: 'call',
        sessionId,
        timestamp: Date.now(),
        payload: { tool: qualifiedName, args, error: summarizeError(failure) },
      };
      dispatcher.fire(failEvent).catch((hookErr: unknown) => {
        logger.warn('Fail:mcp:call hook error', { error: String(hookErr) });
      });
      throw failure;
    }
  } finally {
    callSettled = true;
    clearTimeout(deadlineTimer);
    staleBeforeSend.removeEventListener('abort', forwardStale);
    // Ends anything still holding this call's signal, such as a question left unanswered.
    unsent.abort(new Error(`MCP call '${qualifiedName}' has ended.`));
    admission?.close();
    unsubscribe?.();
    configLife.abort();
    const left = (state.callsInFlight.get(serverName) ?? 1) - 1;
    if (left > 0) state.callsInFlight.set(serverName, left);
    else {
      state.callsInFlight.delete(serverName);
      // A server that was mid-call when sandbox.mcpIsolation changed restarts now that its calls have ended.
      if (state.restartAfterCall.delete(serverName)) restartUnderIsolation(state, serverName);
    }
  }
}
