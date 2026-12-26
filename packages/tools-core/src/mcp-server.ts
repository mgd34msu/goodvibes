import { createHash, randomBytes } from 'node:crypto';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import type { JudgmentPort } from '@goodvibes/judgment';
import type { ExposureTracker, UntrustedContentLedger } from '@goodvibes/policy';
import { isLongNumber, parseJsonExactly } from '@goodvibes/redaction';
import { toolFailureText } from './exec-format.ts';
import { getToolJsonSchema, type ToolRegistry } from './index.ts';
import { mcpFiles } from './tool-files.ts';
import { parseToolInput } from './tool-input.ts';
import { ownToolName, toolForModels } from './tool-names.ts';
import {
  buildWorkspaceRejectionResponse,
  extractJsonRpcId,
  extractJsonRpcMethod,
  readBoundedRequestBody,
  resolveHttpMcpWorkspaceForRequest,
  resolveOperatorWorkspaceRoot,
  runHttpMcpWorkspaceBatch,
  withResolvedWorkspaceContext,
  type JsonRpcResponse,
  type McpHttpWorkspaceResolver,
  type McpHttpWorkspaceSessionState,
  type McpRequestContext,
  type McpServerPolicyCheck,
  type McpToolResultNotification,
  type McpWorkspaceResolution,
  type McpWorkspaceResolver,
} from './mcp-workspace-binding.ts';
export type {
  JsonRpcResponse,
  McpHttpWorkspaceResolver,
  McpHttpWorkspaceSessionState,
  McpRequestContext,
  McpServerPolicyCheck,
  McpToolResultNotification,
  McpWorkspaceResolution,
  McpWorkspaceResolver,
};
import {
  allowsMcpBatchRequests,
  DEFAULT_LEGACY_HANDSHAKE_VERSION,
  isSupportedMcpProtocolVersion,
  LATEST_MCP_PROTOCOL_VERSION,
  MCP_ERROR_CODES,
  MCP_META_PROTOCOL_VERSION_KEY,
  MCP_PROTOCOL_VERSIONS,
  type McpProtocolVersion,
  NAMED_MCP_METHODS,
  tryDecodeMcpRoutingHeaderValue,
  validateMcpSessionId,
} from './mcp/protocol.ts';
import { unrefTimer } from '@goodvibes/contracts';

export const DEFAULT_MAX_MCP_LINE_CHARS = 16 * 1024 * 1024;
export const MAX_HTTP_MCP_BODY_BYTES = 1024 * 1024;
export const MAX_HTTP_MCP_BATCH_SIZE = 64;

const idText = (id: unknown): string => (isLongNumber(id) ? id.rawJSON : String(id));

export interface McpPromptDefinition {
  readonly name: string;
  readonly description?: string | undefined;
  readonly arguments?: ReadonlyArray<{ readonly name: string; readonly description?: string; readonly required?: boolean }> | undefined;
  get(args: Record<string, string>): Promise<{ readonly description?: string; readonly messages: ReadonlyArray<{ readonly role: string; readonly content: { readonly type: 'text'; readonly text: string } }> }>;
}

export interface McpResourceDefinition {
  readonly uri: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly mimeType?: string | undefined;
  read(): Promise<{ readonly uri: string; readonly mimeType?: string; readonly text: string }>;
}

export interface McpResourceTemplate {
  readonly uriTemplate: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly mimeType?: string | undefined;
}

export interface OperatorMcpServerOptions {
  readonly tools: ToolRegistry;
  /** Settles once `tools` has those that take a while to come up after a start. */
  readonly whenToolsAreThere?: ((signal?: AbortSignal) => Promise<void>) | undefined;
  readonly workspaceRoot?: string | undefined;
  readonly additionalWorkspaceRoots?: readonly string[] | undefined;
  readonly readOnlyWorkspaceRoots?: readonly string[] | undefined;
  readonly resolveWorkspaceRoot?: McpWorkspaceResolver | undefined;
  readonly sessionId?: string | undefined;
  readonly serverName?: string | undefined;
  readonly serverVersion?: string | undefined;
  readonly policyCheck?: McpServerPolicyCheck | undefined;
  readonly exposure?: ExposureTracker | undefined;
  readonly taintLedger?: UntrustedContentLedger | undefined;
  readonly judgmentPort?: JudgmentPort | undefined;
  readonly requireOsContainment?: boolean | (() => boolean) | undefined;
  readonly onToolResult?: ((info: McpToolResultNotification) => void | Promise<void>) | undefined;
  readonly prompts?: readonly McpPromptDefinition[] | undefined;
  readonly resources?: readonly McpResourceDefinition[] | undefined;
  readonly resourceTemplates?: readonly McpResourceTemplate[] | undefined;
}

export interface McpStdioServerOptions extends OperatorMcpServerOptions {
  readonly writeLine: (line: string) => void;
  readonly maxLineChars?: number | undefined;
}

interface JsonRpcRequest {
  readonly jsonrpc?: string;
  readonly id?: string | number | null;
  readonly method?: string;
  readonly params?: unknown;
}

/**
 * Shared protocol core for GoodVibes MCP servers (stdio, Streamable HTTP, and Legacy HTTP+SSE).
 * Handles all 5 MCP revisions, `initialize`, `server/discover`, `notifications/initialized`,
 * `notifications/cancelled`, `ping`, `tools/{list,call}`, `prompts/{list,get}`, and
 * `resources/{list,templates/list,read}` with policy gating.
 */
export class OperatorMcpServer {
  readonly serverName: string;
  readonly serverVersion: string;
  private readonly defaultSessionId: string;
  private readonly inFlightCalls = new Map<string, AbortController>();
  private readonly activeSessionControllers = new Map<string, Set<AbortController>>();
  private readonly promptsByName = new Map<string, McpPromptDefinition>();
  private readonly resourcesByUri = new Map<string, McpResourceDefinition>();

  constructor(private readonly options: OperatorMcpServerOptions) {
    this.serverName = options.serverName ?? 'goodvibes-mcp-server';
    this.serverVersion = options.serverVersion ?? GOODVIBES_VERSION;
    this.defaultSessionId = options.sessionId ?? 'mcp-server';
    for (const p of options.prompts ?? []) this.promptsByName.set(p.name, p);
    for (const r of options.resources ?? []) this.resourcesByUri.set(r.uri, r);
  }

  /** Abort all in-flight tool executions associated with `sessionId` (e.g. on DELETE or session expiry). */
  abortSession(sessionId: string): void {
    const controllers = this.activeSessionControllers.get(sessionId);
    if (controllers) {
      this.activeSessionControllers.delete(sessionId);
      for (const controller of [...controllers]) {
        try {
          controller.abort();
        } catch {
          // ignore
        }
      }
    }
    const prefix = `${sessionId}::`;
    for (const [key, controller] of [...this.inFlightCalls.entries()]) {
      if (key.startsWith(prefix)) {
        this.inFlightCalls.delete(key);
        try {
          controller.abort();
        } catch {
          // ignore
        }
      }
    }
  }

  /** Abort all in-flight tool executions across every session (e.g. on server shutdown). */
  abortAll(): void {
    for (const controllers of [...this.activeSessionControllers.values()]) {
      for (const controller of [...controllers]) {
        try {
          controller.abort();
        } catch {
          // ignore
        }
      }
    }
    this.activeSessionControllers.clear();
    for (const controller of [...this.inFlightCalls.values()]) {
      try {
        controller.abort();
      } catch {
        // ignore
      }
    }
    this.inFlightCalls.clear();
  }

  private capabilitiesPayload(): Record<string, unknown> {
    return {
      tools: { listChanged: false },
      resources: { listChanged: false },
      prompts: { listChanged: false },
    };
  }

  private serverInfoPayload(): { readonly name: string; readonly version: string } {
    return { name: this.serverName, version: this.serverVersion };
  }

  private ok(id: string | number | null | undefined, result: unknown): JsonRpcResponse | undefined {
    if (id === undefined) return undefined;
    return { jsonrpc: '2.0', id, result };
  }

