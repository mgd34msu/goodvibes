import type { Tool, ToolExecuteOptions, ToolResult } from '../../types/tools.js';
import type { McpDecisionRecord } from '../../runtime/mcp/types.js';
import type { McpRegistry } from '../../mcp/registry.js';
import { parseQualifiedMcpToolName } from '../../mcp/registry-types.js';
import { MCP_TOOL_SCHEMA, type McpToolInput } from './schema.js';
import { currentTurnActor } from '../../security/turn-boundary.js';

type McpServerSecurity = ReturnType<McpRegistry['listServerSecurity']>[number];

function summarizeServer(server: McpServerSecurity) {
  return {
    name: server.name,
    connected: server.connected,
    phase: server.phase,
    ...(server.connected || server.lastError === undefined ? {} : { lastError: server.lastError }),
    ...(server.reconnect ? { reconnect: server.reconnect } : {}),
    transport: server.transport,
    protocolVersion: server.protocolVersion,
    protocolEra: server.protocolEra,
    role: server.role,
    trustMode: server.trustMode,
    schemaFreshness: server.schemaFreshness,
    quarantined: server.schemaFreshness === 'quarantined',
    // The owner's per-tool rules, so a call to a denied tool is not attempted.
    ...(server.toolRules?.some((rule) => rule.rule === 'deny')
      ? { deniedTools: [...new Set(server.toolRules.filter((rule) => rule.rule === 'deny').map((rule) => rule.toolName))] } : {}),
    ...(server.toolRules?.some((rule) => rule.rule === 'allow' && rule.inEffect)
      ? { allowedPastScope: server.toolRules.filter((rule) => rule.rule === 'allow' && rule.inEffect).map((rule) => rule.toolName) } : {}),
  };
}

function previewServer(server: McpServerSecurity) {
  return {
    ...summarizeServer(server),
    allowedPathCount: server.allowedPaths.length,
    allowedHostCount: server.allowedHosts.length,
    quarantineReason: server.quarantineReason,
    quarantineDetail: server.quarantineDetail,
    quarantineApprovedBy: server.quarantineApprovedBy,
  };
}

function summarizeDecision(decision: McpDecisionRecord) {
  return {
    serverName: decision.serverName,
    toolName: decision.toolName,
    verdict: decision.verdict,
    reason: decision.reason,
    evaluatedAt: decision.evaluatedAt,
  };
}

const REASON_LIMIT = 600;

function boundedReason(error: unknown): string {
  const text = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim() || 'the server gave no reason';
  const bounded = text.length > REASON_LIMIT ? `${text.slice(0, REASON_LIMIT - 3)}...` : text;
  return /[.!?]$/.test(bounded) ? bounded : `${bounded}.`;
}

function stringifyResult(result: unknown): string {
  if (typeof result === 'string') return result;
  try {
    return JSON.stringify(result ?? null);
  } catch {
    return String(result);
  }
}

/**
 * Runs one server tool through the registry, which owns every gate on the way
 * out: connection, quarantine, trust mode, server permissions, the recorded
 * admission, hooks and the call deadline. This mode only shapes the answer.
 */
