import { executePolicyCheck } from '../gate/execute-policy-check.js';
import type { ExternalOperationSource } from '../permissions/external-request.js';
import { commitMcpElicitation, discardMcpElicitation } from './elicitation-autonomous.js';
import { snapshotJudgmentInput } from '../gate/judgment-input.js';
/**
 * Streamable HTTP + legacy HTTP+SSE connection for the MCP client.
 *
 * Speaks all three transport flavors:
 * - modern Streamable HTTP (2026-07-28+): stateless POST per request;
 *   MCP-Protocol-Version, Mcp-Method and Mcp-Name headers; per-request `_meta`.
 * - legacy Streamable HTTP (2025-03-26..2025-11-25): initialize handshake,
 *   Mcp-Session-Id header, MCP-Protocol-Version header from 2025-06-18 onward,
 *   plus optional standalone `GET` SSE stream with `Last-Event-ID` resumption.
 * - legacy HTTP+SSE (2024-11-05): persistent `GET` SSE stream delivering
 *   `event: endpoint` + JSON-RPC replies while client POSTs to the endpoint
 *   (explicitly configured with `transport: 'sse'` or auto-detected on 404/405).
 */
import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import { cancelResponseBody } from '../utils/bounded-response.js';
import { isRecord } from '../utils/record-coerce.js';
import { buildStandardRequestHeaders } from './http-headers.js';
import { injectTraceContextHeaders } from '../runtime/telemetry/trace-context.js';
import {
  checkMcpHttpDestination,
  McpHttpAuthError,
  McpHttpRedirectError,
  McpHttpSseClient,
  McpRpcError,
  SseEventParser,
  validateMcpServerUrl,
  validateSseEndpointUrl,
  type McpHttpServerMessageHandlers,
  type SseEvent,
} from './http-sse-client.js';
import { DestinationRefusedError, pinnedFetch } from '../runtime/network/destination.js';
import {
  buildModernMeta,
  isModernVersion,
  isRecognizedModernErrorCode,
  MCP_HTTP_VERSION_HEADER_SINCE,
  MCP_LEGACY_REVISIONS,
  MCP_STATELESS_REVISION,
  MCP_SUPPORTED_VERSIONS,
  parseDiscoverSupportedVersions,
  parseSupportedVersionsFromError,
  selectMutualVersion,
  withModernMeta,
  type McpClientIdentity,
  type McpNegotiatedProtocol,
} from './protocol.js';

export {
  checkMcpHttpDestination,
  McpHttpAuthError,
  McpHttpRedirectError,
  McpHttpSseClient,
  McpRpcError,
  SseEventParser,
  validateMcpServerUrl,
  validateSseEndpointUrl,
  type McpHttpServerMessageHandlers,
  type SseEvent,
};

export type McpStandaloneStreamStatus = 'idle' | 'open' | 'unsupported' | 'closed';

/** Bounded backoff and sliding-window cap policy for standalone GET SSE resumption. */
export interface McpStandaloneSseReconnectPolicy {
  readonly initialBackoffMs?: number | undefined;
  readonly maxBackoffMs?: number | undefined;
  readonly maxConsecutiveReconnects?: number | undefined;
  readonly windowMs?: number | undefined;
  readonly maxReconnectsInWindow?: number | undefined;
  readonly stableOpenMs?: number | undefined;
  /** Optional clock for deterministic sliding-window / backoff tests. */
  readonly now?: (() => number) | undefined;
  /** Optional scheduler `(delayMs, run) => cancel` for deterministic backoff tests. */
  readonly schedule?: ((delayMs: number, run: () => void) => () => void) | undefined;
}

export interface McpHttpConnectionOptions {
  readonly serverName: string;
  readonly url: string;
  readonly clientInfo: McpClientIdentity;
  readonly clientCapabilities: Record<string, unknown>;
  readonly timeoutMs: number;
  /** Bound for each negotiation request (`server/discover`, `initialize`); 0 leaves them to `timeoutMs`. */
  readonly handshakeTimeoutMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  /** Headers sent on every request, typically `Authorization`; a protocol header of the same name wins. */
  readonly headers?: Readonly<Record<string, string>> | undefined;
  /** Owner-approved private hostnames for SSRF destination checks. */
  readonly approvedPrivateHosts?: readonly string[] | undefined;
  readonly handlers?: McpHttpServerMessageHandlers | undefined;
  /** Explicit HTTP transport flavor (`'sse'` forces legacy 2024-11-05 HTTP+SSE; `'http'`/omitted auto-detects). */
  readonly transport?: 'http' | 'sse' | undefined;
  /** Open the standalone Streamable HTTP `GET` SSE stream after establishing a stateful session. Defaults to `true`. */
  readonly enableStandaloneSse?: boolean | undefined;
  /** Backoff and cap policy for standalone GET SSE `Last-Event-ID` resumption. */
  readonly standaloneSseReconnect?: McpStandaloneSseReconnectPolicy | undefined;
  /** Invoked when a persistent SSE transport ends unexpectedly while not closed. */
  readonly onUnexpectedClose?: ((reason: string) => void) | undefined;
}

/** Thrown inside one attempt when an expired legacy session was renewed and the request must be sent again. */
const RESEND_ON_NEW_SESSION: unique symbol = Symbol('resend on the renewed MCP session');

class McpHttpStatusError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'McpHttpStatusError';
  }
}

type PostOptions = {
  era: 'modern' | 'legacy';
  version: string;
  initialize?: boolean;
  extraHeaders?: Record<string, string>;
  operation?: ExternalOperationSource;
  beforeSend?: () => void;
  signal?: AbortSignal;
  timeoutMs?: number | undefined;
  resent?: boolean;
};

