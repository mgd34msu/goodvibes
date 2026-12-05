/**
 * mcp/server, a local-first Model Context Protocol server that exposes the
 * GoodVibes daemon's operator surface as MCP tools, generated from the operator
 * catalog rather than hand-written, so an external agent tool can drive
 * GoodVibes sessions.
 *
 * - tool-definitions.ts, generate MCP tools from an operator contract manifest.
 * - session-tools.ts    , the first-class session lifecycle tool set.
 * - stdio-server.ts      , the JSON-RPC 2.0 protocol core + a newline-delimited
 *                           (stdio) transport.
 *
 * The transport that reaches the daemon is injected (`OperatorMcpInvoker`), so
 * this module is pure protocol plumbing and carries no transport dependency.
 */
import type { OperatorContractManifest } from '@goodvibes/engine/contracts';
import {
  buildOperatorMcpTools,
  type BuildOperatorMcpToolsOptions,
} from './tool-definitions.js';
import {
  OperatorMcpServer,
  type OperatorMcpInvoker,
  type OperatorMcpPromptProvider,
  type OperatorMcpResourceProvider,
  type OperatorMcpServerInfo,
} from './stdio-server.js';

export {
  AGENT_MCP_TOOL_CATEGORIES,
  buildOperatorMcpTools,
  operatorMethodIdToToolName,
  isFirstClassSessionTool,
  type BuildOperatorMcpToolsOptions,
  type McpToolAnnotations,
  type McpToolDefinition,
  type OperatorMcpToolSet,
} from './tool-definitions.js';
export { CAPABILITY_MCP_INSTRUCTIONS, CAPABILITY_MCP_TOOLS, CAPABILITY_MCP_TOOL_SET } from './capability-tools.js';
export {
  SESSION_LIFECYCLE_TOOLS,
  SESSION_LIFECYCLE_METHOD_IDS,
  isSessionLifecycleMethodId,
  sessionLifecycleRank,
  sessionLifecycleToolFor,
  type SessionLifecycleTool,
} from './session-tools.js';
export {
  OperatorMcpServer,
  serveOperatorMcp,
  readLines,
  createStreamTransport,
  DEFAULT_MCP_PROTOCOL_VERSION,
  SERVED_MCP_PROTOCOL_VERSIONS,
  type ChunkSink,
  type ChunkSource,
  type JsonRpcNotification,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type McpLineTransport,
  type McpPromptArgument,
  type McpPromptDefinition,
  type McpPromptGetResult,
  type McpPromptMessage,
  type McpResourceContent,
  type McpResourceDefinition,
  type OperatorMcpInvokeOptions,
  type OperatorMcpInvoker,
  type OperatorMcpNotificationEmitter,
  type OperatorMcpPromptProvider,
  type OperatorMcpRequestContext,
  type OperatorMcpResourceProvider,
  type OperatorMcpServerInfo,
  type OperatorMcpServerOptions,
} from './stdio-server.js';
export {
  createWorkspaceMcpPromptProvider,
  createWorkspaceMcpResourceProvider,
  type WorkspaceMcpProviderOptions,
} from './workspace-providers.js';
export {
  createStreamableHttpMcpHandler,
  createUniversalHttpMcpHandler,
  StreamableHttpMcpSessionManager,
  type StreamableHttpMcpHandler,
  type StreamableHttpMcpHandlerOptions,
  type StreamableHttpMcpSession,
  type StreamableHttpMcpSessionManagerOptions,
  type UniversalHttpMcpHandler,
  type UniversalHttpMcpHandlerOptions,
} from './http-server.js';
export {
  createLegacyHttpSseMcpHandler,
  LegacyHttpSseSessionManager,
  type LegacyHttpSseMcpHandler,
  type LegacyHttpSseMcpHandlerOptions,
  type LegacyHttpSseSession,
  type LegacyHttpSseSessionManagerOptions,
} from './http-sse-server.js';
export type {
  AllowedOriginsOption,
  OperatorMcpServerResolver,
  OwnerKeyResolver,
} from './http-common.js';

/** Options for the one-call server factory. */
export interface CreateOperatorMcpServerOptions {
  /** The operator contract manifest to generate tools from (e.g. getOperatorContract()). */
  readonly contract: OperatorContractManifest;
  /** How to invoke a resolved operator method against the daemon. */
  readonly invoke: OperatorMcpInvoker;
  /** Tool-generation filters (categories, access, dangerous). */
  readonly tools?: BuildOperatorMcpToolsOptions | undefined;
  /** Advertised server identity. */
  readonly serverInfo?: OperatorMcpServerInfo | undefined;
  /** Optional human-readable usage instructions returned from initialize. */
  readonly instructions?: string | undefined;
  /** Optional MCP prompts provider (templates & skills). */
  readonly prompts?: OperatorMcpPromptProvider | undefined;
  /** Optional read-only MCP resources provider. */
  readonly resources?: OperatorMcpResourceProvider | undefined;
}

/**
 * Build a ready-to-serve MCP server from an operator contract and an invoker.
 * The contract is passed in (not imported here) so this module never pulls in
 * the large generated contract artifact, a caller supplies `getOperatorContract()`.
 */
export function createOperatorMcpServer(options: CreateOperatorMcpServerOptions): OperatorMcpServer {
  const toolSet = buildOperatorMcpTools(options.contract, options.tools);
  return new OperatorMcpServer({
    toolSet,
    invoke: options.invoke,
    serverInfo: options.serverInfo,
    instructions: options.instructions,
    prompts: options.prompts,
    resources: options.resources,
  });
}
