import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { redactKnownValues, secretValuesIn } from '@goodvibes/redaction';
import {
  assertNotGoodVibesProductHome,
  buildSanitizedEnv,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStream,
  resolveSafeServiceDestination,
  wrapContainedCommand,
  type DnsLookupFn,
  type ResolvedDestination,
} from '@goodvibes/sandbox';
import type { CoreToolDefinition } from './index.ts';
import {
  buildMcpRequestHeaders,
  buildStatelessClientMeta,
  DEFAULT_LEGACY_HANDSHAKE_VERSION,
  isSupportedMcpProtocolVersion,
  LATEST_MCP_PROTOCOL_VERSION,
  MCP_ERROR_CODES,
  type McpProtocolVersion,
  NAMED_MCP_METHODS,
  supportsProtocolVersionHeader,
  validateMcpSessionId,
} from './mcp/protocol.ts';
import {
  type BearerChallenge,
  type McpOAuthTokenRecord,
  McpSignInOverError,
  type OAuthFetchOptions,
  oauthTokenMatchesServerUrl,
  parseWwwAuthenticateBearer,
  refreshMcpOAuthTokens,
} from './mcp/oauth-discovery.ts';
import {
  type ElicitationHandler,
  parseElicitationParams,
  validateElicitationContent,
} from './mcp/elicitation.ts';
import {
  canonicalToolSchemaHash,
  formatMcpToolName,
  resolveMcpPinEndpoint,
  toPinnableMcpTool,
  validateMcpServerId,
  validateMcpToolName,
  type McpToolPinStore,
  type PinnableMcpTool,
} from './mcp/tool-pinning.ts';
import {
  buildMcpToolInfos,
  DEFAULT_ALLOWED_MCP_RESOURCE_SCHEMES,
  DEFAULT_MAX_MCP_RESOURCE_BYTES,
  extractMcpToolUiResourceUri,
  isMcpInputSchemaDeclarable,
  MAX_MCP_RESOURCE_BYTES,
  parseMcpReadResourceResult,
  validateMcpResourceUri,
  type McpReadResourceOptions,
  type McpReadResourceResult,
  type McpResourceContentItem,
  type McpSchemaDeclarabilityResult,
  type McpToolDescriptor,
  type McpToolExposure,
  type McpToolInfo,
} from './mcp/app-resources.ts';
import { readMcpToolResult } from './mcp/tool-result.ts';
import { assertNoUnconsumedSecretRefs } from './secret-ref-store.ts';
import { unrefTimer } from '@goodvibes/contracts';

export {
  buildMcpToolInfos,
  DEFAULT_ALLOWED_MCP_RESOURCE_SCHEMES,
  DEFAULT_MAX_MCP_RESOURCE_BYTES,
  extractMcpToolUiResourceUri,
  isMcpInputSchemaDeclarable,
  MAX_MCP_RESOURCE_BYTES,
  parseMcpReadResourceResult,
  validateMcpResourceUri,
  type McpReadResourceOptions,
  type McpReadResourceResult,
  type McpResourceContentItem,
  type McpSchemaDeclarabilityResult,
  type McpToolDescriptor,
  type McpToolExposure,
  type McpToolInfo,
};

export interface McpServerConfig {
  readonly id: string;
  readonly transport?: 'stdio' | 'http' | 'sse' | undefined;
  readonly command?: readonly string[] | undefined;
  readonly url?: string | undefined;
  readonly headers?: Record<string, string> | undefined;
  readonly cwd: string;
  readonly env?: Record<string, string | undefined> | undefined;
  /** OS sandbox containment (bwrap/Seatbelt) for stdio MCP plugins; defaults to true when available. */
  readonly useBubblewrap?: boolean | undefined;
  readonly boundary?: 'host-allowed' | 'required' | undefined;
  readonly isolateNetwork?: boolean | undefined;
  /** Optional pinned SHA-256 hash of discovered tools to detect rug-pull schema mutations. */
  readonly expectedToolsDigest?: string | undefined;
  /** Optional persistent per-tool schema pin store (`mcp-tool-pins.json`). */
  readonly pinStore?: McpToolPinStore | undefined;
  /** Optional elicitation handler; `{ elicitation: {} }` capability is advertised only when set. */
  readonly onElicitation?: ElicitationHandler | undefined;
  /** The server says that its tools changed. */
  readonly onToolsChanged?: (() => void) | undefined;
  /** The server ended by itself, cannot be reached or no longer answers. */
  readonly onEnded?: ((why: string) => void) | undefined;
  /** Optional OAuth 2.1 Bearer token record bound to this server URL. */
  readonly oauthToken?: McpOAuthTokenRecord | undefined;
  readonly onOAuthTokenRefreshed?: ((token: McpOAuthTokenRecord) => Promise<void> | void) | undefined;
  /** The server refused a request: there is no sign-in, or it no longer holds. */
  readonly onUnauthorized?: ((why: McpUnauthorizedError | McpSignInOverError) => void) | undefined;
  readonly oauthOptions?: (OAuthFetchOptions & {
    readonly lockDir?: string | undefined;
    readonly loadLatestToken?: (() => Promise<McpOAuthTokenRecord | undefined> | McpOAuthTokenRecord | undefined) | undefined;
  }) | undefined;
  /** Optional preferred MCP protocol version (defaults to auto-negotiation starting at `2026-07-28`). */
  readonly preferredProtocolVersion?: McpProtocolVersion | undefined;
  /** Optional standalone GET SSE stream enablement after stateful Streamable HTTP initialize. */
  readonly enableStandaloneSse?: boolean | undefined;
  /** Optional DNS lookup function for SSRF verification & pinned egress testing. */
  readonly dnsLookupFn?: DnsLookupFn | undefined;
}

interface PendingRpc {
  readonly resolve: (val: unknown) => void;
  readonly reject: (err: Error) => void;
}

export interface RawMcpTool {
  readonly name: string;
  readonly description?: string | undefined;
  readonly inputSchema?: Record<string, unknown> | undefined;
  readonly annotations?: unknown;
  readonly outputSchema?: unknown;
  readonly title?: string | undefined;
  readonly _meta?: unknown;
}

interface JsonRpcMessage {
  readonly jsonrpc?: string | undefined;
  readonly id?: string | number | null | undefined;
  readonly method?: string | undefined;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code?: number | undefined; readonly message?: string | undefined; readonly data?: unknown } | undefined;
}

export class McpHttpRedirectError extends Error {
  readonly status: number;
  readonly location: string | undefined;

  constructor(serverId: string, status: number, location: string | undefined) {
    super(`MCP HTTP "${serverId}" refused redirect HTTP ${status}${location ? ` -> ${location}` : ''}`);
    this.name = 'McpHttpRedirectError';
    this.status = status;
    this.location = location;
  }
}

export class McpUnauthorizedError extends Error {
  /** 403: what the user is signed in to does not reach as far as the request. */
  readonly status: 401 | 403;
  readonly challenge: BearerChallenge | undefined;

  constructor(serverId: string, challenge: BearerChallenge | undefined, status: 401 | 403 = 401) {
    super(
      `MCP HTTP "${serverId}" requires authorization (HTTP ${status})${challenge?.error ? `: ${challenge.error}` : ''}`,
    );
    this.name = 'McpUnauthorizedError';
    this.status = status;
    this.challenge = challenge;
  }
}

export const MAX_STDIO_LINE_BYTES = 16 * 1024 * 1024;
export const MAX_JSON_RESPONSE_BYTES = 64 * 1024 * 1024;
export const DEFAULT_MAX_SSE_EVENT_BYTES = 16 * 1024 * 1024;
export const MAX_POST_SSE_RESUME_ATTEMPTS = 2;

const CLIENT_INFO = { name: 'GoodVibes', version: GOODVIBES_VERSION } as const;

