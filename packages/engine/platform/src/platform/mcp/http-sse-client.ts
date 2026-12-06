/**
 * Legacy `2024-11-05` HTTP+SSE MCP client transport, plus shared SSE parsing
 * and HTTP error primitives used by `http-connection.ts`.
 *
 * Protocol flow (`2024-11-05` HTTP+SSE):
 * 1. Client opens `GET <url>` (`Accept: text/event-stream`).
 * 2. Server emits `event: endpoint` with a relative or same-origin absolute
 *    message POST URL. The client validates same-origin and SSRF safety before
 *    accepting it.
 * 3. Client POSTs JSON-RPC 2.0 requests (`initialize`, `notifications/initialized`,
 *    `tools/list`, `tools/call`, ...) to the advertised endpoint URL.
 * 4. Server delivers JSON-RPC responses, notifications, and server-initiated
 *    requests over the persistent SSE stream (or directly in a JSON POST body).
 */
import { executePolicyCheck } from '../gate/execute-policy-check.js';
import { snapshotJudgmentInput } from '../gate/judgment-input.js';
import type { ExternalOperationSource } from '../permissions/external-request.js';
import {
  checkDestination,
  isCloudMetadataAddress,
  pinnedFetch,
  type ResolvedAddress,
} from '../runtime/network/destination.js';
import { injectTraceContextHeaders } from '../runtime/telemetry/trace-context.js';
import { summarizeError } from '../utils/error-display.js';
import { cancelResponseBody } from '../utils/bounded-response.js';
import { logger } from '../utils/logger.js';
import { isRecord } from '../utils/record-coerce.js';
import { commitMcpElicitation, discardMcpElicitation } from './elicitation-autonomous.js';
import { parseWwwAuthenticateBearer, type McpOAuthChallenge, type McpOAuthDiscoveryResult } from './oauth-discovery.js';
import {
  MCP_SUPPORTED_VERSIONS,
  type McpClientIdentity,
  type McpNegotiatedProtocol,
} from './protocol.js';

/** Legacy HTTP+SSE specification revision. */
export const MCP_HTTP_SSE_REVISION = '2024-11-05';

const MAX_JSON_RESPONSE_BYTES = 64 * 1024 * 1024;
/** Maximum buffered bytes for a single SSE frame or unterminated line before refusing the stream. */
export const DEFAULT_MAX_SSE_EVENT_BYTES = 16 * 1024 * 1024;
const AUTH_SCHEME_RE = /^[A-Za-z0-9._-]{1,32}$/;

function sanitizeAuthScheme(challenge: string | null): string {
  const raw = challenge?.trim().split(/[\s,]/, 1)[0] ?? '';
  if (!raw) return '';
  const truncated = raw.slice(0, 32);
  return AUTH_SCHEME_RE.test(truncated) ? truncated : '';
}

function sanitizeResourceUrl(rawUrl: string | undefined): string | undefined {
  if (rawUrl === undefined) return undefined;
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return undefined;
  }
}

/**
 * The server refused the request for its credentials (HTTP 401 or 403). `authType`
 * is the scheme its WWW-Authenticate header names (Bearer, Basic, ...), or
 * 'unknown' when it names none, so the owner is told what the server wants.
 */
export class McpHttpAuthError extends Error {
  readonly authType: string;
  readonly challenge: string | null;
  readonly resourceUrl?: string | undefined;
  readonly oauthChallenge?: McpOAuthChallenge | undefined;
  readonly oauthDiscovery?: McpOAuthDiscoveryResult | undefined;

  constructor(
    serverName: string,
    method: string,
    readonly status: 401 | 403,
    challenge: string | null,
    details?: {
      readonly resourceUrl?: string | undefined;
      readonly oauthDiscovery?: McpOAuthDiscoveryResult | undefined;
    },
  ) {
    const scheme = sanitizeAuthScheme(challenge);
    super(`MCP server '${serverName}': HTTP ${status} for '${method}': the server ${status === 401 ? 'wants credentials' : 'refused these credentials'}${scheme ? ` (${scheme})` : ''}. Set the server's credentials, then reconnect it.`);
    this.name = 'McpHttpAuthError';
    this.authType = scheme || 'unknown';
    this.challenge = challenge;
    this.resourceUrl = sanitizeResourceUrl(details?.resourceUrl);
    this.oauthChallenge = parseWwwAuthenticateBearer(challenge) ?? undefined;
    this.oauthDiscovery = details?.oauthDiscovery;
  }
}

