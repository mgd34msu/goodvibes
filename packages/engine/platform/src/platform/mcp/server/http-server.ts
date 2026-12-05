/**
 * Universal HTTP MCP server transports over the transport-agnostic
 * {@link OperatorMcpServer} protocol core:
 *
 * 1. **Streamable HTTP (`POST /mcp`, `GET /mcp`, `DELETE /mcp`, and `/api/mcp`):**
 *    Speaks all 5 MCP protocol revisions (`2024-11-05`, `2025-03-26`,
 *    `2025-06-18`, `2025-11-25`, and stateless `2026-07-28`):
 *    - Stateful `Mcp-Session-Id` generated cryptographically on `initialize`,
 *      tracked in a bounded TTL/max-sessions store, validated on subsequent
 *      requests, and torn down cleanly on `DELETE` (`204` / `404` for unknown).
 *    - Stateless `2026-07-28` (`server/discover` + direct JSON-RPC) works with
 *      zero session overhead when no `Mcp-Session-Id` is sent.
 *    - `GET` with `Accept: text/event-stream` opens a standalone SSE notification
 *      stream (same `Origin` DNS-rebinding defense as `POST`) with monotonically
 *      increasing event IDs, heartbeats, and bounded per-session `Last-Event-ID`
 *      replay. `GET` without `Accept: text/event-stream` returns `405`.
 *    - `POST` supports SSE streaming response mode when `Accept: text/event-stream`
 *      is preferred or when mid-request notifications occur while the client
 *      accepts SSE, preserving `application/json` default for JSON-only clients.
 * 2. **Legacy `2024-11-05` HTTP+SSE (`/mcp/sse` + `/mcp/messages` and
 *    `/api/mcp/sse` + `/api/mcp/messages`):** wired via {@link createUniversalHttpMcpHandler}.
 */
import {
  buildNotificationPayload,
  checkMcpOrigin,
  DEFAULT_MCP_HEARTBEAT_INTERVAL_MS,
  DEFAULT_MCP_MAX_REPLAY_EVENTS,
  DEFAULT_MCP_MAX_SESSIONS,
  DEFAULT_MCP_MAX_SSE_STREAMS,
  DEFAULT_MCP_MAX_SSE_STREAMS_PER_SESSION,
  DEFAULT_MCP_SESSION_TTL_MS,
  DEFAULT_MCP_SSE_QUEUE_HIGH_WATER_MARK,
  encodeSseChunk,
  formatSseFrame,
  generateMcpSessionId,
  isJsonRpcObject,
  isPlainRecord,
  jsonRpcErrorResponse,
  MAX_HTTP_MCP_BATCH_SIZE,
  MAX_HTTP_MCP_BODY_BYTES,
  parseAcceptHeader,
  readAndParseJsonRpcBody,
  resolveMcpServer,
  resolveRequiredOwnerKey,
  safeHandleMcpRequest,
  SERVED_VERSIONS_SET,
  type AllowedOriginsOption,
  type OperatorMcpServerResolver,
  type OwnerKeyResolver,
} from './http-common.js';
import {
  createLegacyHttpSseMcpHandler,
  LegacyHttpSseSessionManager,
  type LegacyHttpSseMcpHandler,
  type LegacyHttpSseMcpHandlerOptions,
} from './http-sse-server.js';
import {
  DEFAULT_MCP_PROTOCOL_VERSION,
  SERVED_MCP_PROTOCOL_VERSIONS,
  type JsonRpcRequest,
  type JsonRpcResponse,
  type OperatorMcpNotificationEmitter,
} from './stdio-server.js';

interface ReplayEventEntry {
  readonly id: string;
  readonly seq: number;
  readonly frame: string;
}

interface SseStreamSubscriber {
  readonly send: (frame: string) => boolean;
  readonly close: () => void;
}

class MonotonicEventChannel {
  private nextSeq = 1;
  private readonly replay: ReplayEventEntry[] = [];
  private readonly subscribers = new Set<SseStreamSubscriber>();

  constructor(
    private readonly streamPrefix: string,
    private readonly maxReplayEvents: number,
  ) {}

  private allocate(data: string, event = 'message'): ReplayEventEntry {
    const seq = this.nextSeq;
    this.nextSeq += 1;
    const id = `${this.streamPrefix}:${seq}`;
    const frame = formatSseFrame({ id, event, data });
    const entry: ReplayEventEntry = { id, seq, frame };
    if (this.maxReplayEvents > 0) {
      this.replay.push(entry);
      if (this.replay.length > this.maxReplayEvents) {
        this.replay.splice(0, this.replay.length - this.maxReplayEvents);
      }
    }
    return entry;
  }

