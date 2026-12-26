import type { EventEnvelope, ShellSnapshot } from '@goodvibes/contracts';
import { unrefTimer } from './runtime-helpers.ts';
import {
  hasBrowserWindow,
  resolveFetchImpl,
} from './mobile-adapter.ts';
import { deriveHttpBaseUrl, getRouteKey, type ClientRoute } from './routes.ts';
import { measureUtf8Bytes } from './wire-compact.ts';
import {
  buildRelativeSsePath,
  computeReconnectDelayMs,
  decodeIncomingWirePayload,
  detachRelayTunnel,
  endOldStream,
  type ActiveClientTransport,
  type ClientTransportContext,
} from './ws-framing.ts';

function buildSseUrl(ctx: ClientTransportContext): string {
  const base = ctx.resolveCurrentHttpBaseUrl();
  return `${base}${buildRelativeSsePath(ctx.options, ctx.state.cursor)}`;
}

export async function dialSseRoute(
  ctx: ClientTransportContext,
  route: ClientRoute,
  signal: AbortSignal,
): Promise<{ readonly response: Response; readonly abort: AbortController }> {
  if (signal.aborted) {
    throw new Error('Aborted');
  }
  const base = deriveHttpBaseUrl(route.url, route.httpBaseUrl);
  if (!base) {
    throw new Error('SSE route is missing HTTP base URL');
  }
  const sseTargetUrl = `${base}${buildRelativeSsePath(ctx.options, ctx.state.cursor)}`;
  const fetchFn = resolveFetchImpl(ctx.options.fetchImpl);
  const abort = new AbortController();
  const onOuterAbort = (): void => {
    abort.abort(signal.reason ?? new Error('Aborted'));
  };
  signal.addEventListener('abort', onOuterAbort, { once: true });
  const headers: Record<string, string> = {
    Accept: 'text/event-stream',
  };
  const routeToken = ctx.getTokenForRoute(route);
  if (routeToken) {
    headers['Authorization'] = `Bearer ${routeToken}`;
  }
  if (ctx.state.cursor > 0) {
    headers['Last-Event-ID'] = String(ctx.state.cursor);
  }
  try {
    const res = await fetchFn(sseTargetUrl, {
      method: 'GET',
      headers,
      ...(hasBrowserWindow() ? { credentials: 'include' as RequestCredentials } : {}),
      signal: abort.signal,
    });
    signal.removeEventListener('abort', onOuterAbort);
    if (signal.aborted) {
      await res.body?.cancel().catch(() => {});
      abort.abort();
      throw new Error('Aborted');
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      abort.abort();
      throw new Error(`SSE connection failed (${res.status})`);
    }
    return { response: res, abort };
  } catch (err) {
    signal.removeEventListener('abort', onOuterAbort);
    abort.abort();
    throw err;
  }
}

export function adoptConnectedSse(
  ctx: ClientTransportContext,
  res: Response,
  abort: AbortController,
  route: ClientRoute,
): void {
  if (abort.signal.aborted || !res.body) {
    try { abort.abort(); } catch { /* ignore */ }
    void res.body?.cancel().catch(() => {});
    throw new Error(`SSE stream closed before adoption (${route.url})`);
  }
  detachRelayTunnel(ctx, 'replaced-by-sse');
  ctx.activeRoute = route;
  ctx.sseAbort = abort;
  startSseStreamLoop(ctx, res, abort, 'sse', route);
}