export class McpRpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
    this.name = 'McpRpcError';
  }
}

/** Raised when an MCP HTTP/SSE endpoint responds with a 3xx redirect (refused to prevent SSRF / credential leakage). */
export class McpHttpRedirectError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = 'McpHttpRedirectError';
  }
}

export interface McpHttpServerMessageHandlers {
  /** Server-to-client notification observed on a response or standalone SSE stream. */
  onNotification?: ((method: string, params?: unknown) => void) | undefined;
  /**
   * Server-to-client JSON-RPC request observed on an SSE stream.
   * Return a result to answer it; throw (or return undefined) to have the
   * connection answer method-not-found.
   */
  onServerRequest?: ((id: number | string, method: string, params?: unknown, operation?: ExternalOperationSource) => Promise<unknown> | unknown) | undefined;
}

/** A single parsed Server-Sent Event frame. */
export interface SseEvent {
  readonly event: string;
  readonly data: string;
  readonly id?: string | undefined;
  readonly retry?: number | undefined;
}

/**
 * Incremental Server-Sent Events parser supporting `event:`, `data:`, `id:`,
 * and `retry:` fields per the WHATWG EventSource specification.
 */
export class SseEventParser {
  private buffer = '';
  private pendingCr = false;
  private eventBytes = 0;
  private eventType = '';
  private dataLines: string[] = [];
  private lastId: string | undefined;
  private hasId = false;
  private retryMs: number | undefined;

  constructor(private readonly maxEventBytes: number = DEFAULT_MAX_SSE_EVENT_BYTES) {}

  private resetAfterOverflow(): never {
    this.buffer = '';
    this.pendingCr = false;
    this.eventBytes = 0;
    this.eventType = '';
    this.dataLines = [];
    this.hasId = false;
    this.retryMs = undefined;
    throw new Error(`MCP SSE event exceeds maximum size of ${this.maxEventBytes} bytes`);
  }

  push(chunk: string): SseEvent[] {
    if (chunk.length === 0) return [];
    let input = chunk;
    if (this.pendingCr) {
      this.pendingCr = false;
      if (input.startsWith('\n')) {
        input = input.slice(1);
        if (input.length === 0) return [];
      }
    }
    const combined = this.buffer + input;
    this.buffer = '';
    const events: SseEvent[] = [];
    let start = 0;

    for (let i = 0; i < combined.length; i += 1) {
      const code = combined.charCodeAt(i);
      if (code !== 10 && code !== 13) continue;

      const line = combined.slice(start, i);
      if (code === 13) {
        if (i + 1 < combined.length) {
          if (combined.charCodeAt(i + 1) === 10) {
            i += 1;
          }
        } else {
          this.pendingCr = true;
        }
      }
      start = i + 1;

      const emitted = this.processLine(line);
      if (emitted) events.push(emitted);
    }

    if (start < combined.length) {
      this.buffer = combined.slice(start);
      if (this.eventBytes + Buffer.byteLength(this.buffer, 'utf8') > this.maxEventBytes) {
        this.resetAfterOverflow();
      }
    }
    return events;
  }

  private processLine(line: string): SseEvent | null {
    if (line === '') {
      return this.dispatchEvent();
    }
    const lineBytes = Buffer.byteLength(line, 'utf8');
    if (lineBytes > this.maxEventBytes) {
      this.resetAfterOverflow();
    }
    if (line.startsWith(':')) return null;

    this.eventBytes += lineBytes + 1;
    if (this.eventBytes > this.maxEventBytes) {
      this.resetAfterOverflow();
    }

    const colon = line.indexOf(':');
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? '' : line.slice(colon + 1);
    if (value.startsWith(' ')) value = value.slice(1);

    switch (field) {
      case 'event':
        this.eventType = value;
        break;
      case 'data':
        this.dataLines.push(value);
        break;
      case 'id':
        if (!value.includes('\0')) {
          this.lastId = value;
          this.hasId = true;
        }
        break;
      case 'retry': {
        if (/^\d+$/.test(value)) this.retryMs = Number(value);
        break;
      }
      default:
        break;
    }
    return null;
  }