  private fail(
    id: string | number | null | undefined,
    code: number,
    message: string,
    data?: unknown,
  ): JsonRpcResponse | undefined {
    if (id === undefined) return undefined;
    return {
      jsonrpc: '2.0',
      id,
      error: { code, message, ...(data !== undefined ? { data } : {}) },
    };
  }

  async handleMessage(
    raw: unknown,
    ctx?: McpRequestContext,
  ): Promise<JsonRpcResponse | undefined> {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return this.fail(null, MCP_ERROR_CODES.INVALID_REQUEST, 'Invalid Request');
    }
    const req = raw as Partial<JsonRpcRequest> & { jsonrpc?: unknown; id?: unknown };
    if (req.jsonrpc !== '2.0') {
      return this.fail(null, MCP_ERROR_CODES.INVALID_REQUEST, 'Invalid Request: jsonrpc must be "2.0"');
    }
    if (
      req.id !== undefined
      && req.id !== null
      && typeof req.id !== 'string'
      && !(typeof req.id === 'number' && Number.isFinite(req.id))
      && !isLongNumber(req.id)
    ) {
      return this.fail(null, MCP_ERROR_CODES.INVALID_REQUEST, 'Invalid Request: id must be a string, finite number, or null');
    }
    const validId = req.id as string | number | null | undefined;
    if (typeof req.method !== 'string' || !req.method) {
      return this.fail(validId ?? null, MCP_ERROR_CODES.INVALID_REQUEST, 'Invalid Request');
    }

    const id = validId;
    const method = req.method;
    const params = req.params;

    // Validate optional MCP HTTP routing headers and stateless `_meta` protocol version when present
    if (ctx?.protocolVersionHeader && !isSupportedMcpProtocolVersion(ctx.protocolVersionHeader)) {
      return this.fail(
        id ?? null,
        MCP_ERROR_CODES.UNSUPPORTED_PROTOCOL_VERSION,
        `Unsupported MCP-Protocol-Version header: ${ctx.protocolVersionHeader}`,
        { supported: MCP_PROTOCOL_VERSIONS },
      );
    }
    const paramsRecord =
      params && typeof params === 'object' && !Array.isArray(params)
        ? (params as Record<string, unknown>)
        : undefined;
    const rawMeta = paramsRecord && Object.hasOwn(paramsRecord, '_meta') ? paramsRecord['_meta'] : undefined;
    const metaRecord =
      rawMeta && typeof rawMeta === 'object' && !Array.isArray(rawMeta)
        ? (rawMeta as Record<string, unknown>)
        : undefined;
    const rawMetaProtocolVersion =
      metaRecord && Object.hasOwn(metaRecord, MCP_META_PROTOCOL_VERSION_KEY)
        ? metaRecord[MCP_META_PROTOCOL_VERSION_KEY]
        : undefined;
    const metaProtocolVersion = typeof rawMetaProtocolVersion === 'string' ? rawMetaProtocolVersion.trim() : undefined;
    if (metaProtocolVersion !== undefined && !isSupportedMcpProtocolVersion(metaProtocolVersion)) {
      return this.fail(
        id ?? null,
        MCP_ERROR_CODES.UNSUPPORTED_PROTOCOL_VERSION,
        `Unsupported protocol version "${metaProtocolVersion}" in _meta`,
        { supported: MCP_PROTOCOL_VERSIONS },
      );
    }
    if (ctx?.protocolVersionHeader && metaProtocolVersion !== undefined && ctx.protocolVersionHeader !== metaProtocolVersion) {
      return this.fail(
        id ?? null,
        MCP_ERROR_CODES.HEADER_MISMATCH,
        `MCP-Protocol-Version header "${ctx.protocolVersionHeader}" does not match _meta protocolVersion "${metaProtocolVersion}"`,
      );
    }
    if (ctx?.routingMethodHeader !== undefined) {
      const decodedMethod = tryDecodeMcpRoutingHeaderValue(ctx.routingMethodHeader);
      if (!decodedMethod.ok) {
        return this.fail(
          id ?? null,
          MCP_ERROR_CODES.HEADER_MISMATCH,
          `Mcp-Method header is invalid: ${decodedMethod.reason}`,
        );
      }
      if (decodedMethod.value !== method) {
        return this.fail(
          id ?? null,
          MCP_ERROR_CODES.HEADER_MISMATCH,
          `Mcp-Method header "${decodedMethod.value}" does not match JSON-RPC method "${method}"`,
        );
      }
    }
    if (ctx?.routingNameHeader !== undefined) {
      const expectedField = Object.hasOwn(NAMED_MCP_METHODS, method) ? NAMED_MCP_METHODS[method] : undefined;
      if (expectedField === undefined) {
        return this.fail(
          id ?? null,
          MCP_ERROR_CODES.HEADER_MISMATCH,
          `Mcp-Name header is not permitted for method "${method}"`,
        );
      }
      const bodyValue =
        paramsRecord && Object.hasOwn(paramsRecord, expectedField)
          ? paramsRecord[expectedField]
          : undefined;
      const decodedName = tryDecodeMcpRoutingHeaderValue(ctx.routingNameHeader);
      if (!decodedName.ok) {
        return this.fail(
          id ?? null,
          MCP_ERROR_CODES.HEADER_MISMATCH,
          `Mcp-Name header is invalid: ${decodedName.reason}`,
        );
      }
      if (typeof bodyValue !== 'string' || decodedName.value !== bodyValue) {
        return this.fail(
          id ?? null,
          MCP_ERROR_CODES.HEADER_MISMATCH,
          `Mcp-Name header "${decodedName.value}" does not match ${method} ${expectedField} "${String(bodyValue ?? '')}"`,
        );
      }
    }
    if (ctx?.routingParamHeaders) {
      const rec = (params && typeof params === 'object' && !Array.isArray(params) ? params : {}) as Record<string, unknown>;
      const usesNestedArguments = method === 'tools/call' || method === 'prompts/get';
      const nestedArgs = rec['arguments'] && typeof rec['arguments'] === 'object' && !Array.isArray(rec['arguments'])
        ? (rec['arguments'] as Record<string, unknown>)
        : undefined;
      const targetObj = usesNestedArguments ? nestedArgs : rec;
      const lookupParam = (
        obj: Record<string, unknown> | undefined,
        key: string,
      ): { readonly status: 'found'; readonly value: unknown } | { readonly status: 'missing' } | { readonly status: 'ambiguous' } => {
        if (!obj) return { status: 'missing' };
        const lower = key.toLowerCase();
        let matchedKey: string | undefined;
        for (const candidate of Object.keys(obj)) {
          if (candidate.toLowerCase() === lower) {
            if (matchedKey !== undefined) return { status: 'ambiguous' };
            matchedKey = candidate;
          }
        }
        return matchedKey !== undefined
          ? { status: 'found', value: obj[matchedKey] }
          : { status: 'missing' };
      };
      for (const [paramKey, rawVal] of Object.entries(ctx.routingParamHeaders)) {
        const decodedVal = tryDecodeMcpRoutingHeaderValue(rawVal);
        if (!decodedVal.ok) {
          return this.fail(
            id ?? null,
            MCP_ERROR_CODES.HEADER_MISMATCH,
            `Mcp-Param-${paramKey} header is invalid: ${decodedVal.reason}`,
          );
        }
        const resolved = lookupParam(targetObj, paramKey);
        if (resolved.status !== 'found') {
          return this.fail(
            id ?? null,
            MCP_ERROR_CODES.HEADER_MISMATCH,
            resolved.status === 'ambiguous'
              ? `Mcp-Param-${paramKey} header matches multiple case-colliding JSON-RPC parameters`
              : `Mcp-Param-${paramKey} header does not match JSON-RPC parameter`,
          );
        }
        const actual = resolved.value;
        const actualStr = typeof actual === 'string'
          ? actual
          : typeof actual === 'number' || typeof actual === 'boolean' || isLongNumber(actual)
            ? idText(actual)
            : undefined;
        if (actualStr === undefined || actualStr !== decodedVal.value) {
          return this.fail(
            id ?? null,
            MCP_ERROR_CODES.HEADER_MISMATCH,
            `Mcp-Param-${paramKey} header does not match JSON-RPC parameter`,
          );
        }
      }
    }

    if (method === 'notifications/initialized') {
      return undefined;
    }

