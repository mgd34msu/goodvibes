/**
 * Legacy `2024-11-05` HTTP+SSE MCP server transport (`GET /mcp/sse` +
 * `POST /mcp/messages`, and `/api/mcp/sse` + `/api/mcp/messages`) sharing the
 * same {@link OperatorMcpServer} protocol core, auth, and `Origin` checks.
 *
 * Protocol flow:
 * 1. Client opens `GET /mcp/sse` (or `/api/mcp/sse`). Server assigns a
 *    cryptographic `sessionId` and immediately sends:
 *    `event: endpoint\ndata: <messagesPath>?sessionId=<id>\n\n`
 * 2. Client posts JSON-RPC 2.0 requests to `POST <messagesPath>?sessionId=<id>`.
 *    Server validates the body (1 MiB cap, strict `Origin`), dispatches to
 *    `OperatorMcpServer`, writes JSON-RPC responses and notifications onto the
 *    session's SSE stream, and returns `202 Accepted` (or `404` for unknown /
 *    closed sessions).
 */
import {
  buildNotificationPayload,
  checkMcpOrigin,
  DEFAULT_MCP_HEARTBEAT_INTERVAL_MS,
  DEFAULT_MCP_MAX_SESSIONS,
  DEFAULT_MCP_SESSION_TTL_MS,
  DEFAULT_MCP_SSE_QUEUE_HIGH_WATER_MARK,
  encodeSseChunk,
  formatSseFrame,
  generateMcpSessionId,
  isJsonRpcObject,
  jsonRpcErrorResponse,
  MAX_HTTP_MCP_BATCH_SIZE,
  MAX_HTTP_MCP_BODY_BYTES,
  readAndParseJsonRpcBody,
  resolveMcpServer,
  resolveRequiredOwnerKey,
  safeHandleMcpRequest,
  type AllowedOriginsOption,
  type OperatorMcpServerResolver,
  type OwnerKeyResolver,
} from './http-common.js';
import type { JsonRpcResponse, OperatorMcpNotificationEmitter } from './stdio-server.js';

export interface LegacyHttpSseSessionManagerOptions {
  /** Maximum concurrent legacy SSE sessions. Defaults to 256. */
  readonly maxSessions?: number | undefined;
  /** Maximum queued SSE chunks per stream before closing a stalled consumer. Defaults to 64. */
  readonly sseHighWaterMark?: number | undefined;
  /** Idle session expiration TTL in milliseconds. Defaults to 30 minutes. */
  readonly sessionTtlMs?: number | undefined;
  /** SSE keepalive comment interval in milliseconds (`0` disables heartbeats). Defaults to 30 seconds. */
  readonly heartbeatIntervalMs?: number | undefined;
  /** Clock source for deterministic TTL checks. Defaults to `Date.now`. */
  readonly now?: (() => number) | undefined;
}

export interface LegacyHttpSseSession {
  readonly id: string;
  readonly createdAt: number;
  lastActivityAt: number;
  readonly ownerKey: string | undefined;
  readonly enqueue: (frame: string) => boolean;
  readonly close: () => void;
  readonly isClosed: () => boolean;
}

/**
 * Bounded session registry for legacy `2024-11-05` HTTP+SSE MCP connections.
 * Enforces `maxSessions` and `sessionTtlMs` to bound resource usage.
 */
export class LegacyHttpSseSessionManager {
  private readonly sessions = new Map<string, LegacyHttpSseSession>();
  private readonly maxSessions: number;
  readonly sseHighWaterMark: number;
  private readonly sessionTtlMs: number;
  readonly heartbeatIntervalMs: number;
  private readonly now: () => number;

  constructor(options: LegacyHttpSseSessionManagerOptions = {}) {
    this.maxSessions = Math.max(1, options.maxSessions ?? DEFAULT_MCP_MAX_SESSIONS);
    this.sseHighWaterMark = Math.max(1, options.sseHighWaterMark ?? DEFAULT_MCP_SSE_QUEUE_HIGH_WATER_MARK);
    this.sessionTtlMs = Math.max(1, options.sessionTtlMs ?? DEFAULT_MCP_SESSION_TTL_MS);
    this.heartbeatIntervalMs = Math.max(0, options.heartbeatIntervalMs ?? DEFAULT_MCP_HEARTBEAT_INTERVAL_MS);
    this.now = options.now ?? Date.now;
  }