  /** Record a frame with a monotonic event ID without pushing to standalone GET subscribers. */
  record(data: string, event = 'message'): ReplayEventEntry {
    return this.allocate(data, event);
  }

  /** Record a frame with a monotonic event ID and deliver to every live GET SSE subscriber. */
  recordAndBroadcast(data: string, event = 'message'): ReplayEventEntry {
    const entry = this.allocate(data, event);
    for (const sub of [...this.subscribers]) {
      if (!sub.send(entry.frame)) {
        this.subscribers.delete(sub);
      }
    }
    return entry;
  }

  /** Return all buffered events strictly after `lastEventId`. */
  eventsAfter(lastEventId: string): readonly ReplayEventEntry[] {
    const trimmed = lastEventId.trim();
    if (trimmed.length === 0) return [];
    const exactIndex = this.replay.findIndex((entry) => entry.id === trimmed);
    if (exactIndex !== -1) {
      return this.replay.slice(exactIndex + 1);
    }
    const prefix = `${this.streamPrefix}:`;
    if (trimmed.startsWith(prefix)) {
      const rawSeq = trimmed.slice(prefix.length);
      if (/^\d+$/.test(rawSeq)) {
        const parsedSeq = Number(rawSeq);
        if (Number.isSafeInteger(parsedSeq)) {
          return this.replay.filter((entry) => entry.seq > parsedSeq);
        }
      }
    }
    return [];
  }

  addSubscriber(sub: SseStreamSubscriber): void {
    this.subscribers.add(sub);
  }

  removeSubscriber(sub: SseStreamSubscriber): void {
    this.subscribers.delete(sub);
  }

  get subscriberCount(): number {
    return this.subscribers.size;
  }

  closeAll(): void {
    for (const sub of [...this.subscribers]) {
      this.subscribers.delete(sub);
      sub.close();
    }
  }
}

export interface StreamableHttpMcpSessionManagerOptions {
  /** Maximum active stateful MCP sessions. Defaults to 256. */
  readonly maxSessions?: number | undefined;
  /** Maximum total concurrent `GET /mcp` SSE streams. Defaults to 256. */
  readonly maxStreams?: number | undefined;
  /** Maximum concurrent `GET /mcp` SSE streams per session. Defaults to 4. */
  readonly maxStreamsPerSession?: number | undefined;
  /** Maximum queued SSE chunks per stream before closing a stalled consumer. */
  readonly sseHighWaterMark?: number | undefined;
  /** Idle session expiration TTL in milliseconds. Defaults to 30 minutes. */
  readonly sessionTtlMs?: number | undefined;
  /** Maximum buffered replay events per session for `Last-Event-ID`. Defaults to 128. */
  readonly maxReplayEvents?: number | undefined;
  /** SSE keepalive comment interval in milliseconds (`0` disables heartbeats). Defaults to 30 seconds. */
  readonly heartbeatIntervalMs?: number | undefined;
  /** Clock source for deterministic TTL checks. Defaults to `Date.now`. */
  readonly now?: (() => number) | undefined;
}

export interface StreamableHttpMcpSession {
  readonly id: string;
  readonly protocolVersion: string;
  readonly createdAt: number;
  lastActivityAt: number;
  readonly ownerKey: string | undefined;
}

interface InternalStreamableSession extends StreamableHttpMcpSession {
  readonly channel: MonotonicEventChannel;
}

/**
 * Bounded stateful session store and SSE notification/replay hub for Streamable
 * HTTP MCP servers (`Mcp-Session-Id`, `GET /mcp`, `Last-Event-ID`, `DELETE /mcp`).
 */
export class StreamableHttpMcpSessionManager {
  private readonly sessions = new Map<string, InternalStreamableSession>();
  private readonly maxSessions: number;
  private readonly maxStreams: number;
  private readonly maxStreamsPerSession: number;
  readonly sseHighWaterMark: number;
  private readonly sessionTtlMs: number;
  private readonly maxReplayEvents: number;
  private readonly heartbeatIntervalMs: number;
  private readonly now: () => number;
  private readonly globalChannel: MonotonicEventChannel;
  private activeStreamCount = 0;
  private nextEphemeralSeq = 1;