async function callServerTool(mcpRegistry: McpRegistry, input: McpToolInput, options: ToolExecuteOptions | undefined): Promise<Omit<ToolResult, 'callId'>> {
  const qualifiedName = typeof input.qualifiedName === 'string' ? input.qualifiedName.trim() : '';
  if (!qualifiedName) {
    return { success: false, error: 'mode "call" needs qualifiedName. List the callable tools with mode "tools", then pass one of their qualifiedName values.' };
  }
  if (!/^mcp:[^:]+:.+$/.test(qualifiedName)) {
    return { success: false, error: `"${qualifiedName}" is not a qualified MCP tool name. Use the mcp:<server>:<tool> form mode "tools" reports. Nothing was sent.` };
  }
  const args = input.input ?? {};
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    return { success: false, error: 'input must be an object of the tool\'s arguments (read them with mode "schema"). Nothing was sent.' };
  }
  const signal = options?.signal;
  if (signal?.aborted) return { success: false, error: 'MCP call was cancelled before it was sent.' };
  try {
    // Whether the call is still wanted is the signal; the registry owns every other check.
    const result = await mcpRegistry.callTool(qualifiedName, { ...args }, signal ? { signal } : {});
    const output = stringifyResult(result);
    if (result && typeof result === 'object' && !Array.isArray(result) && (result as { isError?: unknown }).isError === true) {
      return { success: false, output, error: `The MCP server reported an error from ${qualifiedName}; its answer is in the output.` };
    }
    return { success: true, output };
  } catch (error) {
    if (signal?.aborted) {
      return { success: false, error: `MCP call to ${qualifiedName} was cancelled. It may already have reached the server; check the server's state before calling again.` };
    }
    // The registry's own words name the state (not connected, quarantined, denied, schema changed, deadline) and what lifts it.
    const reason = boundedReason(error);
    return { success: false, error: `MCP call to ${qualifiedName} failed: ${reason}`, ...refusalOwnerLine(qualifiedName, reason) };
  }
}

/**
 * The row a person reads for a call the tool server's trust refused (mcp/registry.ts: "denied", "was not allowed"),
 * in place of the model's text: which tool of which server, and why, in plain words. Nothing for any other failure,
 * whose own words already say what happened.
 */