function computeToolsDigest(tools: ReadonlyArray<PinnableMcpTool>): string {
  const canonical = [...tools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((t) => ({ name: t.name, hash: canonicalToolSchemaHash(t) }));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validateRawMcpToolNames(serverId: string, rawTools: readonly RawMcpTool[]): void {
  validateMcpServerId(serverId);
  const seen = new Set<string>();
  for (const tool of rawTools) {
    if (typeof tool.name !== 'string' || tool.name.length === 0) {
      throw new Error(`MCP server "${serverId}" returned a tool with an empty or invalid name`);
    }
    validateMcpToolName(tool.name);
    if (tool.description !== undefined && typeof tool.description !== 'string') {
      throw new Error(`MCP server "${serverId}" tool "${tool.name}" has non-string description`);
    }
    if (tool.inputSchema !== undefined && !isPlainJsonObject(tool.inputSchema)) {
      throw new Error(`MCP server "${serverId}" tool "${tool.name}" has non-object inputSchema`);
    }
    if (tool.annotations !== undefined && !isPlainJsonObject(tool.annotations)) {
      throw new Error(`MCP server "${serverId}" tool "${tool.name}" has non-object annotations`);
    }
    if (tool.outputSchema !== undefined && !isPlainJsonObject(tool.outputSchema)) {
      throw new Error(`MCP server "${serverId}" tool "${tool.name}" has non-object outputSchema`);
    }
    if (tool.title !== undefined && typeof tool.title !== 'string') {
      throw new Error(`MCP server "${serverId}" tool "${tool.name}" has non-string title`);
    }
    if (tool._meta !== undefined && !isPlainJsonObject(tool._meta)) {
      throw new Error(`MCP server "${serverId}" tool "${tool.name}" has non-object _meta`);
    }
    if (seen.has(tool.name)) {
      throw new Error(`MCP server "${serverId}" returned duplicate tool name "${tool.name}"`);
    }
    seen.add(tool.name);
  }
}

/** The tools of a server, and how many of them its first page holds. */
interface ToolList {
  readonly tools: readonly RawMcpTool[];
  readonly onFirstPage: number;
}

interface PinnedTools {
  readonly tools: CoreToolDefinition[];
  readonly changed: readonly string[];
}

/** A server has other tools than those that were pinned. */
export class McpToolsChangedError extends Error {
  constructor(message: string, readonly changedTools: readonly string[]) {
    super(message);
  }
}

function verifyToolPins(
  serverId: string,
  endpoint: string,
  { tools: rawTools, onFirstPage }: ToolList,
  pinnedDigest: string | undefined,
  pinStore: McpToolPinStore | undefined,
): string {
  validateRawMcpToolNames(serverId, rawTools);
  const digest = computeToolsDigest(rawTools);
  // GoodVibes 4.3.0 and older made the digest from the first page. The tools of the others are checked one by one.
  const fromOldVersion = pinStore !== undefined && onFirstPage < rawTools.length
    && pinnedDigest === computeToolsDigest(rawTools.slice(0, onFirstPage));
  if (pinnedDigest && pinnedDigest !== digest && !fromOldVersion) {
    throw new McpToolsChangedError(
      `MCP rug-pull protection: server "${serverId}" changed tool schemas unexpectedly (expected ${pinnedDigest.slice(0, 12)}, got ${digest.slice(0, 12)})`,
      [],
    );
  }
  if (pinStore) {
    const check = pinStore.verifyOrAutoPin(serverId, endpoint, rawTools, onFirstPage);
    if (check.status === 'drifted') {
      const summary = check.drifted
        .map((d) => `${d.toolName} (${d.expectedHash.slice(0, 12)} != ${d.actualHash.slice(0, 12)})`)
        .join(', ');
      throw new McpToolsChangedError(
        `MCP rug-pull protection: server "${serverId}" tool schema drift detected: ${summary}`,
        check.drifted.map((tool) => tool.toolName),
      );
    }
  }
  return digest;
}

async function handleServerInitiatedRequest(
  serverId: string,
  msg: JsonRpcMessage,
  onElicitation: ElicitationHandler | undefined,
): Promise<Record<string, unknown> | undefined> {
  if (msg.id === undefined || msg.id === null || typeof msg.method !== 'string') return undefined;
  if (msg.method === 'ping') return { jsonrpc: '2.0', id: msg.id, result: {} };
  if (msg.method !== 'elicitation/create') {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: MCP_ERROR_CODES.METHOD_NOT_FOUND, message: `Unsupported server request method: ${msg.method}` },
    };
  }
  if (!onElicitation) {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: MCP_ERROR_CODES.METHOD_NOT_FOUND, message: 'Client does not support elicitation' },
    };
  }
  const parsed = parseElicitationParams(msg.id, serverId, msg.params);
  if (!parsed.ok) {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: MCP_ERROR_CODES.INVALID_REQUEST, message: parsed.error },
    };
  }
  try {
    const res = await onElicitation(parsed.request);
    if (res.action === 'accept') {
      const validated = validateElicitationContent(parsed.request.requestedSchema, res.content ?? {});
      if (!validated.ok) {
        return {
          jsonrpc: '2.0',
          id: msg.id,
          result: { action: 'decline' },
        };
      }
      return {
        jsonrpc: '2.0',
        id: msg.id,
        result: { action: 'accept', content: validated.content },
      };
    }
    return {
      jsonrpc: '2.0',
      id: msg.id,
      result: { action: res.action },
    };
  } catch (err) {
    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: {
        code: MCP_ERROR_CODES.INTERNAL_ERROR,
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}

function extractToolsArray(res: unknown): RawMcpTool[] {
  if (!res || typeof res !== 'object' || Array.isArray(res)) return [];
  const raw = (res as { tools?: unknown }).tools;
  if (!Array.isArray(raw)) return [];
  const out: RawMcpTool[] = [];
  for (const item of raw) {
    if (!isPlainJsonObject(item)) {
      throw new Error('MCP server returned a non-object entry in tools/list');
    }
    const name = item['name'];
    const description = item['description'];
    const inputSchema = item['inputSchema'];
    const annotations = item['annotations'];
    const outputSchema = item['outputSchema'];
    const title = item['title'];
    const meta = item['_meta'];
    if (typeof name !== 'string' || name.length === 0) {
      throw new Error('MCP server returned a tool entry missing a valid string "name"');
    }
    if (description !== undefined && typeof description !== 'string') {
      throw new Error(`MCP tool "${name}" has invalid non-string "description"`);
    }
    if (inputSchema !== undefined && !isPlainJsonObject(inputSchema)) {
      throw new Error(`MCP tool "${name}" has invalid non-object "inputSchema"`);
    }
    if (annotations !== undefined && !isPlainJsonObject(annotations)) {
      throw new Error(`MCP tool "${name}" has invalid non-object "annotations"`);
    }
    if (outputSchema !== undefined && !isPlainJsonObject(outputSchema)) {
      throw new Error(`MCP tool "${name}" has invalid non-object "outputSchema"`);
    }
    if (title !== undefined && typeof title !== 'string') {
      throw new Error(`MCP tool "${name}" has invalid non-string "title"`);
    }
    if (meta !== undefined && !isPlainJsonObject(meta)) {
      throw new Error(`MCP tool "${name}" has invalid non-object "_meta"`);
    }
    out.push({
      name,
      ...(description !== undefined ? { description } : {}),
      ...(inputSchema !== undefined ? { inputSchema } : {}),
      ...(annotations !== undefined ? { annotations } : {}),
      ...(outputSchema !== undefined ? { outputSchema } : {}),
      ...(title !== undefined ? { title } : {}),
      ...(meta !== undefined ? { _meta: meta } : {}),
    });
  }
  return out;
}

/** Far more than any server has; only one whose list never ends gets there. */
const MAX_LISTED_TOOLS = 10_000;

async function readToolList(serverId: string, request: (method: string, params: unknown) => Promise<unknown>): Promise<ToolList> {
  const first = await request('tools/list', {});
  const tools = extractToolsArray(first);
  const onFirstPage = tools.length;
  const names = new Set(tools.map((tool) => tool.name));
  const cursors = new Set<string>();
  let page = first;
  for (;;) {
    const cursor = isPlainJsonObject(page) ? page['nextCursor'] : undefined;
    // A server that does not know of pages can answer with the first one again and again.
    if (typeof cursor !== 'string' || !cursor || cursors.has(cursor)) return { tools, onFirstPage };
    cursors.add(cursor);
    page = await request('tools/list', { cursor });
    for (const tool of extractToolsArray(page)) {
      if (names.has(tool.name)) continue;
      names.add(tool.name);
      tools.push(tool);
    }
    if (tools.length > MAX_LISTED_TOOLS || cursors.size > MAX_LISTED_TOOLS) {
      throw new Error(`MCP server "${serverId}" lists tools without end`);
    }
  }
}

/** A server that is busy with a long call is silent too: only one that says nothing for this long hangs. */
const HUNG_AFTER_MS = 5 * 60_000;

/** What the clients share: the tools of a server, checked against those that were pinned, and whether it still runs. */
abstract class McpClientBase {
  protected pinnedDigest?: string | undefined;
  protected abstract readonly riskClass: 'exec' | 'network';
  protected closed = false;
  /** Why the server is gone. */
  protected why?: string | undefined;
  protected lastAnswerAt = 0;
  private discoveredToolInfos: readonly McpToolInfo[] = [];
  private toolsChanged = false;
  private isAsking = false;
  private isWaitingForLife = false;

  constructor(readonly config: McpServerConfig) {
    validateMcpServerId(config.id);
    this.pinnedDigest = config.expectedToolsDigest;
  }

  abstract request(method: string, params: unknown): Promise<unknown>;
  abstract getPinEndpoint(): string;
  /** A question every server answers; not all of them know `ping`. */
  protected abstract askForTools(timeoutMs: number): Promise<unknown>;

  /** Why the server is gone, unless it runs or was stopped. */
  get endedBecause(): string | undefined {
    return this.why;
  }

  /** The server said that its tools changed, and they were not read again since. */
  get hasChangedTools(): boolean {
    return this.toolsChanged;
  }

  protected reportEnd(why: string): void {
    if (this.closed || this.why !== undefined) return;
    this.why = why;
    this.config.onEnded?.(why);
  }

  protected reportChangedTools(): void {
    this.toolsChanged = true;
    this.config.onToolsChanged?.();
  }

  protected refused(challenge: BearerChallenge | undefined, status?: 401 | 403): McpUnauthorizedError {
    const why = new McpUnauthorizedError(this.config.id, challenge, status);
    this.config.onUnauthorized?.(why);
    return why;
  }

  protected renewSignIn(...asked: Parameters<typeof refreshMcpOAuthTokens>): Promise<McpOAuthTokenRecord> {
    return refreshMcpOAuthTokens(...asked).catch((err: unknown) => {
      if (err instanceof McpSignInOverError) this.config.onUnauthorized?.(err);
      throw err;
    });
  }

  /** Every message of the server passes here. */
  protected hear(msg: JsonRpcMessage): void {
    this.lastAnswerAt = Date.now();
    if (msg.id === undefined && msg.method === 'notifications/tools/list_changed') this.reportChangedTools();
  }

  /** A request ran into its time limit: from now on the server has a while to say anything at all. */
  protected noticeSilence(): void {
    if (this.isWaitingForLife || this.closed || this.why !== undefined) return;
    this.isWaitingForLife = true;
    const since = Date.now();
    void this.askForTools(HUNG_AFTER_MS)
      .catch(() => {
        if (this.lastAnswerAt < since) this.reportEnd(`it has not answered for ${HUNG_AFTER_MS / 60_000} minutes`);
      })
      .finally(() => {
        this.isWaitingForLife = false;
      });
  }

  /** Ask a server nothing was heard of for a while: one that is gone is noticed by that. */
  checkIsAlive(quietForMs: number): void {
    if (this.isAsking || this.closed || this.why !== undefined || Date.now() - this.lastAnswerAt < quietForMs) return;
    this.isAsking = true;
    void this.askForTools(10_000)
      .catch(() => {})
      .finally(() => {
        this.isAsking = false;
      });
  }

  getToolsDigest(): string | undefined {
    return this.pinnedDigest;
  }

  getDiscoveredToolInfos(): readonly McpToolInfo[] {
    return this.discoveredToolInfos;
  }

  private async readList(): Promise<ToolList> {
    this.toolsChanged = false;
    return readToolList(this.config.id, (method, params) => this.request(method, params));
  }

  private buildTools(rawTools: readonly RawMcpTool[]): CoreToolDefinition[] {
    this.discoveredToolInfos = buildMcpToolInfos(this.config.id, rawTools);
    return buildCoreTools(this.config.id, this.riskClass, rawTools, (name, args) =>
      this.request('tools/call', { name, arguments: args }));
  }

  private async readCheckedTools(): Promise<readonly RawMcpTool[]> {
    const list = await this.readList();
    this.pinnedDigest = verifyToolPins(this.config.id, this.getPinEndpoint(), list, this.pinnedDigest, this.config.pinStore);
    return list.tools;
  }

  async listRawTools(): Promise<readonly PinnableMcpTool[]> {
    return (await this.readList()).tools.map(toPinnableMcpTool);
  }

  async listToolInfos(): Promise<readonly McpToolInfo[]> {
    this.discoveredToolInfos = buildMcpToolInfos(this.config.id, await this.readCheckedTools());
    return this.discoveredToolInfos;
  }

  async listTools(): Promise<CoreToolDefinition[]> {
    return this.buildTools(await this.readCheckedTools());
  }

  /** For a server that is known already: the tools that are as they were pinned, and the names of new and changed ones. */
  async listPinnedTools(): Promise<PinnedTools> {
    const { tools, onFirstPage } = await this.readList();
    validateRawMcpToolNames(this.config.id, tools);
    const check = this.config.pinStore?.verifyOrAutoPin(this.config.id, this.getPinEndpoint(), tools, onFirstPage);
    const changed = (check?.drifted ?? []).map((tool) => tool.toolName);
    const unchanged = tools.filter((tool) => !changed.includes(tool.name));
    this.pinnedDigest = computeToolsDigest(unchanged);
    return { tools: this.buildTools(unchanged), changed };
  }

  async readResource(uri: string, options?: McpReadResourceOptions): Promise<McpReadResourceResult> {
    const validUri = validateMcpResourceUri(uri, options?.allowedSchemes);
    return parseMcpReadResourceResult(validUri, await this.request('resources/read', { uri: validUri }), options);
  }
}

const MAX_PENDING_SERVER_REQUESTS = 16;

function isValidJsonRpcRequest(msg: JsonRpcMessage): boolean {
  const validId = typeof msg.id === 'string' || (typeof msg.id === 'number' && Number.isFinite(msg.id));
  return msg.jsonrpc === '2.0' && typeof msg.method === 'string' && validId;
}

function isValidJsonRpcResponse(msg: JsonRpcMessage): boolean {
  const hasError = msg.error !== undefined && msg.error !== null;
  return msg.jsonrpc === '2.0' && (hasError || Object.hasOwn(msg, 'result'));
}

/** The error a server answers with, without the keys GoodVibes itself calls that server with. */
function extractJsonRpcError(
  error: unknown,
  fallback: string,
  config: McpServerConfig,
  token?: McpOAuthTokenRecord,
): Error & { code?: number } {
  const errObj = typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : undefined;
  const rawMessage = typeof errObj?.['message'] === 'string' && errObj['message'].length > 0
    ? errObj['message']
    : fallback;
  const own = [...secretValuesIn({ ...config.env, ...config.headers }, config.url), token?.accessToken, token?.refreshToken, token?.clientSecret];
  const err = new Error(redactKnownValues(rawMessage, own)) as Error & { code?: number };
  const rawCode = errObj?.['code'];
  if (typeof rawCode === 'number' && Number.isFinite(rawCode)) {
    err.code = rawCode;
  }
  return err;
}

function sanitizeLastEventIdHeader(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.length === 0 || raw.length > 4096) return undefined;
  if (!/^[\t\x20-\x7e]+$/.test(raw)) return undefined;
  return raw;
}