  constructor(options: StreamableHttpMcpSessionManagerOptions = {}) {
    this.maxSessions = Math.max(1, options.maxSessions ?? DEFAULT_MCP_MAX_SESSIONS);
    this.maxStreams = Math.max(1, options.maxStreams ?? DEFAULT_MCP_MAX_SSE_STREAMS);
    this.maxStreamsPerSession = Math.max(1, options.maxStreamsPerSession ?? DEFAULT_MCP_MAX_SSE_STREAMS_PER_SESSION);
    this.sessionTtlMs = Math.max(1, options.sessionTtlMs ?? DEFAULT_MCP_SESSION_TTL_MS);
    this.maxReplayEvents = Math.max(0, options.maxReplayEvents ?? DEFAULT_MCP_MAX_REPLAY_EVENTS);
    this.sseHighWaterMark = options.sseHighWaterMark !== undefined
      ? Math.max(1, options.sseHighWaterMark)
      : Math.max(DEFAULT_MCP_SSE_QUEUE_HIGH_WATER_MARK, this.maxReplayEvents + 16);
    this.heartbeatIntervalMs = Math.max(0, options.heartbeatIntervalMs ?? DEFAULT_MCP_HEARTBEAT_INTERVAL_MS);
    this.now = options.now ?? Date.now;
    // Never buffer replay entries in the shared global channel so cross-principal replay is impossible.
    this.globalChannel = new MonotonicEventChannel('global', 0);
  }

  /** Prune expired sessions and close their open SSE streams. */
  pruneExpired(): number {
    const current = this.now();
    let removed = 0;
    for (const [id, session] of [...this.sessions.entries()]) {
      if (current - session.lastActivityAt > this.sessionTtlMs) {
        this.sessions.delete(id);
        session.channel.closeAll();
        removed += 1;
      }
    }
    return removed;
  }

  /** Create a new stateful MCP session, or return `null` if `maxSessions` is reached. */
  createSession(protocolVersion: string, ownerKey?: string): StreamableHttpMcpSession | null {
    this.pruneExpired();
    if (this.sessions.size >= this.maxSessions) return null;
    const id = generateMcpSessionId();
    const createdAt = this.now();
    const session: InternalStreamableSession = {
      id,
      protocolVersion,
      createdAt,
      lastActivityAt: createdAt,
      ownerKey,
      channel: new MonotonicEventChannel(id, this.maxReplayEvents),
    };
    this.sessions.set(id, session);
    return session;
  }

  /** Look up an active session by id (enforcing optional owner binding) and refresh its activity timestamp. */
  getSession(sessionId: string, ownerKey?: string): StreamableHttpMcpSession | null {
    return this.getInternalSession(sessionId, ownerKey);
  }

  private getInternalSession(sessionId: string, ownerKey?: string): InternalStreamableSession | null {
    this.pruneExpired();
    const session = this.sessions.get(sessionId);
    if (!session) return null;
    if (session.ownerKey !== ownerKey) {
      return null;
    }
    session.lastActivityAt = this.now();
    return session;
  }

  /** Terminate a stateful session, closing any open SSE streams attached to it. */
  terminateSession(sessionId: string, ownerKey?: string): boolean {
    this.pruneExpired();
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    if (session.ownerKey !== ownerKey) {
      return false;
    }
    this.sessions.delete(sessionId);
    session.channel.closeAll();
    return true;
  }

  /**
   * Record a `POST /mcp` SSE frame on an active owner-verified session's
   * monotonic event sequence. For stateless requests (`sessionId === null`) or
   * missing/terminated sessions, emits an ephemeral SSE ID without storing
   * anything in any shared replay buffer.
   */
  recordResponseFrame(
    sessionId: string | null,
    data: string,
    ownerKey?: string,
  ): { readonly id: string; readonly frame: string } {
    if (sessionId !== null) {
      const session = this.sessions.get(sessionId);
      if (session && session.ownerKey === ownerKey) {
        const entry = session.channel.record(data, 'message');
        return { id: entry.id, frame: entry.frame };
      }
    }
    const seq = this.nextEphemeralSeq;
    this.nextEphemeralSeq += 1;
    const id = `ephemeral:${seq}`;
    return { id, frame: formatSseFrame({ id, event: 'message', data }) };
  }

  /**
   * Emit a server-initiated JSON-RPC notification (e.g.
   * `notifications/tools/list_changed`, `notifications/progress`) with a
   * monotonic event ID to a specific session or broadcast to all streams.
   * Returns the list of assigned event IDs.
   */
  emitNotification(
    method: string,
    params?: Record<string, unknown>,
    options?: { readonly sessionId?: string | undefined },
  ): readonly string[] {
    this.pruneExpired();
    const json = JSON.stringify(buildNotificationPayload(method, params));
    if (options?.sessionId !== undefined) {
      const target = this.sessions.get(options.sessionId);
      if (!target) return [];
      return [target.channel.recordAndBroadcast(json, 'message').id];
    }
    const ids: string[] = [this.globalChannel.recordAndBroadcast(json, 'message').id];
    for (const session of this.sessions.values()) {
      ids.push(session.channel.recordAndBroadcast(json, 'message').id);
    }
    return ids;
  }