const SESSION_CLOSE_TIMEOUT_MS = 5_000;
/** MCP Streamable HTTP session IDs must contain only visible ASCII characters (0x21..0x7E). */
const VISIBLE_ASCII_SESSION_ID_RE = /^[\x21-\x7e]+$/;
/** Maximum GET + Last-Event-ID resumption attempts for a dropped POST SSE response stream. */
const MAX_POST_SSE_RESUME_ATTEMPTS = 2;
/** A JSON-RPC answer larger than this is refused rather than buffered without limit. */
const MAX_JSON_RESPONSE_BYTES = 64 * 1024 * 1024;
const STANDALONE_SSE_INITIAL_BACKOFF_MS = 100;
const STANDALONE_SSE_MAX_BACKOFF_MS = 30_000;
const STANDALONE_SSE_MAX_RETRY_FLOOR_MS = 60_000;
const STANDALONE_SSE_MAX_CONSECUTIVE_RECONNECTS = 10;
const STANDALONE_SSE_WINDOW_MS = 60_000;
const STANDALONE_SSE_MAX_RECONNECTS_IN_WINDOW = 10;
const STANDALONE_SSE_STABLE_OPEN_MS = 30_000;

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
  // A stalled body keeps its read pending; cancelling on abort is what releases the stream.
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

interface JsonRpcErrorShape {
  code: number;
  message: string;
  data?: unknown;
}

function parseJsonRpcError(body: unknown): JsonRpcErrorShape | null {
  if (!isRecord(body) || !isRecord(body.error)) return null;
  const { code, message } = body.error;
  if (typeof code !== 'number' || typeof message !== 'string') return null;
  return { code, message, data: body.error.data };
}

export class McpHttpConnection {
  private negotiatedProtocol: McpNegotiatedProtocol | null = null;
  private sessionId: string | null = null;
  private closed = false;
  private nextId = 1;
  private sessionEpoch = 0;
  /** The session DELETE close() sent; null until one is sent. */
  private sessionEnd: Promise<void> | null = null;
  private readonly lifetime = new AbortController();
  /** The in-flight replacement of an expired legacy session, shared by every request that finds it expired. */
  #renewing: Promise<void> | undefined;

  /** Active legacy `2024-11-05` HTTP+SSE client when configured or auto-detected. */
  private sseClient: McpHttpSseClient | null = null;
  /** Last SSE `id:` seen on any Streamable HTTP response or standalone GET stream. */
  private lastEventId: string | null = null;
  /** Standalone Streamable HTTP GET SSE state. */
  private standaloneState: McpStandaloneStreamStatus = 'idle';
  private standaloneController: AbortController | null = null;
  private standaloneOpenInFlight: Promise<McpStandaloneStreamStatus> | null = null;
  private standaloneLoopDone: Promise<void> | null = null;
  private standaloneRetryFloorMs = 0;
  private standaloneConsecutiveReconnects = 0;
  private readonly standaloneReconnectTimestamps: number[] = [];
  private cancelStandaloneReconnect: (() => void) | null = null;
  private readonly configuredHeaders: Record<string, string>;

  constructor(private readonly options: McpHttpConnectionOptions) {
    this.configuredHeaders = { ...(options.headers ?? {}) };
  }

  /** Swap or set the live `Authorization` header sent on subsequent HTTP/SSE requests. */
  setAuthorizationHeader(value: string): void {
    for (const key of Object.keys(this.configuredHeaders)) {
      if (key.toLowerCase() === 'authorization') delete this.configuredHeaders[key];
    }
    this.configuredHeaders['Authorization'] = value;
    this.sseClient?.setAuthorizationHeader(value);
  }

  /** Monotonic session identity; a pending input response cannot cross a session replacement. */
  get sessionGeneration(): number { return this.sessionEpoch; }

  get isOpen(): boolean {
    if (this.sseClient) return !this.closed && this.sseClient.isOpen;
    return !this.closed && this.negotiatedProtocol !== null;
  }

  get negotiated(): McpNegotiatedProtocol | null {
    return this.negotiatedProtocol;
  }

  /** Which HTTP transport flavor was negotiated (`'streamable'` or `'sse'`), or null before connect. */
  get transportMode(): 'streamable' | 'sse' | null {
    if (!this.negotiatedProtocol) return null;
    return this.sseClient ? 'sse' : 'streamable';
  }

  /** Current stateful Streamable HTTP `Mcp-Session-Id`, if any. */
  get sessionIdentifier(): string | null {
    return this.sessionId;
  }

  /** Most recent SSE `id:` observed for `Last-Event-ID` resumption. */
  get lastSseEventId(): string | null {
    return this.sseClient ? this.sseClient.lastSseEventId : this.lastEventId;
  }

  /** Current state of the standalone Streamable HTTP `GET` SSE stream. */
  get standaloneStreamStatus(): McpStandaloneStreamStatus {
    return this.standaloneState;
  }

  private async safeFetch(url: string, init: RequestInit, signal?: AbortSignal): Promise<Response> {
    const checked = await checkMcpHttpDestination(url, {
      approvedPrivateHosts: this.options.approvedPrivateHosts,
      signal,
      skipDnsLookup: Boolean(this.options.fetchImpl),
    });
    const requestInit: RequestInit = {
      ...init,
      redirect: 'manual',
    };
    return this.options.fetchImpl
      ? this.options.fetchImpl(checked.url, requestInit)
      : pinnedFetch(checked.url, requestInit, checked.addresses);
  }