    if (method === 'notifications/cancelled') {
      const rec = (params && typeof params === 'object' ? params : {}) as { requestId?: unknown };
      if (rec.requestId !== undefined && rec.requestId !== null) {
        const key = `${ctx?.sessionId ?? this.defaultSessionId}::${idText(rec.requestId)}`;
        const controller = this.inFlightCalls.get(key);
        if (controller) {
          controller.abort();
          if (this.inFlightCalls.get(key) === controller) {
            this.inFlightCalls.delete(key);
          }
        }
      }
      return undefined;
    }

    if (method === 'server/discover') {
      return this.ok(id, {
        protocolVersion: LATEST_MCP_PROTOCOL_VERSION,
        supportedProtocolVersions: MCP_PROTOCOL_VERSIONS,
        capabilities: this.capabilitiesPayload(),
        serverInfo: this.serverInfoPayload(),
      });
    }

    if (method === 'initialize') {
      const rec = (params && typeof params === 'object' ? params : {}) as { protocolVersion?: unknown };
      const requested = typeof rec.protocolVersion === 'string' ? rec.protocolVersion : DEFAULT_LEGACY_HANDSHAKE_VERSION;
      let negotiated: McpProtocolVersion = DEFAULT_LEGACY_HANDSHAKE_VERSION;
      if (isSupportedMcpProtocolVersion(requested)) {
        negotiated = requested;
      } else if (typeof rec.protocolVersion === 'string') {
        // Negotiate back to our latest legacy handshake version (per MCP spec) unless clearly invalid empty string
        if (!requested.trim()) {
          return this.fail(id, MCP_ERROR_CODES.UNSUPPORTED_PROTOCOL_VERSION, 'Empty protocolVersion', {
            supported: MCP_PROTOCOL_VERSIONS,
          });
        }
        negotiated = DEFAULT_LEGACY_HANDSHAKE_VERSION;
      }
      return this.ok(id, {
        protocolVersion: negotiated,
        capabilities: this.capabilitiesPayload(),
        serverInfo: this.serverInfoPayload(),
      });
    }

    if (method === 'ping') {
      return this.ok(id, {});
    }

    if (method === 'prompts/list') {
      const prompts = [...this.promptsByName.values()].map((p) => ({
        name: p.name,
        ...(p.description ? { description: p.description } : {}),
        ...(p.arguments ? { arguments: p.arguments } : {}),
      }));
      return this.ok(id, { prompts });
    }

    if (method === 'prompts/get') {
      const rec = (params && typeof params === 'object' ? params : {}) as { name?: unknown; arguments?: unknown };
      const name = typeof rec.name === 'string' ? rec.name : '';
      const prompt = name ? this.promptsByName.get(name) : undefined;
      if (!prompt) {
        return this.fail(id, MCP_ERROR_CODES.INVALID_PARAMS, `Unknown prompt: ${name}`);
      }
      const args: Record<string, string> = {};
      if (rec.arguments && typeof rec.arguments === 'object' && !Array.isArray(rec.arguments)) {
        for (const [k, v] of Object.entries(rec.arguments as Record<string, unknown>)) {
          if (typeof v === 'string') args[k] = v;
        }
      }
      try {
        const res = await prompt.get(args);
        return this.ok(id, {
          ...(res.description ? { description: res.description } : {}),
          messages: res.messages.map((m) => ({ role: m.role, content: { type: m.content.type, text: m.content.text } })),
        });
      } catch (err) {
        return this.fail(id, MCP_ERROR_CODES.INTERNAL_ERROR, `Prompt error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (method === 'resources/list') {
      const resources = [...this.resourcesByUri.values()].map((r) => ({
        uri: r.uri,
        name: r.name,
        ...(r.description ? { description: r.description } : {}),
        ...(r.mimeType ? { mimeType: r.mimeType } : {}),
      }));
      return this.ok(id, { resources });
    }

    if (method === 'resources/templates/list') {
      return this.ok(id, { resourceTemplates: [...(this.options.resourceTemplates ?? [])] });
    }

    if (method === 'resources/read') {
      const rec = (params && typeof params === 'object' ? params : {}) as { uri?: unknown };
      const uri = typeof rec.uri === 'string' ? rec.uri : '';
      const resource = uri ? this.resourcesByUri.get(uri) : undefined;
      if (!resource) {
        return this.fail(id, MCP_ERROR_CODES.RESOURCE_NOT_FOUND, `Resource not found: ${uri}`, { uri });
      }
      try {
        const loaded = await resource.read();
        return this.ok(id, {
          contents: [
            {
              uri: loaded.uri,
              ...(loaded.mimeType ? { mimeType: loaded.mimeType } : {}),
              text: loaded.text,
            },
          ],
        });
      } catch (err) {
        return this.fail(id, MCP_ERROR_CODES.INTERNAL_ERROR, `Resource read error: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    if (method === 'tools/list') {
      await this.options.whenToolsAreThere?.(ctx?.signal);
      const tools = this.options.tools.list().map(toolForModels).map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: getToolJsonSchema(t),
      }));
      return this.ok(id, { tools });
    }