  /** Open a `GET /mcp` standalone SSE stream with owner-scoped `Last-Event-ID` replay, caps, backpressure, and TTL-aware heartbeats. */
  openSseStream(
    req: Request,
    sessionId: string | null,
    protocolVersion: string,
    ownerKey?: string,
  ): Response {
    this.pruneExpired();
    let internalSession: InternalStreamableSession | null = null;
    if (sessionId !== null) {
      internalSession = this.getInternalSession(sessionId, ownerKey);
      if (!internalSession) {
        return jsonRpcErrorResponse(404, -32600, 'Unknown or expired MCP session.');
      }
    }

    if (this.activeStreamCount >= this.maxStreams) {
      return jsonRpcErrorResponse(503, -32000, 'Too many active MCP SSE streams.');
    }
    if (internalSession !== null && internalSession.channel.subscriberCount >= this.maxStreamsPerSession) {
      return jsonRpcErrorResponse(503, -32000, 'Too many active MCP SSE streams for this session.');
    }

    const channel = internalSession ? internalSession.channel : this.globalChannel;
    const lastEventId = req.headers.get('last-event-id');
    // Scope Last-Event-ID replay strictly to an owner-verified Mcp-Session-Id.
    const replayEntries = internalSession !== null && lastEventId !== null
      ? internalSession.channel.eventsAfter(lastEventId)
      : [];

    let cleanupRef: (() => void) | null = null;
    this.activeStreamCount += 1;

    const stream = new ReadableStream<Uint8Array>({
      start: (controller) => {
        let closed = false;
        let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

        const cleanup = (): void => {
          if (closed) return;
          closed = true;
          this.activeStreamCount = Math.max(0, this.activeStreamCount - 1);
          if (heartbeatTimer !== null) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }
          req.signal.removeEventListener('abort', cleanup);
          channel.removeSubscriber(subscriber);
          try {
            controller.close();
          } catch {
            // Controller may already be closed on disconnect.
          }
        };
        cleanupRef = cleanup;

        const send = (frame: string): boolean => {
          if (closed) return false;
          if (controller.desiredSize !== null && controller.desiredSize <= 0) {
            cleanup();
            return false;
          }
          try {
            controller.enqueue(encodeSseChunk(frame));
            return true;
          } catch {
            cleanup();
            return false;
          }
        };

        const subscriber: SseStreamSubscriber = { send, close: cleanup };
        channel.addSubscriber(subscriber);

        // Prime stream headers immediately, then replay any missed events in order.
        if (!send(': connected\n\n')) return;
        for (const entry of replayEntries) {
          if (!send(entry.frame)) return;
        }

        if (this.heartbeatIntervalMs > 0) {
          heartbeatTimer = setInterval(() => {
            if (
              internalSession !== null
              && (
                this.sessions.get(internalSession.id) !== internalSession
                || this.now() - internalSession.lastActivityAt > this.sessionTtlMs
              )
            ) {
              this.pruneExpired();
              cleanup();
              return;
            }
            send(': keepalive\n\n');
          }, this.heartbeatIntervalMs);
          if (typeof heartbeatTimer === 'object' && heartbeatTimer !== null && 'unref' in heartbeatTimer) {
            (heartbeatTimer as { unref?: () => void }).unref?.();
          }
        }

        if (req.signal.aborted) {
          cleanup();
        } else {
          req.signal.addEventListener('abort', cleanup, { once: true });
        }
      },
      cancel() {
        cleanupRef?.();
      },
    }, new CountQueuingStrategy({ highWaterMark: this.sseHighWaterMark }));

    const headers: Record<string, string> = {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'MCP-Protocol-Version': protocolVersion,
      ...(internalSession ? { 'Mcp-Session-Id': internalSession.id } : {}),
    };

    return new Response(stream, { status: 200, headers });
  }

  /** Number of active non-expired stateful MCP sessions. */
  get sessionCount(): number {
    this.pruneExpired();
    return this.sessions.size;
  }

  /** Close every active SSE stream and clear all sessions. */
  closeAll(): void {
    this.globalChannel.closeAll();
    for (const [id, session] of [...this.sessions.entries()]) {
      this.sessions.delete(id);
      session.channel.closeAll();
    }
  }
}

