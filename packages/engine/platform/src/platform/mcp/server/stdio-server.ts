/**
 * mcp/server/stdio-server.ts
 *
 * A minimal, dependency-free Model Context Protocol server that speaks JSON-RPC
 * 2.0 over a newline-delimited stream (stdio is the local-first default). It
 * exposes the GoodVibes operator surface as MCP tools (tool-definitions.ts) and
 * dispatches every tools/call through an injected invoker, so the transport that
 * reaches the daemon is the consumer's choice, the operator client, an
 * in-process handler, anything, and this module stays pure protocol plumbing.
 *
 * Implemented against the protocol directly rather than pulling in an MCP platform
 * dependency: the surface is small (initialize / tools/list / tools/call /
 * ping), and keeping it in-tree preserves the repo's dependency and audit
 * discipline.
 */
import { formatRefusal, readRefusal } from '@goodvibes/engine/errors';
import {
  MCP_ERROR_UNSUPPORTED_PROTOCOL_VERSION,
  META_PROTOCOL_VERSION,
} from '../protocol.js';
import type { McpToolDefinition, OperatorMcpToolSet } from './tool-definitions.js';

/** The default MCP protocol version this server advertises when the client sends none. */
export const DEFAULT_MCP_PROTOCOL_VERSION = '2025-06-18';

/** Handshake-era revisions (2024-11-05, 2025-03-26, 2025-06-18, 2025-11-25) and stateless 2026-07-28 whose tools, prompts and resources shapes this server implements. */
export const SERVED_MCP_PROTOCOL_VERSIONS: readonly string[] = [
  '2024-11-05',
  '2025-03-26',
  '2025-06-18',
  '2025-11-25',
  '2026-07-28',
];

const SERVED_PROTOCOL_VERSIONS: ReadonlySet<string> = new Set(SERVED_MCP_PROTOCOL_VERSIONS);

/** Emits a server-initiated JSON-RPC notification during a request (e.g. `notifications/progress`). */
export type OperatorMcpNotificationEmitter = (
  method: string,
  params?: Record<string, unknown>,
) => void;

export interface OperatorMcpInvokeOptions {
  readonly signal: AbortSignal;
  readonly notify?: OperatorMcpNotificationEmitter | undefined;
}

export interface OperatorMcpRequestContext {
  readonly notify?: OperatorMcpNotificationEmitter | undefined;
}

/**
 * Invokes an operator method by id with a params object, returning its result.
 * `signal` aborts when the client cancels the call.
 */
export type OperatorMcpInvoker = (
  methodId: string,
  input: Record<string, unknown>,
  options: OperatorMcpInvokeOptions,
) => unknown | Promise<unknown>;

export interface OperatorMcpServerInfo {
  readonly name: string;
  readonly version: string;
}

export interface McpPromptArgument {
  readonly name: string;
  readonly description?: string | undefined;
  readonly required?: boolean | undefined;
}

export interface McpPromptDefinition {
  readonly name: string;
  readonly description?: string | undefined;
  readonly arguments?: readonly McpPromptArgument[] | undefined;
}

export interface McpPromptMessage {
  readonly role: 'user' | 'assistant';
  readonly content: { readonly type: 'text'; readonly text: string };
}

export interface McpPromptGetResult {
  readonly description?: string | undefined;
  readonly messages: readonly McpPromptMessage[];
}

export interface OperatorMcpPromptProvider {
  listPrompts(): readonly McpPromptDefinition[] | Promise<readonly McpPromptDefinition[]>;
  getPrompt(name: string, args: Record<string, string>): McpPromptGetResult | null | Promise<McpPromptGetResult | null>;
}

export interface McpResourceDefinition {
  readonly uri: string;
  readonly name: string;
  readonly description?: string | undefined;
  readonly mimeType?: string | undefined;
}

export interface McpResourceContent {
  readonly uri: string;
  readonly mimeType?: string | undefined;
  readonly text: string;
}

export interface OperatorMcpResourceProvider {
  listResources(): readonly McpResourceDefinition[] | Promise<readonly McpResourceDefinition[]>;
  readResource(uri: string): McpResourceContent | null | Promise<McpResourceContent | null>;
}