  /**
   * Detect the server's era and negotiate a protocol version.
   * Explicit `transport: 'sse'` goes directly to legacy 2024-11-05 HTTP+SSE.
   * Otherwise modern Streamable HTTP is tried first, then legacy Streamable HTTP,
   * falling back automatically to legacy 2024-11-05 HTTP+SSE on HTTP 404/405.
   */
  async negotiate(): Promise<McpNegotiatedProtocol> {
    if (this.negotiatedProtocol) return this.negotiatedProtocol;
    if (this.options.transport === 'sse') {
      return this.negotiateLegacySse();
    }

    let modernOutcome: { supported: string[] } | 'legacy' | 'sse-fallback';
    try {
      const result = await this.postAndParse('server/discover', withModernMeta({}, this.modernMeta(MCP_STATELESS_REVISION)), {
        era: 'modern',
        version: MCP_STATELESS_REVISION,
        timeoutMs: this.options.handshakeTimeoutMs,
      });
      const supported = parseDiscoverSupportedVersions(result) ?? [MCP_STATELESS_REVISION];
      modernOutcome = { supported };
    } catch (err) {
      if (
        err instanceof McpHttpAuthError
        || err instanceof DestinationRefusedError
        || err instanceof McpHttpRedirectError
      ) {
        throw err;
      }
      if (err instanceof McpRpcError && isRecognizedModernErrorCode(err.code)) {
        // A modern server that rejected our preferred version: negotiate.
        const supported = parseSupportedVersionsFromError(err.data);
        if (!supported) {
          throw new Error(`MCP server '${this.options.serverName}' rejected protocol version ${MCP_STATELESS_REVISION} without advertising supported versions: ${err.message}`);
        }
        modernOutcome = { supported };
      } else if (err instanceof McpHttpStatusError && err.status === 405) {
        // POST is not allowed at this URL: fall back directly to legacy 2024-11-05 GET SSE.
        modernOutcome = 'sse-fallback';
      } else {
        modernOutcome = 'legacy';
      }
    }

    if (modernOutcome === 'sse-fallback') {
      return this.negotiateLegacySse();
    }

    if (modernOutcome !== 'legacy') {
      const mutual = selectMutualVersion(modernOutcome.supported);
      if (!mutual) {
        throw new Error(
          `MCP server '${this.options.serverName}' shares no protocol version with this client `
          + `(server: ${modernOutcome.supported.join(', ')}; client: ${MCP_SUPPORTED_VERSIONS.join(', ')})`,
        );
      }
      if (isModernVersion(mutual)) {
        this.negotiatedProtocol = { era: 'modern', version: mutual, transport: 'http' };
        return this.negotiatedProtocol;
      }
      // Dual-era server whose newest mutual version is handshake-based.
    }

    try {
      return await this.negotiateLegacy();
    } catch (err) {
      if (err instanceof McpHttpStatusError && (err.status === 404 || err.status === 405)) {
        logger.debug('McpHttpConnection: Streamable HTTP POST returned 404/405; falling back to legacy 2024-11-05 HTTP+SSE', {
          server: this.options.serverName,
          status: err.status,
        });
        return this.negotiateLegacySse();
      }
      throw err;
    }
  }

  private async negotiateLegacySse(): Promise<McpNegotiatedProtocol> {
    const client = new McpHttpSseClient({
      serverName: this.options.serverName,
      url: this.options.url,
      clientInfo: this.options.clientInfo,
      clientCapabilities: this.options.clientCapabilities,
      timeoutMs: this.options.timeoutMs,
      handshakeTimeoutMs: this.options.handshakeTimeoutMs,
      fetchImpl: this.options.fetchImpl,
      headers: { ...this.configuredHeaders },
      approvedPrivateHosts: this.options.approvedPrivateHosts,
      handlers: this.options.handlers,
      onStreamClosed: (reason) => {
        if (!this.closed) this.options.onUnexpectedClose?.(reason);
      },
    });
    const negotiated = await client.connect();
    this.sseClient = client;
    this.negotiatedProtocol = negotiated;
    return negotiated;
  }

