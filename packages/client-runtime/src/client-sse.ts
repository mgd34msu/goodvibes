import type { EventEnvelope, ShellSnapshot } from '@goodvibes/contracts';
import { removalIn } from './device-removed.ts';
import { unrefTimer } from './runtime-helpers.ts';
import {
  hasBrowserWindow,
  resolveFetchImpl,
} from './mobile-adapter.ts';
import {
  asNotConnected,
  fromService,
  isNotReached,
  NotConnectedError,
  NotReachedError,
  SignInRefusedError,
  SOMETHING_ELSE,
  StillStartingError,
} from './connection-errors.ts';
import { deriveHttpBaseUrl, getRouteKey, type ClientRoute } from './routes.ts';
import { shareHeaders } from './share-sign-in.ts';
import {
  buildRelativeSsePath,
  computeReconnectDelayMs,
  decodeIncomingWirePayload,
  detachRelayTunnel,
  endOldStream,
  WEBSOCKET_MAX_MESSAGE_CHARS,
  type ActiveClientTransport,
  type ClientTransportContext,
} from './ws-framing.ts';

const streamFetch = ({ options }: ClientTransportContext): ((url: string, init: RequestInit) => Promise<Response>) => (
  options.eventStreams?.open ?? resolveFetchImpl(options.fetchImpl)
);

function buildSseUrl(ctx: ClientTransportContext): string {
  const base = ctx.resolveCurrentHttpBaseUrl();
  return `${base}${buildRelativeSsePath(ctx.options, ctx.state.cursor)}`;
}

/** Said by GoodVibes while it stops, or by a proxy in front of it when it isn't there or has too much to do. */
const isAway = (status: number): boolean => status === 408 || status === 429 || (status >= 502 && status <= 504) || (status >= 520 && status <= 530);

/** Why the service lets nobody in with that answer. While GoodVibes gets ready to start, it says itself what it is doing. */
export async function whyNotLetIn(ctx: ClientTransportContext, connectGen: number, res: Response): Promise<NotConnectedError> {
  const { status } = res;
  const cause = new Error(`It was answered with HTTP ${status}`);
  if (status === 401) {
    const removal = await removalIn(res);
    if (removal) ctx.endAsRemoved(removal, connectGen);
    return removal ?? new SignInRefusedError(cause);
  }
  const { ok, code, message } = Object(await res.json().catch(() => undefined)) as { readonly ok?: unknown; readonly code?: unknown; readonly message?: unknown };
  const said = ok === false && typeof message === 'string' ? message : undefined;
  if (said !== undefined && code === 'STARTING') return new StillStartingError(said, cause);
  if (isAway(status)) return new NotReachedError(cause);
  if (status >= 500) return new NotConnectedError('GoodVibes answers with an error and is tried again by itself', cause);
  return new NotConnectedError(said ?? SOMETHING_ELSE, cause);
}

/**
 * After a stream that did not open. When only the service was away, the next try begins with a socket again. A browser opens
 * no more than six streams to one address, for all its tabs: if each stayed with streams, the seventh would wait for good.
 */
export function goOnAfterNoStream(ctx: ClientTransportContext, why: unknown): void {
  const isServiceAway = isNotReached(why) || why instanceof StillStartingError;
  if (isServiceAway && ctx.options.transport === 'auto' && ctx.hasOpenedWsOnce) ctx.scheduleMultiRouteReconnect();
  else scheduleSseReconnect(ctx);
}