export interface StreamableHttpMcpHandlerOptions extends StreamableHttpMcpSessionManagerOptions {
  /** Maximum accepted request payload in bytes. Defaults to 1 MiB. */
  readonly maxBodyBytes?: number | undefined;
  /** Maximum JSON-RPC batch size. Defaults to 64. */
  readonly maxBatchSize?: number | undefined;
  /**
   * Allowed browser `Origin` header values. When provided, requests carrying an
   * `Origin` header not in this set (or `"null"`) are refused with `403` to
   * defend against DNS-rebinding / cross-origin browser requests to loopback
   * MCP endpoints per the MCP Streamable HTTP specification.
   */
  readonly allowedOrigins?: AllowedOriginsOption | undefined;
  /** Optional shared session manager. Created internally when omitted. */
  readonly sessionManager?: StreamableHttpMcpSessionManager | undefined;
  /** Optional principal/owner binding resolver so sessions are scoped to their creator. */
  readonly resolveOwnerKey?: OwnerKeyResolver | undefined;
}

export interface StreamableHttpMcpHandler {
  (req: Request): Promise<Response>;
  /** The underlying stateful session & SSE notification/replay manager. */
  readonly sessions: StreamableHttpMcpSessionManager;
  /** Close all active SSE streams and release resources. */
  readonly close: () => void;
}

function negotiatedVersionHeader(
  req: Request,
  responses: readonly JsonRpcResponse[],
  sessionVersion?: string,
): string {
  for (const resp of responses) {
    const res = resp.result;
    if (isPlainRecord(res)) {
      const pv = res['protocolVersion'];
      if (typeof pv === 'string' && SERVED_VERSIONS_SET.has(pv)) return pv;
    }
  }
  const reqVer = req.headers.get('mcp-protocol-version')?.trim();
  if (reqVer && SERVED_VERSIONS_SET.has(reqVer)) return reqVer;
  if (sessionVersion && SERVED_VERSIONS_SET.has(sessionVersion)) return sessionVersion;
  return DEFAULT_MCP_PROTOCOL_VERSION;
}

function validateProtocolVersionHeader(req: Request): Response | null {
  const reqProtoVer = req.headers.get('mcp-protocol-version');
  if (reqProtoVer === null) return null;
  const trimmedVer = reqProtoVer.trim();
  if (!SERVED_VERSIONS_SET.has(trimmedVer)) {
    return jsonRpcErrorResponse(
      400,
      -32600,
      `Unsupported MCP-Protocol-Version "${trimmedVer}". Supported: ${SERVED_MCP_PROTOCOL_VERSIONS.join(', ')}.`,
    );
  }
  return null;
}

function hasHandshakeMethod(items: readonly unknown[]): boolean {
  for (const item of items) {
    if (isJsonRpcObject(item) && (item.method === 'initialize' || item.method === 'server/discover')) {
      return true;
    }
  }
  return false;
}

function hasInitializeSuccess(
  items: readonly unknown[],
  responses: readonly JsonRpcResponse[],
): boolean {
  const initIds = new Set<string | number>();
  for (const item of items) {
    if (isJsonRpcObject(item) && item.method === 'initialize' && item.id !== undefined && item.id !== null) {
      initIds.add(item.id);
    }
  }
  if (initIds.size === 0) return false;
  return responses.some((resp) => resp.id !== null && initIds.has(resp.id) && resp.error === undefined);
}

function hasAnyRequestWithId(items: readonly unknown[]): boolean {
  for (const item of items) {
    if (!isJsonRpcObject(item)) return true;
    if (item.id !== undefined) return true;
  }
  return false;
}

function buildSsePostResponse(
  sessionManager: StreamableHttpMcpSessionManager,
  sessionId: string | null,
  protocolVersion: string,
  notifications: readonly string[],
  responses: readonly JsonRpcResponse[],
  ownerKey?: string,
): Response {
  const frames: string[] = [];
  for (const notifJson of notifications) {
    frames.push(sessionManager.recordResponseFrame(sessionId, notifJson, ownerKey).frame);
  }
  for (const resp of responses) {
    frames.push(sessionManager.recordResponseFrame(sessionId, JSON.stringify(resp), ownerKey).frame);
  }
  let closed = false;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const frame of frames) {
        if (closed) return;
        controller.enqueue(encodeSseChunk(frame));
      }
      if (!closed) {
        closed = true;
        controller.close();
      }
    },
    cancel() {
      closed = true;
    },
  }, new CountQueuingStrategy({ highWaterMark: Math.max(1, frames.length) }));
  return new Response(stream, {
    status: 200,
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'MCP-Protocol-Version': protocolVersion,
      ...(sessionId !== null ? { 'Mcp-Session-Id': sessionId } : {}),
    },
  });
}

/**
 * Create a Fetch-API `Request -> Response` handler serving an
 * {@link OperatorMcpServer} over Streamable HTTP (stateful `Mcp-Session-Id` +
 * stateless `2026-07-28` + `GET` SSE with `Last-Event-ID` replay + `POST` SSE
 * streaming response mode + `DELETE` teardown).
 */