  private dispatchEvent(): SseEvent | null {
    const event = this.eventType || 'message';
    const hasData = this.dataLines.length > 0;
    const data = this.dataLines.join('\n');
    const id = this.hasId ? this.lastId : undefined;
    const retry = this.retryMs;

    this.eventBytes = 0;
    this.eventType = '';
    this.dataLines = [];
    this.hasId = false;
    this.retryMs = undefined;

    if (!hasData && id === undefined) return null;
    return {
      event,
      data,
      ...(id !== undefined ? { id } : {}),
      ...(retry !== undefined ? { retry } : {}),
    };
  }
}

/**
 * Validate an MCP server HTTP/SSE URL: must be well-formed `http:` or `https:`,
 * no control characters or whitespace, no embedded userinfo credentials, and
 * never a cloud metadata literal (`169.254.169.254`, `100.100.100.200`, `fd00:ec2::254`).
 */
export function validateMcpServerUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\x00-\x20\x7f]/.test(trimmed)) {
    throw new Error('MCP server URL must not be empty or contain control characters or whitespace');
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`Invalid MCP server URL: '${rawUrl}'`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`MCP server URL scheme '${parsed.protocol}' is not allowed (only http: and https: are supported)`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('MCP server URL must not include embedded userinfo credentials (use headers instead)');
  }
  const bareHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isCloudMetadataAddress(bareHost)) {
    throw new Error(`MCP server URL host '${bareHost}' is a cloud metadata address and is refused`);
  }
  return parsed;
}

/**
 * Validate and resolve an MCP HTTP/SSE destination against platform SSRF rules
 * (`checkDestination` with `owner-webhook` policy + loopback allowed for local dev servers),
 * returning pinned DNS answers for TOCTOU-free fetching.
 */
export async function checkMcpHttpDestination(
  rawUrl: string,
  options: {
    readonly approvedPrivateHosts?: readonly string[] | undefined;
    readonly signal?: AbortSignal | undefined;
    readonly skipDnsLookup?: boolean | undefined;
  } = {},
): Promise<{ readonly url: string; readonly addresses: readonly ResolvedAddress[] }> {
  const parsed = validateMcpServerUrl(rawUrl);
  if (options.skipDnsLookup) {
    return { url: parsed.toString(), addresses: [] };
  }
  const checked = await checkDestination(parsed, 'owner-webhook', {
    approvedHosts: options.approvedPrivateHosts ?? [],
    loopbackApproved: true,
    ...(options.signal ? { signal: options.signal } : {}),
  });
  for (const answer of checked.addresses) {
    if (isCloudMetadataAddress(answer.address)) {
      throw new Error(`MCP server URL '${parsed.hostname}' resolved to cloud metadata address ${answer.address} and is refused`);
    }
  }
  return { url: parsed.toString(), addresses: checked.addresses };
}

/**
 * Validate a legacy `event: endpoint` message URL against the SSE base URL:
 * resolves relative URLs against `baseUrl`, enforces http/https, forbids
 * embedded credentials, blocks cloud metadata addresses, and enforces strict
 * same-origin so an untrusted SSE stream cannot redirect POST requests or
 * `Authorization` headers to another host.
 */