export async function dialSseRoute(
  ctx: ClientTransportContext,
  route: ClientRoute,
  signal: AbortSignal,
): Promise<{ readonly response: Response; readonly abort: AbortController }> {
  if (signal.aborted) {
    throw new Error('Aborted');
  }
  const { connectGen } = ctx;
  const base = deriveHttpBaseUrl(route.url, route.httpBaseUrl);
  if (!base) {
    throw new Error('SSE route is missing HTTP base URL');
  }
  const sseTargetUrl = `${base}${buildRelativeSsePath(ctx.options, ctx.state.cursor)}`;
  const abort = new AbortController();
  const onOuterAbort = (): void => {
    abort.abort(signal.reason ?? new Error('Aborted'));
  };
  signal.addEventListener('abort', onOuterAbort, { once: true });
  const headers: Record<string, string> = {
    Accept: 'text/event-stream',
    ...shareHeaders(ctx.options, base),
  };
  const routeToken = ctx.getTokenForRoute(route);
  if (routeToken) {
    headers['Authorization'] = `Bearer ${routeToken}`;
  }
  if (ctx.state.cursor > 0) {
    headers['Last-Event-ID'] = String(ctx.state.cursor);
  }
  try {
    ctx.askedAt = Date.now();
    const res = await fromService(streamFetch(ctx)(sseTargetUrl, {
      method: 'GET',
      headers,
      ...(hasBrowserWindow() ? { credentials: 'include' as RequestCredentials } : {}),
      signal: abort.signal,
    }), abort.signal);
    signal.removeEventListener('abort', onOuterAbort);
    if (signal.aborted) {
      await res.body?.cancel().catch(() => {});
      abort.abort();
      throw new Error('Aborted');
    }
    if (!res.ok || !res.body) {
      const why = await whyNotLetIn(ctx, connectGen, res);
      abort.abort();
      throw why;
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
  const fetchFn = override?.fetchFn ?? streamFetch(ctx);
  const sseTargetUrl = override?.sseUrl ?? buildSseUrl(ctx);
  const transportLabel = override?.transportLabel ?? 'sse';
  const abort = new AbortController();
  ctx.sseAbort = abort;
  const headers: Record<string, string> = {
    Accept: 'text/event-stream',
    ...shareHeaders(ctx.options, ctx.resolveCurrentHttpBaseUrl()),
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
    ctx.askedAt = Date.now();
    res = await fromService(fetchFn(sseTargetUrl, {
      method: 'GET',
      headers,
      ...(hasBrowserWindow() && transportLabel !== 'relay' ? { credentials: 'include' as RequestCredentials } : {}),
      signal: abort.signal,
    }), abort.signal);
    if (ctx.closed || ctx.disposed || ctx.connectGen !== startGen || ctx.sseAbort !== abort) {
      await res.body?.cancel().catch(() => {});
      try { abort.abort(); } catch { /* ignore */ }
      throw new Error('SSE connection aborted');
    }
    if (!res.ok || !res.body) {
      const why = await whyNotLetIn(ctx, startGen, res);
      try { abort.abort(); } catch { /* ignore */ }
      throw why;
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
        lastError: asNotConnected(err),
      });
    }
    throw err;
  }

  startSseStreamLoop(ctx, res, abort, transportLabel, streamRoute);
}

/** Opens the stream once more, over the connection there is now, and lets it take over from the one that is read. */
async function moveStream(ctx: ClientTransportContext, before: AbortController, route: ClientRoute): Promise<void> {
  const isCurrent = (): boolean => !ctx.closed && ctx.sseAbort === before;
  if (!isCurrent()) return;
  ctx.cameOnce.eventIds.clear();
  ctx.cameOnce.both = true;
  try {
    const { response, abort } = await dialSseRoute(ctx, route, before.signal);
    if (isCurrent()) startSseStreamLoop(ctx, response, abort, 'sse', route, before);
    else abort.abort();
  } finally {
    if (!ctx.oldStream) ctx.cameOnce.both = false;
  }
}