export interface OperatorMcpServerOptions {
  readonly toolSet: OperatorMcpToolSet;
  readonly invoke: OperatorMcpInvoker;
  readonly serverInfo?: OperatorMcpServerInfo | undefined;
  readonly instructions?: string | undefined;
  readonly prompts?: OperatorMcpPromptProvider | undefined;
  readonly resources?: OperatorMcpResourceProvider | undefined;
}

export interface JsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id?: string | number | null | undefined;
  readonly method: string;
  readonly params?: Record<string, unknown> | undefined;
}

export interface JsonRpcNotification {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params?: Record<string, unknown> | undefined;
}

export interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: string | number | null;
  readonly result?: unknown;
  readonly error?: { readonly code: number; readonly message: string; readonly data?: unknown };
}

const JSON_RPC_PARSE_ERROR = -32700;
const JSON_RPC_INVALID_REQUEST = -32600;
const JSON_RPC_METHOD_NOT_FOUND = -32601;
const JSON_RPC_INVALID_PARAMS = -32602;
const JSON_RPC_INTERNAL_ERROR = -32603;
const MCP_RESOURCE_NOT_FOUND = -32002;

const DEFAULT_SERVER_INFO: OperatorMcpServerInfo = {
  name: 'goodvibes-operator',
  version: '1.0.0',
};

function wireTool(tool: McpToolDefinition): Record<string, unknown> {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.annotations ? { annotations: tool.annotations } : {}),
  };
}

function errorText(error: unknown): string {
  // A daemon refusal carries what to do next; the caller is an agent that can act on it.
  const refused = readRefusal(error);
  if (refused) return formatRefusal(refused);
  if (error instanceof Error) return error.message;
  return typeof error === 'string' ? error : JSON.stringify(error);
}

/**
 * The protocol core: turns a decoded JSON-RPC message into a response (or null
 * for a notification, which gets none). Transport-agnostic, call it from a
 * stdio loop, a socket, or a test.
 */
export class OperatorMcpServer {
  private readonly toolSet: OperatorMcpToolSet;
  private readonly invoke: OperatorMcpInvoker;
  private readonly serverInfo: OperatorMcpServerInfo;
  private readonly instructions: string | undefined;
  private readonly prompts: OperatorMcpPromptProvider | undefined;
  private readonly resources: OperatorMcpResourceProvider | undefined;
  /** Calls in flight by request id, so `notifications/cancelled` can stop one. */
  private readonly running = new Map<string | number, AbortController>();

  constructor(options: OperatorMcpServerOptions) {
    this.toolSet = options.toolSet;
    this.invoke = options.invoke;
    this.serverInfo = options.serverInfo ?? DEFAULT_SERVER_INFO;
    this.instructions = options.instructions;
    this.prompts = options.prompts;
    this.resources = options.resources;
  }

  /** The MCP tools this server advertises (wire shape). */
  listTools(): Record<string, unknown>[] {
    return this.toolSet.tools.map(wireTool);
  }

  /** Dispatch a tools/call: resolve the tool to its operator method and invoke it. */
  async callTool(
    name: unknown,
    args: unknown,
    signal: AbortSignal = new AbortController().signal,
    notify?: OperatorMcpNotificationEmitter,
  ): Promise<Record<string, unknown>> {
    if (typeof name !== 'string') {
      return this.toolError('tool name must be a string');
    }
    const methodId = this.toolSet.methodIdByToolName.get(name);
    if (!methodId) {
      return this.toolError(`unknown tool: ${name}`);
    }
    const input = args && typeof args === 'object' && !Array.isArray(args)
      ? (args as Record<string, unknown>)
      : {};
    try {
      const result = await this.invoke(methodId, input, notify ? { signal, notify } : { signal });
      return {
        content: [{ type: 'text', text: JSON.stringify(result ?? null) }],
      };
    } catch (error) {
      return this.toolError(errorText(error));
    }
  }