function refusalOwnerLine(qualifiedName: string, reason: string): { readonly ownerLine?: string } {
  const parsed = parseQualifiedMcpToolName(qualifiedName);
  const what = parsed ? `${parsed.toolName} on the tool server ${parsed.serverName}` : qualifiedName;
  if (/' was not allowed:/.test(reason)) return { ownerLine: `${what} was not run: you did not allow this call outside the limits that server has.` };
  if (/' denied:/.test(reason)) {
    if (/Nobody can be asked from here/.test(reason)) return { ownerLine: `${what} was not run: the call is outside the limits that server has, and nobody could be asked here.` };
    if (/blocked/i.test(reason)) return { ownerLine: `${what} was not run: that server refuses every call (its trust is set so).` };
    return { ownerLine: `${what} was not run: the call is outside the limits that server has, and its trust refuses such calls.` };
  }
  return {};
}

/**
 * `connect`, when given, starts the registry's servers: on the tool's first call, once (a step of planned work that
 * never uses a tool server starts none). Without it the servers were started by whoever built the registry.
 */
export function createMcpTool(mcpRegistry: McpRegistry, connect?: () => Promise<void>): Tool {
  let started: Promise<void> | undefined;
  const execute = createMcpToolExecute(mcpRegistry);
  return {
    ...execute,
    async execute(args: Record<string, unknown>, options?: ToolExecuteOptions) {
      if (connect) {
        const signal = options?.signal;
        if (signal?.aborted) {
          return { success: false, error: 'MCP call was cancelled before connecting to servers.' };
        }
        // `connectAll` reports a server that did not start on that server (its phase and last error), never by throwing.
        const pending = (started ??= connect().catch(() => undefined));
        if (signal) {
          let onAbort: (() => void) | undefined;
          const aborted = new Promise<boolean>((resolve) => {
            if (signal.aborted) { resolve(true); return; }
            onAbort = () => resolve(true);
            signal.addEventListener('abort', onAbort, { once: true });
          });
          try {
            const wasAborted = await Promise.race([pending.then(() => false), aborted]);
            if (wasAborted || signal.aborted) {
              return { success: false, error: 'MCP call was cancelled while waiting for servers to connect.' };
            }
          } finally {
            if (onAbort) signal.removeEventListener('abort', onAbort);
          }
        } else {
          await pending;
        }
      }
      return execute.execute(args, options);
    },
  };
}

function createMcpToolExecute(mcpRegistry: McpRegistry): Tool {
  return {
    definition: {
      name: 'mcp',
      description: 'Call tools on connected MCP servers (mode "call"), and inspect servers, tools, schemas and trust state. set-trust, set-role and approve-quarantine change what a server is allowed to do.',
      parameters: MCP_TOOL_SCHEMA.parameters,
      sideEffects: ['state', 'network'],
      concurrency: 'serial',
      // Listing servers, tools, schemas, security and auth state reads; any other mode is decided as a change.
      readModes: { field: 'mode', values: ['servers', 'tools', 'schema', 'security', 'auth'] },
    },

    // A call of a server tool the server marks read-only runs beside the other reads of its response.
    callReadsOnly: (args) => args.mode === 'call' && typeof args.qualifiedName === 'string'
      && mcpRegistry.isToolReadOnly(args.qualifiedName.trim()),

    async execute(args: Record<string, unknown>, options?: ToolExecuteOptions) {
    if (!args || typeof args !== 'object' || typeof args.mode !== 'string') {
      return { success: false, error: 'Invalid args: mode is required.' };
    }
    const input = args as unknown as McpToolInput;
    const view = input.view ?? 'descriptor';

    if (input.mode === 'call') return callServerTool(mcpRegistry, input, options);

    if (input.mode === 'servers') {
      const security = mcpRegistry.listServerSecurity();
      const filtered = input.serverName
        ? security.filter((server) => server.name === input.serverName)
        : security;
      const payload = filtered.map((server) => {
        if (view === 'full') return server;
        if (view === 'preview') return previewServer(server);
        return summarizeServer(server);
      });
      return { success: true, output: JSON.stringify({ view, count: payload.length, servers: payload }) };
    }

    if (input.mode === 'tools') {
      const tools = await mcpRegistry.listAllTools();
      const filtered = input.serverName
        ? tools.filter((tool) => tool.serverName === input.serverName)
        : tools;
      const summarized = filtered.map((tool) => ({
        qualifiedName: tool.qualifiedName,
        serverName: tool.serverName,
        toolName: tool.toolName,
        description: tool.description,
      }));
      // A server still starting has no tools listed yet; say so rather than let the list read as complete.
      const pendingServers = mcpRegistry.listServers().filter((server) => !input.serverName || server.name === input.serverName);
      const starting = pendingServers.filter((server) => server.phase === 'starting' || server.phase === 'negotiating').map((server) => server.name);
      // A server waiting for an automatic reconnect also has no tools listed until it is back.
      const reconnecting = pendingServers.filter((server) => server.phase === 'restart-wait').map((server) => ({
        name: server.name,
        ...(server.reconnect ? { attempt: server.reconnect.attempt, maxAttempts: server.reconnect.maxAttempts, ...(server.reconnect.nextAttemptAt !== undefined ? { nextAttemptAt: server.reconnect.nextAttemptAt } : {}) } : {}),
        ...(server.lastError ? { lastError: server.lastError } : {}),
      }));
      const partial = starting.length > 0 || reconnecting.length > 0;
      return { success: true, output: JSON.stringify({ view, count: summarized.length, tools: summarized,
        ...(starting.length > 0 ? { starting } : {}),
        ...(reconnecting.length > 0 ? { reconnecting } : {}),
        ...(partial ? { partial: true, next: reconnecting.length > 0
          ? 'Some servers are starting or reconnecting on their own; list the tools again after their next attempt.'
          : 'These servers are still starting; list the tools again in a few seconds.' } : {}) }) };
    }

    if (input.mode === 'schema') {
      if (!input.qualifiedName) return { success: false, error: 'schema requires qualifiedName.' };
      const schema = await mcpRegistry.getToolSchema(input.qualifiedName);
      if (!schema) {
        const parsed = /^mcp:([^:]+):(.+)$/.exec(input.qualifiedName);
        const server = parsed ? mcpRegistry.listServerSecurity().find((entry) => entry.name === parsed[1]) : undefined;
        const cause = !parsed
          ? 'it is not a qualified name of the form mcp:<server>:<tool>'
          : !server
            ? `no MCP server named '${parsed[1]}' is configured`
            : 'that server does not list this tool now (it may be disconnected, or the tool was removed)';
        return { success: false, error: `Unknown MCP tool: ${input.qualifiedName}: ${cause}. List current names with mode=tools.` };
      }
      return { success: true, output: JSON.stringify(schema) };
    }

    if (input.mode === 'security') {
      const servers = mcpRegistry.listServerSecurity();
      const filtered = input.serverName
        ? servers.filter((server) => server.name === input.serverName)
        : servers;
      const recentDecisions = mcpRegistry.listRecentSecurityDecisions();
      return {
        success: true,
        output: JSON.stringify({
          view,
          servers: filtered.map((server) => {
            if (view === 'full') return server;
            if (view === 'preview') return previewServer(server);
            return summarizeServer(server);
          }),
          recentDecisions: view === 'full'
            ? recentDecisions
            : recentDecisions.slice(0, 8).map(summarizeDecision),
        }),
      };
    }

    if (input.mode === 'auth') {
      const servers = mcpRegistry.listServerSecurity();
      const filtered = input.serverName
        ? servers.filter((server) => server.name === input.serverName)
        : servers;
      const recentDecisions = mcpRegistry.listRecentSecurityDecisions();
      return {
        success: true,
        output: JSON.stringify({
          view,
          servers: filtered.map((server) => {
            if (view === 'full') {
              return {
                ...server,
                allowedPaths: server.allowedPaths,
                allowedHosts: server.allowedHosts,
              };
            }
            if (view === 'preview') return previewServer(server);
            return summarizeServer(server);
          }),
          recentDecisions: view === 'full'
            ? recentDecisions
            : recentDecisions.slice(0, 8).map(summarizeDecision),
        }),
      };
    }

    if (input.mode === 'approve-quarantine') {
      if (!input.serverName) {
        return { success: false, error: 'approve-quarantine requires serverName.' };
      }
      // The approver is who is acting in this turn (the owner, or the surface
      // the turn arrived on), taken from the turn boundary, never from the
      // model's arguments. The call itself went through the gate first.
      const servers = mcpRegistry.listServerSecurity();
      const server = servers.find((entry) => entry.name === input.serverName);
      if (!server) {
        return { success: false, error: `Unknown MCP server: ${input.serverName}. Known servers: ${servers.map((entry) => entry.name).join(', ') || '(none)'}.` };
      }
      // Approving re-arms the server's policy lifetime, which cancels its
      // in-flight calls; a server that is not quarantined gains nothing from it.
      if (server.schemaFreshness !== 'quarantined') {
        return { success: false, error: `MCP server ${input.serverName} is not quarantined (schema ${server.schemaFreshness}); there is nothing to approve. Nothing was changed.` };
      }
      const approvedBy = currentTurnActor();
      mcpRegistry.approveSchemaQuarantine(input.serverName, approvedBy);
      return { success: true, output: JSON.stringify({ serverName: input.serverName, approvedBy }) };
    }

    if (input.mode === 'set-trust' || input.mode === 'set-role') {
      if (!input.serverName || (input.mode === 'set-trust' ? !input.trustMode : !input.role)) {
        return { success: false, error: input.mode === 'set-trust' ? 'set-trust requires serverName and trustMode.' : 'set-role requires serverName and role.' };
      }
      // Changing a server's trust or role re-arms its policy lifetime and cancels in-flight calls, so the
      // name is checked first: a typo must not touch anything.
      const servers = mcpRegistry.listServerSecurity();
      if (!servers.some((entry) => entry.name === input.serverName)) {
        return { success: false, error: `Unknown MCP server: ${input.serverName}. Known servers: ${servers.map((entry) => entry.name).join(', ') || '(none)'}. Nothing was changed.` };
      }
      if (input.mode === 'set-trust') {
        mcpRegistry.setServerTrustMode(input.serverName, input.trustMode!);
        return { success: true, output: JSON.stringify({ serverName: input.serverName, trustMode: input.trustMode }) };
      }
      // 'deploy' is the name this tool offers for the registry's 'ops' role; report what was stored.
      const stored = input.role === 'deploy' ? 'ops' : input.role!;
      mcpRegistry.setServerRole(input.serverName, stored);
      return { success: true, output: JSON.stringify({ serverName: input.serverName, role: stored, ...(stored !== input.role ? { requested: input.role } : {}) }) };
    }

      return { success: false, error: `Unknown mode: ${input.mode}` };
    },
  };
}