/** @param before the stream that this one takes over from */
export function startSseStreamLoop(
  ctx: ClientTransportContext,
  res: Response,
  abort: AbortController,
  transportLabel: ActiveClientTransport,
  streamRoute: ClientRoute | null = ctx.activeRoute,
  before?: AbortController,
): void {
  endOldStream(ctx);
  if (before) {
    ctx.oldStream = { abort: before, afterSeq: ctx.state.cursor, signsOfLife: 0 };
    ctx.cameOnce.both = true;
    ctx.sseAbort = abort;
  }
  const stopMoving = transportLabel === 'sse' && streamRoute
    ? ctx.options.eventStreams?.onMove(() => { moveStream(ctx, abort, streamRoute).catch(() => {}); })
    : undefined;
  /** Whether the stream is still read, though a socket or a newer stream has taken over from it. */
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
    /** The pieces of a line whose end has not come yet. */
    let line: string[] = [];
    let eventType = 'message';
    let eventId = 0;
    let dataLines: string[] = [];
    /** How long the event is so far. */
    let eventChars = 0;
    /** The event can't be taken in. Only its end is still looked for. */
    let isTooLarge = false;
    let receivedValidFrame = false;
    let streamError: NotConnectedError | undefined;
    let limitTripped = false;
    const markStreamHealthy = (): void => {
      if (receivedValidFrame) return;
      receivedValidFrame = true;
      ctx.reconnectAttempt = 0;
      if (streamRoute) {
        ctx.routeSelector.markHealthy(getRouteKey(streamRoute), ctx.environmentId);
      }
    };
    const flushBlock = (): void => {
      const type = eventType;
      const seq = eventId;
      const lines = dataLines;
      const wasTooLarge = isTooLarge;
      eventType = 'message';
      eventId = 0;
      dataLines = [];
      eventChars = 0;
      isTooLarge = false;
      if (!isRead() || (lines.length === 0 && !wasTooLarge)) return;
      // What took over from an old stream has everything with a number
      const canBeSkipped = !isOld() && (type === 'event' || type === 'message');
      if (wasTooLarge) {
        if (type === 'snapshot' && !isOld()) {
          limitTripped = true;
          throw new NotConnectedError('The list of your chats is too large to be read here');
        }
        if (canBeSkipped) ctx.skipEvent(seq);
        return;
      }
      const payload = lines.join('\n');
      try {
        const parsed = decodeIncomingWirePayload(ctx.options.compact, JSON.parse(payload) as unknown);
        if (isOld()) {
          const { seq: oldSeq } = parsed as EventEnvelope;
          if (type !== 'event' || oldSeq > (ctx.oldStream?.afterSeq ?? 0)) endOldStream(ctx);
          else if (oldSeq === 0) ctx.handleFrame({ kind: 'event', envelope: parsed as EventEnvelope });
        } else if (type === 'snapshot') {
          // From here on it has everything, and what an older one still brings belongs to before
          endOldStream(ctx);
          markStreamHealthy();
          ctx.handleFrame({ kind: 'snapshot', snapshot: parsed as ShellSnapshot });
        } else if (type === 'gap') {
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
        } else if (type === 'event' || type === 'message') {
          markStreamHealthy();
          ctx.handleFrame({ kind: 'event', envelope: parsed as EventEnvelope });
        }
      } catch {
        // A malformed or excessively nested payload
        if (canBeSkipped) ctx.skipEvent(seq);
      }
    };
    const addToLine = (piece: string): void => {
      eventChars += piece.length;
      if (!isTooLarge && eventChars > WEBSOCKET_MAX_MESSAGE_CHARS) {
        isTooLarge = true;
        dataLines = [];
        line = [];
      }
      // Of what can't be taken in enough is kept to tell it from the empty line at the end
      line.push(isTooLarge ? piece.slice(0, 2) : piece);
    };
    const endLine = (): void => {
      const rawLine = line.join('').replace(/\r$/, '');
      line = [];
      if (rawLine === '') {
        flushBlock();
      } else if (!rawLine.startsWith(':')) {
        const colon = rawLine.indexOf(':');
        const field = colon === -1 ? rawLine : rawLine.slice(0, colon);
        const rawVal = colon === -1 ? '' : rawLine.slice(colon + 1);
        const val = rawVal.startsWith(' ') ? rawVal.slice(1) : rawVal;
        if (field === 'event') eventType = val;
        else if (field === 'id') eventId = Number(val) || 0;
        else if (field === 'data') dataLines.push(val);
      } else if (ctx.oldStream && isOld()) {
        ctx.oldStream.signsOfLife += 1;
        if (ctx.oldStream.signsOfLife === 2) endOldStream(ctx);
      }
    };
    const takeText = (text: string): void => {
      let from = 0;
      for (let end = text.indexOf('\n'); end !== -1 && isRead(); end = text.indexOf('\n', from)) {
        addToLine(text.slice(from, end));
        endLine();
        from = end + 1;
      }
      if (from < text.length) addToLine(text.slice(from));
    };

    try {
      while (isRead()) {
        const chunk = await reader.read();
        lastChunkAt = Date.now();
        if (chunk.done) {
          takeText(decoder.decode());
          if (line.length > 0) endLine();
          flushBlock();
          break;
        }
        takeText(decoder.decode(chunk.value, { stream: true }));
      }
    } catch (err) {
      streamError = asNotConnected(err);
    } finally {
      stopMoving?.();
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
            reason: streamError?.message ?? 'SSE stream ended',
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
            ...(streamError ? { lastError: streamError } : {}),
          });
        } else {
          if (streamError) {
            ctx.setState({ ...ctx.state, lastError: streamError });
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
        lastError: asNotConnected(err),
      });
      goOnAfterNoStream(ctx, err);
    });
  }, delay);
  unrefTimer(ctx.reconnectTimer);
}