  private toolError(message: string): Record<string, unknown> {
    return { content: [{ type: 'text', text: message }], isError: true };
  }

  private readMetaProtocolVersion(params: Record<string, unknown> | undefined): string | undefined {
    const rawMeta = params?.['_meta'];
    if (!rawMeta || typeof rawMeta !== 'object' || Array.isArray(rawMeta)) return undefined;
    const version = (rawMeta as Record<string, unknown>)[META_PROTOCOL_VERSION];
    return typeof version === 'string' && version.trim().length > 0 ? version.trim() : undefined;
  }

  private initializeResult(params: Record<string, unknown> | undefined, includeSupportedVersions = false): Record<string, unknown> {
    const metaVersion = this.readMetaProtocolVersion(params);
    const requestedVersion = metaVersion ?? params?.protocolVersion;
    // Echo only a version this server implements; otherwise answer with its own, as the specification asks.
    const protocolVersion = typeof requestedVersion === 'string' && SERVED_PROTOCOL_VERSIONS.has(requestedVersion)
      ? requestedVersion : DEFAULT_MCP_PROTOCOL_VERSION;
    const capabilities: Record<string, unknown> = {
      tools: { listChanged: false },
      ...(this.prompts ? { prompts: { listChanged: false } } : {}),
      ...(this.resources ? { resources: { subscribe: false, listChanged: false } } : {}),
    };
    return {
      protocolVersion,
      ...(includeSupportedVersions ? { supportedVersions: [...SERVED_MCP_PROTOCOL_VERSIONS] } : {}),
      capabilities,
      serverInfo: this.serverInfo,
      ...(this.instructions ? { instructions: this.instructions } : {}),
    };
  }