export function createStreamableHttpMcpHandler(
  server: OperatorMcpServerResolver,
  options: StreamableHttpMcpHandlerOptions = {},
): StreamableHttpMcpHandler {
  const maxBodyBytes = options.maxBodyBytes ?? MAX_HTTP_MCP_BODY_BYTES;
  const maxBatchSize = options.maxBatchSize ?? MAX_HTTP_MCP_BATCH_SIZE;
  const allowedOrigins = options.allowedOrigins;
  const resolveOwnerKey = options.resolveOwnerKey;
  const sessionManager = options.sessionManager ?? new StreamableHttpMcpSessionManager({
    ...(options.maxSessions !== undefined ? { maxSessions: options.maxSessions } : {}),
    ...(options.maxStreams !== undefined ? { maxStreams: options.maxStreams } : {}),
    ...(options.maxStreamsPerSession !== undefined ? { maxStreamsPerSession: options.maxStreamsPerSession } : {}),
    ...(options.sseHighWaterMark !== undefined ? { sseHighWaterMark: options.sseHighWaterMark } : {}),
    ...(options.sessionTtlMs !== undefined ? { sessionTtlMs: options.sessionTtlMs } : {}),
    ...(options.maxReplayEvents !== undefined ? { maxReplayEvents: options.maxReplayEvents } : {}),
    ...(options.heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs: options.heartbeatIntervalMs } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });

  const handler = async (req: Request): Promise<Response> => {
    const originErr = checkMcpOrigin(req, allowedOrigins);
    if (originErr) return originErr;

    const ownerResult = resolveRequiredOwnerKey(req, resolveOwnerKey);
    if (!ownerResult.ok) return ownerResult.response;
    const ownerKey = ownerResult.ownerKey;

    if (req.method === 'DELETE') {
      if (req.headers.has('mcp-session-id')) {
        const sessionId = req.headers.get('mcp-session-id')?.trim() ?? '';
        if (sessionId.length === 0 || !sessionManager.terminateSession(sessionId, ownerKey)) {
          return jsonRpcErrorResponse(404, -32600, 'Unknown or expired MCP session.');
        }
      }
      return new Response(null, { status: 204 });
    }

    if (req.method === 'GET') {
      const accept = parseAcceptHeader(req.headers.get('accept'));
      if (accept.sseQuality <= 0) {
        return new Response(
          JSON.stringify({
            error: 'Method Not Allowed. Use GET /mcp with Accept: text/event-stream or POST /mcp for JSON-RPC requests.',
          }),
          { status: 405, headers: { 'Content-Type': 'application/json', Allow: 'GET, POST, DELETE' } },
        );
      }

      const versionErr = validateProtocolVersionHeader(req);
      if (versionErr) return versionErr;

      let activeSession: StreamableHttpMcpSession | null = null;
      if (req.headers.has('mcp-session-id')) {
        const sessionId = req.headers.get('mcp-session-id')?.trim() ?? '';
        activeSession = sessionId.length > 0 ? sessionManager.getSession(sessionId, ownerKey) : null;
        if (!activeSession) {
          return jsonRpcErrorResponse(404, -32600, 'Unknown or expired MCP session.');
        }
      }

      const protoVer = negotiatedVersionHeader(req, [], activeSession?.protocolVersion);
      return sessionManager.openSseStream(req, activeSession?.id ?? null, protoVer, ownerKey);
    }

    if (req.method !== 'POST') {
      return new Response(
        JSON.stringify({ error: 'Method Not Allowed. Use POST /mcp for JSON-RPC requests.' }),
        { status: 405, headers: { 'Content-Type': 'application/json', Allow: 'GET, POST, DELETE' } },
      );
    }

    const versionErr = validateProtocolVersionHeader(req);
    if (versionErr) return versionErr;

    let activeSession: StreamableHttpMcpSession | null = null;
    if (req.headers.has('mcp-session-id')) {
      const sessionId = req.headers.get('mcp-session-id')?.trim() ?? '';
      activeSession = sessionId.length > 0 ? sessionManager.getSession(sessionId, ownerKey) : null;
      if (!activeSession) {
        return jsonRpcErrorResponse(404, -32600, 'Unknown or expired MCP session.');
      }
    }

    const parsed = await readAndParseJsonRpcBody(req, maxBodyBytes);
    if (parsed instanceof Response) return parsed;

    const isBatch = Array.isArray(parsed);
    if (isBatch) {
      if (parsed.length === 0 || parsed.length > maxBatchSize) {
        return jsonRpcErrorResponse(400, -32600, `Invalid JSON-RPC batch size (1..${maxBatchSize}).`);
      }
    } else if (!isJsonRpcObject(parsed)) {
      return jsonRpcErrorResponse(400, -32600, 'Invalid JSON-RPC 2.0 request object.');
    }

    const items: readonly unknown[] = isBatch ? parsed : [parsed];
    const mcpServer = resolveMcpServer(server, req);
    const accept = parseAcceptHeader(req.headers.get('accept'));
    const acceptsSse = accept.sseQuality > 0;
    const prefersSse = acceptsSse && accept.sseQuality > accept.jsonQuality;

    // Live SSE streaming mode for POST when client strictly prefers SSE and no
    // handshake response header (Mcp-Session-Id / negotiated protocolVersion)
    // must be computed before opening the response stream.
    if (prefersSse && !hasHandshakeMethod(items) && hasAnyRequestWithId(items)) {
      const protoVer = negotiatedVersionHeader(req, [], activeSession?.protocolVersion);
      const sessionId = activeSession?.id ?? null;

      let closed = false;
      const stream = new ReadableStream<Uint8Array>({
        async start(controller) {
          const closeStream = (): void => {
            if (closed) return;
            closed = true;
            try {
              controller.close();
            } catch {
              // Stream may already be closed by peer cancel.
            }
          };

          const pushFrame = (data: string): void => {
            if (closed) return;
            if (controller.desiredSize !== null && controller.desiredSize <= 0) {
              closeStream();
              return;
            }
            try {
              const recorded = sessionManager.recordResponseFrame(sessionId, data, ownerKey);
              controller.enqueue(encodeSseChunk(recorded.frame));
            } catch {
              closed = true;
            }
          };

          const notify: OperatorMcpNotificationEmitter = (method, params) => {
            pushFrame(JSON.stringify(buildNotificationPayload(method, params)));
          };

          try {
            for (const item of items) {
              if (req.signal.aborted || closed) break;
              if (!isJsonRpcObject(item)) {
                pushFrame(JSON.stringify({
                  jsonrpc: '2.0',
                  id: null,
                  error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request object.' },
                } satisfies JsonRpcResponse));
                continue;
              }
              const reply = await safeHandleMcpRequest(mcpServer, item, notify);
              if (reply !== null) {
                pushFrame(JSON.stringify(reply));
              }
            }
          } finally {
            closeStream();
          }
        },
        cancel() {
          closed = true;
        },
      }, new CountQueuingStrategy({ highWaterMark: sessionManager.sseHighWaterMark }));

      return new Response(stream, {
        status: 200,
        headers: {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          'MCP-Protocol-Version': protoVer,
          ...(sessionId !== null ? { 'Mcp-Session-Id': sessionId } : {}),
        },
      });
    }

    const streamedNotifications: string[] = [];
    const notify: OperatorMcpNotificationEmitter = (method, params) => {
      const json = JSON.stringify(buildNotificationPayload(method, params));
      if (acceptsSse) {
        streamedNotifications.push(json);
      } else if (activeSession !== null) {
        sessionManager.emitNotification(method, params, { sessionId: activeSession.id });
      }
    };

    const responses: JsonRpcResponse[] = [];
    for (const item of items) {
      if (req.signal.aborted) break;
      if (!isJsonRpcObject(item)) {
        responses.push({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request object.' },
        });
        continue;
      }
      const reply = await safeHandleMcpRequest(mcpServer, item as JsonRpcRequest, notify);
      if (reply !== null) responses.push(reply);
    }

    const protoVer = negotiatedVersionHeader(req, responses, activeSession?.protocolVersion);

    let sessionId: string | null = activeSession?.id ?? null;
    if (sessionId === null && hasInitializeSuccess(items, responses)) {
      const created = sessionManager.createSession(protoVer, ownerKey);
      if (!created) {
        return jsonRpcErrorResponse(503, -32000, 'Too many active MCP sessions.');
      }
      sessionId = created.id;
    }

    if (responses.length === 0) {
      return new Response(null, {
        status: 202,
        headers: {
          'MCP-Protocol-Version': protoVer,
          ...(sessionId !== null ? { 'Mcp-Session-Id': sessionId } : {}),
        },
      });
    }

    if (prefersSse || (acceptsSse && streamedNotifications.length > 0)) {
      return buildSsePostResponse(sessionManager, sessionId, protoVer, streamedNotifications, responses, ownerKey);
    }

    const bodyPayload = isBatch ? responses : responses[0]!;
    return new Response(JSON.stringify(bodyPayload), {
      status: 200,
      headers: {
        'Content-Type': 'application/json',
        'MCP-Protocol-Version': protoVer,
        ...(sessionId !== null ? { 'Mcp-Session-Id': sessionId } : {}),
      },
    });
  };

  return Object.assign(handler, {
    sessions: sessionManager,
    close: () => sessionManager.closeAll(),
  });
}