    if (method === 'tools/call') {
      const wsResolution = await resolveOperatorWorkspaceRoot(this.options, ctx, method);
      if (!wsResolution.ok) {
        return this.fail(id, wsResolution.code, wsResolution.message);
      }
      const resolvedWorkspaceRoot = wsResolution.workspaceRoot;
      const resolvedAdditionalRoots = wsResolution.additionalWorkspaceRoots;
      const resolvedReadOnlyRoots = wsResolution.readOnlyWorkspaceRoots;
      const resolvedProjectId = wsResolution.projectId;
      const rec = (params && typeof params === 'object' ? params : {}) as { name?: unknown; arguments?: unknown };
      const nameInRegistry = (): string => (typeof rec.name === 'string' ? ownToolName(rec.name, this.options.tools.list().map((t) => t.name)) : '');
      let toolName = nameInRegistry();
      if (toolName && !this.options.tools.get(toolName)) {
        await this.options.whenToolsAreThere?.(ctx?.signal);
        toolName = nameInRegistry();
      }
      const tool = toolName ? this.options.tools.get(toolName) : undefined;
      if (!tool) {
        return this.fail(id, MCP_ERROR_CODES.INVALID_PARAMS, `Unknown tool: ${toolName}`);
      }
      const parsed = parseToolInput(tool.inputSchema, rec.arguments ?? {});
      if (!parsed.success) {
        return this.fail(id, MCP_ERROR_CODES.INVALID_PARAMS, `Invalid arguments for ${tool.name}: ${parsed.error.message}`);
      }
      const sessionId = ctx?.sessionId ?? this.defaultSessionId;
      if (ctx?.signal?.aborted) {
        return this.ok(id, {
          content: [{ type: 'text', text: 'Tool execution aborted' }],
          isError: true,
        });
      }
      let policyIsolateNetwork: boolean | undefined;
      let isReadOnlySession = false;
      if (this.options.policyCheck) {
        try {
          const decision = await this.options.policyCheck({
            toolName: tool.name,
            riskClass: tool.riskClass,
            args: parsed.data,
            sessionId,
            workspaceRoot: resolvedWorkspaceRoot,
            ...(resolvedAdditionalRoots !== undefined ? { additionalWorkspaceRoots: resolvedAdditionalRoots } : {}),
            ...(resolvedReadOnlyRoots !== undefined ? { readOnlyWorkspaceRoots: resolvedReadOnlyRoots } : {}),
            ...(resolvedProjectId !== undefined ? { projectId: resolvedProjectId } : {}),
            temporaryFolders: tool.describeActivity(parsed.data, { sessionId, workspaceRoot: resolvedWorkspaceRoot }).temporaryFolders,
          });
          if (!decision.allowed) {
            return this.ok(id, {
              content: [{ type: 'text', text: decision.reason ?? `Tool "${tool.name}" denied by policy` }],
              isError: true,
            });
          }
          policyIsolateNetwork = decision.isolateNetwork;
          isReadOnlySession = decision.isReadOnlySession === true;
        } catch (err) {
          return this.ok(id, {
            content: [{ type: 'text', text: `Policy check failed: ${err instanceof Error ? err.message : String(err)}` }],
            isError: true,
          });
        }
      }

      if (ctx?.signal?.aborted) {
        return this.ok(id, {
          content: [{ type: 'text', text: 'Tool execution aborted' }],
          isError: true,
        });
      }

      const callKey = id !== undefined && id !== null ? `${sessionId}::${idText(id)}` : undefined;
      const controller = new AbortController();
      const onCallerAbort = (): void => {
        controller.abort(ctx?.signal?.reason);
      };
      if (ctx?.signal) {
        if (ctx.signal.aborted) {
          controller.abort(ctx.signal.reason);
        } else {
          ctx.signal.addEventListener('abort', onCallerAbort, { once: true });
        }
      }
      let sessionControllers = this.activeSessionControllers.get(sessionId);
      if (!sessionControllers) {
        sessionControllers = new Set();
        this.activeSessionControllers.set(sessionId, sessionControllers);
      }
      sessionControllers.add(controller);
      if (callKey) this.inFlightCalls.set(callKey, controller);
      try {
        const requireOsContainment =
          typeof this.options.requireOsContainment === 'function'
            ? this.options.requireOsContainment()
            : this.options.requireOsContainment;
        const out = await tool.execute(parsed.data, {
          sessionId,
          workspaceRoot: resolvedWorkspaceRoot,
          ...(resolvedAdditionalRoots !== undefined ? { additionalWorkspaceRoots: resolvedAdditionalRoots } : {}),
          ...(resolvedReadOnlyRoots !== undefined ? { readOnlyWorkspaceRoots: resolvedReadOnlyRoots } : {}),
          ...(isReadOnlySession ? { isReadOnlySession: true } : {}),
          signal: controller.signal,
          ...(this.options.exposure ? { exposure: this.options.exposure } : {}),
          ...(this.options.taintLedger ? { taintLedger: this.options.taintLedger } : {}),
          ...(this.options.judgmentPort ? { judgmentPort: this.options.judgmentPort } : {}),
          ...(requireOsContainment ? { requireOsContainment: true } : {}),
          ...(policyIsolateNetwork !== undefined ? { isolateNetwork: policyIsolateNetwork } : {}),
        });
        if (this.options.onToolResult) {
          await this.options.onToolResult({
            sessionId,
            toolName: tool.name,
            args: parsed.data,
            result: out,
            workspaceRoot: resolvedWorkspaceRoot,
            ...(resolvedAdditionalRoots !== undefined ? { additionalWorkspaceRoots: resolvedAdditionalRoots } : {}),
            ...(resolvedReadOnlyRoots !== undefined ? { readOnlyWorkspaceRoots: resolvedReadOnlyRoots } : {}),
            ...(resolvedProjectId !== undefined ? { projectId: resolvedProjectId } : {}),
          });
        }
        const content: Array<Record<string, unknown>> = [
          { type: 'text', text: out.ok ? out.output : toolFailureText(tool.name, out) },
          ...await mcpFiles(out, controller.signal),
        ];
        return this.ok(id, { content, isError: !out.ok });
      } catch (err) {
        return this.ok(id, { content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }], isError: true });
      } finally {
        ctx?.signal?.removeEventListener('abort', onCallerAbort);
        const liveSet = this.activeSessionControllers.get(sessionId);
        if (liveSet) {
          liveSet.delete(controller);
          if (liveSet.size === 0) {
            this.activeSessionControllers.delete(sessionId);
          }
        }
        if (callKey && this.inFlightCalls.get(callKey) === controller) {
          this.inFlightCalls.delete(callKey);
        }
      }
    }

    return this.fail(id, MCP_ERROR_CODES.METHOD_NOT_FOUND, `Method not found: ${method}`);
  }
}

/**
 * Newline-delimited JSON-RPC 2.0 MCP stdio server backed by `OperatorMcpServer`.
 */
export class McpStdioServer {
  readonly core: OperatorMcpServer;
  private readonly maxLineChars: number;

  constructor(private readonly options: McpStdioServerOptions) {
    this.core = new OperatorMcpServer(options);
    this.maxLineChars = options.maxLineChars ?? DEFAULT_MAX_MCP_LINE_CHARS;
  }

  async handleLine(rawLine: string): Promise<void> {
    if (rawLine.length > this.maxLineChars) {
      this.options.writeLine(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: MCP_ERROR_CODES.INVALID_REQUEST, message: `Line exceeds ${this.maxLineChars} character limit` },
        }),
      );
      return;
    }
    const line = rawLine.trim();
    if (!line) return;
    let parsed: unknown;
    try {
      parsed = parseJsonExactly(line);
    } catch {
      this.options.writeLine(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }),
      );
      return;
    }
    const res = await this.core.handleMessage(parsed);
    if (res) {
      this.options.writeLine(JSON.stringify(res));
    }
  }
}

/**
 * Serve newline-delimited JSON-RPC over a ReadableStream with concurrent line dispatch.
 */
export async function serveOperatorMcp(
  input: ReadableStream<Uint8Array>,
  options: McpStdioServerOptions,
): Promise<void> {
  const server = new McpStdioServer(options);
  const maxChars = options.maxLineChars ?? DEFAULT_MAX_MCP_LINE_CHARS;
  const reader = input.getReader();
  const decoder = new TextDecoder();
  let buf = '';
  let discardUntilNewline = false;
  const pending = new Set<Promise<void>>();
  let dispatchError: unknown;
  let hasDispatchError = false;

  const dispatch = (line: string): void => {
    const p = server
      .handleLine(line)
      .catch((err: unknown) => {
        if (!hasDispatchError) {
          hasDispatchError = true;
          dispatchError = err;
        }
        server.core.abortAll();
      })
      .finally(() => pending.delete(p));
    pending.add(p);
  };

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      buf += decoder.decode(value, { stream: true });
      while (true) {
        if (discardUntilNewline) {
          const nl = buf.indexOf('\n');
          if (nl === -1) {
            buf = '';
            break;
          }
          buf = buf.slice(nl + 1);
          discardUntilNewline = false;
        }
        const idx = buf.indexOf('\n');
        if (idx === -1) {
          if (buf.length > maxChars) {
            options.writeLine(
              JSON.stringify({
                jsonrpc: '2.0',
                id: null,
                error: { code: MCP_ERROR_CODES.INVALID_REQUEST, message: `Line exceeds ${maxChars} character limit` },
              }),
            );
            buf = '';
            discardUntilNewline = true;
          }
          break;
        }
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        dispatch(line);
      }
    }
    buf += decoder.decode();
    if (!discardUntilNewline && buf.trim()) dispatch(buf);
    await Promise.allSettled([...pending]);
    if (hasDispatchError) {
      throw dispatchError;
    }
  } catch (err) {
    server.core.abortAll();
    await Promise.allSettled([...pending]);
    throw err;
  } finally {
    reader.releaseLock();
  }
}

export interface UniversalHttpMcpOptions extends OperatorMcpServerOptions {
  /** Allowed Host header values (without port) or full `host:port`; defaults to loopback hosts. */
  readonly allowedHosts?: readonly string[] | undefined;
  /** Optional dynamic Host header validator; falls back to `allowedHosts`/loopback checks when omitted. */
  readonly isAllowedHost?: ((hostHeader: string | null) => boolean) | undefined;
  /** Allowed Origin header values (e.g. `http://localhost:3000`); defaults to loopback origins when Origin is present. */
  readonly allowedOrigins?: readonly string[] | undefined;
  /** Optional dynamic Origin header validator; falls back to `allowedOrigins`/loopback checks when omitted. */
  readonly isAllowedOrigin?: ((originHeader: string | null) => boolean) | undefined;
  /** Optional owner-key resolver for multi-user/auth session isolation (return undefined -> 401). */
  readonly resolveOwnerKey?: ((req: Request) => Promise<string | undefined> | string | undefined) | undefined;
  /** Optional dynamic HTTP workspace resolver for per-session pinning & per-request validation. */
  readonly resolveHttpWorkspaceRoot?: McpHttpWorkspaceResolver | undefined;
  /** Optional live authorization check re-run after async request body reads and before dispatching MCP handlers (return false -> 401). */
  readonly isRequestStillAuthorized?: ((req: Request) => Promise<boolean> | boolean) | undefined;
  /** Optional live liveness check evaluated before every SSE frame enqueue and keepalive tick (return false -> close stream synchronously). */
  readonly isStreamAlive?: ((req: Request) => boolean) | undefined;
  /** Optional callback invoked whenever an MCP SSE stream closes (server-initiated, TTL eviction, HWM drop, or client cancel). */
  readonly onStreamClose?: ((req: Request) => void) | undefined;
  readonly maxBodyBytes?: number | undefined;
  readonly maxBatchSize?: number | undefined;
  readonly maxSessions?: number | undefined;
  readonly maxStreams?: number | undefined;
  readonly maxStreamsPerSession?: number | undefined;
  readonly sessionTtlMs?: number | undefined;
  readonly maxReplayEvents?: number | undefined;
  readonly sseHighWaterMark?: number | undefined;
  readonly keepaliveIntervalMs?: number | undefined;
  readonly now?: (() => number) | undefined;
}