  /** Handle a decoded JSON-RPC request. Returns null for a notification (no id). */
  async handleRequest(
    request: JsonRpcRequest,
    context?: OperatorMcpRequestContext,
  ): Promise<JsonRpcResponse | null> {
    const isNotification = request.id === undefined || request.id === null;
    const id = request.id ?? null;

    // MCP 2026-07-28: honor per-request `_meta['io.modelcontextprotocol/protocolVersion']` and reject unsupported versions with -32022.
    const metaProtoVer = this.readMetaProtocolVersion(request.params);
    if (metaProtoVer !== undefined && !SERVED_PROTOCOL_VERSIONS.has(metaProtoVer)) {
      if (isNotification) return null;
      return {
        jsonrpc: '2.0',
        id,
        error: {
          code: MCP_ERROR_UNSUPPORTED_PROTOCOL_VERSION,
          message: `Unsupported protocol version "${metaProtoVer}".`,
          data: { supported: [...SERVED_MCP_PROTOCOL_VERSIONS] },
        },
      };
    }

    switch (request.method) {
      case 'initialize':
        return isNotification ? null : { jsonrpc: '2.0', id, result: this.initializeResult(request.params, false) };
      case 'server/discover':
        return isNotification ? null : { jsonrpc: '2.0', id, result: this.initializeResult(request.params, true) };
      case 'notifications/initialized':
        return null;
      case 'notifications/cancelled': {
        const requestId = request.params?.requestId;
        if (typeof requestId === 'string' || typeof requestId === 'number') this.running.get(requestId)?.abort();
        return null;
      }
      case 'ping':
        return isNotification ? null : { jsonrpc: '2.0', id, result: {} };
      case 'tools/list':
        return isNotification ? null : { jsonrpc: '2.0', id, result: { tools: this.listTools() } };
      case 'prompts/list': {
        if (isNotification) return null;
        if (!this.prompts) {
          return { jsonrpc: '2.0', id, error: { code: JSON_RPC_METHOD_NOT_FOUND, message: 'prompts not supported' } };
        }
        const prompts = await this.prompts.listPrompts();
        return { jsonrpc: '2.0', id, result: { prompts } };
      }
      case 'prompts/get': {
        if (isNotification) return null;
        if (!this.prompts) {
          return { jsonrpc: '2.0', id, error: { code: JSON_RPC_METHOD_NOT_FOUND, message: 'prompts not supported' } };
        }
        const params = request.params ?? {};
        const promptName = params.name;
        if (typeof promptName !== 'string' || promptName.trim().length === 0) {
          return { jsonrpc: '2.0', id, error: { code: JSON_RPC_INVALID_PARAMS, message: 'prompt name must be a non-empty string' } };
        }
        const rawArgs = params.arguments;
        const promptArgs: Record<string, string> = {};
        if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
          for (const [k, v] of Object.entries(rawArgs as Record<string, unknown>)) {
            if (typeof v === 'string') promptArgs[k] = v;
            else if (v !== undefined && v !== null) promptArgs[k] = String(v);
          }
        }
        const prompt = await this.prompts.getPrompt(promptName, promptArgs);
        if (!prompt) {
          return { jsonrpc: '2.0', id, error: { code: JSON_RPC_INVALID_PARAMS, message: `unknown prompt: ${promptName}` } };
        }
        return { jsonrpc: '2.0', id, result: prompt };
      }
      case 'resources/list': {
        if (isNotification) return null;
        if (!this.resources) {
          return { jsonrpc: '2.0', id, error: { code: JSON_RPC_METHOD_NOT_FOUND, message: 'resources not supported' } };
        }
        const resources = await this.resources.listResources();
        return { jsonrpc: '2.0', id, result: { resources } };
      }
      case 'resources/templates/list': {
        if (isNotification) return null;
        if (!this.resources) {
          return { jsonrpc: '2.0', id, error: { code: JSON_RPC_METHOD_NOT_FOUND, message: 'resources not supported' } };
        }
        return { jsonrpc: '2.0', id, result: { resourceTemplates: [] } };
      }
      case 'resources/read': {
        if (isNotification) return null;
        if (!this.resources) {
          return { jsonrpc: '2.0', id, error: { code: JSON_RPC_METHOD_NOT_FOUND, message: 'resources not supported' } };
        }
        const params = request.params ?? {};
        const uri = params.uri;
        if (typeof uri !== 'string' || uri.trim().length === 0) {
          return { jsonrpc: '2.0', id, error: { code: JSON_RPC_INVALID_PARAMS, message: 'resource uri must be a non-empty string' } };
        }
        const content = await this.resources.readResource(uri);
        if (!content) {
          return {
            jsonrpc: '2.0',
            id,
            error: {
              code: MCP_RESOURCE_NOT_FOUND,
              message: `Resource not found: ${uri}`,
              data: { uri },
            },
          };
        }
        return { jsonrpc: '2.0', id, result: { contents: [content] } };
      }
      case 'tools/call': {
        if (id === null) return null;
        const params = request.params ?? {};
        const call = new AbortController();
        this.running.set(id, call);
        try {
          const result = await this.callTool(params.name, params.arguments, call.signal, context?.notify);
          // A cancelled request gets no response; the client has stopped waiting for one.
          return call.signal.aborted ? null : { jsonrpc: '2.0', id, result };
        } finally {
          if (this.running.get(id) === call) this.running.delete(id);
        }
      }
      default:
        if (isNotification) return null;
        return {
          jsonrpc: '2.0',
          id,
          error: { code: JSON_RPC_METHOD_NOT_FOUND, message: `method not found: ${request.method}` },
        };
    }
  }

  /**
   * Decode one line of newline-delimited JSON-RPC, dispatch it, and return the
   * response line to write (or null for a notification / blank line). A parse
   * failure returns a JSON-RPC parse-error response with a null id.
   */
  async handleLine(line: string): Promise<string | null> {
    const trimmed = line.trim();
    if (trimmed.length === 0) return null;
    let decoded: unknown;
    try {
      decoded = JSON.parse(trimmed);
    } catch {
      return JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: JSON_RPC_PARSE_ERROR, message: 'parse error' },
      } satisfies JsonRpcResponse);
    }
    if (!decoded || typeof decoded !== 'object' || Array.isArray(decoded)) {
      return JSON.stringify({
        jsonrpc: '2.0',
        id: null,
        error: { code: JSON_RPC_INVALID_REQUEST, message: 'invalid request' },
      } satisfies JsonRpcResponse);
    }
    const request = decoded as JsonRpcRequest;
    if (typeof request.method !== 'string') {
      return JSON.stringify({
        jsonrpc: '2.0',
        id: request.id ?? null,
        error: { code: JSON_RPC_INVALID_REQUEST, message: 'missing method' },
      } satisfies JsonRpcResponse);
    }
    try {
      const response = await this.handleRequest(request);
      return response ? JSON.stringify(response) : null;
    } catch (error) {
      return JSON.stringify({
        jsonrpc: '2.0',
        id: request.id ?? null,
        error: { code: JSON_RPC_INTERNAL_ERROR, message: errorText(error) },
      } satisfies JsonRpcResponse);
    }
  }
}

