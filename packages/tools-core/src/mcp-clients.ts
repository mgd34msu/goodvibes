import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { z } from 'zod';
import { fileSizeText, lastChars, readableErrorBody, unrefTimer, withNulls, type McpLeftOutTool } from '@goodvibes/contracts';
import { GOODVIBES_VERSION } from '@goodvibes/contracts/version';
import { endWholeProgram, markForProgram, type NotEnded } from '@goodvibes/driver-core';
import { isLongNumber, parseJsonExactly, redactKnownValues, roundLongNumbers, secretValuesIn } from '@goodvibes/redaction';
import {
  askGitBeforehand,
  assertLeadsWhereAdded,
  assertNotGoodVibesProductHome,
  buildSanitizedEnv,
  IncomingMessage,
  inputOf,
  isLongJson,
  letFinish,
  OUT_OF_MEMORY,
  Pace,
  parseLongJson,
  pinnedHttpRequestAnyAddress,
  readBoundedTextStream,
  readJsonLine,
  removeTemporary,
  resolvePathThroughSymlinks,
  resolveSafeServiceDestination,
  signalCommand,
  SseFrameParser,
  startExpendable,
  startIn,
  startMarked,
  temporaryPath,
  untilSandboxIsKnown,
  wasConnectionLost,
  watchMemory,
  wrapContainedCommand,
  type DnsLookupFn,
  type ParsedSseEvent,
  type ResolvedDestination,
  type RoomFor,
  type TooLargeMessage,
} from '@goodvibes/sandbox';
import type { CoreToolDefinition, ToolExecutionContext, ToolRunOutput } from './index.ts';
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
  type McpToolPinStore,
  type PinnableMcpTool,
} from './mcp/tool-pinning.ts';
import {
  buildMcpToolInfos,
  DEFAULT_ALLOWED_MCP_RESOURCE_SCHEMES,
  extractMcpToolUiResourceUri,
  isMcpInputSchemaDeclarable,
  MCP_APPS_EXTENSION,
  mcpResourceAddress,
  mcpToolCallers,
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
import { readToolList, type RawMcpTool, type ToolList } from './mcp/tool-list-parser.ts';
import { readMcpResource, readMcpToolResult, type McpToolResult } from './mcp/tool-result.ts';
import { describeMcpProgress, paceProgress, type CallProgress } from './mcp/progress.ts';

export {
  buildMcpToolInfos,
  DEFAULT_ALLOWED_MCP_RESOURCE_SCHEMES,
  extractMcpToolUiResourceUri,
  isMcpInputSchemaDeclarable,
  parseMcpReadResourceResult,
  validateMcpResourceUri,
  type McpReadResourceOptions,
  type McpReadResourceResult,
  type McpResourceContentItem,
  type McpSchemaDeclarabilityResult,
  type McpToolDescriptor,
  type McpToolExposure,
  type McpToolInfo,
  type RawMcpTool,
};

export interface McpServerConfig {
  readonly id: string;
  readonly transport?: 'stdio' | 'http' | 'sse' | undefined;
  readonly command?: readonly string[] | undefined;
  readonly url?: string | undefined;
  readonly headers?: Record<string, string> | undefined;
  readonly cwd: string;
  readonly env?: Record<string, string | undefined> | undefined;
  /**
   * For a program, see `wrapContainedCommand`: with it, the server sees what the agent's commands see, and what it
   * writes to the home folder is kept.
   */
  readonly sessionFolder?: string | undefined;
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
  /** The server asked with a form that can't be read, and was told why. */
  readonly onUnreadableQuestion?: ((question: { readonly message: string; readonly requestedSchema: unknown }, why: string) => void) | undefined;
  /** The server says that its tools changed. */
  readonly onToolsChanged?: (() => void) | undefined;
  /** The server ended by itself, cannot be reached or no longer answers. */
  readonly onEnded?: ((why: string) => void) | undefined;
  /** Its program was stopped, and something of it is still there that can't be ended any sooner. */
  readonly onLeft?: ((left: NotEnded) => void) | undefined;
  /** Optional OAuth 2.1 Bearer token record bound to this server URL. */
  readonly oauthToken?: McpOAuthTokenRecord | undefined;
  readonly onOAuthTokenRefreshed?: ((token: McpOAuthTokenRecord) => Promise<void> | void) | undefined;
  /** The server refused a request: there is no sign-in, or it no longer holds. */
  readonly onUnauthorized?: ((why: McpUnauthorizedError | McpSignInOverError) => void) | undefined;
  /** After a refusal it lets GoodVibes in again, with the same sign-in or key. */
  readonly onLetIn?: (() => void) | undefined;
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
  /** Whether a message of so many characters can be kept; without it the free memory says so. */
  readonly roomFor?: RoomFor | undefined;
}

interface PendingRpc {
  readonly resolve: (val: unknown) => void;
  readonly reject: (err: Error) => void;
}

interface JsonRpcMessage {
  readonly jsonrpc?: string | undefined;
  readonly id?: string | number | null | undefined;
  readonly method?: string | undefined;
  readonly params?: unknown;
  readonly result?: unknown;
  readonly error?: { readonly code?: number | undefined; readonly message?: string | undefined; readonly data?: unknown } | undefined;
}

/** Reads the JSON of a message. A long one, with a film in it for example, is read in steps, so that everything else goes on. */
const readMessage = async (json: string): Promise<unknown> => (isLongJson(json) ? parseLongJson(json, parseJsonExactly) : parseJsonExactly(json));

/** What a tool returns keeps all digits of its numbers. Code reads the rest, the schemas of the tools for example, and needs JavaScript's. */
const resultOf = (method: string, result: unknown): unknown => (method === 'tools/call' ? result : roundLongNumbers(result));

export class McpHttpRedirectError extends Error {
  readonly status: number;
  readonly location: string | undefined;

  constructor(serverId: string, status: number, location: string | undefined) {
    super(`The MCP server "${serverId}" points to another address (HTTP ${status})${location ? `: ${location}` : ''}. If that one is right, change the server's address to it.`);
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
    const said = `HTTP ${status}${challenge?.error ? `, ${challenge.error}` : ''}`;
    super(status === 403
      ? `The sign-in to the MCP server "${serverId}" does not allow this (${said}).`
      : `The MCP server "${serverId}" needs a sign-in or a key (${said}).`);
    this.name = 'McpUnauthorizedError';
    this.status = status;
    this.challenge = challenge;
  }
}

const tooLargeError = (serverId: string, { chars }: TooLargeMessage): Error => new Error(
  `The answer of the MCP server "${serverId}" is too large for the free memory: more than ${fileSizeText(chars)}. Ask it for less at once.`,
);

/** Refuses the call a message answers that is too large; everything else goes on. */
function refuseTooLarge(serverId: string, pending: ReadonlyMap<number, PendingRpc>, message: TooLargeMessage | undefined): void {
  if (message?.answers !== undefined) pending.get(message.answers)?.reject(tooLargeError(serverId, message));
}

export const MAX_POST_SSE_RESUME_ATTEMPTS = 2;
/** Of what a program wrote on its error output before it ended, in characters. */
const MAX_SAID_AT_END = 2_000;
/** How long a stopped program has to end by itself before it is killed. */
const STOP_GRACE_MS = 500;

const CLIENT_INFO = { name: 'GoodVibes', version: GOODVIBES_VERSION } as const;

const clientCapabilities = ({ onElicitation }: McpServerConfig) => ({
  ...(onElicitation ? { elicitation: {} } : {}),
  extensions: MCP_APPS_EXTENSION,
});

function computeToolsDigest(tools: ReadonlyArray<PinnableMcpTool>): string {
  const canonical = [...tools]
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map((t) => ({ name: t.name, hash: canonicalToolSchemaHash(t) }));
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
}

/** What a request asks for: a tool or a resource by its name, all else by its kind. */
function askedIn(method: string, params: unknown): string {
  const named = isPlainJsonObject(params) ? params[NAMED_MCP_METHODS[method] ?? ''] : undefined;
  return typeof named === 'string' ? `${method} ${named}` : method;
}

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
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
  const digest = computeToolsDigest(rawTools);
  // GoodVibes 4.3.0 and older made the digest from the first page. The tools of the others are checked one by one.
  const fromOldVersion = pinStore !== undefined && onFirstPage < rawTools.length
    && pinnedDigest === computeToolsDigest(rawTools.slice(0, onFirstPage));
  if (pinnedDigest && pinnedDigest !== digest && !fromOldVersion) {
    throw new McpToolsChangedError(
      `The MCP server "${serverId}" describes its tools differently than when you added it, so none of them is used.`,
      [],
    );
  }
  if (pinStore) {
    const check = pinStore.verifyOrAutoPin(serverId, endpoint, rawTools, onFirstPage);
    if (check.status === 'drifted') {
      const changed = check.drifted.map((tool) => tool.toolName);
      throw new McpToolsChangedError(
        `The MCP server "${serverId}" describes these tools differently than when you added it: ${changed.join(', ')}`,
        changed,
      );
    }
  }
  return digest;
}

async function handleServerInitiatedRequest(
  { id: serverId, onElicitation, onUnreadableQuestion }: McpServerConfig,
  msg: JsonRpcMessage,
  takenBack: AbortSignal,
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
  const params = roundLongNumbers(msg.params);
  const parsed = parseElicitationParams(isLongNumber(msg.id) ? msg.id.rawJSON : msg.id, serverId, params);
  if (!parsed.ok) {
    const { message, requestedSchema } = isPlainJsonObject(params) ? params : {};
    onUnreadableQuestion?.({ message: typeof message === 'string' ? message : '', requestedSchema }, parsed.error);
    return {
      jsonrpc: '2.0',
      id: msg.id,
      error: { code: MCP_ERROR_CODES.INVALID_REQUEST, message: parsed.error },
    };
  }
  const res = await onElicitation(parsed.request, takenBack);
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
      result: { action: 'accept', content: withNulls({ mayBeNull: parsed.request.mayBeNull ?? [] }, validated.content) },
    };
  }
  return {
    jsonrpc: '2.0',
    id: msg.id,
    result: { action: res.action },
  };
}