interface SseStreamHandle {
  readonly prefix: string;
  readonly enqueue: (frame: string) => boolean;
  readonly close: () => void;
}

interface ReplayEvent {
  readonly id: string;
  readonly seq: number;
  readonly frame: string;
}

interface HttpMcpSession {
  readonly id: string;
  readonly ownerKey: string;
  readonly isLegacy: boolean;
  protocolVersion: McpProtocolVersion;
  lastActiveAt: number;
  /** Messages it is being answered right now. */
  running: number;
  pinnedWorkspaceRoot?: string | undefined;
  pinnedProjectId?: string | undefined;
  readonly streams: Set<SseStreamHandle>;
  readonly replayByPrefix: Map<string, ReplayEvent[]>;
  nextEventSeq: number;
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

function extractHostHeaderHostname(hostHeader: string): string | null {
  const trimmed = hostHeader.trim().toLowerCase();
  if (!trimmed || /[\s@/\\?#]/.test(trimmed)) return null;
  if (trimmed.startsWith('[')) {
    const close = trimmed.indexOf(']');
    if (close === -1) return null;
    const host = trimmed.slice(0, close + 1);
    const rest = trimmed.slice(close + 1);
    if (rest.length > 0) {
      if (!/^:\d{1,5}$/.test(rest)) return null;
      const port = Number.parseInt(rest.slice(1), 10);
      if (port < 1 || port > 65535) return null;
    }
    return host;
  }
  const firstColon = trimmed.indexOf(':');
  if (firstColon === -1) return trimmed;
  if (trimmed.indexOf(':', firstColon + 1) !== -1) return null;
  const portStr = trimmed.slice(firstColon + 1);
  if (!/^\d{1,5}$/.test(portStr)) return null;
  const port = Number.parseInt(portStr, 10);
  if (port < 1 || port > 65535) return null;
  return trimmed.slice(0, firstColon) || null;
}

function isAllowedHost(hostHeader: string | null, allowedHosts?: readonly string[]): boolean {
  if (!hostHeader) return false;
  const hostOnly = extractHostHeaderHostname(hostHeader);
  if (!hostOnly) return false;
  const normalizedFull = hostHeader.trim().toLowerCase();
  if (allowedHosts && allowedHosts.length > 0) {
    return allowedHosts.some((h) => h.toLowerCase() === normalizedFull || h.toLowerCase() === hostOnly);
  }
  return LOOPBACK_HOSTS.has(hostOnly);
}

function isAllowedOrigin(originHeader: string | null, allowedOrigins?: readonly string[]): boolean {
  if (originHeader === null) return true;
  const trimmed = originHeader.trim();
  if (!trimmed || trimmed.toLowerCase() === 'null') return false;
  if (allowedOrigins && allowedOrigins.length > 0) {
    return allowedOrigins.includes(trimmed);
  }
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const hostname = u.hostname.toLowerCase();
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '[::1]' || hostname === '::1';
  } catch {
    return false;
  }
}

function acceptPrefersSse(acceptHeader: string | null): boolean {
  if (!acceptHeader) return false;
  let sseQ = -1;
  let jsonQ = -1;
  for (const part of acceptHeader.split(',')) {
    const pieces = part.trim().split(';').map((s) => s.trim());
    const media = (pieces[0] ?? '').toLowerCase();
    let q = 1;
    for (const p of pieces.slice(1)) {
      if (p.startsWith('q=')) {
        const parsed = Number(p.slice(2));
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (media === 'text/event-stream') sseQ = Math.max(sseQ, q);
    else if (media === 'application/json') jsonQ = Math.max(jsonQ, q);
  }
  return sseQ > 0 && sseQ > jsonQ;
}

function acceptAllowsSse(acceptHeader: string | null): boolean {
  if (!acceptHeader) return false;
  for (const part of acceptHeader.split(',')) {
    const pieces = part.trim().split(';').map((s) => s.trim());
    const media = (pieces[0] ?? '').toLowerCase();
    let q = 1;
    for (const p of pieces.slice(1)) {
      if (p.startsWith('q=')) {
        const parsed = Number(p.slice(2));
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (media === 'text/event-stream' && q > 0) return true;
  }
  return false;
}

export interface UniversalHttpMcpHandler {
  readonly core: OperatorMcpServer;
  handle(req: Request): Promise<Response>;
  close(): void;
  getActiveSessionCount(): number;
}

/**
 * Universal HTTP MCP handler serving both:
 * - Streamable HTTP (`/mcp`, `/api/mcp`) with `POST`, `GET` standalone SSE + `Last-Event-ID` replay, and `DELETE`
 * - Legacy `2024-11-05` HTTP+SSE (`/mcp/sse` + `/mcp/messages`, `/api/mcp/sse` + `/api/mcp/messages`)
 * with DNS-rebinding (`Host`/`Origin`) defense, optional owner-key isolation, 192-bit session IDs, and strict caps.
 */
export function createUniversalHttpMcpHandler(options: UniversalHttpMcpOptions): UniversalHttpMcpHandler {
  const core = new OperatorMcpServer(options);
  const maxBodyBytes = options.maxBodyBytes ?? MAX_HTTP_MCP_BODY_BYTES;
  const maxBatchSize = options.maxBatchSize ?? MAX_HTTP_MCP_BATCH_SIZE;
  const maxSessions = options.maxSessions ?? 256;
  const maxStreams = options.maxStreams ?? 256;
  const maxStreamsPerSession = options.maxStreamsPerSession ?? 4;
  const sessionTtlMs = options.sessionTtlMs ?? 30 * 60_000;
  const maxReplayEvents = options.maxReplayEvents ?? 128;
  const sseHighWaterMark = options.sseHighWaterMark ?? Math.max(128, maxReplayEvents);
  const keepaliveIntervalMs = options.keepaliveIntervalMs ?? 30_000;
  const nowFn = options.now ?? Date.now;

  const sessions = new Map<string, HttpMcpSession>();
  const allStreams = new Set<SseStreamHandle>();
  const encoder = new TextEncoder();

  // Deterministic owner-scoped stateless session ID so ExposureTracker, UntrustedContentLedger,
  // and `notifications/cancelled` stay consistent across stateless HTTP MCP requests without
  // unbounded per-request session/SQLite growth.
  const resolveStatelessSessionId = (ownerKey: string): string => {
    const ownerHash = createHash('sha256').update(ownerKey).digest('hex').slice(0, 16);
    return `mcp-stateless:${ownerHash}`;
  };

  /** A session with a running call or an open stream is in use, however quiet it is. */
  const isExpired = (session: HttpMcpSession): boolean =>
    session.running === 0 && session.streams.size === 0 && nowFn() - session.lastActiveAt > sessionTtlMs;

  const answer = async (
    session: HttpMcpSession | undefined,
    message: unknown,
    ctx: McpRequestContext,
  ): Promise<JsonRpcResponse | undefined> => {
    if (!session) return core.handleMessage(message, ctx);
    session.running += 1;
    try {
      return await core.handleMessage(message, ctx);
    } finally {
      session.running -= 1;
      session.lastActiveAt = nowFn();
    }
  };

  const evictExpiredSessions = (): void => {
    for (const [id, session] of sessions.entries()) {
      if (isExpired(session)) {
        core.abortSession(id);
        sessions.delete(id);
      }
    }
  };

  const getLiveSession = (
    sid: string | undefined,
    ownerKey: string,
    expectedLegacy?: boolean,
  ): HttpMcpSession | undefined => {
    if (!sid) return undefined;
    const session = sessions.get(sid);
    if (!session) return undefined;
    if (isExpired(session)) {
      core.abortSession(sid);
      sessions.delete(sid);
      return undefined;
    }
    if (session.ownerKey !== ownerKey) return undefined;
    if (expectedLegacy !== undefined && session.isLegacy !== expectedLegacy) return undefined;
    return session;
  };

  const createSession = (ownerKey: string, protocolVersion: McpProtocolVersion, isLegacy = false): HttpMcpSession | undefined => {
    evictExpiredSessions();
    if (sessions.size >= maxSessions) return undefined;
    const id = randomBytes(24).toString('base64url');
    const session: HttpMcpSession = {
      id,
      ownerKey,
      isLegacy,
      protocolVersion,
      lastActiveAt: nowFn(),
      running: 0,
      streams: new Set(),
      replayByPrefix: new Map(),
      nextEventSeq: 1,
    };
    sessions.set(id, session);
    return session;
  };

  const recordReplayEvent = (session: HttpMcpSession, prefix: string, seq: number, frame: string, eventId: string): void => {
    let list = session.replayByPrefix.get(prefix);
    if (list) {
      session.replayByPrefix.delete(prefix);
    } else {
      list = [];
    }
    session.replayByPrefix.set(prefix, list);
    list.push({ id: eventId, seq, frame });
    if (list.length > maxReplayEvents) {
      list.splice(0, list.length - maxReplayEvents);
    }
    while (session.replayByPrefix.size > maxReplayEvents) {
      const oldestPrefix = session.replayByPrefix.keys().next().value;
      if (oldestPrefix === undefined) break;
      session.replayByPrefix.delete(oldestPrefix);
    }
  };

  const openSseResponse = (
    req: Request,
    session: HttpMcpSession,
    prefix: string,
    initialFrames: readonly string[],
    extraHeaders?: Record<string, string>,
    reqSignal?: AbortSignal | undefined,
  ): Response | undefined => {
    evictExpiredSessions();
    if (!sessions.has(session.id)) {
      return undefined;
    }
    if (allStreams.size >= maxStreams || session.streams.size >= maxStreamsPerSession) {
      return undefined;
    }
    let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
    let keepaliveTimer: ReturnType<typeof setInterval> | undefined;
    let closed = false;
    let initialIdx = 0;
    const onReqAbort = (): void => {
      handle.close();
    };

    const flushInitialFrames = (): void => {
      if (closed || !controllerRef) return;
      while (initialIdx < initialFrames.length && !closed) {
        if ((controllerRef.desiredSize ?? 1) <= 0) break;
        const frame = initialFrames[initialIdx]!;
        initialIdx += 1;
        try {
          controllerRef.enqueue(encoder.encode(frame));
        } catch {
          handle.close();
          return;
        }
      }
    };

    const handle: SseStreamHandle = {
      prefix,
      enqueue: (frame: string): boolean => {
        if (closed || !controllerRef) return false;
        if (options.isStreamAlive && !options.isStreamAlive(req)) {
          handle.close();
          return false;
        }
        flushInitialFrames();
        if (closed || !controllerRef) return false;
        if ((controllerRef.desiredSize ?? 1) <= 0) {
          handle.close();
          return false;
        }
        try {
          controllerRef.enqueue(encoder.encode(frame));
          return true;
        } catch {
          handle.close();
          return false;
        }
      },
      close: (): void => {
        if (closed) return;
        closed = true;
        if (keepaliveTimer) clearInterval(keepaliveTimer);
        reqSignal?.removeEventListener('abort', onReqAbort);
        session.streams.delete(handle);
        session.lastActiveAt = nowFn();
        allStreams.delete(handle);
        if (session.isLegacy) {
          core.abortSession(session.id);
          sessions.delete(session.id);
        }
        try { controllerRef?.close(); } catch { /* already closed */ }
        try { options.onStreamClose?.(req); } catch { /* observer never breaks stream teardown */ }
      },
    };

    if (reqSignal) {
      if (reqSignal.aborted) {
        handle.close();
      } else {
        reqSignal.addEventListener('abort', onReqAbort, { once: true });
      }
    }

    const stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          controllerRef = controller;
          if (closed) {
            try { controller.close(); } catch { /* already closed */ }
            return;
          }
          if (options.isStreamAlive && !options.isStreamAlive(req)) {
            handle.close();
            return;
          }
          session.streams.add(handle);
          allStreams.add(handle);
          flushInitialFrames();
          if (closed) return;
          keepaliveTimer = setInterval(() => {
            evictExpiredSessions();
            if (closed || !sessions.has(session.id)) {
              handle.close();
              return;
            }
            if (options.isStreamAlive && !options.isStreamAlive(req)) {
              handle.close();
              return;
            }
            handle.enqueue(': keepalive\n\n');
          }, keepaliveIntervalMs);
          unrefTimer(keepaliveTimer);
        },
        pull: () => {
          flushInitialFrames();
        },
        cancel: () => {
          handle.close();
        },
      },
      new CountQueuingStrategy({ highWaterMark: sseHighWaterMark }),
    );

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'Mcp-Session-Id': session.id,
        ...(extraHeaders ?? {}),
      },
    });
  };