  private renewSession(expired: string): Promise<void> {
    if (this.sessionId !== expired) return this.#renewing ?? Promise.resolve();
    this.#renewing ??= (async () => {
      this.stopStandaloneStream();
      this.standaloneRetryFloorMs = 0;
      this.standaloneConsecutiveReconnects = 0;
      this.standaloneReconnectTimestamps.length = 0;
      this.sessionId = null;
      this.standaloneState = 'idle';
      this.sessionEpoch++;
      try { await this.negotiateLegacy(); }
      finally { this.#renewing = undefined; }
    })();
    return this.#renewing;
  }

  private async negotiateLegacy(): Promise<McpNegotiatedProtocol> {
    const requested = MCP_LEGACY_REVISIONS[0];
    const result = await this.postAndParse('initialize', {
      protocolVersion: requested,
      capabilities: this.options.clientCapabilities,
      clientInfo: this.options.clientInfo,
    }, { era: 'legacy', version: requested, initialize: true, timeoutMs: this.options.handshakeTimeoutMs });
    const serverVersion = isRecord(result) && typeof result.protocolVersion === 'string'
      ? result.protocolVersion
      : requested;
    if (!MCP_SUPPORTED_VERSIONS.includes(serverVersion)) {
      throw new Error(`MCP server '${this.options.serverName}' negotiated unsupported protocol version ${serverVersion} (client supports: ${MCP_SUPPORTED_VERSIONS.join(', ')})`);
    }
    this.negotiatedProtocol = { era: 'legacy', version: serverVersion, transport: 'http' };
    await this.notify('notifications/initialized', {});
    if (this.sessionId && !this.closed && this.options.enableStandaloneSse !== false) {
      void this.openStandaloneStream();
    }
    return this.negotiatedProtocol;
  }

  /**
   * Open (or resume) the Streamable HTTP standalone `GET` SSE stream for a
   * stateful session (`Mcp-Session-Id`), sending `Last-Event-ID` when resuming.
   * Gracefully records `'unsupported'` on HTTP 405 Method Not Allowed.
   */
  async openStandaloneStream(): Promise<McpStandaloneStreamStatus> {
    if (this.closed || this.sseClient || !this.sessionId || !this.negotiatedProtocol) {
      return this.standaloneState;
    }
    if (this.standaloneState === 'unsupported' || this.standaloneState === 'open') {
      return this.standaloneState;
    }
    if (this.standaloneOpenInFlight) {
      return this.standaloneOpenInFlight;
    }

    this.cancelStandaloneReconnect?.();
    this.cancelStandaloneReconnect = null;

    const epoch = this.sessionEpoch;
    const sessionId = this.sessionId;
    const version = this.negotiatedProtocol.version;

    const opening = (async (): Promise<McpStandaloneStreamStatus> => {
      const controller = new AbortController();
      this.standaloneController = controller;
      const signal = AbortSignal.any([this.lifetime.signal, controller.signal]);
      const headers: Record<string, string> = {
        Accept: 'text/event-stream',
        'Mcp-Session-Id': sessionId,
      };
      if (version >= MCP_HTTP_VERSION_HEADER_SINCE) {
        headers['MCP-Protocol-Version'] = version;
      }
      if (this.lastEventId !== null) {
        headers['Last-Event-ID'] = this.lastEventId;
      }
      const merged = this.withConfiguredHeaders(headers);
      injectTraceContextHeaders(merged);

      let response: Response;
      try {
        response = await executePolicyCheck(() => this.safeFetch(this.options.url, {
          method: 'GET',
          headers: merged,
          redirect: 'manual',
          signal,
        }, signal), signal);
      } catch (error) {
        if (this.standaloneController === controller) this.standaloneController = null;
        if (!this.closed && !signal.aborted) {
          this.standaloneState = 'closed';
          logger.debug('McpHttpConnection: standalone GET SSE stream could not be opened', {
            server: this.options.serverName,
            err: summarizeError(error),
          });
        }
        return this.standaloneState;
      }

      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel().catch(() => undefined);
        if (this.standaloneController === controller) this.standaloneController = null;
        this.standaloneState = 'closed';
        logger.warn('McpHttpConnection: standalone GET SSE received redirect, which is refused', {
          server: this.options.serverName,
          status: response.status,
        });
        return 'closed';
      }

      if (response.status === 405) {
        await response.body?.cancel().catch(() => undefined);
        if (this.standaloneController === controller) this.standaloneController = null;
        this.standaloneState = 'unsupported';
        logger.debug('McpHttpConnection: server does not offer standalone GET SSE (405)', {
          server: this.options.serverName,
        });
        return 'unsupported';
      }

      if (response.status === 401 || response.status === 403 || response.status === 404) {
        await response.body?.cancel().catch(() => undefined);
        if (this.standaloneController === controller) this.standaloneController = null;
        this.standaloneState = 'closed';
        if (response.status === 404 && this.sessionId === sessionId) {
          this.sessionId = null;
          this.sessionEpoch++;
        }
        logger.debug('McpHttpConnection: standalone GET SSE refused cleanly', {
          server: this.options.serverName,
          status: response.status,
        });
        return 'closed';
      }

      const contentType = response.headers.get('content-type') ?? '';
      if (!response.ok || !contentType.includes('text/event-stream') || !response.body) {
        await response.body?.cancel().catch(() => undefined);
        if (this.standaloneController === controller) this.standaloneController = null;
        this.standaloneState = 'closed';
        logger.debug('McpHttpConnection: standalone GET did not yield an SSE stream', {
          server: this.options.serverName,
          status: response.status,
          contentType,
        });
        return 'closed';
      }

      if (this.closed || this.sessionEpoch !== epoch || signal.aborted) {
        await response.body.cancel().catch(() => undefined);
        if (this.standaloneController === controller) this.standaloneController = null;
        return this.standaloneState;
      }

      this.standaloneState = 'open';
      this.standaloneLoopDone = this.runStandaloneSseLoop(response.body, controller, epoch);
      return 'open';
    })();

    this.standaloneOpenInFlight = opening;
    const clear = () => {
      if (this.standaloneOpenInFlight === opening) this.standaloneOpenInFlight = null;
    };
    opening.then(clear, clear);
    return opening;
  }

  private stopStandaloneStream(): void {
    this.cancelStandaloneReconnect?.();
    this.cancelStandaloneReconnect = null;
    const controller = this.standaloneController;
    this.standaloneController = null;
    controller?.abort();
  }

  private scheduleStandaloneReconnect(delayMs: number, epoch: number): void {
    this.cancelStandaloneReconnect?.();
    this.cancelStandaloneReconnect = null;
    const trigger = () => {
      this.cancelStandaloneReconnect = null;
      if (this.closed || this.sessionEpoch !== epoch || !this.sessionId || this.lifetime.signal.aborted) {
        return;
      }
      void this.openStandaloneStream();
    };
    const customSchedule = this.options.standaloneSseReconnect?.schedule;
    if (customSchedule) {
      this.cancelStandaloneReconnect = customSchedule(delayMs, trigger);
      return;
    }
    const timer = setTimeout(trigger, delayMs);
    timer.unref?.();
    this.cancelStandaloneReconnect = () => clearTimeout(timer);
  }

  private async runStandaloneSseLoop(
    bodyStream: ReadableStream<Uint8Array>,
    controller: AbortController,
    epoch: number,
  ): Promise<void> {
    const policy = this.options.standaloneSseReconnect;
    const now = policy?.now ?? Date.now;
    const initialBackoffMs = Math.max(0, policy?.initialBackoffMs ?? STANDALONE_SSE_INITIAL_BACKOFF_MS);
    const maxBackoffMs = Math.max(initialBackoffMs, policy?.maxBackoffMs ?? STANDALONE_SSE_MAX_BACKOFF_MS);
    const maxConsecutive = Math.max(0, policy?.maxConsecutiveReconnects ?? STANDALONE_SSE_MAX_CONSECUTIVE_RECONNECTS);
    const windowMs = Math.max(1, policy?.windowMs ?? STANDALONE_SSE_WINDOW_MS);
    const maxInWindow = Math.max(0, policy?.maxReconnectsInWindow ?? STANDALONE_SSE_MAX_RECONNECTS_IN_WINDOW);
    const stableOpenMs = Math.max(0, policy?.stableOpenMs ?? STANDALONE_SSE_STABLE_OPEN_MS);

    const reader = bodyStream.getReader();
    const decoder = new TextDecoder();
    const parser = new SseEventParser();
    const signal = AbortSignal.any([this.lifetime.signal, controller.signal]);
    const release = () => void reader.cancel().catch(() => undefined);
    signal.addEventListener('abort', release, { once: true });
    const idAtOpen = this.lastEventId;
    const openedAt = now();
    let eventsReceived = 0;
    let readError: unknown = null;

    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        for (const sseEvent of parser.push(decoder.decode(value, { stream: true }))) {
          if (sseEvent.id !== undefined && sseEvent.id !== '') {
            this.lastEventId = sseEvent.id;
          }
          if (sseEvent.retry !== undefined && Number.isFinite(sseEvent.retry)) {
            this.standaloneRetryFloorMs = Math.min(STANDALONE_SSE_MAX_RETRY_FLOOR_MS, Math.max(0, sseEvent.retry));
          }
          if (!sseEvent.data) continue;
          eventsReceived += 1;
          let message: unknown;
          try {
            message = JSON.parse(sseEvent.data);
          } catch {
            logger.warn('McpHttpConnection: unparseable standalone SSE event', { server: this.options.serverName });
            continue;
          }
          if (!isRecord(message)) continue;
          this.dispatchStreamMessage(message);
        }
      }
    } catch (error) {
      readError = error;
      if (!this.closed && !signal.aborted) {
        logger.debug('McpHttpConnection: standalone GET SSE stream ended with error', {
          server: this.options.serverName,
          err: summarizeError(error),
        });
      }
    } finally {
      signal.removeEventListener('abort', release);
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
      if (this.standaloneController === controller) this.standaloneController = null;
      if (this.standaloneState === 'open') this.standaloneState = 'closed';
    }

    // Do not retry on stream read errors, closed connections, or 0-event streams.
    if (
      readError !== null
      || (eventsReceived === 0 && this.lastEventId === idAtOpen)
      || this.closed
      || this.sessionEpoch !== epoch
      || !this.sessionId
      || signal.aborted
    ) {
      return;
    }

    const currentTime = now();
    if (currentTime - openedAt >= stableOpenMs) {
      this.standaloneConsecutiveReconnects = 0;
    }
    while (
      this.standaloneReconnectTimestamps.length > 0
      && currentTime - this.standaloneReconnectTimestamps[0]! >= windowMs
    ) {
      this.standaloneReconnectTimestamps.shift();
    }

    if (
      this.standaloneConsecutiveReconnects >= maxConsecutive
      || this.standaloneReconnectTimestamps.length >= maxInWindow
    ) {
      logger.warn('McpHttpConnection: standalone GET SSE reconnect cap reached; stopping automatic resumption', {
        server: this.options.serverName,
        consecutive: this.standaloneConsecutiveReconnects,
        recentWindowCount: this.standaloneReconnectTimestamps.length,
      });
      return;
    }

    const expDelay = Math.min(maxBackoffMs, initialBackoffMs * Math.pow(2, this.standaloneConsecutiveReconnects));
    const delayMs = Math.max(expDelay, this.standaloneRetryFloorMs);
    this.standaloneConsecutiveReconnects += 1;
    this.standaloneReconnectTimestamps.push(currentTime);
    this.scheduleStandaloneReconnect(delayMs, epoch);
  }

  /** Send a request and return its JSON-RPC result. */
  async request(method: string, params: unknown, extraHeaders?: Record<string, string>, operation?: ExternalOperationSource, beforeSend?: () => void, signal?: AbortSignal, timeoutMs?: number): Promise<unknown> {
    if (this.sseClient) {
      return this.sseClient.request(method, params, extraHeaders, operation, beforeSend, signal, timeoutMs);
    }
    if (this.#renewing) await this.#renewing.catch(() => {});
    const negotiated = this.negotiatedProtocol;
    if (!negotiated) throw new Error(`MCP server '${this.options.serverName}': not connected`);
    const finalParams = negotiated.era === 'modern'
      ? withModernMeta(params, this.modernMeta(negotiated.version))
      : params;
    return this.postAndParse(method, finalParams, {
      era: negotiated.era,
      version: negotiated.version,
      ...(extraHeaders ? { extraHeaders } : {}),
      ...(operation ? { operation } : {}), ...(beforeSend ? { beforeSend } : {}),
      ...(signal ? { signal } : {}), ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    });
  }

  /** Send a notification (expects 202, no body). */
  async notify(method: string, params: unknown): Promise<void> {
    if (this.sseClient) {
      await this.sseClient.notify(method, params);
      return;
    }
    const negotiated = this.negotiatedProtocol;
    const era = negotiated?.era ?? 'legacy';
    const version = negotiated?.version ?? MCP_LEGACY_REVISIONS[0];
    const body = { jsonrpc: '2.0', method, params };
    try {
      const response = await this.post(body, { era, version, method, params });
      await response.body?.cancel().catch(() => undefined);
    } catch (err) {
      logger.warn('McpHttpConnection: failed to send notification', {
        server: this.options.serverName,
        method,
        err: summarizeError(err),
      });
    }
  }

  /**
   * Best-effort session termination (legacy sessions only). The DELETE is sent
   * but not awaited: its answer changes nothing here, so a reconnect or reload
   * never waits on a slow server. It is still bounded so a server that never
   * answers does not hold the request open. A shutdown, after which the process
   * exits, waits on sessionEnded() briefly so the request leaves at all.
   */
  async close(): Promise<void> {
    this.closed = true;
    this.stopStandaloneStream();
    this.lifetime.abort();
    this.sessionEpoch++;
    if (this.sseClient) {
      const sse = this.sseClient;
      this.sseClient = null;
      await sse.close();
      return;
    }
    await this.standaloneLoopDone?.catch(() => undefined);
    const sessionId = this.sessionId;
    if (!sessionId) return;
    this.sessionId = null;
    const deleteHeaders: Record<string, string> = { 'Mcp-Session-Id': sessionId };
    if (this.negotiatedProtocol && this.negotiatedProtocol.version >= MCP_HTTP_VERSION_HEADER_SINCE) {
      deleteHeaders['MCP-Protocol-Version'] = this.negotiatedProtocol.version;
    }
    this.sessionEnd = Promise.resolve().then(() => this.safeFetch(this.options.url, {
      method: 'DELETE',
      headers: this.withConfiguredHeaders(deleteHeaders),
      redirect: 'manual',
      signal: AbortSignal.timeout(SESSION_CLOSE_TIMEOUT_MS),
    })).then(
      async (response) => { await response.body?.cancel().catch(() => undefined); },
      // The server may not support DELETE, or may not answer in time.
      () => undefined,
    );
  }

  /** Settles once the session DELETE sent by close() is answered or given up; at once when none was sent. Never rejects. */
  sessionEnded(): Promise<void> {
    return this.sessionEnd ?? Promise.resolve();
  }

  // ---------------------------------------------------------------------------
  // Internals
  // ---------------------------------------------------------------------------

  private modernMeta(version: string): Record<string, unknown> {
    return buildModernMeta(version, this.options.clientInfo, this.options.clientCapabilities);
  }

  private buildHeaders(input: {
    era: 'modern' | 'legacy';
    version: string;
    method: string;
    params: unknown;
    initialize?: boolean | undefined;
    extraHeaders?: Record<string, string> | undefined;
  }): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    if (input.era === 'modern') {
      headers['MCP-Protocol-Version'] = input.version;
      Object.assign(headers, buildStandardRequestHeaders(input.method, input.params));
    } else {
      // The version header exists from 2025-06-18 on and is not sent on the
      // initialize request itself (the version is not negotiated yet).
      if (!input.initialize && input.version >= MCP_HTTP_VERSION_HEADER_SINCE) {
        headers['MCP-Protocol-Version'] = input.version;
      }
      if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;
    }
    if (input.extraHeaders) Object.assign(headers, input.extraHeaders);
    const merged = this.withConfiguredHeaders(headers);
    injectTraceContextHeaders(merged);
    return merged;
  }

  /** Configured headers fill in around the protocol's own; the protocol never loses a header to a same-named (any case) configured one. */
  private withConfiguredHeaders(headers: Record<string, string>): Record<string, string> {
    const taken = new Set(Object.keys(headers).map((name) => name.toLowerCase()));
    for (const [name, value] of Object.entries(this.configuredHeaders)) {
      if (!taken.has(name.toLowerCase())) headers[name] = value;
    }
    return headers;
  }

  private async postAndParse(method: string, params: unknown, options: PostOptions): Promise<unknown> {
    try {
      return await this.postAndParseOnce(method, params, options);
    } catch (error) {
      if (error !== RESEND_ON_NEW_SESSION) throw error;
      // The 404 establishes the request was not run, so it is sent once more on the new session.
      return this.postAndParseOnce(method, params, { ...options, resent: true });
    }
  }

  private async postAndParseOnce(
    method: string,
    params: unknown,
    options: PostOptions,
  ): Promise<unknown> {
    const id = this.nextId++;
    const body = { jsonrpc: '2.0', id, method, params };
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, this.lifetime.signal, ...(options.signal ? [options.signal] : []), ...(options.operation?.signal ? [options.operation.signal] : [])]);
    const timeoutMs = options.timeoutMs || this.options.timeoutMs;
    const timer = timeoutMs > 0 ? setTimeout(() => controller.abort(new Error(`MCP server '${this.options.serverName}': request '${method}' gave no answer within ${timeoutMs}ms`)), timeoutMs) : undefined;
    timer?.unref?.();
    let response: Response | undefined;
    const sessionAtSend = this.sessionId;
    try {
      response = await this.post(body, { ...options, method, params, signal });

      if (response.status >= 300 && response.status < 400) {
        throw new McpHttpRedirectError(
          response.status,
          `MCP server '${this.options.serverName}': HTTP ${response.status} redirect for '${method}' is refused`,
        );
      }
      if (response.status === 202) {
        throw new Error(`MCP server '${this.options.serverName}': request '${method}' was accepted as a notification (202) instead of answered`);
      }
      if (!response.ok) {
        // A 404 on a session id means the session ended, whatever the body says: reference servers
        // answer it with a JSON-RPC "Session not found" error, which must not mask the renewal.
        if (response.status === 404 && sessionAtSend && options.era === 'legacy' && !options.initialize) {
          await this.renewSession(sessionAtSend);
          if (!options.resent) throw RESEND_ON_NEW_SESSION;
          throw new Error(`MCP server '${this.options.serverName}': its session expired again (HTTP 404 for '${method}') right after it was renewed; the request was not run. Check the server, then call again.`);
        }
        if (response.status === 401 || response.status === 403) {
          throw new McpHttpAuthError(this.options.serverName, method, response.status, response.headers.get('www-authenticate'), {
            resourceUrl: this.options.url,
          });
        }
        const errorBody = await executePolicyCheck(() => readBoundedJson(response!, signal), signal).catch(() => { signal.throwIfAborted(); return null; });
        const rpcError = parseJsonRpcError(errorBody);
        if (rpcError) throw new McpRpcError(rpcError.code, rpcError.message, rpcError.data);
        throw new McpHttpStatusError(response.status, `MCP server '${this.options.serverName}': HTTP ${response.status} for '${method}'`);
      }

      this.lifetime.signal.throwIfAborted();
      this.captureSessionId(response, Boolean(options.initialize));
      const contentType = response.headers.get('content-type') ?? '';
      if (contentType.includes('text/event-stream')) {
        return await this.readSseResponse(response, id, method, options.version, options.operation, signal);
      }
      const parsed: unknown = await executePolicyCheck(() => readBoundedJson(response!, signal), signal);
      return this.resolveJsonRpcResponse(parsed, method);
    } catch (error) {
      if (signal.aborted && !this.lifetime.signal.aborted && options.era === 'legacy' && !options.initialize) {
        // Timed out or aborted while the server may still be working: say so, so a slow write is not left running.
        void this.notify('notifications/cancelled', { requestId: id, reason: 'request timed out or was aborted' });
      }
      signal.throwIfAborted();
      throw error;
    } finally {
      clearTimeout(timer);
      controller.abort();
      void response?.body?.cancel().catch(() => {});
    }
  }

  private async post(
    body: unknown,
    options: { era: 'modern' | 'legacy'; version: string; method: string; params: unknown; initialize?: boolean; extraHeaders?: Record<string, string>; operation?: ExternalOperationSource; beforeSend?: () => void; signal?: AbortSignal },
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = !options.signal && this.options.timeoutMs > 0 ? setTimeout(() => controller.abort(), this.options.timeoutMs) : undefined;
    timer?.unref?.();
    try {
      const headers = this.buildHeaders(options);
      const serialized = JSON.stringify(body);
      const signal = AbortSignal.any([controller.signal, this.lifetime.signal, ...(options.signal ? [options.signal] : []), ...(options.operation?.signal ? [options.operation.signal] : [])]);
      signal.throwIfAborted();
      options.operation?.assertCurrent();
      options.beforeSend?.();
      return await executePolicyCheck(() => this.safeFetch(this.options.url, {
        method: 'POST', headers, body: serialized, redirect: 'manual', signal,
      }, signal), signal);
    } finally {
      clearTimeout(timer);
    }
  }

  private captureSessionId(response: Response, isInitialize: boolean): void {
    const session = response.headers.get('mcp-session-id');
    if (session === null) return;
    if (!VISIBLE_ASCII_SESSION_ID_RE.test(session)) {
      throw new Error(`MCP server '${this.options.serverName}': invalid Mcp-Session-Id header (must be visible ASCII)`);
    }
    if (!isInitialize) {
      if (this.sessionId !== null && session !== this.sessionId) {
        throw new Error(`MCP server '${this.options.serverName}': server attempted to overwrite Mcp-Session-Id outside initialize`);
      }
      return;
    }
    if (session !== this.sessionId) {
      this.sessionEpoch++;
      this.sessionId = session;
    }
  }

  private resolveJsonRpcResponse(message: unknown, method: string): unknown {
    if (!isRecord(message)) {
      throw new Error(`MCP server '${this.options.serverName}': non-object JSON-RPC response for '${method}'`);
    }
    const rpcError = parseJsonRpcError(message);
    if (rpcError) throw new McpRpcError(rpcError.code, rpcError.message, rpcError.data);
    return message.result;
  }

  private async readSseStreamForRequest(
    bodyStream: ReadableStream<Uint8Array>,
    requestId: number,
    method: string,
    boundOperation: ExternalOperationSource | undefined,
    signal: AbortSignal,
    onEventId: (id: string) => void,
  ): Promise<{ readonly found: true; readonly result: unknown } | { readonly found: false }> {
    const reader = bodyStream.getReader();
    const decoder = new TextDecoder();
    const parser = new SseEventParser();
    try {
      while (true) {
        const { done, value } = await executePolicyCheck(() => reader.read(), signal);
        if (done) break;
        for (const sseEvent of parser.push(decoder.decode(value, { stream: true }))) {
          if (sseEvent.id !== undefined && sseEvent.id !== '') {
            this.lastEventId = sseEvent.id;
            onEventId(sseEvent.id);
          }
          if (!sseEvent.data) continue;
          let message: unknown;
          try {
            message = JSON.parse(sseEvent.data);
          } catch {
            logger.warn('McpHttpConnection: unparseable SSE event', { server: this.options.serverName });
            continue;
          }
          if (!isRecord(message)) continue;
          if (message.id === requestId && !('method' in message)) {
            return { found: true, result: this.resolveJsonRpcResponse(message, method) };
          }
          this.dispatchStreamMessage(message, boundOperation);
        }
      }
      return { found: false };
    } finally {
      void reader.cancel().catch(() => undefined);
      reader.releaseLock();
    }
  }

  private async readSseResponse(
    response: Response,
    requestId: number,
    method: string,
    version: string,
    operation?: ExternalOperationSource,
    requestSignal?: AbortSignal,
  ): Promise<unknown> {
    const bodyStream = response.body;
    if (!bodyStream) throw new Error(`MCP server '${this.options.serverName}': empty SSE body for '${method}'`);
    const streamLife = new AbortController();
    const epoch = this.sessionEpoch;
    const signal = AbortSignal.any([this.lifetime.signal, streamLife.signal, ...(requestSignal ? [requestSignal] : []), ...(operation?.signal ? [operation.signal] : [])]);
    const assertCurrent = () => { signal.throwIfAborted(); operation?.assertCurrent(); if (this.sessionEpoch !== epoch) throw new Error('MCP HTTP session changed'); };
    const boundOperation = operation ? { ...operation, signal, assertCurrent } : undefined;
    let streamLastEventId: string | null = null;
    try {
      const initial = await this.readSseStreamForRequest(bodyStream, requestId, method, boundOperation, signal, (id) => {
        streamLastEventId = id;
      });
      if (initial.found) return initial.result;

      // MCP Streamable HTTP resumability: if the POST SSE stream dropped after delivering an event `id:`,
      // resume via `GET` + `Last-Event-ID` to recover the JSON-RPC response without re-running the tool.
      for (let attempt = 0; attempt < MAX_POST_SSE_RESUME_ATTEMPTS && streamLastEventId !== null && !this.closed && !signal.aborted; attempt += 1) {
        const resumeHeaders: Record<string, string> = {
          Accept: 'text/event-stream',
          'Last-Event-ID': streamLastEventId,
        };
        if (this.sessionId) resumeHeaders['Mcp-Session-Id'] = this.sessionId;
        if (version >= MCP_HTTP_VERSION_HEADER_SINCE) resumeHeaders['MCP-Protocol-Version'] = version;
        const merged = this.withConfiguredHeaders(resumeHeaders);
        injectTraceContextHeaders(merged);

        const resumed = await executePolicyCheck(() => this.safeFetch(this.options.url, {
          method: 'GET',
          headers: merged,
          redirect: 'manual',
          signal,
        }, signal), signal);
        if (resumed.status === 401 || resumed.status === 403) {
          await resumed.body?.cancel().catch(() => undefined);
          throw new McpHttpAuthError(this.options.serverName, method, resumed.status, resumed.headers.get('www-authenticate'), {
            resourceUrl: this.options.url,
          });
        }
        const resumedContentType = resumed.headers.get('content-type') ?? '';
        if (!resumed.ok || !resumedContentType.includes('text/event-stream') || !resumed.body) {
          await resumed.body?.cancel().catch(() => undefined);
          break;
        }
        const prevEventId = streamLastEventId;
        const resumedOutcome = await this.readSseStreamForRequest(resumed.body, requestId, method, boundOperation, signal, (id) => {
          streamLastEventId = id;
        });
        if (resumedOutcome.found) return resumedOutcome.result;
        if (streamLastEventId === prevEventId) break;
      }
    } finally {
      streamLife.abort();
    }
    throw new Error(`MCP server '${this.options.serverName}': SSE stream for '${method}' ended without a response`);
  }

  private dispatchStreamMessage(message: Record<string, unknown>, operation?: ExternalOperationSource): void {
    const method = typeof message.method === 'string' ? message.method : null;
    if (!method) return;
    const id = message.id;
    if (typeof id === 'number' || typeof id === 'string') {
      // Legacy servers may send JSON-RPC requests on SSE streams; answer via POST.
      void this.answerServerRequest(id, method, message.params, operation);
      return;
    }
    try {
      this.options.handlers?.onNotification?.(method, message.params);
    } catch (err) {
      logger.warn('McpHttpConnection: notification observer threw', {
        server: this.options.serverName,
        err: summarizeError(err),
      });
    }
  }

  private async answerServerRequest(id: number | string, method: string, params: unknown, operation?: ExternalOperationSource): Promise<void> {
    const negotiated = this.negotiatedProtocol;
    const era = negotiated?.era ?? 'legacy';
    const version = negotiated?.version ?? MCP_LEGACY_REVISIONS[0];
    const epoch = this.sessionEpoch, destination = this.options.url;
    const assertCurrent = () => {
      this.lifetime.signal.throwIfAborted();
      operation?.assertCurrent();
      if (this.closed || this.sessionEpoch !== epoch || this.options.url !== destination) throw new Error('MCP HTTP request owner changed');
    };
    let outcome: unknown;
    let body: Record<string, unknown>;
    let readable = false;
    try {
      const handler = this.options.handlers?.onServerRequest;
      const ownedParams = snapshotJudgmentInput(params);
      readable = true;
      assertCurrent();
      const result = handler ? await handler(id, method, ownedParams, operation) : undefined;
      outcome = result;
      assertCurrent();
      body = result === undefined
        ? { jsonrpc: '2.0', id, error: { code: -32601, message: `Client method '${method}' is not supported` } }
        : { jsonrpc: '2.0', id, result };
    } catch {
      body = readable
        ? { jsonrpc: '2.0', id, error: { code: -32603, message: 'MCP input request could not be resolved' } }
        : { jsonrpc: '2.0', id, error: { code: -32600, message: 'Invalid request: the client could not read its parameters' } };
    }
    try {
      assertCurrent();
      const response = await this.post(body, { era, version, method, params, beforeSend() { assertCurrent(); commitMcpElicitation(outcome); } });
      await cancelResponseBody(response);
    } catch (err) {
      logger.warn('McpHttpConnection: failed to answer server request', {
        server: this.options.serverName,
        method,
        err: summarizeError(err),
      });
    } finally { discardMcpElicitation(outcome); }
  }
}