  /** Whether the given session has exceeded the configured idle TTL. */
  isExpired(session: LegacyHttpSseSession): boolean {
    return this.now() - session.lastActivityAt > this.sessionTtlMs;
  }

  /** Prune expired or already-closed sessions, returning the number removed. */
  pruneExpired(): number {
    const current = this.now();
    let removed = 0;
    for (const [id, session] of [...this.sessions.entries()]) {
      if (session.isClosed() || current - session.lastActivityAt > this.sessionTtlMs) {
        this.sessions.delete(id);
        session.close();
        removed += 1;
      }
    }
    return removed;
  }

  /** Whether another session can be accepted under `maxSessions`. */
  canAcceptSession(): boolean {
    this.pruneExpired();
    return this.sessions.size < this.maxSessions;
  }

  /** Register an opened SSE session stream. Returns false if at capacity. */
  register(session: LegacyHttpSseSession): boolean {
    this.pruneExpired();
    if (this.sessions.size >= this.maxSessions) return false;
    this.sessions.set(session.id, session);
    return true;
  }

  /** Look up an active session by id (and optional owner binding), refreshing its activity timestamp. */
  get(sessionId: string, ownerKey?: string): LegacyHttpSseSession | null {
    this.pruneExpired();
    const session = this.sessions.get(sessionId);
    if (!session || session.isClosed()) {
      if (session) this.sessions.delete(sessionId);
      return null;
    }
    if (session.ownerKey !== ownerKey) {
      return null;
    }
    session.lastActivityAt = this.now();
    return session;
  }

  /** Remove and close a session by id. */
  remove(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return false;
    this.sessions.delete(sessionId);
    session.close();
    return true;
  }

  /** Emit a server-initiated JSON-RPC notification to one legacy SSE session or all active sessions. */
  emitNotification(
    method: string,
    params?: Record<string, unknown>,
    options?: { readonly sessionId?: string | undefined },
  ): number {
    this.pruneExpired();
    const payload = buildNotificationPayload(method, params);
    const frame = formatSseFrame({ event: 'message', data: JSON.stringify(payload) });
    if (options?.sessionId !== undefined) {
      const target = this.sessions.get(options.sessionId);
      if (!target || target.isClosed()) return 0;
      return target.enqueue(frame) ? 1 : 0;
    }
    let delivered = 0;
    for (const session of [...this.sessions.values()]) {
      if (!session.isClosed() && session.enqueue(frame)) {
        delivered += 1;
      }
    }
    return delivered;
  }

  /** Current count of active non-expired legacy SSE sessions. */
  get sessionCount(): number {
    this.pruneExpired();
    return this.sessions.size;
  }

  /** Close every active legacy SSE stream and clear the registry. */
  closeAll(): void {
    for (const [id, session] of [...this.sessions.entries()]) {
      this.sessions.delete(id);
      session.close();
    }
  }
}

export interface LegacyHttpSseMcpHandlerOptions extends LegacyHttpSseSessionManagerOptions {
  /** Maximum accepted request payload in bytes. Defaults to 1 MiB. */
  readonly maxBodyBytes?: number | undefined;
  /** Maximum JSON-RPC batch size. Defaults to 64. */
  readonly maxBatchSize?: number | undefined;
  /** Allowed browser `Origin` header values for DNS-rebinding defense. */
  readonly allowedOrigins?: AllowedOriginsOption | undefined;
  /**
   * Optional explicit POST messages path emitted in `event: endpoint`.
   * When omitted, derived from the `GET` pathname (`/api/mcp/sse` ->
   * `/api/mcp/messages`, `/mcp/sse` -> `/mcp/messages`).
   */
  readonly messagesPath?: string | undefined;
  /** Optional shared session manager. Created internally when omitted. */
  readonly sessionManager?: LegacyHttpSseSessionManager | undefined;
  /** Optional principal/owner binding resolver so sessions are scoped to their creator. */
  readonly resolveOwnerKey?: OwnerKeyResolver | undefined;
  /** Optional request signal resolver (e.g. composing request abort + principal revocation). Defaults to `req.signal`. */
  readonly resolveRequestSignal?: ((req: Request) => AbortSignal) | undefined;
}