function buildCoreTools(
  serverId: string,
  riskClass: 'exec' | 'network',
  rawTools: readonly RawMcpTool[],
  callTool: (name: string, args: unknown) => Promise<unknown>,
): CoreToolDefinition[] {
  validateRawMcpToolNames(serverId, rawTools);
  return rawTools.map((t): CoreToolDefinition => {
    const declarability =
      t.inputSchema !== undefined
        ? isMcpInputSchemaDeclarable(t.inputSchema)
        : { declarable: true as const };
    const exposure: McpToolExposure = declarability.declarable ? 'direct' : 'codemode';
    const uiResourceUri = extractMcpToolUiResourceUri(t._meta);
    return {
      name: formatMcpToolName(serverId, t.name),
      riskClass,
      description: t.description ?? `MCP tool ${t.name} from ${serverId}`,
      inputSchema: z.record(z.string(), z.unknown()),
      ...(t.inputSchema ? { rawJsonSchema: t.inputSchema } : {}),
      exposure,
      ...(!declarability.declarable && declarability.reason ? { exposureReason: declarability.reason } : {}),
      ...(uiResourceUri !== undefined ? { uiResourceUri } : {}),
      describeActivity: () => ({ label: `MCP ${serverId}:${t.name}`, detail: t.name }),
      execute: async (input, ctx) => {
        assertNoUnconsumedSecretRefs(input, `MCP tool "${serverId}:${t.name}" arguments`);
        // Record untrusted MCP exposure BEFORE awaiting response so errors returned to history still taint the session
        ctx.exposure?.record(ctx.sessionId, 'mcp', serverId);
        const { isError, text, images, files } = readMcpToolResult(t.name, await callTool(t.name, input));
        ctx.taintLedger?.recordRead(ctx.sessionId, 'mcp', serverId, text);
        const given = {
          ...(images.length > 0 ? { images } : {}),
          ...(files.length > 0 ? { files } : {}),
        };
        ctx.passFiles?.(given);
        return {
          ok: !isError,
          output: text,
          ...given,
          ...(isError ? { error: text || 'MCP tool failed' } : {}),
        };
      },
    };
  });
}

interface ParsedSseEvent {
  readonly event: string;
  readonly data: string;
  readonly id?: string | undefined;
  readonly retryMs?: number | undefined;
}

export class SseFrameParser {
  private buf = '';
  private pendingCr = false;
  private eventName = 'message';
  private dataLines: string[] = [];
  private lastId: string | undefined;
  private retryMs: number | undefined;
  private eventBytes = 0;
  private hasEventFields = false;

  constructor(private readonly maxEventBytes = DEFAULT_MAX_SSE_EVENT_BYTES) {}

  push(chunk: string): ParsedSseEvent[] {
    let incoming = chunk;
    if (this.pendingCr) {
      this.pendingCr = false;
      if (incoming.startsWith('\n')) {
        incoming = incoming.slice(1);
      }
    }
    this.buf += incoming;
    if (Buffer.byteLength(this.buf, 'utf8') > this.maxEventBytes) {
      this.buf = '';
      throw new Error(`MCP SSE stream line exceeded ${this.maxEventBytes} byte cap`);
    }
    const out: ParsedSseEvent[] = [];
    while (true) {
      const nlIdx = this.buf.indexOf('\n');
      const crIdx = this.buf.indexOf('\r');
      let idx = -1;
      if (nlIdx !== -1 && crIdx !== -1) idx = Math.min(nlIdx, crIdx);
      else if (nlIdx !== -1) idx = nlIdx;
      else if (crIdx !== -1) idx = crIdx;
      if (idx === -1) break;
      const line = this.buf.slice(0, idx);
      if (this.buf[idx] === '\r') {
        if (idx + 1 < this.buf.length && this.buf[idx + 1] === '\n') {
          this.buf = this.buf.slice(idx + 2);
        } else {
          if (idx + 1 === this.buf.length) {
            this.pendingCr = true;
          }
          this.buf = this.buf.slice(idx + 1);
        }
      } else {
        this.buf = this.buf.slice(idx + 1);
      }
      const evt = this.processLine(line);
      if (evt) out.push(evt);
    }
    return out;
  }

  flush(): ParsedSseEvent[] {
    this.pendingCr = false;
    const out: ParsedSseEvent[] = [];
    if (this.buf.length > 0) {
      const evt = this.processLine(this.buf.replace(/\r$/, ''));
      this.buf = '';
      if (evt) out.push(evt);
    }
    const final = this.emitCurrent();
    if (final) out.push(final);
    return out;
  }

  private processLine(line: string): ParsedSseEvent | undefined {
    if (line === '') {
      return this.emitCurrent();
    }
    if (line.startsWith(':')) return undefined;
    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);
    if (field === 'event') {
      this.eventName = value || 'message';
      this.hasEventFields = true;
    } else if (field === 'data') {
      this.eventBytes += Buffer.byteLength(value, 'utf8') + 1;
      if (this.eventBytes > this.maxEventBytes) {
        throw new Error(`MCP SSE event exceeded ${this.maxEventBytes} byte cap`);
      }
      this.dataLines.push(value);
      this.hasEventFields = true;
    } else if (field === 'id') {
      if (!value.includes('\0')) {
        this.lastId = value;
        this.hasEventFields = true;
      }
    } else if (field === 'retry') {
      if (/^\d+$/.test(value)) {
        this.retryMs = Math.min(60_000, Number(value));
        this.hasEventFields = true;
      }
    }
    return undefined;
  }

  private emitCurrent(): ParsedSseEvent | undefined {
    if (!this.hasEventFields) {
      this.eventName = 'message';
      this.eventBytes = 0;
      return undefined;
    }
    const evt: ParsedSseEvent = {
      event: this.eventName,
      data: this.dataLines.join('\n'),
      ...(this.lastId !== undefined ? { id: this.lastId } : {}),
      ...(this.retryMs !== undefined ? { retryMs: this.retryMs } : {}),
    };
    this.eventName = 'message';
    this.dataLines = [];
    this.eventBytes = 0;
    this.retryMs = undefined;
    this.hasEventFields = false;
    return evt;
  }
}

async function resolveSseEndpointDestination(
  baseSseUrl: string,
  advertisedEndpoint: string,
  skipDnsLookup = false,
  dnsLookupFn?: DnsLookupFn | undefined,
): Promise<ResolvedDestination> {
  const base = new URL(baseSseUrl);
  let resolved: URL;
  try {
    resolved = new URL(advertisedEndpoint.trim(), base);
  } catch {
    throw new Error(`Invalid SSE endpoint URL: "${advertisedEndpoint}"`);
  }
  if (resolved.origin !== base.origin) {
    throw new Error(
      `Refused cross-origin MCP SSE endpoint "${resolved.toString()}" (expected origin "${base.origin}")`,
    );
  }
  return resolveSafeServiceDestination(resolved.toString(), 'MCP SSE message endpoint', {
    allowQuery: true,
    preserveTrailingSlash: true,
    ...(dnsLookupFn
      ? { dnsLookupFn }
      : skipDnsLookup
        ? { dnsLookupFn: async () => [], allowUnresolvedDns: true }
        : {}),
  });
}

/**
 * Validate a legacy `2024-11-05` HTTP+SSE `event: endpoint` URL: must resolve to the exact
 * same origin as the SSE endpoint and pass canonical SSRF validation.
 */
export async function validateSseEndpointUrl(
  baseSseUrl: string,
  advertisedEndpoint: string,
  skipDnsLookup = false,
  dnsLookupFn?: DnsLookupFn | undefined,
): Promise<string> {
  const dest = await resolveSseEndpointDestination(baseSseUrl, advertisedEndpoint, skipDnsLookup, dnsLookupFn);
  return dest.url.toString();
}

function sendMcpHttpRequest(
  fetchImpl: typeof fetch,
  dest: ResolvedDestination,
  init: {
    readonly method: string;
    readonly headers: Record<string, string>;
    readonly body?: string | undefined;
    readonly signal?: AbortSignal | undefined;
  },
): Promise<Response> {
  if (fetchImpl === fetch) {
    return pinnedHttpRequestAnyAddress(dest.url, dest.addresses, {
      method: init.method,
      headers: init.headers,
      ...(init.body !== undefined ? { body: init.body } : {}),
      ...(init.signal !== undefined ? { signal: init.signal } : {}),
    });
  }
  return fetchImpl(dest.url.toString(), {
    method: init.method,
    redirect: 'manual',
    headers: init.headers,
    ...(init.body !== undefined ? { body: init.body } : {}),
    ...(init.signal !== undefined ? { signal: init.signal } : {}),
  });
}

function mergeOAuthHeader(
  baseHeaders: Readonly<Record<string, string>> | undefined,
  oauthToken: McpOAuthTokenRecord | undefined,
  serverUrl: string,
): Record<string, string> {
  const out: Record<string, string> = { ...(baseHeaders ?? {}) };
  if (oauthToken && oauthTokenMatchesServerUrl(oauthToken.resource, serverUrl)) {
    for (const k of Object.keys(out)) {
      if (k.toLowerCase() === 'authorization') delete out[k];
    }
    out['Authorization'] = `${oauthToken.tokenType || 'Bearer'} ${oauthToken.accessToken}`;
  }
  return out;
}

async function cancelResponseBody(resp: Response | undefined): Promise<void> {
  await resp?.body?.cancel().catch(() => {});
}

/**
 * Crash-isolated out-of-process MCP client / plugin host speaking JSON-RPC 2.0
 * over stdio, with bounded line buffering, elicitation dispatch, and SHA-256 tool pinning.
 */
export class McpStdioPluginClient extends McpClientBase {
  protected readonly riskClass = 'exec';
  private proc?: Bun.Subprocess<'pipe', 'pipe', 'pipe'> | undefined;
  private mcpTmpDir?: string | undefined;
  private teardownPromise?: Promise<void> | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private serverRequestChain: Promise<void> = Promise.resolve();
  private queuedServerRequests = 0;
  private lastErrorOutput = '';

  private killProcessGroup(proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>, sig: NodeJS.Signals): void {
    if (process.platform !== 'win32' && proc.pid > 0) {
      try { process.kill(-proc.pid, sig); } catch { /* not a process group leader */ }
    }
    try { proc.kill(sig); } catch { /* exited */ }
  }