export function validateSseEndpointUrl(baseUrl: string, rawEndpoint: string): string {
  const trimmed = rawEndpoint.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error('MCP SSE endpoint event carried an empty or malformed URL');
  }
  let base: URL;
  let resolved: URL;
  try {
    base = new URL(baseUrl);
    resolved = new URL(trimmed, base);
  } catch {
    throw new Error(`MCP SSE endpoint event carried an invalid URL: ${trimmed}`);
  }
  if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') {
    throw new Error(`MCP SSE endpoint URL scheme '${resolved.protocol}' is not allowed`);
  }
  if (resolved.username || resolved.password) {
    throw new Error('MCP SSE endpoint URL must not include embedded credentials');
  }
  if (resolved.origin !== base.origin) {
    throw new Error(`MCP SSE endpoint URL '${resolved.toString()}' does not match SSE origin '${base.origin}'`);
  }
  const bareHost = resolved.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (isCloudMetadataAddress(bareHost)) {
    throw new Error(`MCP SSE endpoint URL host '${bareHost}' is a cloud metadata address and is refused`);
  }
  return resolved.toString();
}

export interface McpHttpSseClientOptions {
  readonly serverName: string;
  readonly url: string;
  readonly clientInfo: McpClientIdentity;
  readonly clientCapabilities: Record<string, unknown>;
  readonly timeoutMs: number;
  readonly handshakeTimeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly approvedPrivateHosts?: readonly string[] | undefined;
  readonly handlers?: McpHttpServerMessageHandlers | undefined;
  readonly onStreamClosed?: ((reason: string) => void) | undefined;
}

interface PendingSseRequest {
  readonly method: string;
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: unknown) => void;
}

interface JsonRpcErrorShape {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

function parseJsonRpcError(body: unknown): JsonRpcErrorShape | null {
  if (!isRecord(body) || !isRecord(body.error)) return null;
  const { code, message } = body.error;
  if (typeof code !== 'number' || typeof message !== 'string') return null;
  return { code, message, data: body.error.data };
}

async function readBoundedJson(response: Response, signal: AbortSignal): Promise<unknown> {
  if (!response.headers.has('transfer-encoding')) {
    const rawLength = response.headers.get('content-length')?.trim();
    if (rawLength && /^\d+$/.test(rawLength)) {
      const parsedLength = Number(rawLength);
      if (!Number.isSafeInteger(parsedLength) || parsedLength > MAX_JSON_RESPONSE_BYTES) {
        await cancelResponseBody(response);
        throw new Error(`MCP response body exceeds ${MAX_JSON_RESPONSE_BYTES} bytes`);
      }
    }
  }
  const reader = response.body?.getReader();
  if (!reader) {
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > MAX_JSON_RESPONSE_BYTES) {
      throw new Error(`MCP response body exceeds ${MAX_JSON_RESPONSE_BYTES} bytes`);
    }
    return JSON.parse(new TextDecoder().decode(bytes));
  }
  let completed = false;
  let cancelled = false;
  const release = () => {
    cancelled = true;
    void reader.cancel().catch(() => undefined);
  };
  if (signal.aborted) {
    cancelled = true;
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
    throw signal.reason ?? new Error('MCP response read aborted');
  }
  signal.addEventListener('abort', release, { once: true });
  try {
    const decoder = new TextDecoder();
    let text = '';
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        completed = true;
        break;
      }
      if (!value || value.byteLength === 0) continue;
      size += value.byteLength;
      if (size > MAX_JSON_RESPONSE_BYTES) {
        cancelled = true;
        await reader.cancel().catch(() => undefined);
        throw new Error(`MCP response body exceeds ${MAX_JSON_RESPONSE_BYTES} bytes`);
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    signal.removeEventListener('abort', release);
    if (!completed && !cancelled) {
      await reader.cancel().catch(() => undefined);
    }
    reader.releaseLock();
  }
}

/**
 * Legacy `2024-11-05` HTTP+SSE client transport.
 */
export class McpHttpSseClient {
  private readonly lifetime = new AbortController();
  private readonly pending = new Map<string, PendingSseRequest>();
  private endpointUrl: string | null = null;
  private negotiatedProtocol: McpNegotiatedProtocol | null = null;
  private closed = false;
  private nextId = 1;
  private lastEventId: string | null = null;
  private readLoopDone: Promise<void> | null = null;
  private readonly configuredHeaders: Record<string, string>;

  constructor(private readonly options: McpHttpSseClientOptions) {
    this.configuredHeaders = { ...(options.headers ?? {}) };
  }