export interface LegacyHttpSseMcpHandler {
  /** Handle `GET /mcp/sse` or `GET /api/mcp/sse`. */
  readonly handleSse: (req: Request) => Promise<Response>;
  /** Handle `POST /mcp/messages` or `POST /api/mcp/messages`. */
  readonly handleMessages: (req: Request) => Promise<Response>;
  /** Dispatch either legacy endpoint based on request pathname (`/sse` vs `/messages`). */
  readonly handle: (req: Request) => Promise<Response>;
  /** Active legacy HTTP+SSE session registry. */
  readonly sessions: LegacyHttpSseSessionManager;
  /** Close all open legacy SSE streams cleanly. */
  readonly close: () => void;
}

function deriveMessagesPath(pathname: string, configured?: string): string {
  if (configured !== undefined) return configured;
  if (pathname.endsWith('/sse')) {
    return `${pathname.slice(0, -'/sse'.length)}/messages`;
  }
  return '/mcp/messages';
}

/**
 * Create handlers for the legacy `2024-11-05` MCP HTTP+SSE dual-endpoint
 * transport (`GET .../sse` + `POST .../messages`).
 */
export function createLegacyHttpSseMcpHandler(
  server: OperatorMcpServerResolver,
  options: LegacyHttpSseMcpHandlerOptions = {},
): LegacyHttpSseMcpHandler {
  const maxBodyBytes = options.maxBodyBytes ?? MAX_HTTP_MCP_BODY_BYTES;
  const maxBatchSize = options.maxBatchSize ?? MAX_HTTP_MCP_BATCH_SIZE;
  const allowedOrigins = options.allowedOrigins;
  const resolveOwnerKey = options.resolveOwnerKey;
  const resolveRequestSignal = options.resolveRequestSignal ?? ((req: Request) => req.signal);
  const sessions = options.sessionManager ?? new LegacyHttpSseSessionManager({
    ...(options.maxSessions !== undefined ? { maxSessions: options.maxSessions } : {}),
    ...(options.sseHighWaterMark !== undefined ? { sseHighWaterMark: options.sseHighWaterMark } : {}),
    ...(options.sessionTtlMs !== undefined ? { sessionTtlMs: options.sessionTtlMs } : {}),
    ...(options.heartbeatIntervalMs !== undefined ? { heartbeatIntervalMs: options.heartbeatIntervalMs } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  const now = options.now ?? Date.now;

  const handleSse = async (req: Request): Promise<Response> => {
    const originErr = checkMcpOrigin(req, allowedOrigins);
    if (originErr) return originErr;

    if (req.method !== 'GET') {
      return new Response(
        JSON.stringify({ error: 'Method Not Allowed. Use GET to open the MCP SSE stream.' }),
        { status: 405, headers: { 'Content-Type': 'application/json', Allow: 'GET' } },
      );
    }

    const ownerResult = resolveRequiredOwnerKey(req, resolveOwnerKey);
    if (!ownerResult.ok) return ownerResult.response;
    const ownerKey = ownerResult.ownerKey;

    if (!sessions.canAcceptSession()) {
      return jsonRpcErrorResponse(503, -32000, 'Too many active MCP SSE sessions.');
    }

    const url = new URL(req.url);
    const sessionId = generateMcpSessionId();
    const messagesPath = deriveMessagesPath(url.pathname, options.messagesPath);
    const createdAt = now();
    const signal = resolveRequestSignal(req);

    let cleanupRef: (() => void) | null = null;

    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

        const cleanup = (): void => {
          if (closed) return;
          closed = true;
          if (heartbeatTimer !== null) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }
          signal.removeEventListener('abort', cleanup);
          sessions.remove(sessionId);
          try {
            controller.close();
          } catch {
            // Stream controller may already be closed or errored by peer disconnect.
          }
        };
        cleanupRef = cleanup;

        if (signal.aborted) {
          cleanup();
          return;
        }
        signal.addEventListener('abort', cleanup, { once: true });

        const enqueue = (frame: string): boolean => {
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

        const sessionRecord: LegacyHttpSseSession = {
          id: sessionId,
          createdAt,
          lastActivityAt: createdAt,
          ownerKey,
          enqueue,
          close: cleanup,
          isClosed: () => closed,
        };

        if (!sessions.register(sessionRecord)) {
          cleanup();
          return;
        }

        const endpointUri = `${messagesPath}?sessionId=${encodeURIComponent(sessionId)}`;
        if (!enqueue(formatSseFrame({ event: 'endpoint', data: endpointUri }))) {
          return;
        }

        if (sessions.heartbeatIntervalMs > 0) {
          heartbeatTimer = setInterval(() => {
            if (sessions.isExpired(sessionRecord)) {
              sessions.pruneExpired();
              cleanup();
              return;
            }
            enqueue(': keepalive\n\n');
          }, sessions.heartbeatIntervalMs);
          if (typeof heartbeatTimer === 'object' && heartbeatTimer !== null && 'unref' in heartbeatTimer) {
            (heartbeatTimer as { unref?: () => void }).unref?.();
          }
        }
      },
      cancel() {
        cleanupRef?.();
      },
    }, new CountQueuingStrategy({ highWaterMark: sessions.sseHighWaterMark }));

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'MCP-Protocol-Version': '2024-11-05',
      },
    });
  };

  const handleMessages = async (req: Request): Promise<Response> => {
    const originErr = checkMcpOrigin(req, allowedOrigins);
    if (originErr) return originErr;

    if (req.method !== 'POST') {
      return new Response(
        JSON.stringify({ error: 'Method Not Allowed. Use POST to send MCP messages.' }),
        { status: 405, headers: { 'Content-Type': 'application/json', Allow: 'POST' } },
      );
    }

    const url = new URL(req.url);
    const sessionId = url.searchParams.get('sessionId')?.trim() ?? '';
    if (sessionId.length === 0) {
      return jsonRpcErrorResponse(400, -32600, 'Missing sessionId query parameter.');
    }

    const ownerResult = resolveRequiredOwnerKey(req, resolveOwnerKey);
    if (!ownerResult.ok) return ownerResult.response;
    const ownerKey = ownerResult.ownerKey;
    const session = sessions.get(sessionId, ownerKey);
    if (!session) {
      return jsonRpcErrorResponse(404, -32600, 'Unknown or closed MCP SSE session.');
    }

    const parsed = await readAndParseJsonRpcBody(req, maxBodyBytes);
    if (parsed instanceof Response) return parsed;

    const signal = resolveRequestSignal(req);
    const mcpServer = resolveMcpServer(server, req);
    const notify: OperatorMcpNotificationEmitter = (method, params) => {
      if (signal.aborted || session.isClosed()) return;
      const payload = buildNotificationPayload(method, params);
      session.enqueue(formatSseFrame({ event: 'message', data: JSON.stringify(payload) }));
    };

    if (Array.isArray(parsed)) {
      if (parsed.length === 0 || parsed.length > maxBatchSize) {
        return jsonRpcErrorResponse(400, -32600, `Invalid JSON-RPC batch size (1..${maxBatchSize}).`);
      }
      const responses: JsonRpcResponse[] = [];
      for (const item of parsed) {
        if (signal.aborted || session.isClosed()) break;
        if (!isJsonRpcObject(item)) {
          responses.push({
            jsonrpc: '2.0',
            id: null,
            error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request object.' },
          });
          continue;
        }
        const reply = await safeHandleMcpRequest(mcpServer, item, notify);
        if (reply !== null && !signal.aborted) responses.push(reply);
      }
      if (responses.length > 0 && !signal.aborted && !session.isClosed()) {
        session.enqueue(formatSseFrame({ event: 'message', data: JSON.stringify(responses) }));
      }
      return new Response(null, { status: 202 });
    }

    if (!isJsonRpcObject(parsed)) {
      return jsonRpcErrorResponse(400, -32600, 'Invalid JSON-RPC 2.0 request object.');
    }

    if (signal.aborted || session.isClosed()) {
      return new Response(null, { status: 202 });
    }
    const reply = await safeHandleMcpRequest(mcpServer, parsed, notify);
    if (reply !== null && !signal.aborted && !session.isClosed()) {
      session.enqueue(formatSseFrame({ event: 'message', data: JSON.stringify(reply) }));
    }
    return new Response(null, { status: 202 });
  };

  const handle = async (req: Request): Promise<Response> => {
    const { pathname } = new URL(req.url);
    if (pathname.endsWith('/sse')) return handleSse(req);
    if (pathname.endsWith('/messages')) return handleMessages(req);
    return jsonRpcErrorResponse(404, -32600, 'Not found.');
  };

  return {
    handleSse,
    handleMessages,
    handle,
    sessions,
    close: () => sessions.closeAll(),
  };
}