const MAX_OPEN_QUESTIONS = 16;

/**
 * What a server asks by itself over one connection. The user can take long to answer a question, so nothing else that the
 * server says or asks waits for that.
 */
class ServerRequests {
  private readonly open = new Map<string, AbortController>();

  constructor(private readonly config: McpServerConfig) {}

  answer(msg: JsonRpcMessage, send: (reply: Record<string, unknown>) => unknown): void {
    const key = JSON.stringify(msg.id);
    // A stream that is opened again can bring one that is asked already.
    if (this.open.has(key)) return;
    if (msg.method === 'elicitation/create' && this.open.size >= MAX_OPEN_QUESTIONS) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'Too many concurrent server-initiated requests' } });
      return;
    }
    const takenBack = new AbortController();
    this.open.set(key, takenBack);
    void handleServerInitiatedRequest(this.config, msg, takenBack.signal)
      .catch((err: unknown) => ({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: MCP_ERROR_CODES.INTERNAL_ERROR, message: err instanceof Error ? err.message : String(err) },
      }))
      .then((reply) => {
        this.open.delete(key);
        if (reply && !takenBack.signal.aborted) send(reply);
      });
  }

  /** Servers give a question up after a while, most of them after a minute. */
  hear(msg: JsonRpcMessage): void {
    if (msg.method !== 'notifications/cancelled' || !isPlainJsonObject(msg.params)) return;
    this.open.get(JSON.stringify(msg.params['requestId']))?.abort();
  }
}

/**
 * A server without a call that says nothing for this long hangs, and is started again. So is one at an address that
 * leaves a question of its start unanswered for this long: there a new try costs nothing, and nothing is lost by it.
 */
const HUNG_AFTER_MS = 5 * 60_000;

/** So often a server that is silent during a call is asked whether it is still there. Its call goes on either way. */
const ASK_DURING_CALL_MS = 60_000;

/** Servers that don't know the newest way to begin can leave this question unanswered; then the older one is tried. */
const FIRST_QUESTION_LIMIT_MS = 30_000;

const notAnsweredText = (limitMs: number): string =>
  `it has not answered for ${limitMs < 60_000 ? `${limitMs / 1_000} seconds` : `${limitMs / 60_000} minutes`}`;

/** Without a time limit: it ends with the answer, with the server or its connection, or when `signal` says so. */
interface RunningCall {
  readonly signal: AbortSignal;
  /** The id of the request it was last sent as. */
  requestId?: number | undefined;
}

type CallContext = Pick<ToolExecutionContext, 'signal' | 'onProgress'>;

function whyStopped(signal: AbortSignal): Error {
  return signal.reason instanceof Error ? signal.reason : new Error('The call was stopped');
}

const connectionLostText = (serverId: string): string => `The connection to the MCP server "${serverId}" was lost before the answer came`;

/** The answer to the request `id`, which whoever hears it hands to the entry in `pending`. */
function waitForAnswer(
  pending: Map<number, PendingRpc>,
  id: number,
  limit: number | RunningCall,
  onTooLate: () => Error,
): Promise<unknown> {
  const answer = new Promise<unknown>((resolve, reject) => {
    const signal = typeof limit === 'number' ? undefined : limit.signal;
    let isSettled = false;
    const settle = (how: () => void): void => {
      if (isSettled) return;
      isSettled = true;
      pending.delete(id);
      clearTimeout(timer);
      signal?.removeEventListener('abort', onStop);
      how();
    };
    const onStop = (): void => settle(() => reject(whyStopped(signal!)));
    const timer = typeof limit === 'number' ? setTimeout(() => settle(() => reject(onTooLate())), limit) : undefined;
    if (timer !== undefined) unrefTimer(timer);
    pending.set(id, {
      resolve: (value) => settle(() => resolve(value)),
      reject: (err) => settle(() => reject(err)),
    });
    if (typeof limit !== 'number') limit.requestId = id;
    if (signal?.aborted) onStop();
    else signal?.addEventListener('abort', onStop, { once: true });
  });
  // Sending the request can fail before anyone waits for the answer.
  answer.catch(() => {});
  return answer;
}

function waitUnlessStopped(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    unrefTimer(timer);
    signal.addEventListener('abort', done, { once: true });
  });
}

/** What the clients share: the tools of a server, checked against those that were pinned, and whether it still runs. */
abstract class McpClientBase {
  protected pinnedDigest?: string | undefined;
  protected abstract readonly riskClass: 'exec' | 'network';
  protected closed = false;
  /** Why the server is gone. */
  protected why?: string | undefined;
  protected lastAnswerAt = 0;
  /** It has started and named its tools. Until then a program may take as long as it needs: a first start can download it. */
  protected isUp = false;
  /** Aborted when the server is gone; requests that are no calls end with it. */
  protected life = new AbortController();
  private discoveredToolInfos: readonly McpToolInfo[] = [];
  private offeredTools: readonly PinnableMcpTool[] = [];
  private leftOutTools: readonly McpLeftOutTool[] = [];
  /** The names of all its tools, those that wait for the user and those that can't be used too. */
  private namesOfTools: ReadonlySet<string | undefined> = new Set();
  /** It says that it has resources: files and other things that its tools can link to. */
  private hasResources = false;
  private toolsChanged = false;
  private isAsking = false;
  private isWaitingForLife = false;
  private askedForLifeAt = 0;
  private readonly runningCalls = new Set<AbortController>();
  private callWatch?: ReturnType<typeof setInterval> | undefined;
  private callsRunSince = 0;
  /** Since when it says nothing although it was asked, while a call runs. */
  private silentSince?: number | undefined;
  /** By the token a call was sent with. */
  private readonly progressOf = new Map<string, CallProgress>();
  private lastProgressToken = 0;
  /** What the server refused last for want of a sign-in or a key, until it lets GoodVibes in again. */
  private refusal: { readonly asked: string; readonly isOfKey: boolean } | undefined;

  constructor(readonly config: McpServerConfig) {
    validateMcpServerId(config.id);
    this.pinnedDigest = config.expectedToolsDigest;
  }

  abstract request(method: string, params: unknown): Promise<unknown>;
  abstract getPinEndpoint(): string;
  /** A question every server answers; not all of them know `ping`. */
  protected abstract askForTools(timeoutMs: number): Promise<unknown>;
  protected abstract sendCall(method: string, params: unknown, call: RunningCall): Promise<unknown>;
  protected abstract notify(method: string, params: unknown): Promise<void>;

  /** `begun`: what the server says of itself when it begins. */
  protected noteAbilities(begun: unknown): void {
    const abilities = isPlainJsonObject(begun) ? begun['capabilities'] : undefined;
    this.hasResources = isPlainJsonObject(abilities) && isPlainJsonObject(abilities['resources']);
  }

  /** Why the server is gone, unless it runs or was stopped. */
  get endedBecause(): string | undefined {
    return this.why;
  }

  /** The server said that its tools changed, and they were not read again since. */
  get hasChangedTools(): boolean {
    return this.toolsChanged;
  }

  protected begin(): void {
    this.closed = false;
    this.isUp = false;
    this.goOn();
  }

  /** It is there again. */
  protected goOn(): void {
    this.why = undefined;
    if (this.life.signal.aborted) this.life = new AbortController();
  }

  protected reportEnd(why: string): void {
    if (this.closed || this.why !== undefined) return;
    this.why = why;
    const gone = new Error(`MCP server "${this.config.id}" is not running: ${why}`);
    for (const call of [...this.runningCalls]) call.abort(gone);
    this.life.abort(gone);
    this.config.onEnded?.(why);
  }

  /**
   * A request that is no call. While it waits, a silent server is asked for a sign of life, and ends when it gives none.
   * One that is still starting can't be asked anything else.
   */
  protected async whileItLives(answer: Promise<unknown>): Promise<unknown> {
    const since = Date.now();
    const watch = setInterval(() => {
      if (this.isUp) {
        if (Date.now() - Math.max(since, this.lastAnswerAt) >= ASK_DURING_CALL_MS) this.noticeSilence();
      } else if (this.riskClass === 'network' && Date.now() - since >= HUNG_AFTER_MS - 1_000) {
        this.reportEnd(notAnsweredText(HUNG_AFTER_MS));
      }
    }, ASK_DURING_CALL_MS);
    unrefTimer(watch);
    try {
      return await answer;
    } finally {
      clearInterval(watch);
    }
  }

  /**
   * A request did not get through to the server. A call that runs has a connection of its own, and as long as that
   * stands the server does not count as gone.
   */
  protected reportUnreachable(why: string, ofCall: boolean): void {
    if (this.runningCalls.size <= (ofCall ? 1 : 0)) this.reportEnd(why);
  }

  /** Anything at all came from the server. */
  protected heard(): void {
    this.lastAnswerAt = Date.now();
    if (this.silentSince === undefined) return;
    this.silentSince = undefined;
    for (const call of this.progressOf.values()) call.silent();
  }

  protected reportChangedTools(): void {
    this.toolsChanged = true;
    this.config.onToolsChanged?.();
  }

  /** `asked`: the request it refused, by `askedIn`. */
  protected refused(challenge: BearerChallenge | undefined, asked = '', status: 401 | 403 = 401): McpUnauthorizedError {
    const { oauthToken, headers = {} } = this.config;
    this.refusal = { asked, isOfKey: status === 401 && (oauthToken !== undefined || Object.keys(headers).length > 0) };
    const why = new McpUnauthorizedError(this.config.id, challenge, status);
    this.config.onUnauthorized?.(why);
    return why;
  }

  /**
   * The server took a request. After a refusal that means something when it is the same request, or a call with the key or
   * the sign-in it had refused: some servers want one only for some of what they offer.
   */
  protected letIn(method: string, params: unknown): void {
    if (this.refusal === undefined) return;
    const { asked, isOfKey } = this.refusal;
    if (asked !== askedIn(method, params) && !(isOfKey && method === 'tools/call')) return;
    this.refusal = undefined;
    this.config.onLetIn?.();
  }