export interface UniversalHttpMcpHandlerOptions extends StreamableHttpMcpHandlerOptions {
  /** Optional shared legacy 2024-11-05 HTTP+SSE session manager. */
  readonly legacySessionManager?: LegacyHttpSseSessionManager | undefined;
  /** Optional explicit POST messages path for legacy HTTP+SSE. */
  readonly legacyMessagesPath?: string | undefined;
}

export interface UniversalHttpMcpHandler {
  /** Dispatch `/mcp`, `/api/mcp`, `/mcp/sse`, `/api/mcp/sse`, `/mcp/messages`, `/api/mcp/messages`. */
  readonly handle: (req: Request) => Promise<Response>;
  /** Streamable HTTP handler (`/mcp`, `/api/mcp`). */
  readonly streamable: StreamableHttpMcpHandler;
  /** Legacy `2024-11-05` HTTP+SSE handler (`/mcp/sse`, `/mcp/messages`, `/api/mcp/sse`, `/api/mcp/messages`). */
  readonly legacySse: LegacyHttpSseMcpHandler;
  /** Streamable HTTP session & replay manager. */
  readonly streamableSessions: StreamableHttpMcpSessionManager;
  /** Legacy HTTP+SSE session manager. */
  readonly legacySessions: LegacyHttpSseSessionManager;
  /** Emit a server-initiated JSON-RPC notification to active SSE sessions across both transports. */
  readonly emitNotification: (
    method: string,
    params?: Record<string, unknown>,
    options?: { readonly sessionId?: string | undefined },
  ) => void;
  /** Close all open streams across both Streamable HTTP and Legacy HTTP+SSE transports. */
  readonly close: () => void;
}