export async function connectSse(
  ctx: ClientTransportContext,
  override?: {
    readonly fetchFn?: ((input: string | URL, init?: RequestInit) => Promise<Response>) | undefined;
    readonly transportLabel?: ActiveClientTransport | undefined;
    readonly sseUrl?: string | undefined;
  },
): Promise<void> {
  if (ctx.disposed) {
    throw new Error('GoodVibesClient is disposed');
  }
  if (ctx.closed) {
    throw new Error('Client is closed');
  }
  const startGen = ctx.connectGen;
  const streamRoute = ctx.activeRoute;
  ctx.setState({
    ...ctx.state,
    connection: ctx.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
  });
  const fetchFn = override?.fetchFn ?? resolveFetchImpl(ctx.options.fetchImpl);
  const sseTargetUrl = override?.sseUrl ?? buildSseUrl(ctx);
  const transportLabel = override?.transportLabel ?? 'sse';
  const abort = new AbortController();
  ctx.sseAbort = abort;
  const headers: Record<string, string> = {
    Accept: 'text/event-stream',
  };
  const routeToken = ctx.getTokenForRoute(streamRoute);
  if (routeToken) {
    headers['Authorization'] = `Bearer ${routeToken}`;
  }
  if (ctx.state.cursor > 0) {
    headers['Last-Event-ID'] = String(ctx.state.cursor);
  }

  let res: Response;
  try {
    res = await fetchFn(sseTargetUrl, {
      method: 'GET',
      headers,
      ...(hasBrowserWindow() && transportLabel !== 'relay' ? { credentials: 'include' as RequestCredentials } : {}),
      signal: abort.signal,
    });
    if (ctx.closed || ctx.disposed || ctx.connectGen !== startGen || ctx.sseAbort !== abort) {
      await res.body?.cancel().catch(() => {});
      try { abort.abort(); } catch { /* ignore */ }
      throw new Error('SSE connection aborted');
    }
    if (!res.ok || !res.body) {
      await res.body?.cancel().catch(() => {});
      try { abort.abort(); } catch { /* ignore */ }
      throw new Error(`SSE connection failed (${res.status})`);
    }
  } catch (err) {
    const wasCurrent = ctx.sseAbort === abort;
    if (wasCurrent) {
      ctx.sseAbort = null;
    }
    if (wasCurrent && !ctx.closed && !ctx.disposed && ctx.connectGen === startGen) {
      ctx.setState({
        ...ctx.state,
        connection: 'disconnected',
        lastError: err instanceof Error ? err.message : String(err),
      });
    }
    throw err;
  }

  startSseStreamLoop(ctx, res, abort, transportLabel, streamRoute);
}