/** A newline-delimited line transport: a source of inbound lines and a sink for outbound ones. */
export interface McpLineTransport {
  readonly lines: AsyncIterable<string>;
  write(line: string): void | Promise<void>;
}

/**
 * Run the server over a line transport until the inbound stream ends. Each
 * inbound line is dispatched; a non-null response line is written back.
 */
export async function serveOperatorMcp(server: OperatorMcpServer, transport: McpLineTransport): Promise<void> {
  // Lines are dispatched without waiting for the previous one, so a long tools/call
  // does not hold up `ping`. Responses carry their request ids and may arrive in any order.
  const inFlight = new Set<Promise<void>>();
  let failure: { readonly error: unknown } | undefined;
  for await (const line of transport.lines) {
    if (failure) break;
    const task: Promise<void> = server.handleLine(line)
      .then(async (response) => { if (response !== null) await transport.write(`${response}\n`); })
      .catch((error: unknown) => { failure ??= { error }; })
      .finally(() => { inFlight.delete(task); });
    inFlight.add(task);
  }
  await Promise.all(inFlight);
  if (failure) throw failure.error;
}

/** A Node-style readable stream that yields string or byte chunks. */
export interface ChunkSource {
  [Symbol.asyncIterator](): AsyncIterator<string | Uint8Array>;
}

/** A Node-style writable stream. */
export interface ChunkSink {
  write(chunk: string): unknown;
}

/** Default upper bound on one inbound JSON-RPC stdio line to fail closed before OOM. */
export const DEFAULT_MAX_MCP_LINE_CHARS = 16 * 1024 * 1024;

/** Turn a byte/string chunk stream into an async iterable of newline-delimited lines. */
export async function* readLines(
  source: ChunkSource,
  maxLineChars: number = DEFAULT_MAX_MCP_LINE_CHARS,
): AsyncIterable<string> {
  if (!Number.isSafeInteger(maxLineChars) || maxLineChars <= 0) {
    throw new RangeError('MCP readLines maxLineChars must be a positive safe integer');
  }
  const decoder = new TextDecoder();
  let buffer = '';
  for await (const chunk of source) {
    buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
    let newlineIndex = buffer.indexOf('\n');
    while (newlineIndex !== -1) {
      if (newlineIndex > maxLineChars) {
        buffer = '';
        throw new Error(`MCP stdio line exceeded ${maxLineChars} characters`);
      }
      yield buffer.slice(0, newlineIndex);
      buffer = buffer.slice(newlineIndex + 1);
      newlineIndex = buffer.indexOf('\n');
    }
    if (buffer.length > maxLineChars) {
      buffer = '';
      throw new Error(`MCP stdio line buffer exceeded ${maxLineChars} characters`);
    }
  }
  buffer += decoder.decode();
  if (buffer.length > maxLineChars) {
    buffer = '';
    throw new Error(`MCP stdio line exceeded ${maxLineChars} characters`);
  }
  if (buffer.trim().length > 0) yield buffer;
}

/** Build a line transport from a Node-style readable/writable pair (e.g. process.stdin/stdout). */
export function createStreamTransport(input: ChunkSource, output: ChunkSink): McpLineTransport {
  return {
    lines: readLines(input),
    write: (line: string) => { output.write(line); },
  };
}