  /** Swap or set the live `Authorization` header sent on subsequent HTTP/SSE requests. */
  setAuthorizationHeader(value: string): void {
    for (const key of Object.keys(this.configuredHeaders)) {
      if (key.toLowerCase() === 'authorization') delete this.configuredHeaders[key];
    }
    this.configuredHeaders['Authorization'] = value;
  }

  get isOpen(): boolean {
    return !this.closed && this.endpointUrl !== null && this.negotiatedProtocol !== null;
  }

  get negotiated(): McpNegotiatedProtocol | null {
    return this.negotiatedProtocol;
  }

  get postEndpointUrl(): string | null {
    return this.endpointUrl;
  }

  get lastSseEventId(): string | null {
    return this.lastEventId;
  }

  private get fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? fetch;
  }

  /**
   * Open the persistent `GET` SSE stream, wait for the server's `event: endpoint`,
   * run the `2024-11-05` `initialize` handshake, and send `notifications/initialized`.
   */
  async connect(): Promise<McpNegotiatedProtocol> {
    if (this.negotiatedProtocol) return this.negotiatedProtocol;

    const handshakeTimeoutMs = this.options.handshakeTimeoutMs ?? this.options.timeoutMs;
    const handshakeController = new AbortController();
    const timer = handshakeTimeoutMs > 0
      ? setTimeout(() => handshakeController.abort(new Error(`MCP server '${this.options.serverName}': legacy SSE handshake timed out after ${handshakeTimeoutMs}ms`)), handshakeTimeoutMs)
      : undefined;
    timer?.unref?.();

    const headers = this.withConfiguredHeaders({ Accept: 'text/event-stream' });
    injectTraceContextHeaders(headers);

    const openSignal = AbortSignal.any([this.lifetime.signal, handshakeController.signal]);
    let response: Response;
    try {
      const checked = await checkMcpHttpDestination(this.options.url, {
        approvedPrivateHosts: this.options.approvedPrivateHosts,
        signal: openSignal,
        skipDnsLookup: Boolean(this.options.fetchImpl),
      });
      const requestInit: RequestInit = {
        method: 'GET',
        headers,
        redirect: 'manual',
        signal: this.lifetime.signal,
      };
      response = await executePolicyCheck(
        () => this.options.fetchImpl
          ? this.options.fetchImpl(checked.url, requestInit)
          : pinnedFetch(checked.url, requestInit, checked.addresses),
        openSignal,
      );
    } catch (error) {
      clearTimeout(timer);
      this.closed = true;
      this.lifetime.abort(error);
      throw error;
    }

    if (response.status >= 300 && response.status < 400) {
      clearTimeout(timer);
      await response.body?.cancel().catch(() => undefined);
      this.closed = true;
      this.lifetime.abort();
      throw new McpHttpRedirectError(
        response.status,
        `MCP server '${this.options.serverName}': legacy SSE GET received HTTP ${response.status} redirect, which is refused`,
      );
    }
    if (response.status === 401 || response.status === 403) {
      clearTimeout(timer);
      await response.body?.cancel().catch(() => undefined);
      this.closed = true;
      this.lifetime.abort();
      throw new McpHttpAuthError(this.options.serverName, 'GET', response.status, response.headers.get('www-authenticate'), {
        resourceUrl: this.options.url,
      });
    }
    if (!response.ok) {
      clearTimeout(timer);
      await response.body?.cancel().catch(() => undefined);
      this.closed = true;
      this.lifetime.abort();
      throw new Error(`MCP server '${this.options.serverName}': legacy SSE GET failed with HTTP ${response.status}`);
    }
    const contentType = response.headers.get('content-type') ?? '';
    if (!contentType.includes('text/event-stream') || !response.body) {
      clearTimeout(timer);
      await response.body?.cancel().catch(() => undefined);
      this.closed = true;
      this.lifetime.abort();
      throw new Error(`MCP server '${this.options.serverName}': legacy SSE GET did not return text/event-stream`);
    }

    let resolveEndpoint!: (url: string) => void;
    let rejectEndpoint!: (reason: unknown) => void;
    const endpointPromise = new Promise<string>((resolve, reject) => {
      resolveEndpoint = resolve;
      rejectEndpoint = reject;
    });

    const onHandshakeAbort = () => {
      rejectEndpoint(handshakeController.signal.reason ?? new Error(`MCP server '${this.options.serverName}': legacy SSE endpoint wait aborted`));
    };
    openSignal.addEventListener('abort', onHandshakeAbort, { once: true });

    this.readLoopDone = this.runReadLoop(response.body, (rawEndpoint) => {
      try {
        const validated = validateSseEndpointUrl(this.options.url, rawEndpoint);
        if (!this.endpointUrl) {
          this.endpointUrl = validated;
          resolveEndpoint(validated);
        }
      } catch (err) {
        rejectEndpoint(err);
      }
    }, (reason) => {
      if (!this.endpointUrl) rejectEndpoint(new Error(reason));
    });

    try {
      await endpointPromise;
      const result = await this.request('initialize', {
        protocolVersion: MCP_HTTP_SSE_REVISION,
        capabilities: this.options.clientCapabilities,
        clientInfo: this.options.clientInfo,
      }, undefined, undefined, undefined, openSignal, handshakeTimeoutMs);

      const serverVersion = isRecord(result) && typeof result.protocolVersion === 'string'
        ? result.protocolVersion
        : MCP_HTTP_SSE_REVISION;
      if (!MCP_SUPPORTED_VERSIONS.includes(serverVersion)) {
        throw new Error(
          `MCP server '${this.options.serverName}' negotiated unsupported protocol version ${serverVersion} `
          + `(client supports: ${MCP_SUPPORTED_VERSIONS.join(', ')})`,
        );
      }
      this.negotiatedProtocol = { era: 'legacy', version: serverVersion, transport: 'http' };
      await this.notify('notifications/initialized', {});
      return this.negotiatedProtocol;
    } catch (error) {
      await this.close();
      throw error;
    } finally {
      openSignal.removeEventListener('abort', onHandshakeAbort);
      clearTimeout(timer);
    }
  }

  /** Send a JSON-RPC request via POST to the advertised endpoint and await the reply on the SSE stream. */
  async request(
    method: string,
    params: unknown,
    extraHeaders?: Record<string, string>,
    operation?: ExternalOperationSource,
    beforeSend?: () => void,
    signal?: AbortSignal,
    timeoutMs?: number,
  ): Promise<unknown> {
    if (this.closed || !this.endpointUrl) {
      throw new Error(`MCP server '${this.options.serverName}': legacy SSE transport is not connected`);
    }
    const id = this.nextId++;
    const key = String(id);
    const body = { jsonrpc: '2.0', id, method, params };
    const effectiveTimeout = timeoutMs ?? this.options.timeoutMs;
    const timeoutController = new AbortController();
    const timer = effectiveTimeout > 0
      ? setTimeout(() => timeoutController.abort(new Error(`MCP server '${this.options.serverName}': request '${method}' gave no answer within ${effectiveTimeout}ms`)), effectiveTimeout)
      : undefined;
    timer?.unref?.();

    const combinedSignal = AbortSignal.any([
      this.lifetime.signal,
      timeoutController.signal,
      ...(signal ? [signal] : []),
      ...(operation?.signal ? [operation.signal] : []),
    ]);

    const replyPromise = new Promise<unknown>((resolve, reject) => {
      this.pending.set(key, { method, resolve, reject });
    });

    const onAbort = () => {
      const pending = this.pending.get(key);
      if (!pending) return;
      this.pending.delete(key);
      if (!this.lifetime.signal.aborted && method !== 'initialize') {
        void this.notify('notifications/cancelled', { requestId: id, reason: 'request timed out or was aborted' });
      }
      pending.reject(combinedSignal.reason ?? new Error(`MCP server '${this.options.serverName}': request '${method}' aborted`));
    };
    combinedSignal.addEventListener('abort', onAbort, { once: true });

    try {
      combinedSignal.throwIfAborted();
      operation?.assertCurrent();
      beforeSend?.();
      const response = await this.postMessage(body, extraHeaders, combinedSignal);
      if (response.status === 401 || response.status === 403) {
        await response.body?.cancel().catch(() => undefined);
        throw new McpHttpAuthError(this.options.serverName, method, response.status, response.headers.get('www-authenticate'), {
          resourceUrl: this.options.url,
        });
      }
      if (!response.ok) {
        const errorBody = await executePolicyCheck(() => readBoundedJson(response, combinedSignal), combinedSignal).catch(async () => {
          await cancelResponseBody(response);
          return null;
        });
        const rpcError = parseJsonRpcError(errorBody);
        if (rpcError) throw new McpRpcError(rpcError.code, rpcError.message, rpcError.data);
        throw new Error(`MCP server '${this.options.serverName}': HTTP ${response.status} for '${method}'`);
      }

      const contentType = response.headers.get('content-type') ?? '';
      if (response.status === 200 && contentType.includes('application/json')) {
        const parsed = await executePolicyCheck(() => readBoundedJson(response, combinedSignal), combinedSignal).catch(async () => {
          await cancelResponseBody(response);
          return null;
        });
        if (isRecord(parsed) && parsed.id === id && !('method' in parsed)) {
          this.pending.delete(key);
          const rpcError = parseJsonRpcError(parsed);
          if (rpcError) throw new McpRpcError(rpcError.code, rpcError.message, rpcError.data);
          return parsed.result;
        }
      } else {
        await cancelResponseBody(response);
      }

      return await replyPromise;
    } catch (error) {
      this.pending.delete(key);
      throw error;
    } finally {
      combinedSignal.removeEventListener('abort', onAbort);
      clearTimeout(timer);
      timeoutController.abort();
    }
  }

  /** Send a JSON-RPC notification to the advertised POST endpoint. */
  async notify(method: string, params: unknown): Promise<void> {
    if (this.closed || !this.endpointUrl) return;
    const body = { jsonrpc: '2.0', method, params };
    try {
      const response = await this.postMessage(body, undefined, this.lifetime.signal);
      await response.body?.cancel().catch(() => undefined);
    } catch (err) {
      logger.warn('McpHttpSseClient: failed to send notification', {
        server: this.options.serverName,
        method,
        err: summarizeError(err),
      });
    }
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.lifetime.abort();
    const closeError = new Error(`MCP server '${this.options.serverName}': legacy SSE connection closed`);
    for (const [key, pending] of this.pending) {
      this.pending.delete(key);
      pending.reject(closeError);
    }
    await this.readLoopDone?.catch(() => undefined);
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private withConfiguredHeaders(headers: Record<string, string>): Record<string, string> {
    const taken = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
    for (const [name, value] of Object.entries(this.configuredHeaders)) {
      if (!taken.has(name.toLowerCase())) headers[name] = value;
    }
    return headers;
  }

  private async postMessage(
    body: unknown,
    extraHeaders: Record<string, string> | undefined,
    signal: AbortSignal,
  ): Promise<Response> {
    const target = this.endpointUrl;
    if (!target) throw new Error(`MCP server '${this.options.serverName}': no SSE message endpoint received yet`);
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(extraHeaders ?? {}),
    };
    const merged = this.withConfiguredHeaders(headers);
    injectTraceContextHeaders(merged);
    const checked = await checkMcpHttpDestination(target, {
      approvedPrivateHosts: this.options.approvedPrivateHosts,
      signal,
      skipDnsLookup: Boolean(this.options.fetchImpl),
    });
    const requestInit: RequestInit = {
      method: 'POST',
      headers: merged,
      body: JSON.stringify(body),
      redirect: 'manual',
      signal,
    };
    const response = await executePolicyCheck(
      () => this.options.fetchImpl
        ? this.options.fetchImpl(checked.url, requestInit)
        : pinnedFetch(checked.url, requestInit, checked.addresses),
      signal,
    );
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => undefined);
      throw new McpHttpRedirectError(
        response.status,
        `MCP server '${this.options.serverName}': legacy SSE POST received HTTP ${response.status} redirect, which is refused`,
      );
    }
    return response;
  }

  private async runReadLoop(
    stream: ReadableStream<Uint8Array>,
    onEndpoint: (rawEndpoint: string) => void,
    onEnd: (reason: string) => void,
  ): Promise<void> {
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    const parser = new SseEventParser();
    const release = () => void reader.cancel().catch(() => undefined);
    this.lifetime.signal.addEventListener('abort', release, { once: true });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        const events = parser.push(decoder.decode(value, { stream: true }));
        for (const sseEvent of events) {
          if (sseEvent.id !== undefined && sseEvent.id !== '') {
            this.lastEventId = sseEvent.id;
          }
          if (sseEvent.event === 'endpoint') {
            onEndpoint(sseEvent.data);
            continue;
          }
          if (!sseEvent.data) continue;
          let message: unknown;
          try {
            message = JSON.parse(sseEvent.data);
          } catch {
            logger.warn('McpHttpSseClient: unparseable SSE message', { server: this.options.serverName });
            continue;
          }
          if (!isRecord(message)) continue;
          this.handleIncomingMessage(message);
        }
      }
    } catch (error) {
      if (!this.closed && !this.lifetime.signal.aborted) {
        logger.warn('McpHttpSseClient: SSE stream read error', {
          server: this.options.serverName,
          err: summarizeError(error),
        });
      }
    } finally {
      this.lifetime.signal.removeEventListener('abort', release);
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
      const reason = `MCP server '${this.options.serverName}': legacy SSE stream ended`;
      onEnd(reason);
      if (!this.closed) {
        this.closed = true;
        for (const [key, pending] of this.pending) {
          this.pending.delete(key);
          pending.reject(new Error(reason));
        }
        this.options.onStreamClosed?.(reason);
      }
    }
  }

  private handleIncomingMessage(message: Record<string, unknown>): void {
    // JSON-RPC response
    if (!('method' in message) && ('result' in message || 'error' in message)) {
      const id = message.id;
      if (typeof id !== 'number' && typeof id !== 'string') return;
      const key = String(id);
      const pending = this.pending.get(key);
      if (!pending) return;
      this.pending.delete(key);
      const rpcError = parseJsonRpcError(message);
      if (rpcError) {
        pending.reject(new McpRpcError(rpcError.code, rpcError.message, rpcError.data));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    const method = typeof message.method === 'string' ? message.method : null;
    if (!method) return;

    const id = message.id;
    if (typeof id === 'number' || typeof id === 'string') {
      void this.answerServerRequest(id, method, message.params);
      return;
    }

    try {
      this.options.handlers?.onNotification?.(method, message.params);
    } catch (err) {
      logger.warn('McpHttpSseClient: notification observer threw', {
        server: this.options.serverName,
        err: summarizeError(err),
      });
    }
  }

  private async answerServerRequest(id: number | string, method: string, params: unknown): Promise<void> {
    let outcome: unknown;
    let body: Record<string, unknown>;
    let readable = false;
    try {
      const handler = this.options.handlers?.onServerRequest;
      const ownedParams = snapshotJudgmentInput(params);
      readable = true;
      const result = handler ? await handler(id, method, ownedParams) : undefined;
      outcome = result;
      body = result === undefined
        ? { jsonrpc: '2.0', id, error: { code: -32601, message: `Client method '${method}' is not supported` } }
        : { jsonrpc: '2.0', id, result };
    } catch {
      body = readable
        ? { jsonrpc: '2.0', id, error: { code: -32603, message: 'MCP input request could not be resolved' } }
        : { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid request: the client could not read its parameters' } };
    }
    try {
      if (this.closed || !this.endpointUrl) return;
      commitMcpElicitation(outcome);
      const response = await this.postMessage(body, undefined, this.lifetime.signal);
      await response.body?.cancel().catch(() => undefined);
    } catch (err) {
      logger.warn('McpHttpSseClient: failed to answer server request', {
        server: this.options.serverName,
        method,
        err: summarizeError(err),
      });
    } finally {
      discardMcpElicitation(outcome);
    }
  }
}