export function startSseStreamLoop(
  ctx: ClientTransportContext,
  res: Response,
  abort: AbortController,
  transportLabel: ActiveClientTransport,
  streamRoute: ClientRoute | null = ctx.activeRoute,
): void {
  endOldStream(ctx);
  /** Whether the stream is still read, though a socket has taken over from it. */
  const isOld = (): boolean => ctx.oldStream?.abort === abort;
  const isRead = (): boolean => !ctx.closed && (ctx.sseAbort === abort || isOld());
  ctx.activeTransport = transportLabel;
  ctx.setState({ ...ctx.state, connection: 'connected', lastError: undefined });
  ctx.seekSocket(abort.signal);

  // Consume SSE stream in the background; resolve connect() as soon as the stream headers open.
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const openedAt = Date.now();
  // The daemon writes something every 20 seconds. A stream silent for much longer is dead, though nothing closed it.
  // Over a relay the line itself is asked (startRelayHeartbeat).
  let lastChunkAt = openedAt;
  const interval = ctx.options.heartbeatIntervalMs ?? 25_000;
  const silenceTimer = interval > 0
    ? setInterval(() => {
        if (transportLabel === 'relay' && !isOld()) return;
        if (Date.now() - lastChunkAt > interval * 2.5) void reader.cancel().catch(() => {});
      }, interval)
    : null;
  unrefTimer(silenceTimer);
  void (async () => {
    let buffer = '';
    let eventType = 'message';
    let dataLines: string[] = [];
    let dataChars = 0;
    let receivedValidFrame = false;
    let streamErrorReason: string | undefined;
    let limitTripped = false;
    const MAX_SSE_BUFFER_CHARS = 4 * 1024 * 1024;
    const MAX_SSE_DATA_LINES = 4096;
    const markStreamHealthy = (): void => {
      if (receivedValidFrame) return;
      receivedValidFrame = true;
      ctx.reconnectAttempt = 0;
      if (streamRoute) {
        ctx.routeSelector.markHealthy(getRouteKey(streamRoute), ctx.environmentId);
      }
    };
    const pushDataLine = (val: string): void => {
      dataChars += val.length + 1;
      if (dataChars > MAX_SSE_BUFFER_CHARS || dataLines.length >= MAX_SSE_DATA_LINES) {
        limitTripped = true;
        throw new Error('SSE event payload exceeded 4 MiB / line-count limit');
      }
      dataLines.push(val);
    };
    const flushBlock = (): void => {
      if (!isRead()) {
        dataLines = [];
        dataChars = 0;
        eventType = 'message';
        return;
      }
      if (dataLines.length === 0) {
        eventType = 'message';
        dataChars = 0;
        return;
      }
      const payload = dataLines.join('\n');
      dataLines = [];
      dataChars = 0;
      try {
        const rawParsed = JSON.parse(payload) as unknown;
        const decoded = decodeIncomingWirePayload(ctx.options.compact, rawParsed, measureUtf8Bytes(payload));
        const parsed = decoded.payload;
        if (isOld()) {
          const { seq } = parsed as EventEnvelope;
          if (eventType !== 'event' || seq > (ctx.oldStream?.afterSeq ?? 0)) endOldStream(ctx);
          else if (seq === 0) ctx.handleFrame({ kind: 'event', envelope: parsed as EventEnvelope }, decoded.effectiveBytes);
        } else if (eventType === 'snapshot') {
          markStreamHealthy();
          ctx.handleFrame({ kind: 'snapshot', snapshot: parsed as ShellSnapshot });
        } else if (eventType === 'gap') {
          markStreamHealthy();
          const g = parsed as {
            expectedSeq: number;
            currentSeq: number;
            droppedChunks?: number;
            requiresResync?: boolean;
          };
          ctx.handleFrame({ kind: 'gap', expectedSeq: g.expectedSeq, currentSeq: g.currentSeq });
          if (g.requiresResync === true || (typeof g.droppedChunks === 'number' && g.droppedChunks > 0)) {
            ctx.triggerSnapshotResync();
          }
        } else if (eventType === 'event' || eventType === 'message') {
          markStreamHealthy();
          ctx.handleFrame({ kind: 'event', envelope: parsed as EventEnvelope }, decoded.effectiveBytes);
        }
      } catch {
        // Ignore malformed, decompression-bomb, or excessively nested SSE payloads
      }
      eventType = 'message';
    };

    try {
      while (isRead()) {
        const chunk = await reader.read();
        lastChunkAt = Date.now();
        if (chunk.done) {
          buffer += decoder.decode();
          if (buffer.length > 0) {
            const rawLine = buffer.replace(/\r$/, '');
            buffer = '';
            if (!rawLine.startsWith(':')) {
              const colon = rawLine.indexOf(':');
              const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
              const rawVal = colon === -1 ? '' : rawLine.slice(colon + 1);
              const val = rawVal.startsWith(' ') ? rawVal.slice(1) : rawVal;
              if (field === 'event') eventType = val;
              else if (field === 'data') pushDataLine(val);
            }
          }
          if (isRead()) {
            flushBlock();
          }
          break;
        }
        buffer += decoder.decode(chunk.value, { stream: true });
        let nl = buffer.indexOf('\n');
        while (nl !== -1 && isRead()) {
          const rawLine = buffer.slice(0, nl).replace(/\r$/, '');
          buffer = buffer.slice(nl + 1);
          if (rawLine === '') {
            flushBlock();
          } else if (!rawLine.startsWith(':')) {
            const colon = rawLine.indexOf(':');
            const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
            const rawVal = colon === -1 ? '' : rawLine.slice(colon + 1);
            const val = rawVal.startsWith(' ') ? rawVal.slice(1) : rawVal;
            if (field === 'event') eventType = val;
            else if (field === 'data') pushDataLine(val);
          } else if (ctx.oldStream && isOld()) {
            ctx.oldStream.signsOfLife += 1;
            if (ctx.oldStream.signsOfLife === 2) endOldStream(ctx);
          }
          nl = buffer.indexOf('\n');
        }
        if (buffer.length > MAX_SSE_BUFFER_CHARS) {
          limitTripped = true;
          throw new Error('SSE line buffer exceeded 4 MiB limit');
        }
      }
    } catch (err) {
      streamErrorReason = err instanceof Error ? err.message : String(err);
    } finally {
      if (silenceTimer) clearInterval(silenceTimer);
      if (!abort.signal.aborted) {
        try { abort.abort(); } catch { /* ignore */ }
      }
      try { await reader.cancel(); } catch { /* ignore */ }
      try { reader.releaseLock(); } catch { /* ignore */ }
      if (isOld()) endOldStream(ctx);
      const wasCurrent = ctx.sseAbort === abort;
      if (wasCurrent) {
        ctx.sseAbort = null;
        ctx.snapshotResyncInFlight = false;
      }
      if (wasCurrent && !ctx.closed) {
        const failureReason = streamErrorReason ?? 'SSE stream ended';
        // Preserve exponential backoff on limit errors or immediate EOF with no valid frames;
        // reset only if a clean long-lived stream stayed healthy without hitting a limit error.
        if (!limitTripped && (receivedValidFrame || Date.now() - openedAt >= 2_000)) {
          ctx.reconnectAttempt = 0;
        } else if (limitTripped && ctx.reconnectAttempt === 0) {
          ctx.reconnectAttempt = 1;
        }
        const shouldMarkRouteFailed = streamRoute !== null
          && (transportLabel !== 'relay' || ctx.relayTunnel !== null);
        if (shouldMarkRouteFailed) {
          ctx.routeSelector.markFailed(getRouteKey(streamRoute), {
            reason: failureReason,
            environmentId: ctx.environmentId,
          });
        }
        if (transportLabel === 'relay') {
          detachRelayTunnel(ctx, 'sse-ended');
        }
        if (ctx.options.reconnect === false) {
          ctx.setState({
            ...ctx.state,
            connection: 'disconnected',
            ...(streamErrorReason ? { lastError: streamErrorReason } : {}),
          });
        } else {
          if (streamErrorReason) {
            ctx.setState({ ...ctx.state, lastError: streamErrorReason });
          }
          if (transportLabel === 'relay' || ctx.hasMultiRouteOrRelay()) {
            ctx.scheduleMultiRouteReconnect();
          } else {
            scheduleSseReconnect(ctx);
          }
        }
      }
    }
  })();
}

export function scheduleSseReconnect(ctx: ClientTransportContext): void {
  if (ctx.closed || ctx.options.reconnect === false) return;
  if (ctx.reconnectTimer) {
    clearTimeout(ctx.reconnectTimer);
    ctx.reconnectTimer = null;
  }
  ctx.setState({ ...ctx.state, connection: 'reconnecting' });
  const delay = computeReconnectDelayMs(ctx);
  ctx.reconnectAttempt += 1;
  const scheduledGen = ctx.connectGen;
  ctx.reconnectTimer = setTimeout(() => {
    ctx.reconnectTimer = null;
    if (ctx.closed || ctx.connectGen !== scheduledGen) return;
    const expectedGen = ctx.connectGen;
    void connectSse(ctx).catch((err) => {
      if (ctx.closed || ctx.connectGen !== expectedGen) return;
      ctx.setState({
        ...ctx.state,
        connection: 'disconnected',
        lastError: err instanceof Error ? err.message : String(err),
      });
      scheduleSseReconnect(ctx);
    });
  }, delay);
  unrefTimer(ctx.reconnectTimer);
}