/**
 * Create a unified HTTP MCP handler serving both Streamable HTTP (`/mcp`,
 * `/api/mcp`) and Legacy `2024-11-05` HTTP+SSE (`/mcp/sse`, `/mcp/messages`,
 * `/api/mcp/sse`, `/api/mcp/messages`) over the same {@link OperatorMcpServer}
 * core, auth, and `Origin` checks.
 */
export function createUniversalHttpMcpHandler(
  server: OperatorMcpServerResolver,
  options: UniversalHttpMcpHandlerOptions = {},
): UniversalHttpMcpHandler {
  const streamable = createStreamableHttpMcpHandler(server, options);
  const legacyOptions: LegacyHttpSseMcpHandlerOptions = {
    ...(options.maxBodyBytes !== undefined ? { maxBodyBytes: options.maxBodyBytes } : {}),
    ...(options.maxBatchSize !== undefined ? { maxBatchSize: options.maxBatchSize } : {}),
    ...(options.allowedOrigins !== undefined ? { allowedOrigins: options.allowedOrigins } : {}),
    ...(options.legacyMessagesPath !== undefined ? { messagesPath: options.legacyMessagesPath } : {}),
    ...(options.legacySessionManager !== undefined ? { sessionManager: options.legacySessionManager } : {}),
    ...(options.maxSessions !== undefined ? { maxSessions: options.maxSessions } : {}),
    ...(options.sseHighWaterMark !== undefined ? { sseHighWaterMark: options.sseHighWaterMark } : {}),
    ...(options.sessionTtlMs !== undefined ? { sessionTtlMs: options.sessionTtlMs } : {}),
    ...(options.heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs: options.heartbeatIntervalMs } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.resolveOwnerKey !== undefined ? { resolveOwnerKey: options.resolveOwnerKey } : {}),
  };
  const legacySse = createLegacyHttpSseMcpHandler(server, legacyOptions);

  const handle = async (req: Request): Promise<Response> => {
    const { pathname } = new URL(req.url);
    if (pathname === '/mcp/sse' || pathname === '/api/mcp/sse') {
      return legacySse.handleSse(req);
    }
    if (pathname === '/mcp/messages' || pathname === '/api/mcp/messages') {
      return legacySse.handleMessages(req);
    }
    return streamable(req);
  };

  return {
    handle,
    streamable,
    legacySse,
    streamableSessions: streamable.sessions,
    legacySessions: legacySse.sessions,
    emitNotification: (method, params, opts) => {
      streamable.sessions.emitNotification(method, params, opts);
      legacySse.sessions.emitNotification(method, params, opts);
    },
    close: () => {
      streamable.close();
      legacySse.close();
    },
  };
}