  protected renewSignIn(...asked: Parameters<typeof refreshMcpOAuthTokens>): Promise<McpOAuthTokenRecord> {
    return refreshMcpOAuthTokens(...asked).catch((err: unknown) => {
      if (err instanceof McpSignInOverError) {
        this.refusal = { asked: '', isOfKey: true };
        this.config.onUnauthorized?.(err);
      }
      throw err;
    });
  }

  /** Every message of the server passes here. */
  protected hear(msg: JsonRpcMessage): void {
    this.heard();
    if (msg.id !== undefined) return;
    if (msg.method === 'notifications/tools/list_changed') this.reportChangedTools();
    if (msg.method !== 'notifications/progress') return;
    const params = roundLongNumbers(msg.params);
    if (!isPlainJsonObject(params)) return;
    const said = describeMcpProgress(params);
    if (said !== undefined) this.progressOf.get(String(params['progressToken']))?.said(said);
  }

  /** The server is silent: from now on it has a while to say anything at all. What a call waits for is never given up. */
  protected noticeSilence(): void {
    if (this.closed || this.why !== undefined || !this.isUp) return;
    const since = Date.now();
    this.askedForLifeAt = since;
    if (this.isWaitingForLife) return;
    this.isWaitingForLife = true;
    void this.askForTools(HUNG_AFTER_MS)
      .catch(() => {
        // Many servers do a call in the one thread they answer with, and cannot say a word until it is done.
        if (this.runningCalls.size > 0 || this.lastAnswerAt >= since || Date.now() - since < HUNG_AFTER_MS - 1_000) return;
        this.reportEnd(notAnsweredText(HUNG_AFTER_MS));
      })
      .finally(() => {
        this.isWaitingForLife = false;
      });
  }

  /** While calls run: a server that is silent is asked, and one that does not answer is said to be silent at its calls. */
  private watchCalls(): void {
    const since = Math.max(this.lastAnswerAt, this.callsRunSince);
    if (Date.now() - since < ASK_DURING_CALL_MS) return;
    if (this.askedForLifeAt > since) {
      this.silentSince = since;
      for (const call of this.progressOf.values()) call.silent(since);
    }
    this.noticeSilence();
  }