  const handle = async (req: Request): Promise<Response> => {
    // DNS-rebinding defense: Host & Origin checks
    const url = new URL(req.url);
    const hostHeader = req.headers.get('host') ?? (url.host || null);
    const hostAllowed = options.isAllowedHost
      ? options.isAllowedHost(hostHeader)
      : isAllowedHost(hostHeader, options.allowedHosts);
    if (!hostAllowed) {
      return new Response('Forbidden host', { status: 403 });
    }
    const originHeader = req.headers.get('origin');
    const originAllowed = options.isAllowedOrigin
      ? options.isAllowedOrigin(originHeader)
      : isAllowedOrigin(originHeader, options.allowedOrigins);
    if (!originAllowed) {
      return new Response('Forbidden origin', { status: 403 });
    }

    let ownerKey = 'default';
    if (options.resolveOwnerKey) {
      const resolved = await options.resolveOwnerKey(req);
      if (!resolved) return new Response('Unauthorized', { status: 401 });
      ownerKey = resolved;
    }
    if (options.isRequestStillAuthorized) {
      const authorized = await options.isRequestStillAuthorized(req);
      if (!authorized) return new Response('Unauthorized', { status: 401 });
    }

    const recheckRequestAuthorization = async (): Promise<boolean> => {
      if (options.resolveOwnerKey) {
        const liveOwnerKey = await options.resolveOwnerKey(req);
        if (!liveOwnerKey || liveOwnerKey !== ownerKey) return false;
      }
      if (options.isRequestStillAuthorized) {
        const stillAuthorized = await options.isRequestStillAuthorized(req);
        if (!stillAuthorized) return false;
      }
      return true;
    };

    // Collapse repeated leading slashes so `event: endpoint` can never emit protocol-relative `//host/...`
    const trimmedPath = url.pathname.replace(/^\/+/, '').replace(/\/+$/, '');
    const pathname = trimmedPath ? `/${trimmedPath}` : '/';
    const isLegacySse = pathname.endsWith('/sse');
    const isLegacyMessages = pathname.endsWith('/messages');

    const resolveHttpWorkspace = (method: string | undefined, session?: HttpMcpSession) =>
      resolveHttpMcpWorkspaceForRequest({
        req,
        method,
        session,
        resolveHttpWorkspaceRoot: options.resolveHttpWorkspaceRoot,
      });

    // Legacy 2024-11-05 HTTP+SSE: GET .../sse
    if (isLegacySse) {
      if (req.method !== 'GET') return new Response('Method Not Allowed', { status: 405 });
      const session = createSession(ownerKey, '2024-11-05', true);
      if (!session) return new Response('Too Many Sessions', { status: 503 });
      await resolveHttpWorkspace('initialize', session);
      const baseSegment = pathname.slice(0, -4).replace(/^\/+/, '');
      const messagesPath = `${baseSegment ? `/${baseSegment}` : ''}/messages?sessionId=${encodeURIComponent(session.id)}`;
      const sseResp = openSseResponse(req, session, 'legacy', [`event: endpoint\ndata: ${messagesPath}\n\n`], undefined, req.signal);
      if (!sseResp) {
        sessions.delete(session.id);
        return new Response('Too Many Streams', { status: 503 });
      }
      return sseResp;
    }

    // Legacy 2024-11-05 HTTP+SSE: POST .../messages?sessionId=<id>
    if (isLegacyMessages) {
      if (req.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });
      const sid = validateMcpSessionId(url.searchParams.get('sessionId'));
      const session = getLiveSession(sid, ownerKey, true);
      if (!session) {
        return new Response('Unknown session', { status: 404 });
      }
      session.lastActiveAt = nowFn();
      const bodyResult = await readBoundedRequestBody(req, maxBodyBytes);
      if (bodyResult.status === 'aborted') return new Response('Client Closed Request', { status: 499 });
      if (bodyResult.status === 'too-large') return new Response('Payload Too Large', { status: 413 });
      if (bodyResult.status === 'error') {
        return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Failed to read request body' } }, { status: 400 });
      }
      const bodyText = bodyResult.text;
      if (!(await recheckRequestAuthorization())) {
        return new Response('Unauthorized', { status: 401 });
      }
      const liveSession = getLiveSession(sid, ownerKey, true);
      if (!liveSession) {
        return new Response('Unknown session', { status: 404 });
      }
      liveSession.lastActiveAt = nowFn();
      let parsed: unknown;
      try {
        parsed = parseJsonExactly(bodyText);
      } catch {
        return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, { status: 400 });
      }
      if (Array.isArray(parsed)) {
        if (parsed.length === 0 || parsed.length > maxBatchSize) {
          return Response.json(
            { jsonrpc: '2.0', id: null, error: { code: MCP_ERROR_CODES.INVALID_REQUEST, message: `Batch size must be between 1 and ${maxBatchSize}` } },
            { status: 400 },
          );
        }
        const batchResult = await runHttpMcpWorkspaceBatch({
          items: parsed,
          req,
          sessionId: liveSession.id,
          getSession: () => getLiveSession(sid, ownerKey, true) ?? null,
          touchSession: (s) => {
            const live = sessions.get(s.id);
            if (live) live.lastActiveAt = nowFn();
          },
          recheckAuth: recheckRequestAuthorization,
          resolveHttpWorkspaceRoot: options.resolveHttpWorkspaceRoot,
          handleMessage: (item, ctx) => answer(liveSession, item, ctx),
          sessionMissingResponse: () => new Response('Unknown session', { status: 404 }),
        });
        if (batchResult.status === 'response') return batchResult.response;
        if (batchResult.replies.length > 0 && sessions.has(liveSession.id)) {
          const frame = `event: message\ndata: ${JSON.stringify(batchResult.replies)}\n\n`;
          for (const stream of [...liveSession.streams]) stream.enqueue(frame);
        }
        return new Response(null, { status: 202 });
      }
      const wsOutcome = await resolveHttpWorkspace(extractJsonRpcMethod(parsed), liveSession);
      if (wsOutcome.action === 'reject') {
        return buildWorkspaceRejectionResponse(extractJsonRpcId(parsed), wsOutcome.code, wsOutcome.message, wsOutcome.httpStatus);
      }
      const reply = await answer(
        liveSession,
        parsed,
        withResolvedWorkspaceContext({ sessionId: liveSession.id, signal: req.signal }, wsOutcome),
      );
      if (!(await recheckRequestAuthorization())) {
        return new Response('Unauthorized', { status: 401 });
      }
      if (reply && sessions.has(liveSession.id)) {
        const frame = `event: message\ndata: ${JSON.stringify(reply)}\n\n`;
        for (const stream of [...liveSession.streams]) {
          stream.enqueue(frame);
        }
      }
      return new Response(null, { status: 202 });
    }

    const unsupportedVersionResponse = (ver: string): Response =>
      Response.json(
        {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: MCP_ERROR_CODES.UNSUPPORTED_PROTOCOL_VERSION,
            message: `Unsupported MCP-Protocol-Version: ${ver}`,
            data: { supported: MCP_PROTOCOL_VERSIONS },
          },
        },
        { status: 400 },
      );

    const versionMismatchResponse = (headerVer: string, sessionVer: McpProtocolVersion): Response =>
      Response.json(
        {
          jsonrpc: '2.0',
          id: null,
          error: {
            code: MCP_ERROR_CODES.HEADER_MISMATCH,
            message: `MCP-Protocol-Version header "${headerVer}" does not match session protocolVersion "${sessionVer}"`,
          },
        },
        { status: 400 },
      );

    // Streamable HTTP: DELETE
    if (req.method === 'DELETE') {
      const verHdr = req.headers.get('mcp-protocol-version')?.trim() || undefined;
      if (verHdr && !isSupportedMcpProtocolVersion(verHdr)) {
        return unsupportedVersionResponse(verHdr);
      }
      const sid = validateMcpSessionId(req.headers.get('mcp-session-id'));
      const session = getLiveSession(sid, ownerKey, false);
      if (!session) {
        return new Response('Session Not Found', { status: 404 });
      }
      if (verHdr && verHdr !== session.protocolVersion) {
        return versionMismatchResponse(verHdr, session.protocolVersion);
      }
      core.abortSession(session.id);
      for (const s of [...session.streams]) s.close();
      sessions.delete(session.id);
      return new Response(null, { status: 204 });
    }

    // Streamable HTTP: GET (standalone SSE + Last-Event-ID replay)
    if (req.method === 'GET') {
      const verHdr = req.headers.get('mcp-protocol-version')?.trim() || undefined;
      if (verHdr && !isSupportedMcpProtocolVersion(verHdr)) {
        return unsupportedVersionResponse(verHdr);
      }
      if (!acceptAllowsSse(req.headers.get('accept'))) {
        return new Response('Accept header must include text/event-stream', { status: 405 });
      }
      const sid = validateMcpSessionId(req.headers.get('mcp-session-id'));
      const session = getLiveSession(sid, ownerKey, false);
      if (!session) {
        return new Response('Session Not Found', { status: 404 });
      }
      if (verHdr && verHdr !== session.protocolVersion) {
        return versionMismatchResponse(verHdr, session.protocolVersion);
      }
      if (session.pinnedWorkspaceRoot !== undefined) {
        const wsOutcome = await resolveHttpWorkspace('sse/stream', session);
        if (wsOutcome.action === 'reject') {
          return buildWorkspaceRejectionResponse(null, wsOutcome.code, wsOutcome.message, wsOutcome.httpStatus, session.id);
        }
      }
      session.lastActiveAt = nowFn();
      const lastEventId = req.headers.get('last-event-id')?.trim();
      let prefix = 'standalone';
      const initialFrames: string[] = [];
      if (lastEventId) {
        const colonIdx = lastEventId.lastIndexOf(':');
        if (colonIdx > 0) {
          prefix = lastEventId.slice(0, colonIdx);
        }
        const history = session.replayByPrefix.get(prefix) ?? [];
        const startIdx = history.findIndex((e) => e.id === lastEventId);
        if (startIdx !== -1) {
          for (const evt of history.slice(startIdx + 1)) {
            initialFrames.push(evt.frame);
          }
        } else if (colonIdx > 0) {
          const seqStr = lastEventId.slice(colonIdx + 1);
          if (/^\d+$/.test(seqStr)) {
            const parsedSeq = Number.parseInt(seqStr, 10);
            if (Number.isSafeInteger(parsedSeq)) {
              for (const evt of history) {
                if (evt.seq > parsedSeq) {
                  initialFrames.push(evt.frame);
                }
              }
            }
          }
        }
      } else {
        initialFrames.push(`id: ${prefix}:0\n\n`);
      }
      const resp = openSseResponse(req, session, prefix, initialFrames, undefined, req.signal);
      if (!resp) return new Response('Too Many Streams', { status: 503 });
      return resp;
    }

    // Streamable HTTP: POST
    if (req.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 });
    }

    const versionHeader = req.headers.get('mcp-protocol-version')?.trim() || undefined;
    if (versionHeader && !isSupportedMcpProtocolVersion(versionHeader)) {
      return unsupportedVersionResponse(versionHeader);
    }

    const bodyResult = await readBoundedRequestBody(req, maxBodyBytes);
    if (bodyResult.status === 'aborted') {
      return new Response('Client Closed Request', { status: 499 });
    }
    if (bodyResult.status === 'too-large') {
      return new Response('Payload Too Large', { status: 413 });
    }
    if (bodyResult.status === 'error') {
      return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Failed to read request body' } }, { status: 400 });
    }
    const bodyText = bodyResult.text;
    if (!(await recheckRequestAuthorization())) {
      return new Response('Unauthorized', { status: 401 });
    }
    let parsed: unknown;
    try {
      parsed = parseJsonExactly(bodyText);
    } catch {
      return Response.json({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } }, { status: 400 });
    }

    const rawRoutingMethod = req.headers.get('mcp-method');
    const routingMethodHeader = rawRoutingMethod !== null ? rawRoutingMethod.trim() : undefined;
    const rawRoutingName = req.headers.get('mcp-name');
    const routingNameHeader = rawRoutingName !== null ? rawRoutingName.trim() : undefined;
    const routingParamHeaders: Record<string, string> = Object.create(null) as Record<string, string>;
    let hasRoutingParams = false;
    req.headers.forEach((value, key) => {
      if (key.toLowerCase().startsWith('mcp-param-')) {
        const paramName = key.slice('mcp-param-'.length);
        if (paramName) {
          routingParamHeaders[paramName] = value.trim();
          hasRoutingParams = true;
        }
      }
    });
    const rawSessionId = req.headers.get('mcp-session-id');

    let session: HttpMcpSession | undefined;
    if (rawSessionId !== null) {
      const validSid = validateMcpSessionId(rawSessionId);
      if (!validSid) return new Response('Invalid Mcp-Session-Id', { status: 400 });
      session = getLiveSession(validSid, ownerKey, false);
      if (!session) {
        return new Response('Session Not Found', { status: 404 });
      }
      session.lastActiveAt = nowFn();
    }

    const isInit =
      !Array.isArray(parsed) && parsed && typeof parsed === 'object' && (parsed as { method?: unknown }).method === 'initialize';

    if (session && versionHeader && versionHeader !== session.protocolVersion && !isInit) {
      return versionMismatchResponse(versionHeader, session.protocolVersion);
    }

    const effectiveVersion: McpProtocolVersion =
      versionHeader && isSupportedMcpProtocolVersion(versionHeader)
        ? versionHeader
        : session?.protocolVersion ?? '2025-03-26';

    if (Array.isArray(parsed)) {
      if (!allowsMcpBatchRequests(effectiveVersion)) {
        return Response.json(
          { jsonrpc: '2.0', id: null, error: { code: MCP_ERROR_CODES.INVALID_REQUEST, message: `Batch requests are not permitted in MCP ${effectiveVersion}` } },
          { status: 400 },
        );
      }
      if (routingMethodHeader !== undefined || routingNameHeader !== undefined || hasRoutingParams) {
        return Response.json(
          {
            jsonrpc: '2.0',
            id: null,
            error: {
              code: MCP_ERROR_CODES.HEADER_MISMATCH,
              message: 'JSON-RPC batch requests are not permitted with Mcp-Method / Mcp-Name / Mcp-Param-* routing headers',
            },
          },
          { status: 400 },
        );
      }
      if (parsed.length === 0 || parsed.length > maxBatchSize) {
        return Response.json(
          { jsonrpc: '2.0', id: null, error: { code: MCP_ERROR_CODES.INVALID_REQUEST, message: `Batch size must be between 1 and ${maxBatchSize}` } },
          { status: 400 },
        );
      }
      const batchSessionId = session?.id ?? resolveStatelessSessionId(ownerKey);
      const batchResult = await runHttpMcpWorkspaceBatch({
        items: parsed,
        req,
        sessionId: batchSessionId,
        protocolVersionHeader: versionHeader,
        getSession: () => (session ? (getLiveSession(session.id, ownerKey, false) ?? null) : undefined),
        touchSession: () => { if (session) session.lastActiveAt = nowFn(); },
        recheckAuth: recheckRequestAuthorization,
        resolveHttpWorkspaceRoot: options.resolveHttpWorkspaceRoot,
        handleMessage: (item, ctx) => answer(session, item, ctx),
        sessionMissingResponse: () => new Response('Session Not Found', { status: 404 }),
        includeSessionIdOnReject: true,
      });
      if (batchResult.status === 'response') return batchResult.response;
      if (batchResult.replies.length === 0) return new Response(null, { status: 202 });
      return Response.json(batchResult.replies, {
        status: 200,
        ...(session && sessions.has(session.id) ? { headers: { 'Mcp-Session-Id': session.id } } : {}),
      });
    }

    let createdSessionForInit = false;
    if (isInit && !session) {
      session = createSession(ownerKey, effectiveVersion);
      if (!session) return new Response('Too Many Sessions', { status: 503 });
      createdSessionForInit = true;
    }

    const wsOutcome = await resolveHttpWorkspace(extractJsonRpcMethod(parsed), session);
    if (wsOutcome.action === 'reject') {
      if (isInit && createdSessionForInit && session) sessions.delete(session.id);
      return buildWorkspaceRejectionResponse(
        extractJsonRpcId(parsed),
        wsOutcome.code,
        wsOutcome.message,
        wsOutcome.httpStatus,
        !createdSessionForInit && session && sessions.has(session.id) ? session.id : undefined,
      );
    }

    const effectiveSessionId = session?.id ?? resolveStatelessSessionId(ownerKey);
    const reply = await answer(
      session,
      parsed,
      withResolvedWorkspaceContext(
        {
          sessionId: effectiveSessionId,
          protocolVersionHeader: versionHeader,
          routingMethodHeader,
          routingNameHeader,
          ...(hasRoutingParams ? { routingParamHeaders } : {}),
          signal: req.signal,
        },
        wsOutcome,
      ),
    );

    if (!(await recheckRequestAuthorization())) {
      if (isInit && createdSessionForInit && session) {
        core.abortSession(session.id);
        sessions.delete(session.id);
      }
      return new Response('Unauthorized', { status: 401 });
    }

    if (isInit && createdSessionForInit && session && (!reply || reply.error)) {
      sessions.delete(session.id);
      session = undefined;
    } else if (isInit && session && sessions.has(session.id) && reply?.result && typeof reply.result === 'object') {
      const negotiated = (reply.result as { protocolVersion?: unknown }).protocolVersion;
      if (typeof negotiated === 'string' && isSupportedMcpProtocolVersion(negotiated)) {
        session.protocolVersion = negotiated;
      }
    }

    const sessionStillLive = Boolean(session && sessions.has(session.id));

    if (!reply) {
      return new Response(null, {
        status: 202,
        ...(sessionStillLive && session ? { headers: { 'Mcp-Session-Id': session.id } } : {}),
      });
    }

    if (acceptPrefersSse(req.headers.get('accept'))) {
      const postPrefix = `post-${randomBytes(6).toString('hex')}`;
      const seq = sessionStillLive && session ? session.nextEventSeq++ : 1;
      const eventId = `${postPrefix}:${seq}`;
      const frame = `id: ${eventId}\nevent: message\ndata: ${JSON.stringify(reply)}\n\n`;
      if (sessionStillLive && session) {
        recordReplayEvent(session, postPrefix, seq, frame, eventId);
      }
      return new Response(frame, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          ...(sessionStillLive && session ? { 'Mcp-Session-Id': session.id } : {}),
        },
      });
    }

    return Response.json(reply, {
      status: 200,
      ...(sessionStillLive && session ? { headers: { 'Mcp-Session-Id': session.id } } : {}),
    });
  };

  return {
    core,
    handle,
    close: () => {
      core.abortAll();
      for (const s of [...allStreams]) s.close();
      sessions.clear();
    },
    getActiveSessionCount: () => {
      evictExpiredSessions();
      return sessions.size;
    },
  };
}