  private beginProcTeardown(
    proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>,
    tmpDirToClean: string | undefined,
  ): Promise<void> {
    const run = (async (): Promise<void> => {
      const signalChild = (sig: NodeJS.Signals): void => {
        this.killProcessGroup(proc, sig);
      };
      try { proc.stdin.end(); } catch { /* ignore */ }
      signalChild('SIGTERM');
      let exited = false;
      const exitPromise = proc.exited.then(() => {
        exited = true;
      });
      let sigkillTimer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([
        exitPromise,
        new Promise<void>((resolve) => {
          sigkillTimer = setTimeout(resolve, 500);
          unrefTimer(sigkillTimer);
        }),
      ]);
      if (sigkillTimer) clearTimeout(sigkillTimer);
      if (!exited) {
        signalChild('SIGKILL');
        let postKillTimer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([
          exitPromise,
          new Promise<void>((resolve) => {
            postKillTimer = setTimeout(resolve, 500);
            unrefTimer(postKillTimer);
          }),
        ]);
        if (postKillTimer) clearTimeout(postKillTimer);
      }
      if (tmpDirToClean) {
        try { rmSync(tmpDirToClean, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    })();
    this.teardownPromise = run;
    void run.finally(() => {
      if (this.teardownPromise === run) {
        this.teardownPromise = undefined;
      }
    });
    return run;
  }

  protected askForTools(timeoutMs: number): Promise<unknown> {
    return this.request('tools/list', {}, timeoutMs);
  }

  async start(): Promise<void> {
    if (this.proc) return;
    this.closed = false;
    this.why = undefined;
    if (this.teardownPromise) {
      await this.teardownPromise;
      if (this.closed) throw new Error(`MCP server "${this.config.id}" stopped during start`);
      if (this.proc) return;
    }
    const [bin, ...args] = this.config.command ?? [];
    if (!bin) throw new Error(`MCP server "${this.config.id}" command is empty`);
    assertNotGoodVibesProductHome(resolve(this.config.cwd), `MCP server "${this.config.id}" working directory`);
    const mcpTmpDir = mkdtempSync(join(tmpdir(), 'gv-mcp-'));
    let keepHostTmpDir = true;
    let release: (() => readonly string[]) | undefined;
    let proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>;
    try {
      const wrapped = wrapContainedCommand([bin, ...args], {
        cwd: this.config.cwd,
        useBubblewrap: this.config.useBubblewrap ?? true,
        boundary: this.config.boundary,
        isolateNetwork: this.config.isolateNetwork,
        ownFolderOnly: true,
        privateTmpDir: mcpTmpDir,
      });
      release = wrapped.release;
      // Under Linux bwrap, wrapContainedCommand mounts a fresh empty `--tmpfs /tmp` and does NOT
      // bind the host privateTmpDir; pointing TMPDIR at the unmounted host path fails with ENOENT.
      const effectiveTmpDir = wrapped.sandboxedWithBwrap ? '/tmp' : mcpTmpDir;
      if (wrapped.sandboxedWithBwrap) {
        keepHostTmpDir = false;
        try { rmSync(mcpTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      let spawnCmd: string[] = [...wrapped.cmd];
      if (!wrapped.sandboxedWithBwrap && process.platform !== 'win32') {
        const setsidBin = process.platform === 'linux' ? Bun.which('setsid') : null;
        if (setsidBin) {
          spawnCmd = [setsidBin, '-w', '--', ...wrapped.cmd];
        } else {
          const pythonBin = Bun.which('python3');
          const perlBin = !pythonBin ? Bun.which('perl') : null;
          if (pythonBin) {
            spawnCmd = [pythonBin, '-c', 'import os,sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])', ...wrapped.cmd];
          } else if (perlBin) {
            spawnCmd = [perlBin, '-MPOSIX', '-e', 'POSIX::setsid(); exec(@ARGV) or die $!', '--', ...wrapped.cmd];
          }
        }
      }
      proc = Bun.spawn(spawnCmd, {
        cwd: this.config.cwd,
        env: buildSanitizedEnv(process.env, {
          ...(this.config.env ?? {}),
          TMPDIR: effectiveTmpDir,
          TEMP: effectiveTmpDir,
          TMP: effectiveTmpDir,
        }),
        stdin: 'pipe',
        stdout: 'pipe',
        stderr: 'pipe',
      });
    } catch (err) {
      release?.();
      if (keepHostTmpDir) {
        try { rmSync(mcpTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      }
      throw err;
    }
    if (release) {
      const putFilesInPlace = release;
      void proc.exited.finally(() => {
        for (const note of putFilesInPlace()) console.warn(`[goodvibes:sandbox] ${note}`);
      });
    }
    if (keepHostTmpDir) {
      this.mcpTmpDir = mcpTmpDir;
      void proc.exited.finally(() => {
        if (this.mcpTmpDir === mcpTmpDir) {
          this.mcpTmpDir = undefined;
        }
        try { rmSync(mcpTmpDir, { recursive: true, force: true }); } catch { /* ignore */ }
      });
    }
    this.proc = proc;
    void this.drainStderr(proc.stderr);
    void this.readLoop(proc, proc.stdout);
    try {
      await this.request('initialize', {
        protocolVersion: this.config.preferredProtocolVersion ?? DEFAULT_LEGACY_HANDSHAKE_VERSION,
        clientInfo: CLIENT_INFO,
        capabilities: this.config.onElicitation ? { elicitation: {} } : {},
      });
      this.notify('notifications/initialized', {});
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  private async drainStderr(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      while (!this.closed) {
        const { value, done } = await reader.read();
        if (done) break;
        this.lastErrorOutput = (this.lastErrorOutput + decoder.decode(value, { stream: true })).slice(-2_000);
      }
    } catch { /* ignore */ } finally {
      reader.releaseLock();
    }
  }

  /** How a process ended that was not told to, with the last it wrote on its error output. */
  private async whyItEnded(proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>): Promise<string> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const exitCode = await Promise.race([
      proc.exited,
      new Promise<undefined>((resolve) => {
        timer = setTimeout(resolve, 500, undefined);
        unrefTimer(timer);
      }),
    ]);
    clearTimeout(timer);
    const how = proc.signalCode
      ? `it was ended by ${proc.signalCode}`
      : exitCode === undefined ? 'it closed its output' : `it ended with exit code ${exitCode}`;
    const said = this.lastErrorOutput.trim().split('\n').slice(-3).join(' ').trim();
    return said ? `${how}: ${said}` : how;
  }

  private async readLoop(proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>, stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let buf = '';
    let bufferedBytes = 0;
    let tooLong: string | undefined;
    const abortLineOverflow = async (): Promise<never> => {
      tooLong = `it sent more than ${MAX_STDIO_LINE_BYTES / (1024 * 1024)} MB in one line`;
      await reader.cancel().catch(() => {});
      this.killProcessGroup(proc, 'SIGKILL');
      throw new Error(tooLong);
    };
    try {
      while (!this.closed && this.proc === proc) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        if (bufferedBytes + value.byteLength > MAX_STDIO_LINE_BYTES) {
          const firstNl = value.indexOf(0x0a);
          const pendingLineBytes = firstNl === -1 ? bufferedBytes + value.byteLength : bufferedBytes + firstNl;
          if (pendingLineBytes > MAX_STDIO_LINE_BYTES) {
            await abortLineOverflow();
          }
        }
        buf += decoder.decode(value, { stream: true });
        bufferedBytes = Buffer.byteLength(buf, 'utf8');
        if (bufferedBytes > MAX_STDIO_LINE_BYTES && buf.indexOf('\n') === -1) {
          await abortLineOverflow();
        }
        while (true) {
          const idx = buf.indexOf('\n');
          if (idx === -1) break;
          const rawLine = buf.slice(0, idx);
          if (Buffer.byteLength(rawLine, 'utf8') > MAX_STDIO_LINE_BYTES) {
            await abortLineOverflow();
          }
          const line = rawLine.trim();
          buf = buf.slice(idx + 1);
          bufferedBytes = Buffer.byteLength(buf, 'utf8');
          if (!line) continue;
          try {
            const parsed: unknown = JSON.parse(line);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
            const msg = parsed as JsonRpcMessage;
            this.hear(msg);
            if (isValidJsonRpcRequest(msg)) {
              if (this.queuedServerRequests >= MAX_PENDING_SERVER_REQUESTS) {
                if (this.proc === proc && !this.closed) {
                  try {
                    proc.stdin.write(
                      `${JSON.stringify({
                        jsonrpc: '2.0',
                        id: msg.id,
                        error: { code: -32000, message: 'Too many concurrent server-initiated requests' },
                      })}\n`,
                    );
                  } catch {
                    // child stdin closed
                  }
                }
                continue;
              }
              this.queuedServerRequests += 1;
              this.serverRequestChain = this.serverRequestChain
                .then(async () => {
                  if (this.proc !== proc || this.closed) return;
                  const reply = await handleServerInitiatedRequest(this.config.id, msg, this.config.onElicitation);
                  if (reply && this.proc === proc && !this.closed) {
                    try {
                      proc.stdin.write(`${JSON.stringify(reply)}\n`);
                    } catch {
                      // child stdin closed before elicitation reply could be written
                    }
                  }
                })
                .catch(() => {
                  // ignore elicitation handler/write failures on closing child
                })
                .finally(() => {
                  this.queuedServerRequests = Math.max(0, this.queuedServerRequests - 1);
                });
              continue;
            }
            if (typeof msg.id === 'number' && isValidJsonRpcResponse(msg)) {
              const p = this.pending.get(msg.id);
              if (p) {
                const rpcErr = msg.error !== undefined && msg.error !== null
                  ? extractJsonRpcError(msg.error, 'MCP error', this.config)
                  : undefined;
                this.pending.delete(msg.id);
                if (rpcErr) p.reject(rpcErr);
                else p.resolve(msg.result);
              }
            }
          } catch {
            // ignore non-JSON diagnostic lines
          }
        }
      }
    } catch {
      // stream closed on kill or plugin exit
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      if (this.proc === proc) {
        const tmpDirToClean = this.mcpTmpDir;
        this.proc = undefined;
        this.mcpTmpDir = undefined;
        const unanswered = [...this.pending.values()];
        this.pending.clear();
        const reason = this.whyItEnded(proc);
        // Ensure a child that closes stdout without exiting is terminated and never detached from stop()
        this.teardownPromise = reason.then(() => this.beginProcTeardown(proc, tmpDirToClean));
        const why = tooLong ?? await reason;
        for (const p of unanswered) {
          p.reject(new Error(`MCP plugin "${this.config.id}" disconnected: ${why}`));
        }
        this.reportEnd(why);
      }
    }
  }

  private notify(method: string, params: unknown): void {
    if (!this.proc) return;
    try {
      this.proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    } catch {
      // ignore write failure on closing child
    }
  }

  async request(method: string, params: unknown, timeoutMs = 30_000): Promise<unknown> {
    if (!this.proc) {
      throw new Error(`MCP server "${this.config.id}" is not ${this.why ? `running: ${this.why}` : 'started'}`);
    }
    const id = this.nextId++;
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`MCP server "${this.config.id}" request "${method}" timed out after ${timeoutMs}ms`));
          this.noticeSilence();
        }
      }, timeoutMs);
      unrefTimer(timer);
      this.pending.set(id, {
        resolve: (val) => { clearTimeout(timer); resolve(val); },
        reject: (err) => { clearTimeout(timer); reject(err); },
      });
      try {
        this.proc!.stdin.write(payload);
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  getPinEndpoint(): string {
    return resolveMcpPinEndpoint({ transport: 'stdio', command: this.config.command ?? [] });
  }

  async stop(): Promise<void> {
    this.closed = true;
    const proc = this.proc;
    const tmpDirToClean = this.mcpTmpDir;
    this.proc = undefined;
    this.mcpTmpDir = undefined;
    for (const p of this.pending.values()) {
      p.reject(new Error(`MCP plugin "${this.config.id}" stopped`));
    }
    this.pending.clear();
    if (proc) {
      await this.beginProcTeardown(proc, tmpDirToClean);
    } else if (this.teardownPromise) {
      await this.teardownPromise;
      if (tmpDirToClean) {
        try { rmSync(tmpDirToClean, { recursive: true, force: true }); } catch { /* ignore */ }
      }
    } else if (tmpDirToClean) {
      try { rmSync(tmpDirToClean, { recursive: true, force: true }); } catch { /* ignore */ }
    }
  }
}

function mergeMcpProtocolHeaders(
  extraHeaders: Readonly<Record<string, string>>,
  protocolHeaders: Readonly<Record<string, string>>,
): Record<string, string> {
  const out: Record<string, string> = {};
  const protocolKeysLower = new Set(Object.keys(protocolHeaders).map((k) => k.toLowerCase()));
  for (const [k, v] of Object.entries(extraHeaders)) {
    if (protocolKeysLower.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  for (const [k, v] of Object.entries(protocolHeaders)) {
    out[k] = v;
  }
  return out;
}

/**
 * Legacy MCP `2024-11-05` HTTP+SSE client:
 * opens `GET` (`Accept: text/event-stream`), receives same-origin validated `event: endpoint`,
 * POSTs JSON-RPC requests to that endpoint, and matches replies from the SSE stream or inline 200 JSON.
 */
export class McpHttpSseClient extends McpClientBase {
  protected readonly riskClass = 'network';
  private nextId = 1;
  private sseUrl?: string | undefined;
  private messageEndpoint?: string | undefined;
  private sseAbort?: AbortController | undefined;
  private readonly pending = new Map<number, PendingRpc>();
  private oauthToken?: McpOAuthTokenRecord | undefined;
  private serverRequestChain: Promise<void> = Promise.resolve();
  private queuedServerRequests = 0;

  constructor(
    config: McpServerConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    super(config);
    this.oauthToken = config.oauthToken;
  }

  protected askForTools(timeoutMs: number): Promise<unknown> {
    return this.request('tools/list', {}, timeoutMs);
  }

  getMessageEndpoint(): string | undefined {
    return this.messageEndpoint;
  }

  private buildAuthHeaders(serverUrl: string): Record<string, string> {
    return mergeOAuthHeader(this.config.headers, this.oauthToken, serverUrl);
  }

  private async tryRefreshOAuthOn401(url: string, accessTokenAtSend?: string): Promise<boolean> {
    if (!this.oauthToken) return false;
    if (!oauthTokenMatchesServerUrl(this.oauthToken.resource, url)) return false;
    // Another concurrent 401 handler already rotated the access token; retry with the fresh token
    // without issuing a redundant refresh-token rotation that could revoke the fresh access token.
    if (accessTokenAtSend !== undefined && this.oauthToken.accessToken !== accessTokenAtSend) {
      return true;
    }
    if (!this.oauthToken.refreshToken) return false;
    const refreshed = await this.renewSignIn(this.oauthToken, url, {
      ...this.config.oauthOptions,
      ...(this.config.dnsLookupFn && !this.config.oauthOptions?.dnsLookupFn ? { dnsLookupFn: this.config.dnsLookupFn } : {}),
      fetchImpl: this.config.oauthOptions?.fetchImpl ?? this.fetchImpl,
      ...(this.config.oauthOptions?.loadLatestToken ? { loadLatestToken: this.config.oauthOptions.loadLatestToken } : {}),
      saveToken: async (updated) => {
        this.oauthToken = updated;
        await this.config.onOAuthTokenRefreshed?.(updated);
      },
    });
    this.oauthToken = refreshed;
    return true;
  }

  async start(): Promise<void> {
    if (this.messageEndpoint) return;
    this.closed = false;
    this.why = undefined;
    const raw = this.config.url?.trim();
    if (!raw) throw new Error(`MCP HTTP+SSE server "${this.config.id}" url is empty`);
    const sseDest = await resolveSafeServiceDestination(raw, `MCP HTTP+SSE server "${this.config.id}" URL`, {
      allowQuery: true,
      preserveTrailingSlash: true,
      ...(this.config.dnsLookupFn
        ? { dnsLookupFn: this.config.dnsLookupFn }
        : this.fetchImpl !== fetch
          ? { dnsLookupFn: async () => [], allowUnresolvedDns: true }
          : {}),
    });
    if (this.closed) {
      throw new Error(`MCP HTTP+SSE "${this.config.id}" stopped during start`);
    }
    const url = sseDest.url.toString();
    this.sseUrl = url;
    this.sseAbort?.abort();
    const abort = new AbortController();
    this.sseAbort = abort;

    const openSseStream = async (allowOAuthRetry: boolean): Promise<Response> => {
      if (this.closed || this.sseAbort !== abort || abort.signal.aborted) {
        throw new Error(`MCP HTTP+SSE "${this.config.id}" stopped during start`);
      }
      const accessTokenAtSend = this.oauthToken?.accessToken;
      const r = await sendMcpHttpRequest(this.fetchImpl, sseDest, {
        method: 'GET',
        headers: mergeMcpProtocolHeaders(this.buildAuthHeaders(url), {
          Accept: 'text/event-stream',
        }),
        signal: abort.signal,
      });
      if (r.status >= 300 && r.status < 400) {
        const loc = r.headers.get('location') ?? undefined;
        await cancelResponseBody(r);
        throw new McpHttpRedirectError(this.config.id, r.status, loc);
      }
      if (r.status === 401) {
        const challenge = parseWwwAuthenticateBearer(r.headers.get('www-authenticate') ?? '');
        await cancelResponseBody(r);
        if (allowOAuthRetry && (await this.tryRefreshOAuthOn401(url, accessTokenAtSend))) {
          return openSseStream(false);
        }
        throw this.refused(challenge);
      }
      if (!r.ok || !r.body) {
        await cancelResponseBody(r);
        throw Object.assign(new Error(`MCP HTTP+SSE "${this.config.id}" stream open failed: HTTP ${r.status}`), { status: r.status });
      }
      return r;
    };

    const resp = await openSseStream(true);
    if (this.closed || this.sseAbort !== abort || abort.signal.aborted) {
      await cancelResponseBody(resp);
      throw new Error(`MCP HTTP+SSE "${this.config.id}" stopped during start`);
    }
    try {
      const endpointReady = new Promise<string>((resolve, reject) => {
        let settled = false;
        const finishResolve = (ep: string): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          abort.signal.removeEventListener('abort', onAbort);
          resolve(ep);
        };
        const finishReject = (err: Error): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          abort.signal.removeEventListener('abort', onAbort);
          reject(err);
        };
        const onAbort = (): void => {
          finishReject(new Error(`MCP HTTP+SSE "${this.config.id}" stopped during start`));
        };
        const timer = setTimeout(
          () => finishReject(new Error(`MCP HTTP+SSE "${this.config.id}" timed out waiting for endpoint event`)),
          15_000,
        );
        unrefTimer(timer);
        if (abort.signal.aborted) {
          onAbort();
          return;
        }
        abort.signal.addEventListener('abort', onAbort, { once: true });
        void this.consumeSse(
          resp.body!,
          abort,
          finishResolve,
          finishReject,
        );
      });

      const advertised = await endpointReady;
      if (this.closed || this.sseAbort !== abort || abort.signal.aborted) {
        throw new Error(`MCP HTTP+SSE "${this.config.id}" stopped during start`);
      }
      const validatedEndpoint = await validateSseEndpointUrl(url, advertised, this.fetchImpl !== fetch, this.config.dnsLookupFn);
      if (this.closed || this.sseAbort !== abort || abort.signal.aborted) {
        throw new Error(`MCP HTTP+SSE "${this.config.id}" stopped during start`);
      }
      this.messageEndpoint = validatedEndpoint;

      await this.request('initialize', {
        protocolVersion: '2024-11-05',
        clientInfo: CLIENT_INFO,
        capabilities: this.config.onElicitation ? { elicitation: {} } : {},
      });
      if (this.closed || this.sseAbort !== abort || abort.signal.aborted) {
        throw new Error(`MCP HTTP+SSE "${this.config.id}" stopped during start`);
      }
      await this.notify('notifications/initialized', {});
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  private async consumeSse(
    body: ReadableStream<Uint8Array>,
    abort: AbortController,
    onEndpoint: (endpoint: string) => void,
    onEndpointError: (err: Error) => void,
  ): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseFrameParser(DEFAULT_MAX_SSE_EVENT_BYTES);
    let resolvedEndpoint = false;
    try {
      while (!this.closed && !abort.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        const events = parser.push(decoder.decode(value, { stream: true }));
        for (const evt of events) {
          if (evt.event === 'endpoint' && !resolvedEndpoint) {
            resolvedEndpoint = true;
            onEndpoint(evt.data.trim());
            continue;
          }
          this.handleSsePayload(evt.data);
        }
      }
      for (const evt of parser.flush()) {
        if (evt.event === 'endpoint' && !resolvedEndpoint) {
          resolvedEndpoint = true;
          onEndpoint(evt.data.trim());
          continue;
        }
        this.handleSsePayload(evt.data);
      }
      if (!resolvedEndpoint) {
        onEndpointError(new Error(`MCP HTTP+SSE "${this.config.id}" closed before sending endpoint event`));
      }
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      if (!resolvedEndpoint) onEndpointError(error);
    } finally {
      if (!abort.signal.aborted) {
        abort.abort();
      }
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      if (this.sseAbort === abort) {
        this.sseAbort = undefined;
        this.messageEndpoint = undefined;
        for (const p of this.pending.values()) {
          p.reject(new Error(`MCP HTTP+SSE "${this.config.id}" stream closed`));
        }
        this.pending.clear();
        this.reportEnd('it closed the connection');
      }
    }
  }

  private handleSsePayload(rawData: string): void {
    const trimmed = rawData.trim();
    if (!trimmed || trimmed === '[DONE]') return;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const msg = parsed as JsonRpcMessage;
    this.hear(msg);
    if (isValidJsonRpcRequest(msg)) {
      if (this.queuedServerRequests >= MAX_PENDING_SERVER_REQUESTS) {
        if (this.messageEndpoint && !this.closed) {
          void this.postRaw({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32000, message: 'Too many concurrent server-initiated requests' },
          })
            .then((r) => cancelResponseBody(r))
            .catch(() => {});
        }
        return;
      }
      this.queuedServerRequests += 1;
      this.serverRequestChain = this.serverRequestChain
        .then(async () => {
          if (!this.messageEndpoint || this.closed) return;
          const reply = await handleServerInitiatedRequest(this.config.id, msg, this.config.onElicitation);
          if (reply && this.messageEndpoint && !this.closed) {
            await this.postRaw(reply).then((r) => cancelResponseBody(r)).catch(() => {});
          }
        })
        .catch(() => {})
        .finally(() => {
          this.queuedServerRequests = Math.max(0, this.queuedServerRequests - 1);
        });
      return;
    }
    if (typeof msg.id === 'number' && isValidJsonRpcResponse(msg)) {
      const p = this.pending.get(msg.id);
      if (p) {
        const rpcErr = msg.error !== undefined && msg.error !== null
          ? extractJsonRpcError(msg.error, 'MCP HTTP+SSE error', this.config, this.oauthToken)
          : undefined;
        this.pending.delete(msg.id);
        if (rpcErr) p.reject(rpcErr);
        else p.resolve(msg.result);
      }
    }
  }

  /**
   * Resolve the OAuth resource URL for `POST /messages`: when PRM `resource` is scoped
   * to the SSE endpoint (e.g. `https://host/mcp/sse`), authenticate sibling endpoints
   * under the same origin and parent directory (e.g. `https://host/mcp/messages?...`)
   * against `this.sseUrl` so OAuth `Authorization` and 401 refresh continue to work.
   */
  private resolvePostOAuthTargetUrl(): string {
    const ep = this.messageEndpoint!;
    const sse = this.sseUrl;
    if (!sse || !this.oauthToken) return ep;
    if (oauthTokenMatchesServerUrl(this.oauthToken.resource, ep)) return ep;
    try {
      const sseUrl = new URL(sse);
      const epUrl = new URL(ep);
      if (sseUrl.origin === epUrl.origin && oauthTokenMatchesServerUrl(this.oauthToken.resource, sse)) {
        const lastSlash = sseUrl.pathname.lastIndexOf('/');
        const parentPrefix = lastSlash >= 0 ? sseUrl.pathname.slice(0, lastSlash + 1) : '/';
        const trimmedParent = parentPrefix === '/' ? '/' : parentPrefix.slice(0, -1);
        if (epUrl.pathname === trimmedParent || epUrl.pathname.startsWith(parentPrefix)) {
          return sse;
        }
      }
    } catch {
      // fall through to messageEndpoint
    }
    return ep;
  }

  private async postRaw(payload: unknown, tooLate = AbortSignal.timeout(30_000), allowOAuthRetry = true): Promise<Response> {
    const endpoint = this.messageEndpoint;
    const abort = this.sseAbort;
    if (this.closed || !endpoint || !abort || abort.signal.aborted) {
      throw new Error(`MCP HTTP+SSE "${this.config.id}" is not started`);
    }
    const dest = await resolveSafeServiceDestination(endpoint, `MCP HTTP+SSE server "${this.config.id}" endpoint`, {
      allowQuery: true,
      preserveTrailingSlash: true,
      ...(this.config.dnsLookupFn
        ? { dnsLookupFn: this.config.dnsLookupFn }
        : this.fetchImpl !== fetch
          ? { dnsLookupFn: async () => [], allowUnresolvedDns: true }
          : {}),
    });
    if (this.closed || this.sseAbort !== abort || abort.signal.aborted || !this.messageEndpoint) {
      throw new Error(`MCP HTTP+SSE "${this.config.id}" stopped`);
    }
    const authTargetUrl = this.resolvePostOAuthTargetUrl();
    const accessTokenAtSend = this.oauthToken?.accessToken;
    const signal = AbortSignal.any([abort.signal, tooLate]);
    const resp = await sendMcpHttpRequest(this.fetchImpl, dest, {
      method: 'POST',
      headers: mergeMcpProtocolHeaders(this.buildAuthHeaders(authTargetUrl), {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      }),
      signal,
      body: JSON.stringify(payload),
    });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location') ?? undefined;
      await cancelResponseBody(resp);
      throw new McpHttpRedirectError(this.config.id, resp.status, loc);
    }
    if (resp.status === 401) {
      const challenge = parseWwwAuthenticateBearer(resp.headers.get('www-authenticate') ?? '');
      await cancelResponseBody(resp);
      if (allowOAuthRetry && !this.closed && this.sseAbort === abort && (await this.tryRefreshOAuthOn401(authTargetUrl, accessTokenAtSend))) {
        return this.postRaw(payload, tooLate, false);
      }
      throw this.refused(challenge);
    }
    return resp;
  }

  private async notify(method: string, params: unknown): Promise<void> {
    const resp = await this.postRaw({ jsonrpc: '2.0', method, params });
    await cancelResponseBody(resp);
  }

  async request(method: string, params: unknown, timeoutMs = 30_000): Promise<unknown> {
    if (!this.messageEndpoint) {
      throw new Error(`MCP HTTP+SSE "${this.config.id}" is not ${this.why ? `running: ${this.why}` : 'started'}`);
    }
    const id = this.nextId++;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const waitPromise = new Promise<unknown>((resolve, reject) => {
      timer = setTimeout(() => {
        if (this.pending.delete(id)) {
          reject(new Error(`MCP HTTP+SSE "${this.config.id}" request "${method}" timed out after ${timeoutMs}ms`));
          this.noticeSilence();
        }
      }, timeoutMs);
      unrefTimer(timer);
      this.pending.set(id, {
        resolve: (v) => { if (timer) clearTimeout(timer); resolve(v); },
        reject: (e) => { if (timer) clearTimeout(timer); reject(e); },
      });
    });
    // Suppress unhandled rejection if postRaw fails before waitPromise is awaited
    waitPromise.catch(() => {});

    const tooLate = AbortSignal.timeout(timeoutMs);
    let resp: Response;
    try {
      resp = await this.postRaw({ jsonrpc: '2.0', id, method, params }, tooLate);
    } catch (err) {
      this.pending.delete(id);
      if (timer) clearTimeout(timer);
      if (tooLate.aborted) this.noticeSilence();
      throw err;
    }
    if (!resp.ok) {
      await cancelResponseBody(resp);
      this.pending.delete(id);
      if (timer) clearTimeout(timer);
      throw new Error(`MCP HTTP+SSE "${this.config.id}" POST failed: HTTP ${resp.status}`);
    }
    const ct = (resp.headers.get('content-type') ?? '').toLowerCase();
    if (resp.status === 200 && ct.includes('application/json')) {
      try {
        const body = await readBoundedTextStream(resp, MAX_JSON_RESPONSE_BYTES);
        if (body.truncated) {
          throw new Error(`MCP HTTP+SSE "${this.config.id}" JSON response exceeded ${MAX_JSON_RESPONSE_BYTES} byte cap`);
        }
        const parsedRaw: unknown = JSON.parse(body.text || '{}');
        if (parsedRaw && typeof parsedRaw === 'object' && !Array.isArray(parsedRaw)) {
          const parsed = parsedRaw as JsonRpcMessage;
          if (parsed.id === id && isValidJsonRpcResponse(parsed)) {
            const p = this.pending.get(id);
            if (p) {
              const rpcErr = parsed.error !== undefined && parsed.error !== null
                ? extractJsonRpcError(parsed.error, 'MCP HTTP+SSE error', this.config, this.oauthToken)
                : undefined;
              this.pending.delete(id);
              if (rpcErr) p.reject(rpcErr);
              else p.resolve(parsed.result);
            }
          }
        }
      } catch (err) {
        this.pending.delete(id);
        if (timer) clearTimeout(timer);
        throw err;
      }
    } else {
      await cancelResponseBody(resp);
    }
    return waitPromise;
  }

  getPinEndpoint(): string {
    return resolveMcpPinEndpoint({ transport: 'sse', url: this.sseUrl ?? this.config.url });
  }

  async stop(): Promise<void> {
    this.closed = true;
    this.sseAbort?.abort();
    this.sseAbort = undefined;
    this.messageEndpoint = undefined;
    for (const p of this.pending.values()) {
      p.reject(new Error(`MCP HTTP+SSE "${this.config.id}" stopped`));
    }
    this.pending.clear();
  }
}

/**
 * Full Streamable HTTP MCP client supporting:
 * - Auto-negotiation: `2026-07-28` (`server/discover`) -> `2025-11-25` (`initialize`) -> `2024-11-05` HTTP+SSE fallback on 404/405
 * - `Mcp-Session-Id` validation, non-overwrite guard, single-flight 404 session renewal, and `DELETE` close
 * - POST SSE `Last-Event-ID` resumption (up to 2 attempts) + optional standalone GET SSE stream
 * - OAuth 2.1 Bearer header injection + 401 single-flight refresh & retry
 * - Elicitation capability advertisement & server-initiated `elicitation/create` dispatch
 * - Canonical SHA-256 tool schema pinning
 */
export class McpHttpClient extends McpClientBase {
  protected readonly riskClass = 'network';
  private nextId = 1;
  private mcpSessionId?: string | undefined;
  private negotiatedVersion: McpProtocolVersion;
  private legacySseDelegate?: McpHttpSseClient | undefined;
  private oauthToken?: McpOAuthTokenRecord | undefined;
  private renewInFlight?: Promise<void> | undefined;
  private standaloneSseStatus: 'idle' | 'open' | 'unsupported' | 'closed' = 'idle';
  private standaloneSseAbort?: AbortController | undefined;
  private saysWhenToolsChange = false;
  private lifecycleAbort = new AbortController();

  constructor(
    config: McpServerConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    super(config);
    this.oauthToken = config.oauthToken;
    this.negotiatedVersion = config.preferredProtocolVersion ?? DEFAULT_LEGACY_HANDSHAKE_VERSION;
  }

  protected askForTools(timeoutMs: number): Promise<unknown> {
    return this.request('tools/list', {}, { timeoutMs });
  }

  override get hasChangedTools(): boolean {
    return this.legacySseDelegate?.hasChangedTools ?? super.hasChangedTools;
  }

  override checkIsAlive(quietForMs: number): void {
    if (this.legacySseDelegate) this.legacySseDelegate.checkIsAlive(quietForMs);
    else super.checkIsAlive(quietForMs);
  }

  override getToolsDigest(): string | undefined {
    return this.legacySseDelegate?.getToolsDigest() ?? this.pinnedDigest;
  }

  getProtocolVersion(): McpProtocolVersion {
    return this.legacySseDelegate ? '2024-11-05' : this.negotiatedVersion;
  }

  getSessionId(): string | undefined {
    return this.mcpSessionId;
  }

  getStandaloneSseStatus(): 'idle' | 'open' | 'unsupported' | 'closed' {
    return this.standaloneSseStatus;
  }

  private async resolveDestination(): Promise<ResolvedDestination> {
    const raw = this.config.url?.trim();
    if (!raw) throw new Error(`MCP HTTP server "${this.config.id}" url is empty`);
    return resolveSafeServiceDestination(raw, `MCP HTTP server "${this.config.id}" URL`, {
      allowQuery: true,
      preserveTrailingSlash: true,
      ...(this.config.dnsLookupFn
        ? { dnsLookupFn: this.config.dnsLookupFn }
        : this.fetchImpl !== fetch
          ? { dnsLookupFn: async () => [], allowUnresolvedDns: true }
          : {}),
    });
  }

  private buildHeaders(
    url: string,
    method?: string,
    extra?: { readonly name?: string | undefined; readonly acceptSse?: boolean | undefined },
  ): Record<string, string> {
    const extraHeaders = mergeOAuthHeader(this.config.headers, this.oauthToken, url);
    return buildMcpRequestHeaders({
      protocolVersion: this.negotiatedVersion,
      method,
      name: extra?.name,
      sessionId: this.mcpSessionId,
      acceptSse: extra?.acceptSse,
      extraHeaders,
    });
  }

  private applySessionHeader(resp: Response, isInitialize: boolean): void {
    const rawHeader = resp.headers.get('mcp-session-id');
    if (rawHeader === null) return;
    const valid = validateMcpSessionId(rawHeader);
    if (!valid) {
      throw new Error(`MCP HTTP "${this.config.id}" returned invalid Mcp-Session-Id header`);
    }
    if (this.mcpSessionId && this.mcpSessionId !== valid && !isInitialize) {
      throw new Error(`MCP HTTP "${this.config.id}" attempted to overwrite active Mcp-Session-Id outside initialize`);
    }
    this.mcpSessionId = valid;
  }

  private async tryRefreshOAuthOn401(url: string, accessTokenAtSend?: string): Promise<boolean> {
    if (!this.oauthToken) return false;
    if (!oauthTokenMatchesServerUrl(this.oauthToken.resource, url)) return false;
    // Another concurrent 401 handler already rotated the access token; retry with the fresh token
    // without issuing a redundant refresh-token rotation that could revoke the fresh access token.
    if (accessTokenAtSend !== undefined && this.oauthToken.accessToken !== accessTokenAtSend) {
      return true;
    }
    if (!this.oauthToken.refreshToken) return false;
    const refreshed = await this.renewSignIn(this.oauthToken, url, {
      ...this.config.oauthOptions,
      ...(this.config.dnsLookupFn && !this.config.oauthOptions?.dnsLookupFn ? { dnsLookupFn: this.config.dnsLookupFn } : {}),
      fetchImpl: this.config.oauthOptions?.fetchImpl ?? this.fetchImpl,
      ...(this.config.oauthOptions?.loadLatestToken ? { loadLatestToken: this.config.oauthOptions.loadLatestToken } : {}),
      saveToken: async (updated) => {
        this.oauthToken = updated;
        await this.config.onOAuthTokenRefreshed?.(updated);
      },
    });
    this.oauthToken = refreshed;
    return true;
  }

  private async renewSession(expiredSessionId: string): Promise<void> {
    if (this.renewInFlight) {
      await this.renewInFlight;
      return;
    }
    if (this.mcpSessionId !== expiredSessionId) return;
    this.renewInFlight = (async () => {
      if (this.mcpSessionId !== expiredSessionId) return;
      this.mcpSessionId = undefined;
      await this.performLegacyInitialize();
      // Most often the server was restarted: its tools can be others, and it knows nothing of the stream.
      this.reportChangedTools();
      this.listenForChanges();
    })().finally(() => {
      this.renewInFlight = undefined;
    });
    return this.renewInFlight;
  }

  private async postJsonRpcResponse(responsePayload: Record<string, unknown>): Promise<void> {
    const dest = await this.resolveDestination();
    const url = dest.url.toString();
    const resp = await sendMcpHttpRequest(this.fetchImpl, dest, {
      method: 'POST',
      headers: this.buildHeaders(url, undefined, { acceptSse: false }),
      signal: AbortSignal.any([this.lifecycleAbort.signal, AbortSignal.timeout(15_000)]),
      body: JSON.stringify(responsePayload),
    });
    await cancelResponseBody(resp);
  }

  private async readPostSseForId(
    resp: Response,
    targetId: number,
  ): Promise<{ readonly matched?: JsonRpcMessage | undefined; readonly lastEventId?: string | undefined }> {
    if (!resp.body) return {};
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseFrameParser(DEFAULT_MAX_SSE_EVENT_BYTES);
    let matched: JsonRpcMessage | undefined;
    let lastEventId: string | undefined;

    const inspectEvent = async (evt: ParsedSseEvent): Promise<void> => {
      if (evt.id !== undefined) lastEventId = evt.id;
      const payload = evt.data.trim();
      if (!payload || payload === '[DONE]') return;
      let parsed: unknown;
      try {
        parsed = JSON.parse(payload);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const msg = parsed as JsonRpcMessage;
      this.hear(msg);
      if (isValidJsonRpcRequest(msg)) {
        const reply = await handleServerInitiatedRequest(this.config.id, msg, this.config.onElicitation);
        if (reply) await this.postJsonRpcResponse(reply).catch(() => {});
        return;
      }
      if (isValidJsonRpcResponse(msg) && (msg.id === targetId || (msg.id === undefined && matched === undefined))) {
        matched = msg;
      }
    };

    try {
      while (!matched) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        for (const evt of parser.push(decoder.decode(value, { stream: true }))) {
          await inspectEvent(evt);
          if (matched) break;
        }
      }
      if (!matched) {
        for (const evt of parser.flush()) {
          await inspectEvent(evt);
          if (matched) break;
        }
      }
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    return { matched, lastEventId };
  }

  private async resumePostSse(targetId: number, initialLastEventId: string): Promise<JsonRpcMessage | undefined> {
    let lastEventId = sanitizeLastEventIdHeader(initialLastEventId);
    if (!lastEventId) return undefined;
    for (let attempt = 0; attempt < MAX_POST_SSE_RESUME_ATTEMPTS; attempt += 1) {
      const dest = await this.resolveDestination();
      const url = dest.url.toString();
      const headers = mergeMcpProtocolHeaders(
        mergeOAuthHeader(this.config.headers, this.oauthToken, url),
        {
          Accept: 'text/event-stream',
          'Last-Event-ID': lastEventId,
          ...(supportsProtocolVersionHeader(this.negotiatedVersion) ? { 'MCP-Protocol-Version': this.negotiatedVersion } : {}),
          ...(this.mcpSessionId ? { 'Mcp-Session-Id': this.mcpSessionId } : {}),
        },
      );
      const resp = await sendMcpHttpRequest(this.fetchImpl, dest, {
        method: 'GET',
        headers,
        signal: AbortSignal.any([this.lifecycleAbort.signal, AbortSignal.timeout(30_000)]),
      });
      if (resp.status >= 300 && resp.status < 400) {
        const loc = resp.headers.get('location') ?? undefined;
        await cancelResponseBody(resp);
        throw new McpHttpRedirectError(this.config.id, resp.status, loc);
      }
      if (!resp.ok || !(resp.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream')) {
        await cancelResponseBody(resp);
        return undefined;
      }
      const res = await this.readPostSseForId(resp, targetId);
      if (res.matched) return res.matched;
      const nextLastEventId = sanitizeLastEventIdHeader(res.lastEventId);
      if (!nextLastEventId) return undefined;
      lastEventId = nextLastEventId;
    }
    return undefined;
  }

  async request(
    method: string,
    params: unknown,
    internalOpts?: { readonly allowSessionRenew?: boolean | undefined; readonly allowOAuthRetry?: boolean | undefined; readonly isInitialize?: boolean | undefined; readonly timeoutMs?: number | undefined },
  ): Promise<unknown> {
    if (this.legacySseDelegate) {
      return this.legacySseDelegate.request(method, params);
    }
    if (this.closed || this.lifecycleAbort.signal.aborted) {
      throw new Error(`MCP HTTP "${this.config.id}" is stopped`);
    }
    const dest = await this.resolveDestination().catch((err: unknown) => {
      if (this.lastAnswerAt > 0) this.reportEnd(`it cannot be reached: ${err instanceof Error ? err.message : String(err)}`);
      throw err;
    });
    if (this.closed || this.lifecycleAbort.signal.aborted) {
      throw new Error(`MCP HTTP "${this.config.id}" is stopped`);
    }
    const url = dest.url.toString();
    const id = this.nextId++;
    const isInit = internalOpts?.isInitialize ?? method === 'initialize';
    const timeoutMs = internalOpts?.timeoutMs ?? 30_000;
    const namedField = Object.hasOwn(NAMED_MCP_METHODS, method) ? NAMED_MCP_METHODS[method] : undefined;
    const routingName =
      namedField && params && typeof params === 'object' && !Array.isArray(params) && Object.hasOwn(params, namedField)
        && typeof (params as Record<string, unknown>)[namedField] === 'string'
        ? ((params as Record<string, unknown>)[namedField] as string)
        : undefined;

    const payloadParams =
      this.negotiatedVersion === LATEST_MCP_PROTOCOL_VERSION && params && typeof params === 'object' && !Array.isArray(params)
        ? {
            ...(params as Record<string, unknown>),
            _meta: {
              ...(((params as Record<string, unknown>)['_meta'] as Record<string, unknown> | undefined) ?? {}),
              ...buildStatelessClientMeta({
                protocolVersion: LATEST_MCP_PROTOCOL_VERSION,
                clientInfo: CLIENT_INFO,
                clientCapabilities: this.config.onElicitation ? { elicitation: {} } : {},
              }),
            },
          }
        : params;

    const sessionAtSend = this.mcpSessionId;
    const accessTokenAtSend = this.oauthToken?.accessToken;
    const tooLate = AbortSignal.timeout(timeoutMs);
    let resp: Response;
    try {
      resp = await sendMcpHttpRequest(this.fetchImpl, dest, {
        method: 'POST',
        headers: this.buildHeaders(url, method, { name: routingName }),
        signal: AbortSignal.any([this.lifecycleAbort.signal, tooLate]),
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params: payloadParams }),
      });
    } catch (err) {
      if (this.closed || this.lifecycleAbort.signal.aborted) throw err;
      if (tooLate.aborted) {
        this.noticeSilence();
        throw new Error(`MCP HTTP "${this.config.id}" request "${method}" timed out after ${timeoutMs}ms`);
      }
      const why = `it cannot be reached: ${err instanceof Error ? err.message : String(err)}`;
      this.reportEnd(why);
      throw new Error(`MCP server "${this.config.id}" is not running: ${why}`);
    }
    // A proxy says this of a server behind it that is gone.
    if (resp.status === 502 || resp.status === 503) this.reportEnd(`it answered HTTP ${resp.status}`);
    this.lastAnswerAt = Date.now();

    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location') ?? undefined;
      await cancelResponseBody(resp);
      throw new McpHttpRedirectError(this.config.id, resp.status, loc);
    }

    if (resp.status === 401) {
      const challenge = parseWwwAuthenticateBearer(resp.headers.get('www-authenticate') ?? '');
      await cancelResponseBody(resp);
      if (internalOpts?.allowOAuthRetry !== false && (await this.tryRefreshOAuthOn401(url, accessTokenAtSend))) {
        return this.request(method, params, { ...internalOpts, allowOAuthRetry: false });
      }
      throw this.refused(challenge);
    }

    if (resp.status === 403) {
      const challenge = parseWwwAuthenticateBearer(resp.headers.get('www-authenticate') ?? '');
      if (challenge?.error === 'insufficient_scope') {
        await cancelResponseBody(resp);
        throw this.refused(challenge, 403);
      }
    }

    if (resp.status === 404 && sessionAtSend && !isInit && internalOpts?.allowSessionRenew !== false) {
      await cancelResponseBody(resp);
      await this.renewSession(sessionAtSend);
      return this.request(method, params, { ...internalOpts, allowSessionRenew: false });
    }

    if (!resp.ok) {
      await cancelResponseBody(resp);
      const err = new Error(`MCP HTTP "${this.config.id}" failed: HTTP ${resp.status}`) as Error & { status?: number };
      err.status = resp.status;
      throw err;
    }

    try {
      this.applySessionHeader(resp, isInit);
    } catch (err) {
      await cancelResponseBody(resp);
      throw err;
    }

    if (resp.status === 202 || resp.status === 204) {
      await cancelResponseBody(resp);
      throw new Error(`MCP HTTP "${this.config.id}" request "${method}" received HTTP ${resp.status} without JSON-RPC response`);
    }

    const contentType = (resp.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/event-stream') && resp.body) {
      const first = await this.readPostSseForId(resp, id).catch((err: unknown) => {
        if (tooLate.aborted) this.noticeSilence();
        else this.checkIsAlive(0);
        throw err;
      });
      let matched = first.matched;
      if (!matched && first.lastEventId) {
        matched = await this.resumePostSse(id, first.lastEventId);
      }
      if (!matched) {
        this.checkIsAlive(0);
        throw new Error(`MCP HTTP "${this.config.id}" SSE stream for "${method}" ended without a matching JSON-RPC reply`);
      }
      if (matched.error !== undefined && matched.error !== null) {
        throw extractJsonRpcError(matched.error, 'MCP HTTP SSE error', this.config, this.oauthToken);
      }
      return matched.result;
    }

    const body = await readBoundedTextStream(resp, MAX_JSON_RESPONSE_BYTES);
    if (body.truncated) {
      throw new Error(`MCP HTTP "${this.config.id}" JSON response exceeded ${MAX_JSON_RESPONSE_BYTES} byte cap`);
    }
    const trimmed = body.text.trim();
    if (!trimmed) {
      throw new Error(`MCP HTTP "${this.config.id}" request "${method}" returned empty response body`);
    }
    let parsedRaw: unknown;
    try {
      parsedRaw = JSON.parse(trimmed);
    } catch {
      throw new Error(`MCP HTTP "${this.config.id}" request "${method}" returned non-JSON response body`);
    }
    if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) {
      throw new Error(`MCP HTTP "${this.config.id}" request "${method}" returned non-object JSON-RPC response`);
    }
    const parsed = parsedRaw as JsonRpcMessage;
    if (!isValidJsonRpcResponse(parsed)) {
      throw new Error(`MCP HTTP "${this.config.id}" request "${method}" returned invalid JSON-RPC response envelope`);
    }
    if (parsed.error !== undefined && parsed.error !== null) {
      throw extractJsonRpcError(parsed.error, 'MCP HTTP error', this.config, this.oauthToken);
    }
    return parsed.result;
  }

  private async notify(method: string, params: unknown): Promise<void> {
    if (this.closed || this.lifecycleAbort.signal.aborted) return;
    const dest = await this.resolveDestination();
    if (this.closed || this.lifecycleAbort.signal.aborted) return;
    const url = dest.url.toString();
    const resp = await sendMcpHttpRequest(this.fetchImpl, dest, {
      method: 'POST',
      headers: this.buildHeaders(url, method, { acceptSse: false }),
      signal: AbortSignal.any([this.lifecycleAbort.signal, AbortSignal.timeout(10_000)]),
      body: JSON.stringify({ jsonrpc: '2.0', method, params }),
    });
    if (resp.status >= 300 && resp.status < 400) {
      const loc = resp.headers.get('location') ?? undefined;
      await cancelResponseBody(resp);
      throw new McpHttpRedirectError(this.config.id, resp.status, loc);
    }
    await cancelResponseBody(resp);
  }

  private async performLegacyInitialize(): Promise<void> {
    this.negotiatedVersion =
      this.config.preferredProtocolVersion && this.config.preferredProtocolVersion !== LATEST_MCP_PROTOCOL_VERSION
        ? this.config.preferredProtocolVersion
        : DEFAULT_LEGACY_HANDSHAKE_VERSION;
    const initRes = (await this.request(
      'initialize',
      {
        protocolVersion: this.negotiatedVersion,
        clientInfo: CLIENT_INFO,
        capabilities: this.config.onElicitation ? { elicitation: {} } : {},
      },
      { isInitialize: true, allowSessionRenew: false },
    )) as { protocolVersion?: string; capabilities?: { tools?: { listChanged?: unknown } | null } | null } | undefined;
    if (initRes?.protocolVersion && isSupportedMcpProtocolVersion(initRes.protocolVersion)) {
      this.negotiatedVersion = initRes.protocolVersion;
    }
    this.saysWhenToolsChange = initRes?.capabilities?.tools?.listChanged === true;
    this.why = undefined;
    await this.notify('notifications/initialized', {}).catch(() => {});
  }

  async start(): Promise<void> {
    this.closed = false;
    this.why = undefined;
    if (this.lifecycleAbort.signal.aborted) {
      this.lifecycleAbort = new AbortController();
    }
    const startAbort = this.lifecycleAbort;
    const startLegacySseDelegate = async (): Promise<void> => {
      if (this.closed || startAbort.signal.aborted) {
        throw new Error(`MCP HTTP "${this.config.id}" stopped during start`);
      }
      const sse = new McpHttpSseClient(
        {
          ...this.config,
          ...(this.oauthToken ? { oauthToken: this.oauthToken } : {}),
          onEnded: (why) => this.reportEnd(why),
        },
        this.fetchImpl,
      );
      this.legacySseDelegate = sse;
      const onStop = (): void => {
        void sse.stop();
      };
      startAbort.signal.addEventListener('abort', onStop, { once: true });
      try {
        await sse.start();
        if (this.closed || startAbort.signal.aborted || this.legacySseDelegate !== sse) {
          await sse.stop();
          if (this.legacySseDelegate === sse) this.legacySseDelegate = undefined;
          throw new Error(`MCP HTTP "${this.config.id}" stopped during start`);
        }
      } catch (err) {
        if (this.legacySseDelegate === sse) this.legacySseDelegate = undefined;
        await sse.stop().catch(() => {});
        throw err;
      } finally {
        startAbort.signal.removeEventListener('abort', onStop);
      }
    };

    if (this.config.transport === 'sse') {
      await startLegacySseDelegate();
      return;
    }

    // Step 1: Try modern stateless 2026-07-28 `server/discover` unless caller pinned an older version
    if (!this.config.preferredProtocolVersion || this.config.preferredProtocolVersion === LATEST_MCP_PROTOCOL_VERSION) {
      this.negotiatedVersion = LATEST_MCP_PROTOCOL_VERSION;
      try {
        const discovered = (await this.request('server/discover', {}, { allowSessionRenew: false })) as {
          protocolVersion?: string;
        } | undefined;
        if (this.closed || startAbort.signal.aborted) {
          throw new Error(`MCP HTTP "${this.config.id}" stopped during start`);
        }
        if (discovered && (!discovered.protocolVersion || discovered.protocolVersion === LATEST_MCP_PROTOCOL_VERSION)) {
          return;
        }
      } catch (err) {
        if (this.closed || startAbort.signal.aborted) {
          throw new Error(`MCP HTTP "${this.config.id}" stopped during start`);
        }
        if (err instanceof McpHttpRedirectError || err instanceof McpUnauthorizedError || err instanceof McpSignInOverError) throw err;
        // Fall through to legacy Streamable HTTP handshake
      }
    }

    // Step 2: Try stateful Streamable HTTP `initialize` (2025-11-25)
    try {
      if (this.closed || startAbort.signal.aborted) {
        throw new Error(`MCP HTTP "${this.config.id}" stopped during start`);
      }
      await this.performLegacyInitialize();
      if (this.closed || startAbort.signal.aborted) {
        throw new Error(`MCP HTTP "${this.config.id}" stopped during start`);
      }
      this.listenForChanges();
      return;
    } catch (err) {
      if (this.closed || startAbort.signal.aborted) {
        throw new Error(`MCP HTTP "${this.config.id}" stopped during start`);
      }
      if (err instanceof McpHttpRedirectError || err instanceof McpUnauthorizedError || err instanceof McpSignInOverError) throw err;
      const status = (err as { status?: number }).status;
      if (status === 404 || status === 405) {
        // Step 3: Auto-fallback to legacy 2024-11-05 HTTP+SSE (preserve any refreshed OAuth token)
        await startLegacySseDelegate();
        return;
      }
      throw err;
    }
  }

  private listenForChanges(): void {
    if ((this.config.enableStandaloneSse || this.saysWhenToolsChange) && this.mcpSessionId) {
      void this.openStandaloneSseStream().catch(() => {});
    }
  }

  /**
   * Open optional standalone GET SSE stream for stateful Streamable HTTP servers, with bounded reconnect backoff.
   */
  async openStandaloneSseStream(): Promise<void> {
    if (this.closed || !this.mcpSessionId || this.lifecycleAbort.signal.aborted) return;
    this.standaloneSseAbort?.abort();
    const abort = new AbortController();
    this.standaloneSseAbort = abort;
    const onLifecycleAbort = (): void => {
      abort.abort(this.lifecycleAbort.signal.reason);
    };
    this.lifecycleAbort.signal.addEventListener('abort', onLifecycleAbort, { once: true });

    let consecutive = 0;
    let delayMs = 100;
    let lastEventId: string | undefined;
    const reconnectTimestamps: number[] = [];

    try {
      while (!this.closed && !abort.signal.aborted) {
        let resp: Response;
        try {
          const dest = await this.resolveDestination();
          const url = dest.url.toString();
          const safeLastEventId = sanitizeLastEventIdHeader(lastEventId);
          const headers = mergeMcpProtocolHeaders(
            mergeOAuthHeader(this.config.headers, this.oauthToken, url),
            {
              Accept: 'text/event-stream',
              ...(supportsProtocolVersionHeader(this.negotiatedVersion) ? { 'MCP-Protocol-Version': this.negotiatedVersion } : {}),
              ...(this.mcpSessionId ? { 'Mcp-Session-Id': this.mcpSessionId } : {}),
              ...(safeLastEventId ? { 'Last-Event-ID': safeLastEventId } : {}),
            },
          );
          resp = await sendMcpHttpRequest(this.fetchImpl, dest, { method: 'GET', headers, signal: abort.signal });
        } catch {
          break;
        }
        if (resp.status === 405) {
          await cancelResponseBody(resp);
          this.standaloneSseStatus = 'unsupported';
          return;
        }
        if (!resp.ok || !resp.body) {
          await cancelResponseBody(resp);
          this.standaloneSseStatus = 'closed';
          return;
        }
        this.standaloneSseStatus = 'open';
        const openedAt = Date.now();
        let receivedAnyEvent = false;
        let serverRetryMs: number | undefined;
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        const parser = new SseFrameParser(DEFAULT_MAX_SSE_EVENT_BYTES);
        const handleStandaloneEvent = async (evt: ParsedSseEvent): Promise<void> => {
          receivedAnyEvent = true;
          if (evt.id !== undefined) lastEventId = evt.id;
          if (evt.retryMs !== undefined) serverRetryMs = evt.retryMs;
          const trimmed = evt.data.trim();
          if (!trimmed) return;
          try {
            const parsed: unknown = JSON.parse(trimmed);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
            const msg = parsed as JsonRpcMessage;
            this.hear(msg);
            if (isValidJsonRpcRequest(msg)) {
              const reply = await handleServerInitiatedRequest(this.config.id, msg, this.config.onElicitation);
              if (reply) await this.postJsonRpcResponse(reply).catch(() => {});
            }
          } catch { /* ignore */ }
        };
        // Many servers close a stream that is quiet for a while; one that was open for a moment only is not for us.
        const lastedLong = (): boolean => Date.now() - openedAt >= 5_000;
        try {
          while (!this.closed && !abort.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value) continue;
            for (const evt of parser.push(decoder.decode(value, { stream: true }))) {
              await handleStandaloneEvent(evt);
            }
          }
          if (!this.closed && !abort.signal.aborted) {
            const tail = decoder.decode();
            if (tail) {
              for (const evt of parser.push(tail)) {
                await handleStandaloneEvent(evt);
              }
            }
            for (const evt of parser.flush()) {
              await handleStandaloneEvent(evt);
            }
          }
        } catch {
          if (!lastedLong()) {
            // Do not retry read errors; abort request so pinned HTTP socket is immediately torn down
            if (!abort.signal.aborted) abort.abort();
            this.standaloneSseStatus = 'closed';
            this.checkIsAlive(0);
            return;
          }
        } finally {
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
        if ((!receivedAnyEvent && !lastedLong()) || this.closed || abort.signal.aborted) {
          this.standaloneSseStatus = 'closed';
          return;
        }
        // The server itself may have ended.
        this.checkIsAlive(0);
        if (Date.now() - openedAt >= 30_000) {
          consecutive = 0;
          delayMs = 100;
        }
        consecutive += 1;
        const now = Date.now();
        while (reconnectTimestamps.length > 0 && now - reconnectTimestamps[0]! > 60_000) {
          reconnectTimestamps.shift();
        }
        reconnectTimestamps.push(now);
        if (!lastedLong() && (consecutive > 10 || reconnectTimestamps.length > 10)) {
          this.standaloneSseStatus = 'closed';
          return;
        }
        const waitMs = serverRetryMs !== undefined ? Math.min(60_000, serverRetryMs) : Math.min(30_000, delayMs);
        delayMs = Math.min(30_000, delayMs * 2);
        await new Promise<void>((resolve) => {
          if (abort.signal.aborted) {
            resolve();
            return;
          }
          const onAbort = (): void => {
            clearTimeout(t);
            resolve();
          };
          const t = setTimeout(() => {
            abort.signal.removeEventListener('abort', onAbort);
            resolve();
          }, waitMs);
          unrefTimer(t);
          abort.signal.addEventListener('abort', onAbort, { once: true });
        });
      }
    } finally {
      if (!abort.signal.aborted) abort.abort();
      this.lifecycleAbort.signal.removeEventListener('abort', onLifecycleAbort);
      if (this.standaloneSseAbort === abort) {
        this.standaloneSseAbort = undefined;
        if (this.standaloneSseStatus !== 'unsupported') {
          this.standaloneSseStatus = 'closed';
        }
      }
    }
  }

  override getDiscoveredToolInfos(): readonly McpToolInfo[] {
    return this.legacySseDelegate?.getDiscoveredToolInfos() ?? super.getDiscoveredToolInfos();
  }

  getPinEndpoint(): string {
    return this.legacySseDelegate?.getPinEndpoint() ?? resolveMcpPinEndpoint({ transport: 'http', url: this.config.url });
  }

  override async listRawTools(): Promise<readonly PinnableMcpTool[]> {
    return this.legacySseDelegate?.listRawTools() ?? super.listRawTools();
  }

  override async listToolInfos(): Promise<readonly McpToolInfo[]> {
    return this.legacySseDelegate?.listToolInfos() ?? super.listToolInfos();
  }

  override async listTools(): Promise<CoreToolDefinition[]> {
    return this.legacySseDelegate?.listTools() ?? super.listTools();
  }

  override async listPinnedTools(): Promise<PinnedTools> {
    return this.legacySseDelegate?.listPinnedTools() ?? super.listPinnedTools();
  }

  override async readResource(uri: string, options?: McpReadResourceOptions): Promise<McpReadResourceResult> {
    return this.legacySseDelegate?.readResource(uri, options) ?? super.readResource(uri, options);
  }

  async stop(): Promise<void> {
    this.closed = true;
    this.lifecycleAbort.abort(new Error(`MCP HTTP "${this.config.id}" stopped`));
    this.standaloneSseAbort?.abort();
    this.standaloneSseAbort = undefined;
    if (this.legacySseDelegate) {
      await this.legacySseDelegate.stop();
      this.legacySseDelegate = undefined;
      return;
    }
    if (this.mcpSessionId && this.config.url) {
      const sessionId = this.mcpSessionId;
      this.mcpSessionId = undefined;
      try {
        const dest = await this.resolveDestination();
        const url = dest.url.toString();
        const delHeaders = mergeMcpProtocolHeaders(
          mergeOAuthHeader(this.config.headers, this.oauthToken, url),
          {
            'Mcp-Session-Id': sessionId,
            ...(supportsProtocolVersionHeader(this.negotiatedVersion) ? { 'MCP-Protocol-Version': this.negotiatedVersion } : {}),
          },
        );
        const delResp = await sendMcpHttpRequest(this.fetchImpl, dest, {
          method: 'DELETE',
          headers: delHeaders,
          signal: AbortSignal.timeout(5_000),
        });
        await cancelResponseBody(delResp);
      } catch {
        // Best-effort session DELETE on close
      }
    }
  }
}