  /** What the agent asks of the server, a tool or a resource: it takes as long as it needs, and can be stopped. */
  private async call(method: string, params: Readonly<Record<string, unknown>>, { signal, onProgress }: CallContext): Promise<unknown> {
    if (signal.aborted) throw whyStopped(signal);
    const ended = new AbortController();
    const call: RunningCall = { signal: ended.signal };
    const onStop = (): void => {
      ended.abort(whyStopped(signal));
      if (call.requestId === undefined || this.closed || this.why !== undefined) return;
      void this.notify('notifications/cancelled', { requestId: call.requestId, reason: 'The call was stopped' }).catch(() => {});
    };
    signal.addEventListener('abort', onStop, { once: true });
    if (this.runningCalls.size === 0) {
      this.callsRunSince = Date.now();
      this.silentSince = undefined;
      this.callWatch = setInterval(() => this.watchCalls(), ASK_DURING_CALL_MS);
      unrefTimer(this.callWatch);
    }
    this.runningCalls.add(ended);
    const token = onProgress ? String(++this.lastProgressToken) : undefined;
    const progress = onProgress ? paceProgress(onProgress) : undefined;
    if (token !== undefined && progress) this.progressOf.set(token, progress);
    if (this.silentSince !== undefined) progress?.silent(this.silentSince);
    try {
      return await this.sendCall(method, { ...params, ...(token !== undefined ? { _meta: { progressToken: token } } : {}) }, call);
    } catch (err) {
      throw wasConnectionLost(err) ? new Error(connectionLostText(this.config.id)) : err;
    } finally {
      signal.removeEventListener('abort', onStop);
      progress?.end();
      if (token !== undefined) this.progressOf.delete(token);
      this.runningCalls.delete(ended);
      if (this.runningCalls.size === 0) clearInterval(this.callWatch);
    }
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

  /** The tools that are in use, as the server describes them. It isn't asked for that, so it can be busy or gone. */
  getOfferedTools(): readonly PinnableMcpTool[] {
    return this.offeredTools;
  }

  /** Those of its tools that can't be used, as its list was last read. */
  getLeftOutTools(): readonly McpLeftOutTool[] {
    return this.leftOutTools;
  }

  private async readList(): Promise<ToolList> {
    this.toolsChanged = false;
    const list = await readToolList(this.config.id, (method, params) => this.request(method, params));
    this.leftOutTools = list.leftOut;
    this.namesOfTools = new Set([...list.tools, ...list.leftOut].map(({ name }) => name));
    this.isUp = true;
    return list;
  }

  private buildTools(rawTools: readonly RawMcpTool[]): CoreToolDefinition[] {
    this.discoveredToolInfos = buildMcpToolInfos(this.config.id, rawTools);
    this.offeredTools = rawTools.map(toPinnableMcpTool);
    return buildCoreTools(this.config.id, this.riskClass, rawTools, (name, args, ctx) => this.call('tools/call', { name, arguments: args }, ctx));
  }

  /** What the agent reads the resources of the server with, once its tools are listed. It isn't one of those. */
  getResourceReader(): CoreToolDefinition | undefined {
    if (!this.hasResources) return undefined;
    let name = 'read_resource';
    for (let i = 2; this.namesOfTools.has(name); i += 1) name = `read_resource_${i}`;
    return buildResourceReader(this.config.id, this.riskClass, name, (address, ctx) => this.call('resources/read', { uri: address }, ctx));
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
    const check = this.config.pinStore?.verifyOrAutoPin(this.config.id, this.getPinEndpoint(), tools, onFirstPage);
    const changed = (check?.drifted ?? []).map((tool) => tool.toolName);
    const unchanged = tools.filter((tool) => !changed.includes(tool.name));
    this.pinnedDigest = computeToolsDigest(unchanged);
    return { tools: this.buildTools(unchanged), changed };
  }

  async readResource(uri: string, options?: McpReadResourceOptions): Promise<McpReadResourceResult> {
    const validUri = mcpResourceAddress(uri, options?.allowedSchemes);
    return parseMcpReadResourceResult(validUri, await this.request('resources/read', { uri: validUri }), options);
  }
}

function isValidJsonRpcRequest(msg: JsonRpcMessage): boolean {
  const validId = typeof msg.id === 'string' || (typeof msg.id === 'number' && Number.isFinite(msg.id)) || isLongNumber(msg.id);
  return msg.jsonrpc === '2.0' && typeof msg.method === 'string' && validId;
}

function isValidJsonRpcResponse(msg: JsonRpcMessage): boolean {
  const hasError = msg.error !== undefined && msg.error !== null;
  return msg.jsonrpc === '2.0' && (hasError || Object.hasOwn(msg, 'result'));
}

/** What a command is given by name: `--api-key x`, `--api-key=x`, `API_KEY=x` after `-e`, `Authorization: x` after `--header`. */
function namedArguments(command: readonly string[]): Readonly<Record<string, string>>[] {
  return command.flatMap((arg, i) => {
    const [, name, value] = /^-*([A-Za-z_][\w.-]*)(?:=|:\s+)(\S[\s\S]*)$/.exec(arg) ?? [];
    if (name !== undefined && value !== undefined) return [{ [name]: value }];
    const before = /^-{1,2}([A-Za-z][\w.-]*)$/.exec(command[i - 1] ?? '')?.[1];
    // An address alone can have a password in it too.
    return [{ [before && !arg.startsWith('-') ? before : 'argument']: arg }];
  });
}

/** What to say when the program of a server isn't there. Undefined when it is. */
function whyNotFound({ command: [program = ''] = [], cwd, env }: McpServerConfig): string | undefined {
  if (program.includes('/')) return existsSync(resolve(cwd, program)) ? undefined : `there is no program ${program}`;
  return Bun.which(program, { cwd, PATH: buildSanitizedEnv(process.env, env)['PATH'] ?? '' })
    ? undefined
    : `GoodVibes finds no program "${program}" on this computer. Install it, or name it with its full path.`;
}

/** What a server said, without the keys GoodVibes itself calls that server with. */
function withoutOwnKeys(said: string, { env, headers, url, command = [] }: McpServerConfig, token?: McpOAuthTokenRecord): string {
  return redactKnownValues(said, [
    ...secretValuesIn({ ...env, ...headers }, url),
    ...namedArguments(command).flatMap((named) => secretValuesIn(named)),
    token?.accessToken, token?.refreshToken, token?.clientSecret,
  ]);
}

/** More than any sentence takes. */
const MAX_ERROR_BYTES = 64 * 1024;

/** The error a server answers with by the status of its answer, and what it says about it. */
async function httpError(resp: Response, config: McpServerConfig, token: McpOAuthTokenRecord | undefined): Promise<Error & { readonly status: number }> {
  const { status } = resp;
  // Nobody knows when a stream ends.
  const isStream = (resp.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream');
  const written = isStream ? '' : await readBoundedTextStream(resp, MAX_ERROR_BYTES).then(({ text }) => text, () => '');
  if (isStream) await cancelResponseBody(resp);
  // JSON can write a key in another way than it is known.
  const said = withoutOwnKeys(readableErrorBody(withoutOwnKeys(written, config, token)) ?? '', config, token);
  return Object.assign(new Error(`The MCP server "${config.id}" answered with an error (HTTP ${status})${said ? `: ${said}` : ''}`), { status });
}

function refusedRedirect(config: McpServerConfig, resp: Response, token: McpOAuthTokenRecord | undefined): McpHttpRedirectError {
  const to = resp.headers.get('location');
  return new McpHttpRedirectError(config.id, resp.status, to === null ? undefined : withoutOwnKeys(to, config, token));
}

/** The error a server answers with, without the keys GoodVibes itself calls that server with. */
function extractJsonRpcError(
  error: unknown,
  config: McpServerConfig,
  token?: McpOAuthTokenRecord,
): Error & { code?: number } {
  const errObj = typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : undefined;
  const rawCode = errObj?.['code'];
  const rawMessage = typeof errObj?.['message'] === 'string' && errObj['message'].length > 0
    ? errObj['message']
    : `MCP server "${config.id}" reported an error${typeof rawCode === 'number' ? ` (${rawCode})` : ''} without saying which`;
  const err = new Error(withoutOwnKeys(rawMessage, config, token)) as Error & { code?: number };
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
  callTool: (name: string, args: unknown, ctx: CallContext) => Promise<unknown>,
): CoreToolDefinition[] {
  return rawTools.map((t): CoreToolDefinition => {
    const declarability =
      t.inputSchema !== undefined
        ? isMcpInputSchemaDeclarable(t.inputSchema)
        : { declarable: true as const };
    const exposure: McpToolExposure = declarability.declarable ? 'direct' : 'codemode';
    const uiResourceUri = extractMcpToolUiResourceUri(t._meta);
    const isForPagesOnly = !mcpToolCallers(t._meta).model;
    return {
      name: formatMcpToolName(serverId, t.name),
      riskClass,
      description: t.description ?? `MCP tool ${t.name} from ${serverId}`,
      inputSchema: z.record(z.string(), z.unknown()),
      ...(t.inputSchema ? { rawJsonSchema: t.inputSchema } : {}),
      exposure,
      ...(!declarability.declarable && declarability.reason ? { exposureReason: declarability.reason } : {}),
      ...(uiResourceUri !== undefined ? { uiResourceUri } : {}),
      ...(isForPagesOnly ? { isForPagesOnly } : {}),
      describeActivity: () => ({ label: `MCP ${serverId}:${t.name}`, detail: t.name }),
      execute: async (input, ctx) => askServer(serverId, ctx, async () => {
        const answer = await callTool(t.name, input, ctx);
        ctx.passMcpResult?.(answer);
        return readMcpToolResult(t.name, answer, ctx);
      }),
    };
  });
}

/** Asks a server for the agent. What comes back counts as from outside. */
async function askServer(serverId: string, ctx: ToolExecutionContext, ask: () => Promise<McpToolResult>): Promise<ToolRunOutput> {
  // Record untrusted MCP exposure BEFORE awaiting response so errors returned to history still taint the session
  ctx.exposure?.record(ctx.sessionId, 'mcp', serverId);
  const { isError, text, images, files } = await ask();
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
}

/** Not called `uri`: the rules take that for a file or a page, and this is a place on the server whatever it looks like. */
const addressInput = z.object({
  address: z.string().min(1, 'It is empty').describe('The address exactly as the server gave it, such as the one in "[Link: name address]"'),
});

/** The rights and the question are those of the server's own tools, so its class is theirs. */
function buildResourceReader(
  serverId: string,
  riskClass: 'exec' | 'network',
  name: string,
  read: (address: string, ctx: CallContext) => Promise<unknown>,
): CoreToolDefinition {
  const reader: CoreToolDefinition<z.infer<typeof addressInput>> = {
    name: formatMcpToolName(serverId, name),
    riskClass,
    isRepeatable: true,
    description: `Read a file or another resource of the MCP server "${serverId}" by its address, such as one that a tool of this server links to.`,
    inputSchema: addressInput,
    describeActivity: ({ address }) => ({ label: `Reading ${address} from MCP server ${serverId}`, detail: address }),
    execute: async ({ address }, ctx) => askServer(serverId, ctx, async () => readMcpResource(address, await read(address, ctx), ctx)),
  };
  return reader as CoreToolDefinition;
}

/** The body of an answer, read in pieces and given up as soon as it is too large. */
async function readBody(resp: Response, { id, roomFor }: McpServerConfig): Promise<string> {
  if (!resp.body) return '';
  const body = new IncomingMessage(roomFor);
  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  const pace = new Pace();
  try {
    while (!body.tooLarge) {
      const { value, done } = await reader.read();
      if (done) break;
      body.add(decoder.decode(value, { stream: true }));
      // What comes quickly would leave no turn to anything else.
      if (pace.isDue()) await pace.rest();
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  const text = body.take();
  if (typeof text === 'string') return text;
  throw tooLargeError(id, text);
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
    throw new Error(`Invalid SSE endpoint URL: "${advertisedEndpoint.replace(/\?.*/s, '')}"`);
  }
  if (resolved.origin !== base.origin) {
    // What follows the "?" can be a key.
    throw new Error(
      `The MCP server at ${base.origin} wants its messages at another address, and yours only go to it: ${resolved.origin}${resolved.pathname}`,
    );
  }
  return resolveSafeServiceDestination(resolved.toString(), 'the address for messages to the MCP server', {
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
    /** A call hangs on it, or what the server has to say, for as long as that takes. */
    readonly isOpenEnded?: boolean | undefined;
  },
): Promise<Response> {
  if (fetchImpl === fetch) return pinnedHttpRequestAnyAddress(dest.url, dest.addresses, init);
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
  /** Ends the running program with everything it started, and tidies up when nothing of it is left. */
  private endProgram: () => Promise<void> = async () => {};
  private teardownPromise?: Promise<void> | undefined;
  /** Ends the wait of a start that is stopped, for the sandbox and what Git says about its folder. */
  private stopWaiting?: (() => void) | undefined;
  private nextId = 1;
  private readonly pending = new Map<number, PendingRpc>();
  private readonly serverRequests = new ServerRequests(this.config);
  private lastErrorOutput = '';
  private hasRunOut = (): boolean => false;

  private beginProcTeardown(): Promise<void> {
    const run = this.endProgram();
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

  protected sendCall(method: string, params: unknown, call: RunningCall): Promise<unknown> {
    return this.request(method, params, call);
  }

  async start(): Promise<void> {
    if (this.proc) return;
    this.begin();
    if (this.teardownPromise) {
      await this.teardownPromise;
      if (this.closed) throw new Error(`MCP server "${this.config.id}" stopped during start`);
      if (this.proc) return;
    }
    const isContained = this.config.useBubblewrap !== false || this.config.boundary === 'required' || this.config.isolateNetwork;
    const known = isContained ? askGitBeforehand(this.config) : untilSandboxIsKnown();
    if (known) {
      await Promise.race([known, new Promise<void>((resolve) => { this.stopWaiting = resolve; })]);
      if (this.closed) throw new Error(`MCP server "${this.config.id}" stopped during start`);
      if (this.proc) return;
    }
    const [bin, ...args] = this.config.command ?? [];
    if (!bin) throw new Error(`MCP server "${this.config.id}" command is empty`);
    assertNotGoodVibesProductHome(resolve(this.config.cwd), `MCP server "${this.config.id}" working directory`);
    const cwd = resolvePathThroughSymlinks(resolve(this.config.cwd));
    assertLeadsWhereAdded(this.config.cwd, cwd);
    const { sessionFolder } = this.config;
    const makeTmpDir = (): string => mkdtempSync(join(tmpdir(), 'gv-mcp-'));
    let mcpTmpDir = sessionFolder ? undefined : makeTmpDir();
    const removeTmpDir = async (): Promise<void> => {
      const folder = mcpTmpDir;
      mcpTmpDir = undefined;
      if (folder) await removeTemporary(folder);
    };
    let release: (() => readonly string[]) | undefined;
    let proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>;
    const { id, mark } = markForProgram();
    try {
      const wrapped = wrapContainedCommand([bin, ...args], {
        id,
        cwd,
        isCheckedCwd: true,
        namedCwd: this.config.cwd,
        useBubblewrap: this.config.useBubblewrap ?? true,
        boundary: this.config.boundary,
        isolateNetwork: this.config.isolateNetwork,
        sessionFolder,
        privateTmpDir: mcpTmpDir ?? (sessionFolder && join(sessionFolder, 'tmp')),
        isDetached: true,
      });
      release = wrapped.release;
      const { sandboxedWithBwrap, processesAbove } = wrapped;
      const isInSandbox = wrapped.containmentStatus === 'active';
      // With Bubblewrap it has a `/tmp` of its own and doesn't see the one of the computer.
      if (sandboxedWithBwrap) void removeTmpDir();
      else if (!isInSandbox) mcpTmpDir ??= makeTmpDir();
      const tmp = sandboxedWithBwrap ? '/tmp' : mcpTmpDir ?? (sessionFolder && temporaryPath(sessionFolder));
      const env = { ...buildSanitizedEnv(process.env, { ...(this.config.env ?? {}), TMPDIR: tmp, TEMP: tmp, TMP: tmp }), ...mark };
      const startedAt = Date.now();
      this.hasRunOut = watchMemory();
      // What is in a sandbox of bubblewrap ends with it, whatever it has open.
      proc = startIn(cwd, () => startExpendable(() => startMarked(sandboxedWithBwrap ? {} : mark, isInSandbox, (descriptors) => Bun.spawn(wrapped.cmd, {
        cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe', ...descriptors],
        detached: true,
      }))));
      const { pid, exited } = proc;
      /** Only when nothing is left that uses these: what was killed does nothing any more. */
      const tidyUp = (notes: readonly string[] = []): Promise<void> => {
        for (const note of notes) console.warn(`[goodvibes:sandbox] ${note}`);
        return removeTmpDir();
      };
      const closeInput = (): void => { try { inputOf(proc.stdin).end?.(); } catch { /* ignore */ } };
      this.endProgram = async () => {
        // When GoodVibes itself ends, it has as long as it goes on working.
        const told = letFinish({ proc, sandboxedWithBwrap, processesAbove, mark, onEnd: () => void tidyUp(release?.()) });
        if (told) return told.then(closeInput);
        closeInput();
        const left = await endWholeProgram(
          {
            id, pid, processesAbove, startedAt, exited, isAllSignalled: sandboxedWithBwrap,
            signal: (signal) => signalCommand({ proc, sandboxedWithBwrap, processesAbove, mark }, signal),
          },
          STOP_GRACE_MS,
        );
        if (left) this.config.onLeft?.(left);
        await tidyUp(await wrapped.releaseInSteps?.());
      };
    } catch (err) {
      release?.();
      await removeTmpDir();
      const notFound = whyNotFound(this.config);
      throw notFound ? new Error(notFound) : err;
    }
    this.proc = proc;
    void this.drainStderr(proc.stderr);
    void this.readLoop(proc, proc.stdout);
    try {
      this.noteAbilities(await this.request('initialize', {
        protocolVersion: this.config.preferredProtocolVersion ?? DEFAULT_LEGACY_HANDSHAKE_VERSION,
        clientInfo: CLIENT_INFO,
        capabilities: clientCapabilities(this.config),
      }));
      await this.notify('notifications/initialized', {});
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  private async drainStderr(stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        // Read on all the same: a program ends at once when nobody reads what it says, and this one may have something to finish.
        if (this.closed) continue;
        // More than is said of it, so that no key at its start is cut in half and then not known as one.
        this.lastErrorOutput = (this.lastErrorOutput + decoder.decode(value, { stream: true })).slice(-4 * MAX_SAID_AT_END);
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
    const notFound = exitCode ? whyNotFound(this.config) : undefined;
    if (notFound) return notFound;
    // Of a program that was killed in a sandbox, or by a shell, only the exit code tells it.
    const isOutOfMemory = (proc.signalCode === 'SIGKILL' || exitCode === 137) && this.hasRunOut();
    const how = proc.signalCode
      ? `it was ended by ${proc.signalCode}`
      : exitCode === undefined ? 'it closed its output' : `it ended with exit code ${exitCode}`;
    const said = lastChars(withoutOwnKeys(this.lastErrorOutput, this.config), MAX_SAID_AT_END).trim().split('\n').slice(-3).join(' ').trim();
    return `${how}${said ? `: ${said}` : ''}${isOutOfMemory ? `. ${OUT_OF_MEMORY}` : ''}`;
  }

  private handleMessage(proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>, parsed: unknown): void {
    if (this.closed || this.proc !== proc || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const msg = parsed as JsonRpcMessage;
    this.hear(msg);
    this.serverRequests.hear(msg);
    if (isValidJsonRpcRequest(msg)) {
      this.serverRequests.answer(msg, (reply) => this.answerServer(proc, reply));
      return;
    }
    if (typeof msg.id !== 'number' || !isValidJsonRpcResponse(msg)) return;
    const waiting = this.pending.get(msg.id);
    if (msg.error !== undefined && msg.error !== null) waiting?.reject(extractJsonRpcError(msg.error, this.config));
    else waiting?.resolve(msg.result);
  }

  private answerServer(proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>, reply: Record<string, unknown>): void {
    if (this.proc !== proc || this.closed) return;
    try {
      inputOf(proc.stdin).write(`${JSON.stringify(reply)}\n`);
    } catch {
      // Its input is closed.
    }
  }

  private async readLoop(proc: Bun.Subprocess<'pipe', 'pipe', 'pipe'>, stream: ReadableStream<Uint8Array>): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const message = new IncomingMessage(this.config.roomFor);
    const pace = new Pace();
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (this.closed || this.proc !== proc) continue;
        this.heard();
        const lines = decoder.decode(value, { stream: true }).split('\n');
        const rest = lines.pop()!;
        for (const line of lines) {
          message.add(line);
          const whole = message.take();
          if (typeof whole !== 'string') {
            refuseTooLarge(this.config.id, this.pending, whole);
            continue;
          }
          // What a program prints besides its messages is passed over.
          const reading = readJsonLine(whole, (parsed) => this.handleMessage(proc, parsed), undefined, parseJsonExactly);
          if (reading) await reading;
        }
        message.add(rest);
        refuseTooLarge(this.config.id, this.pending, message.tooLarge);
        if (pace.isDue()) await pace.rest();
      }
    } catch {
      // stream closed on kill or plugin exit
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
      if (this.proc === proc) {
        this.proc = undefined;
        const unanswered = [...this.pending.values()];
        this.pending.clear();
        const reason = this.whyItEnded(proc);
        // Ensure a child that closes stdout without exiting is terminated and never detached from stop()
        this.teardownPromise = reason.then(() => this.beginProcTeardown());
        const why = await reason;
        for (const p of unanswered) {
          p.reject(new Error(`MCP server "${this.config.id}" is not running: ${why}`));
        }
        this.reportEnd(why);
      }
    }
  }

  protected async notify(method: string, params: unknown): Promise<void> {
    if (!this.proc) return;
    try {
      inputOf(this.proc.stdin).write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
    } catch {
      // ignore write failure on closing child
    }
  }

  async request(method: string, params: unknown, limit?: number | RunningCall): Promise<unknown> {
    return limit === undefined
      ? this.whileItLives(this.send(method, params, { signal: this.life.signal }))
      : this.send(method, params, limit);
  }

  private async send(method: string, params: unknown, limit: number | RunningCall): Promise<unknown> {
    if (!this.proc) {
      throw new Error(`MCP server "${this.config.id}" is not ${this.why ? `running: ${this.why}` : 'started'}`);
    }
    const id = this.nextId++;
    const payload = `${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`;
    const answer = waitForAnswer(this.pending, id, limit, () => {
      this.noticeSilence();
      return new Error(`MCP server "${this.config.id}": ${notAnsweredText(Number(limit))}`);
    });
    try {
      inputOf(this.proc.stdin).write(payload);
    } catch (err) {
      this.pending.get(id)?.reject(err instanceof Error ? err : new Error(String(err)));
    }
    return resultOf(method, await answer);
  }

  getPinEndpoint(): string {
    return resolveMcpPinEndpoint({ transport: 'stdio', command: this.config.command ?? [] });
  }

  async stop(): Promise<void> {
    this.closed = true;
    this.stopWaiting?.();
    const isRunning = this.proc !== undefined;
    this.proc = undefined;
    for (const p of this.pending.values()) {
      p.reject(new Error(`MCP server "${this.config.id}" was stopped before the answer came`));
    }
    this.pending.clear();
    await (isRunning ? this.beginProcTeardown() : this.teardownPromise);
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
  private readonly serverRequests = new ServerRequests(this.config);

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

  protected sendCall(method: string, params: unknown, call: RunningCall): Promise<unknown> {
    return this.request(method, params, call);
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
    this.begin();
    const raw = this.config.url?.trim();
    if (!raw) throw new Error(`MCP server "${this.config.id}" url is empty`);
    this.sseAbort?.abort();
    const abort = new AbortController();
    this.sseAbort = abort;
    const begun = Date.now();
    let limit: ReturnType<typeof setTimeout> | undefined;
    const hangs = new Promise<never>((_resolve, reject) => {
      limit = setTimeout(() => reject(new Error(this.lastAnswerAt >= begun
        ? `What is at the address of the MCP server "${this.config.id}" doesn't answer as an MCP server. Check the address.`
        : `MCP server "${this.config.id}" is not running: ${notAnsweredText(HUNG_AFTER_MS)}`)), HUNG_AFTER_MS);
      unrefTimer(limit);
    });
    try {
      const { url, advertised } = await Promise.race([this.openStream(raw, abort), hangs]).finally(() => clearTimeout(limit));
      if (this.closed || this.sseAbort !== abort || abort.signal.aborted) {
        throw new Error(`MCP server "${this.config.id}" stopped during start`);
      }
      const validatedEndpoint = await validateSseEndpointUrl(url, advertised, this.fetchImpl !== fetch, this.config.dnsLookupFn);
      if (this.closed || this.sseAbort !== abort || abort.signal.aborted) {
        throw new Error(`MCP server "${this.config.id}" stopped during start`);
      }
      this.messageEndpoint = validatedEndpoint;

      this.noteAbilities(await this.request('initialize', {
        protocolVersion: '2024-11-05',
        clientInfo: CLIENT_INFO,
        capabilities: clientCapabilities(this.config),
      }));
      if (this.closed || this.sseAbort !== abort || abort.signal.aborted) {
        throw new Error(`MCP server "${this.config.id}" stopped during start`);
      }
      await this.whileItLives(this.notify('notifications/initialized', {}));
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  /** Opens the stream of the server and waits until it says there where it wants its messages. */
  private async openStream(raw: string, abort: AbortController): Promise<{ readonly url: string; readonly advertised: string }> {
    const sseDest = await resolveSafeServiceDestination(raw, `the address of the MCP server "${this.config.id}"`, {
      allowQuery: true,
      preserveTrailingSlash: true,
      ...(this.config.dnsLookupFn
        ? { dnsLookupFn: this.config.dnsLookupFn }
        : this.fetchImpl !== fetch
          ? { dnsLookupFn: async () => [], allowUnresolvedDns: true }
          : {}),
      signal: abort.signal,
    }).catch((err: unknown) => {
      if (!abort.signal.aborted) throw err;
      throw new Error(`MCP server "${this.config.id}" stopped during start`);
    });
    if (this.closed) {
      throw new Error(`MCP server "${this.config.id}" stopped during start`);
    }
    const url = sseDest.url.toString();
    this.sseUrl = url;

    const openSseStream = async (allowOAuthRetry: boolean): Promise<Response> => {
      if (this.closed || this.sseAbort !== abort || abort.signal.aborted) {
        throw new Error(`MCP server "${this.config.id}" stopped during start`);
      }
      const accessTokenAtSend = this.oauthToken?.accessToken;
      const r = await sendMcpHttpRequest(this.fetchImpl, sseDest, {
        method: 'GET',
        headers: mergeMcpProtocolHeaders(this.buildAuthHeaders(url), {
          Accept: 'text/event-stream',
        }),
        signal: abort.signal,
        isOpenEnded: true,
      });
      if (r.status >= 300 && r.status < 400) {
        await cancelResponseBody(r);
        throw refusedRedirect(this.config, r, this.oauthToken);
      }
      if (r.status === 401) {
        const challenge = parseWwwAuthenticateBearer(r.headers.get('www-authenticate') ?? '');
        await cancelResponseBody(r);
        if (allowOAuthRetry && (await this.tryRefreshOAuthOn401(url, accessTokenAtSend))) {
          return openSseStream(false);
        }
        throw this.refused(challenge);
      }
      if (!r.ok || !r.body) throw await httpError(r, this.config, this.oauthToken);
      return r;
    };

    const resp = await openSseStream(true);
    if (this.closed || this.sseAbort !== abort || abort.signal.aborted) {
      await cancelResponseBody(resp);
      throw new Error(`MCP server "${this.config.id}" stopped during start`);
    }
    const advertised = await new Promise<string>((resolve, reject) => {
      let settled = false;
      const finishResolve = (ep: string): void => {
        if (settled) return;
        settled = true;
        abort.signal.removeEventListener('abort', onAbort);
        resolve(ep);
      };
      const finishReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        abort.signal.removeEventListener('abort', onAbort);
        reject(err);
      };
      const onAbort = (): void => {
        finishReject(new Error(`MCP server "${this.config.id}" stopped during start`));
      };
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
    return { url, advertised };
  }

  private async consumeSse(
    body: ReadableStream<Uint8Array>,
    abort: AbortController,
    onEndpoint: (endpoint: string) => void,
    onEndpointError: (err: Error) => void,
  ): Promise<void> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseFrameParser(this.config.roomFor);
    const pace = new Pace();
    let resolvedEndpoint = false;
    /** A promise while a long message is read: what comes after it has to wait. */
    const handleEvent = ({ event, data, tooLarge }: ParsedSseEvent): Promise<void> | undefined => {
      if (tooLarge) {
        refuseTooLarge(this.config.id, this.pending, tooLarge);
      } else if (event === 'endpoint' && !resolvedEndpoint) {
        resolvedEndpoint = true;
        onEndpoint(data.trim());
      } else {
        return readJsonLine(data, (parsed) => this.handleMessage(parsed), undefined, parseJsonExactly);
      }
      return undefined;
    };
    try {
      while (!this.closed && !abort.signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        this.heard();
        for (const evt of parser.push(decoder.decode(value, { stream: true }))) {
          const reading = handleEvent(evt);
          if (reading) await reading;
        }
        refuseTooLarge(this.config.id, this.pending, parser.tooLarge);
        if (pace.isDue()) await pace.rest();
      }
      for (const evt of parser.flush()) await handleEvent(evt);
      if (!resolvedEndpoint) {
        onEndpointError(new Error(`MCP server "${this.config.id}" ended the connection before it was ready`));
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
          p.reject(new Error(connectionLostText(this.config.id)));
        }
        this.pending.clear();
        this.reportEnd('the connection was closed');
      }
    }
  }

  private handleMessage(parsed: unknown): void {
    if (this.closed || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
    const msg = parsed as JsonRpcMessage;
    this.hear(msg);
    this.serverRequests.hear(msg);
    if (isValidJsonRpcRequest(msg)) {
      this.serverRequests.answer(msg, (reply) => this.postRaw(reply).then((r) => cancelResponseBody(r)).catch(() => {}));
      return;
    }
    if (typeof msg.id === 'number' && isValidJsonRpcResponse(msg)) {
      const p = this.pending.get(msg.id);
      if (p) {
        const rpcErr = msg.error !== undefined && msg.error !== null
          ? extractJsonRpcError(msg.error, this.config, this.oauthToken)
          : undefined;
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

  private async postRaw(payload: Readonly<Record<string, unknown>>, tooLate = this.life.signal, allowOAuthRetry = true): Promise<Response> {
    const endpoint = this.messageEndpoint;
    const abort = this.sseAbort;
    if (this.closed || !endpoint || !abort || abort.signal.aborted) {
      throw new Error(`MCP server "${this.config.id}" is not started`);
    }
    const signal = AbortSignal.any([abort.signal, tooLate]);
    const dest = await resolveSafeServiceDestination(endpoint, `the address for messages to the MCP server "${this.config.id}"`, {
      allowQuery: true,
      preserveTrailingSlash: true,
      ...(this.config.dnsLookupFn
        ? { dnsLookupFn: this.config.dnsLookupFn }
        : this.fetchImpl !== fetch
          ? { dnsLookupFn: async () => [], allowUnresolvedDns: true }
          : {}),
      signal,
    }).catch((err: unknown) => {
      if (!abort.signal.aborted) throw err;
      throw new Error(`MCP server "${this.config.id}" was stopped before the answer came`);
    });
    if (this.closed || this.sseAbort !== abort || abort.signal.aborted || !this.messageEndpoint) {
      throw new Error(`MCP server "${this.config.id}" was stopped before the answer came`);
    }
    const method = String(payload['method'] ?? '');
    const authTargetUrl = this.resolvePostOAuthTargetUrl();
    const accessTokenAtSend = this.oauthToken?.accessToken;
    const resp = await sendMcpHttpRequest(this.fetchImpl, dest, {
      method: 'POST',
      headers: mergeMcpProtocolHeaders(this.buildAuthHeaders(authTargetUrl), {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      }),
      signal,
      body: JSON.stringify(payload),
      isOpenEnded: true,
    });
    if (resp.status >= 300 && resp.status < 400) {
      await cancelResponseBody(resp);
      throw refusedRedirect(this.config, resp, this.oauthToken);
    }
    if (resp.status === 401) {
      const challenge = parseWwwAuthenticateBearer(resp.headers.get('www-authenticate') ?? '');
      await cancelResponseBody(resp);
      if (allowOAuthRetry && !this.closed && this.sseAbort === abort && (await this.tryRefreshOAuthOn401(authTargetUrl, accessTokenAtSend))) {
        return this.postRaw(payload, tooLate, false);
      }
      throw this.refused(challenge, askedIn(method, payload['params']));
    }
    if (resp.ok) this.letIn(method, payload['params']);
    return resp;
  }

  protected async notify(method: string, params: unknown): Promise<void> {
    const resp = await this.postRaw({ jsonrpc: '2.0', method, params });
    await cancelResponseBody(resp);
  }

  async request(method: string, params: unknown, limit?: number | RunningCall): Promise<unknown> {
    return limit === undefined
      ? this.whileItLives(this.send(method, params, { signal: this.life.signal }))
      : this.send(method, params, limit);
  }

  private async send(method: string, params: unknown, limit: number | RunningCall): Promise<unknown> {
    if (!this.messageEndpoint) {
      throw new Error(`MCP server "${this.config.id}" is not ${this.why ? `running: ${this.why}` : 'started'}`);
    }
    const id = this.nextId++;
    const answer = waitForAnswer(this.pending, id, limit, () => {
      this.noticeSilence();
      return new Error(`MCP server "${this.config.id}": ${notAnsweredText(Number(limit))}`);
    });
    const fail = (err: unknown): Promise<unknown> => {
      this.pending.get(id)?.reject(err instanceof Error ? err : new Error(String(err)));
      return answer;
    };

    const tooLate = typeof limit === 'number' ? AbortSignal.timeout(limit) : limit.signal;
    let resp: Response;
    try {
      resp = await this.postRaw({ jsonrpc: '2.0', id, method, params }, tooLate);
    } catch (err) {
      if (typeof limit === 'number' && tooLate.aborted) this.noticeSilence();
      return fail(err);
    }
    if (!resp.ok) return fail(await httpError(resp, this.config, this.oauthToken));
    const ct = (resp.headers.get('content-type') ?? '').toLowerCase();
    if (resp.status === 200 && ct.includes('application/json')) {
      try {
        const parsedRaw = await readMessage((await readBody(resp, this.config)) || '{}');
        if (parsedRaw && typeof parsedRaw === 'object' && !Array.isArray(parsedRaw)) {
          const parsed = parsedRaw as JsonRpcMessage;
          if (parsed.id === id && isValidJsonRpcResponse(parsed)) {
            const p = this.pending.get(id);
            if (p) {
              const rpcErr = parsed.error !== undefined && parsed.error !== null
                ? extractJsonRpcError(parsed.error, this.config, this.oauthToken)
                : undefined;
              if (rpcErr) p.reject(rpcErr);
              else p.resolve(parsed.result);
            }
          }
        }
      } catch (err) {
        return fail(err);
      }
    } else {
      await cancelResponseBody(resp);
    }
    return resultOf(method, await answer);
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
      p.reject(new Error(`MCP server "${this.config.id}" was stopped before the answer came`));
    }
    this.pending.clear();
  }
}

/** A stream that was open for this long was in use; one the server closes sooner is not for us. */
const STREAM_IN_USE_MS = 5_000;

/** What the stream of an answer brought before it ended. */
interface PostSseEnd {
  readonly matched?: JsonRpcMessage | undefined;
  readonly lastEventId?: string | undefined;
  readonly retryMs?: number | undefined;
}

interface HttpRequestOptions {
  readonly allowSessionRenew?: boolean | undefined;
  readonly allowOAuthRetry?: boolean | undefined;
  readonly isInitialize?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
  readonly call?: RunningCall | undefined;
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

  protected sendCall(method: string, params: unknown, call: RunningCall): Promise<unknown> {
    return this.request(method, params, { call });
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

  private async resolveDestination(signal: AbortSignal): Promise<ResolvedDestination> {
    const raw = this.config.url?.trim();
    if (!raw) throw new Error(`MCP server "${this.config.id}" url is empty`);
    return resolveSafeServiceDestination(raw, `the address of the MCP server "${this.config.id}"`, {
      allowQuery: true,
      preserveTrailingSlash: true,
      ...(this.config.dnsLookupFn
        ? { dnsLookupFn: this.config.dnsLookupFn }
        : this.fetchImpl !== fetch
          ? { dnsLookupFn: async () => [], allowUnresolvedDns: true }
          : {}),
      signal,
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
      throw new Error(`MCP server "${this.config.id}" gave its session a name that can't be used`);
    }
    if (this.mcpSessionId && this.mcpSessionId !== valid && !isInitialize) {
      throw new Error(`MCP server "${this.config.id}" changed its session in the middle of it`);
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

  /** Sends what `init` makes, and makes and sends it once more with a renewed sign-in when the one it came with has run out. */
  private async sendRenewed(dest: ResolvedDestination, init: (url: string) => Parameters<typeof sendMcpHttpRequest>[2]): Promise<Response> {
    const url = dest.url.toString();
    const accessTokenAtSend = this.oauthToken?.accessToken;
    const resp = await sendMcpHttpRequest(this.fetchImpl, dest, init(url));
    if (resp.status !== 401 || !(await this.tryRefreshOAuthOn401(url, accessTokenAtSend))) return resp;
    await cancelResponseBody(resp);
    return sendMcpHttpRequest(this.fetchImpl, dest, init(url));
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
    const signal = AbortSignal.any([this.lifecycleAbort.signal, this.life.signal]);
    const resp = await this.sendRenewed(await this.resolveDestination(signal), (url) => ({
      method: 'POST',
      headers: this.buildHeaders(url, undefined, { acceptSse: false }),
      signal,
      body: JSON.stringify(responsePayload),
      isOpenEnded: true,
    }));
    await cancelResponseBody(resp);
  }

  /** `requests`: those the server makes in this stream. Another stream can have some of the same numbers. */
  private async readPostSseForId(resp: Response, targetId: number, requests: ServerRequests, call?: RunningCall): Promise<PostSseEnd> {
    if (!resp.body) return {};
    const reader = resp.body.getReader();
    const decoder = new TextDecoder();
    const parser = new SseFrameParser(this.config.roomFor);
    const pace = new Pace();
    let matched: JsonRpcMessage | undefined;
    let tooLarge: Error | undefined;
    let lastEventId: string | undefined;
    let retryMs: number | undefined;

    const refuseIfAnswer = (message: TooLargeMessage | undefined): void => {
      if (message?.answers !== targetId) return;
      tooLarge = tooLargeError(this.config.id, message);
      throw tooLarge;
    };
    const inspectEvent = async (evt: ParsedSseEvent): Promise<void> => {
      refuseIfAnswer(evt.tooLarge);
      if (evt.id !== undefined) lastEventId = evt.id;
      if (evt.retryMs !== undefined) retryMs = evt.retryMs;
      const payload = evt.data.trim();
      if (!payload || payload === '[DONE]') return;
      let parsed: unknown;
      try {
        parsed = await readMessage(payload);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const msg = parsed as JsonRpcMessage;
      this.hear(msg);
      requests.hear(msg);
      if (isValidJsonRpcRequest(msg)) {
        requests.answer(msg, (reply) => this.postJsonRpcResponse(reply).catch(() => {}));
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
        this.heard();
        for (const evt of parser.push(decoder.decode(value, { stream: true }))) {
          await inspectEvent(evt);
          if (matched) break;
        }
        refuseIfAnswer(parser.tooLarge);
        if (pace.isDue()) await pace.rest();
      }
      if (!matched) {
        for (const evt of parser.flush()) {
          await inspectEvent(evt);
          if (matched) break;
        }
      }
    } catch (err) {
      // A call whose stream was lost can go on where it was, when the server numbers its messages.
      if (tooLarge || !call || call.signal.aborted || this.closed || lastEventId === undefined) throw err;
    } finally {
      await reader.cancel().catch(() => {});
      reader.releaseLock();
    }
    return { matched, lastEventId, retryMs };
  }

  /** `asked`: the request it is the answer to, by `askedIn`. */
  private async resumePostSse(targetId: number, asked: string, first: PostSseEnd, ended: AbortSignal, requests: ServerRequests, call?: RunningCall): Promise<JsonRpcMessage | undefined> {
    let lastEventId = sanitizeLastEventIdHeader(first.lastEventId);
    let { retryMs } = first;
    if (!lastEventId) return undefined;
    const stopped = AbortSignal.any([this.lifecycleAbort.signal, ended]);
    // Servers close the stream of a long call now and then on purpose. As long as they open it again, they have the call.
    for (let attempt = 0; call !== undefined || attempt < MAX_POST_SSE_RESUME_ATTEMPTS; attempt += 1) {
      if (retryMs !== undefined) await waitUnlessStopped(retryMs, stopped);
      if (stopped.aborted) throw whyStopped(stopped);
      const from: string = lastEventId;
      const resp = await this.sendRenewed(await this.resolveDestination(stopped), (url) => ({
        method: 'GET',
        headers: mergeMcpProtocolHeaders(
          mergeOAuthHeader(this.config.headers, this.oauthToken, url),
          {
            Accept: 'text/event-stream',
            'Last-Event-ID': from,
            ...(supportsProtocolVersionHeader(this.negotiatedVersion) ? { 'MCP-Protocol-Version': this.negotiatedVersion } : {}),
            ...(this.mcpSessionId ? { 'Mcp-Session-Id': this.mcpSessionId } : {}),
          },
        ),
        signal: stopped,
        isOpenEnded: true,
      }));
      if (resp.status === 401) {
        await cancelResponseBody(resp);
        throw this.refused(parseWwwAuthenticateBearer(resp.headers.get('www-authenticate') ?? ''), asked);
      }
      if (resp.status >= 300 && resp.status < 400) {
        await cancelResponseBody(resp);
        throw refusedRedirect(this.config, resp, this.oauthToken);
      }
      if (!resp.ok || !(resp.headers.get('content-type') ?? '').toLowerCase().includes('text/event-stream')) {
        await cancelResponseBody(resp);
        return undefined;
      }
      const res = await this.readPostSseForId(resp, targetId, requests, call);
      if (res.matched) return res.matched;
      const nextLastEventId: string | undefined = sanitizeLastEventIdHeader(res.lastEventId) ?? (call ? lastEventId : undefined);
      if (!nextLastEventId) return undefined;
      lastEventId = nextLastEventId;
      retryMs = res.retryMs ?? retryMs ?? (call ? 1_000 : undefined);
    }
    return undefined;
  }

  async request(method: string, params: unknown, options?: HttpRequestOptions): Promise<unknown> {
    const limit = options?.call ?? options?.timeoutMs;
    if (this.legacySseDelegate) return this.legacySseDelegate.request(method, params, limit);
    return limit === undefined ? this.whileItLives(this.send(method, params, options)) : this.send(method, params, options);
  }

  private async send(method: string, params: unknown, internalOpts?: HttpRequestOptions): Promise<unknown> {
    const call = internalOpts?.call;
    if (this.closed || this.lifecycleAbort.signal.aborted) {
      throw new Error(`MCP server "${this.config.id}" is stopped`);
    }
    const stopped = AbortSignal.any([this.lifecycleAbort.signal, call?.signal ?? this.life.signal]);
    const dest = await this.resolveDestination(stopped).catch((err: unknown) => {
      if (stopped.aborted) throw whyStopped(stopped);
      if (this.lastAnswerAt > 0) this.reportUnreachable(`it cannot be reached: ${err instanceof Error ? err.message : String(err)}`, call !== undefined);
      throw err;
    });
    if (this.closed || this.lifecycleAbort.signal.aborted) {
      throw new Error(`MCP server "${this.config.id}" is stopped`);
    }
    const url = dest.url.toString();
    const id = this.nextId++;
    const isInit = internalOpts?.isInitialize ?? method === 'initialize';
    const timeoutMs = internalOpts?.timeoutMs;
    if (call) call.requestId = id;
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
                clientCapabilities: clientCapabilities(this.config),
              }),
            },
          }
        : params;

    const sessionAtSend = this.mcpSessionId;
    const accessTokenAtSend = this.oauthToken?.accessToken;
    const tooLate = call?.signal ?? (timeoutMs === undefined ? this.life.signal : AbortSignal.timeout(timeoutMs));
    let resp: Response;
    try {
      resp = await sendMcpHttpRequest(this.fetchImpl, dest, {
        method: 'POST',
        headers: this.buildHeaders(url, method, { name: routingName }),
        signal: AbortSignal.any([this.lifecycleAbort.signal, tooLate]),
        body: JSON.stringify({ jsonrpc: '2.0', id, method, params: payloadParams }),
        isOpenEnded: timeoutMs === undefined,
      });
    } catch (err) {
      if (this.closed || this.lifecycleAbort.signal.aborted) throw err;
      if (tooLate.aborted) {
        if (timeoutMs === undefined) throw whyStopped(tooLate);
        this.noticeSilence();
        throw new Error(`MCP server "${this.config.id}": ${notAnsweredText(timeoutMs)}`);
      }
      const why = wasConnectionLost(err) ? 'the connection was lost' : `it cannot be reached: ${err instanceof Error ? err.message : String(err)}`;
      this.reportUnreachable(why, call !== undefined);
      throw call && wasConnectionLost(err) ? err : new Error(`MCP server "${this.config.id}" is not running: ${why}`);
    }
    // A proxy says this of a server behind it that is gone.
    if (resp.status === 502 || resp.status === 503) this.reportUnreachable(`it answered HTTP ${resp.status}`, call !== undefined);
    else this.heard();

    if (resp.status >= 300 && resp.status < 400) {
      await cancelResponseBody(resp);
      throw refusedRedirect(this.config, resp, this.oauthToken);
    }

    if (resp.status === 401) {
      const challenge = parseWwwAuthenticateBearer(resp.headers.get('www-authenticate') ?? '');
      await cancelResponseBody(resp);
      if (internalOpts?.allowOAuthRetry !== false && (await this.tryRefreshOAuthOn401(url, accessTokenAtSend))) {
        return this.send(method, params, { ...internalOpts, allowOAuthRetry: false });
      }
      throw this.refused(challenge, askedIn(method, params));
    }

    if (resp.status === 403) {
      const challenge = parseWwwAuthenticateBearer(resp.headers.get('www-authenticate') ?? '');
      if (challenge?.error === 'insufficient_scope') {
        await cancelResponseBody(resp);
        throw this.refused(challenge, askedIn(method, params), 403);
      }
    }

    if (resp.status === 404 && sessionAtSend && !isInit && internalOpts?.allowSessionRenew !== false) {
      await cancelResponseBody(resp);
      await this.renewSession(sessionAtSend);
      return this.send(method, params, { ...internalOpts, allowSessionRenew: false });
    }

    if (!resp.ok) throw await httpError(resp, this.config, this.oauthToken);
    this.letIn(method, params);

    try {
      this.applySessionHeader(resp, isInit);
    } catch (err) {
      await cancelResponseBody(resp);
      throw err;
    }

    if (resp.status === 202 || resp.status === 204) {
      await cancelResponseBody(resp);
      throw new Error(`MCP server "${this.config.id}" gave no answer to "${method}" (HTTP ${resp.status})`);
    }

    const contentType = (resp.headers.get('content-type') ?? '').toLowerCase();
    if (contentType.includes('text/event-stream') && resp.body) {
      const requests = new ServerRequests(this.config);
      const first = await this.readPostSseForId(resp, id, requests, call).catch((err: unknown) => {
        if (!tooLate.aborted) this.checkIsAlive(0);
        else if (timeoutMs !== undefined) this.noticeSilence();
        throw err;
      });
      const matched = first.matched ?? await this.resumePostSse(id, askedIn(method, params), first, tooLate, requests, call);
      if (!matched) {
        this.checkIsAlive(0);
        throw new Error(call ? connectionLostText(this.config.id) : `MCP server "${this.config.id}" ended the connection without an answer to "${method}"`);
      }
      if (matched.error !== undefined && matched.error !== null) {
        throw extractJsonRpcError(matched.error, this.config, this.oauthToken);
      }
      return resultOf(method, matched.result);
    }

    const trimmed = (await readBody(resp, this.config)).trim();
    if (!trimmed) {
      throw new Error(`MCP server "${this.config.id}" gave an empty answer to "${method}"`);
    }
    const isNoMcp = `What is at the address of the MCP server "${this.config.id}" doesn't answer as an MCP server ("${method}")`;
    let parsedRaw: unknown;
    try {
      parsedRaw = await readMessage(trimmed);
    } catch {
      throw new Error(isNoMcp);
    }
    if (!parsedRaw || typeof parsedRaw !== 'object' || Array.isArray(parsedRaw)) throw new Error(isNoMcp);
    const parsed = parsedRaw as JsonRpcMessage;
    if (!isValidJsonRpcResponse(parsed)) throw new Error(isNoMcp);
    if (parsed.error !== undefined && parsed.error !== null) {
      throw extractJsonRpcError(parsed.error, this.config, this.oauthToken);
    }
    return resultOf(method, parsed.result);
  }

  protected async notify(method: string, params: unknown): Promise<void> {
    if (this.closed || this.lifecycleAbort.signal.aborted) return;
    const signal = AbortSignal.any([this.lifecycleAbort.signal, AbortSignal.timeout(10_000)]);
    const dest = await this.resolveDestination(signal);
    if (this.closed || this.lifecycleAbort.signal.aborted) return;
    const resp = await this.sendRenewed(dest, (url) => ({
      method: 'POST',
      headers: this.buildHeaders(url, method, { acceptSse: false }),
      signal,
      body: JSON.stringify({ jsonrpc: '2.0', method, params }),
    }));
    if (resp.status >= 300 && resp.status < 400) {
      await cancelResponseBody(resp);
      throw refusedRedirect(this.config, resp, this.oauthToken);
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
        capabilities: clientCapabilities(this.config),
      },
      { isInitialize: true, allowSessionRenew: false },
    )) as { protocolVersion?: string; capabilities?: { tools?: { listChanged?: unknown } | null } | null } | undefined;
    if (initRes?.protocolVersion && isSupportedMcpProtocolVersion(initRes.protocolVersion)) {
      this.negotiatedVersion = initRes.protocolVersion;
    }
    this.saysWhenToolsChange = initRes?.capabilities?.tools?.listChanged === true;
    this.noteAbilities(initRes);
    this.goOn();
    await this.notify('notifications/initialized', {}).catch(() => {});
  }

  async start(): Promise<void> {
    this.begin();
    if (this.lifecycleAbort.signal.aborted) {
      this.lifecycleAbort = new AbortController();
    }
    const startAbort = this.lifecycleAbort;
    const startLegacySseDelegate = async (): Promise<void> => {
      if (this.closed || startAbort.signal.aborted) {
        throw new Error(`MCP server "${this.config.id}" stopped during start`);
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
          throw new Error(`MCP server "${this.config.id}" stopped during start`);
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
        const discovered = (await this.request('server/discover', {}, { allowSessionRenew: false, timeoutMs: FIRST_QUESTION_LIMIT_MS })) as {
          protocolVersion?: string;
        } | undefined;
        if (this.closed || startAbort.signal.aborted) {
          throw new Error(`MCP server "${this.config.id}" stopped during start`);
        }
        if (discovered && (!discovered.protocolVersion || discovered.protocolVersion === LATEST_MCP_PROTOCOL_VERSION)) {
          this.noteAbilities(discovered);
          return;
        }
      } catch (err) {
        if (this.closed || startAbort.signal.aborted) {
          throw new Error(`MCP server "${this.config.id}" stopped during start`);
        }
        if (err instanceof McpHttpRedirectError || err instanceof McpUnauthorizedError || err instanceof McpSignInOverError) throw err;
        // Fall through to legacy Streamable HTTP handshake
      }
    }

    // Step 2: Try stateful Streamable HTTP `initialize` (2025-11-25)
    try {
      if (this.closed || startAbort.signal.aborted) {
        throw new Error(`MCP server "${this.config.id}" stopped during start`);
      }
      this.goOn();
      await this.performLegacyInitialize();
      if (this.closed || startAbort.signal.aborted) {
        throw new Error(`MCP server "${this.config.id}" stopped during start`);
      }
      this.listenForChanges();
      return;
    } catch (err) {
      if (this.closed || startAbort.signal.aborted) {
        throw new Error(`MCP server "${this.config.id}" stopped during start`);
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
    /** What the server said on the connection meanwhile went nowhere, for example while the computer slept. */
    let wasLost = false;
    const reconnectTimestamps: number[] = [];
    const requests = new ServerRequests(this.config);

    try {
      while (!this.closed && !abort.signal.aborted) {
        let resp: Response;
        try {
          const safeLastEventId = sanitizeLastEventIdHeader(lastEventId);
          resp = await this.sendRenewed(await this.resolveDestination(abort.signal), (url) => ({
            method: 'GET',
            headers: mergeMcpProtocolHeaders(
              mergeOAuthHeader(this.config.headers, this.oauthToken, url),
              {
                Accept: 'text/event-stream',
                ...(supportsProtocolVersionHeader(this.negotiatedVersion) ? { 'MCP-Protocol-Version': this.negotiatedVersion } : {}),
                ...(this.mcpSessionId ? { 'Mcp-Session-Id': this.mcpSessionId } : {}),
                ...(safeLastEventId ? { 'Last-Event-ID': safeLastEventId } : {}),
              },
            ),
            signal: abort.signal,
            isOpenEnded: true,
          }));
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
        if (wasLost) {
          wasLost = false;
          this.reportChangedTools();
        }
        const openedAt = Date.now();
        let receivedAnyEvent = false;
        let serverRetryMs: number | undefined;
        const reader = resp.body.getReader();
        const decoder = new TextDecoder();
        const parser = new SseFrameParser(this.config.roomFor);
        const handleStandaloneEvent = async (evt: ParsedSseEvent): Promise<void> => {
          receivedAnyEvent = true;
          if (evt.id !== undefined) lastEventId = evt.id;
          if (evt.retryMs !== undefined) serverRetryMs = evt.retryMs;
          const trimmed = evt.data.trim();
          if (!trimmed) return;
          try {
            const parsed = await readMessage(trimmed);
            if (this.closed || !parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
            const msg = parsed as JsonRpcMessage;
            this.hear(msg);
            requests.hear(msg);
            if (isValidJsonRpcRequest(msg)) requests.answer(msg, (reply) => this.postJsonRpcResponse(reply).catch(() => {}));
          } catch { /* ignore */ }
        };
        // Many servers close a stream that is quiet for a while; one that was open for a moment only is not for us.
        const lastedLong = (): boolean => Date.now() - openedAt >= STREAM_IN_USE_MS;
        try {
          while (!this.closed && !abort.signal.aborted) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!value) continue;
            this.heard();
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
          wasLost = true;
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
        await waitUnlessStopped(waitMs, abort.signal);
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

  override getOfferedTools(): readonly PinnableMcpTool[] {
    return this.legacySseDelegate?.getOfferedTools() ?? super.getOfferedTools();
  }

  override getLeftOutTools(): readonly McpLeftOutTool[] {
    return this.legacySseDelegate?.getLeftOutTools() ?? super.getLeftOutTools();
  }

  override getResourceReader(): CoreToolDefinition | undefined {
    return this.legacySseDelegate ? this.legacySseDelegate.getResourceReader() : super.getResourceReader();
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
    this.lifecycleAbort.abort(new Error(`MCP server "${this.config.id}" was stopped before the answer came`));
    this.standaloneSseAbort?.abort();
    this.standaloneSseAbort = undefined;
    if (this.legacySseDelegate) {
      await this.legacySseDelegate.stop();
      return;
    }
    if (this.mcpSessionId && this.config.url) {
      const sessionId = this.mcpSessionId;
      this.mcpSessionId = undefined;
      try {
        const signal = AbortSignal.timeout(5_000);
        const dest = await this.resolveDestination(signal);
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
          signal,
        });
        await cancelResponseBody(delResp);
      } catch {
        // Best-effort session DELETE on close
      }
    }
  }
}
