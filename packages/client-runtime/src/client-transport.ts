import type { WsClientFrame, WsServerFrame } from '@goodvibes/contracts';
import { DEVICE_REMOVED } from '@goodvibes/contracts/device-removed';
import { addressRefusalIn, askNothing } from './refused-origin.ts';
import { askWhyRefused, DeviceRemovedError, removalIn, removalSaidIn, saidIn } from './device-removed.ts';
import { StepQueue } from './incremental-work.ts';
import { unrefTimer } from './runtime-helpers.ts';
import {
  WS_READY_STATE_CONNECTING,
  WS_READY_STATE_OPEN,
  getBrowserOrigin,
  hasBrowserWindow,
  resolveFetchImpl,
  resolveWebSocketCtor,
} from './mobile-adapter.ts';
import {
  adoptConnectedSse,
  connectSse,
  dialSseRoute,
  goOnAfterNoStream,
  scheduleSseReconnect,
  whyNotLetIn,
} from './client-sse.ts';
import { asNotConnected, fromService, mostTelling, NOT_REACHED, NotConnectedError, NotReachedError } from './connection-errors.ts';
import {
  relayDialer,
  validateClientRelayUrl,
  type ClientRelayDialOptions,
  type RelayTunnelConnection,
} from './relay-client.ts';
import {
  DEFAULT_RESUME_REPLACEMENT_AFTER_MS,
  createDefaultResumeRaceTimer,
  deriveHttpBaseUrl,
  getRouteKey,
  type ClientRoute,
} from './routes.ts';
import { shareSubprotocols } from './share-sign-in.ts';
import { tellReads } from './socket-read-acks.ts';
import {
  buildRelativeSsePath,
  computeReconnectDelayMs,
  decodeIncomingWirePayload,
  detachRelayTunnel,
  endOldStream,
  eventSeqIn,
  reassembleIncomingWsMessage,
  stopHeartbeat,
  withWireParams,
  type ClientTransportContext,
  type PendingMessages,
} from './ws-framing.ts';

function buildWsUrl(ctx: ClientTransportContext): string {
  // Never embed bearer tokens in URL query strings (prevents leakage into logs/history/diagnostics)
  return withWireParams(ctx.options, ctx.resolveCurrentWsUrl());
}

export function resolvePendingPongWaiters(ctx: ClientTransportContext, alive: boolean): void {
  if (ctx.pendingPongWaiters.size === 0) return;
  const waiters = [...ctx.pendingPongWaiters];
  ctx.pendingPongWaiters.clear();
  for (const notify of waiters) {
    try {
      notify(alive);
    } catch {
      // isolate waiter errors
    }
  }
}

/** How long the relay may take to answer. Even a slow line brings one piece of a larger message in less. */
const RELAY_ANSWER_MS = 20_000;

/**
 * Asks the relay for an answer and gives the line up when nothing comes back: a line can die without closing. Anything
 * received counts as an answer, and so do bytes still leaving this device, since on a slow line the question waits behind them.
 */
export function checkRelayLine(ctx: ClientTransportContext, tunnel: RelayTunnelConnection): void {
  if (ctx.relayCheckTimer !== null || ctx.relayTunnel !== tunnel || !tunnel.isConnected) return;
  const askedAt = Date.now();
  let leaving = tunnel.bufferedAmount ?? 0;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const lookLater = (): void => {
    timer = setTimeout(look, RELAY_ANSWER_MS);
    ctx.relayCheckTimer = timer;
    unrefTimer(timer);
  };
  const look = (): void => {
    ctx.relayCheckTimer = null;
    if (ctx.relayTunnel !== tunnel || (tunnel.lastReceivedAt ?? 0) > askedAt) return;
    const left = tunnel.bufferedAmount ?? 0;
    if (left < leaving) {
      leaving = left;
      lookLater();
      return;
    }
    tunnel.close('no-answer');
  };
  lookLater();
  void tunnel.ping().then(() => {
    if (timer === null || ctx.relayCheckTimer !== timer) return;
    clearTimeout(timer);
    ctx.relayCheckTimer = null;
  }, () => {});
}

function startRelayHeartbeat(ctx: ClientTransportContext, tunnel: RelayTunnelConnection): void {
  stopHeartbeat(ctx);
  const interval = ctx.options.heartbeatIntervalMs ?? 25_000;
  if (interval <= 0) return;
  ctx.heartbeatTimer = setInterval(() => checkRelayLine(ctx, tunnel), interval);
  unrefTimer(ctx.heartbeatTimer);
}

export function startHeartbeat(ctx: ClientTransportContext, ws: WebSocket): void {
  stopHeartbeat(ctx);
  const interval = ctx.options.heartbeatIntervalMs ?? 25_000;
  if (interval <= 0) return;
  ctx.lastHeardAt = Date.now();
  let leaving = 0;
  ctx.heartbeatTimer = setInterval(() => {
    if (ctx.ws !== ws) {
      stopHeartbeat(ctx);
      return;
    }
    if (ws.readyState !== WS_READY_STATE_OPEN) {
      stopHeartbeat(ctx);
      ctx.ws = null;
      ctx.snapshotResyncInFlight = false;
      resolvePendingPongWaiters(ctx, false);
      for (const p of ctx.pendingRpc.values()) {
        p.reject(new NotReachedError());
      }
      ctx.pendingRpc.clear();
      if (ctx.closed || ctx.options.reconnect === false) {
        ctx.setState({ ...ctx.state, connection: 'disconnected' });
        return;
      }
      if (ctx.activeRoute) {
        ctx.routeSelector.markFailed(getRouteKey(ctx.activeRoute), {
          reason: NOT_REACHED,
          environmentId: ctx.environmentId,
        });
      }
      if (ctx.hasMultiRouteOrRelay()) {
        scheduleMultiRouteReconnect(ctx);
      } else {
        ctx.setState({ ...ctx.state, connection: 'reconnecting' });
        const delay = computeReconnectDelayMs(ctx);
        ctx.reconnectAttempt += 1;
        const expectedGen = ctx.connectGen;
        ctx.reconnectTimer = setTimeout(() => {
          ctx.reconnectTimer = null;
          if (ctx.closed || ctx.connectGen !== expectedGen) return;
          openSocket(ctx);
        }, delay);
        unrefTimer(ctx.reconnectTimer);
      }
      return;
    }
    // On a slow line the question waits behind a large message that is still leaving
    if (ws.bufferedAmount < leaving) ctx.lastHeardAt = Date.now();
    leaving = ws.bufferedAmount;
    if (Date.now() - ctx.lastHeardAt > interval * 2.5) {
      try { ws.close(); } catch { /* ignore */ }
      return;
    }
    try {
      ctx.sendFrame({ kind: 'ping', ts: Date.now() });
    } catch {
      // close handler will drive reconnect
    }
  }, interval);
  unrefTimer(ctx.heartbeatTimer);
}

export function cleanupActiveTransport(
  ctx: ClientTransportContext,
  openReason = 'Transport replaced',
  rpcReason = openReason,
): void {
  ctx.connectGen += 1;
  ctx.snapshotResyncInFlight = false;
  if (ctx.activeRaceAbort) {
    const abortRace = ctx.activeRaceAbort;
    ctx.activeRaceAbort = null;
    abortRace(openReason);
  }
  stopHeartbeat(ctx);
  if (ctx.reconnectTimer) {
    clearTimeout(ctx.reconnectTimer);
    ctx.reconnectTimer = null;
  }
  if (ctx.sseAbort) {
    try { ctx.sseAbort.abort(); } catch { /* ignore */ }
    ctx.sseAbort = null;
  }
  endOldStream(ctx);
  if (ctx.ws) {
    const prev = ctx.ws;
    ctx.ws = null;
    try { prev.close(); } catch { /* ignore */ }
  }
  detachRelayTunnel(ctx, 'cleanup');
  if (ctx.closed) {
    for (const tunnel of ctx.leftTunnels) tunnel.close('cleanup');
  }
  resolvePendingPongWaiters(ctx, false);
  if (ctx.openReject) {
    const rej = ctx.openReject;
    ctx.openResolve = null;
    ctx.openReject = null;
    rej(new Error(openReason));
  }
  if (ctx.pendingRpc.size > 0) {
    const pending = [...ctx.pendingRpc.values()];
    ctx.pendingRpc.clear();
    for (const p of pending) {
      p.reject(new Error(rpcReason));
    }
  }
}

export function resolveRelayDialOptions(ctx: ClientTransportContext, route: ClientRoute): ClientRelayDialOptions {
  const routeRelay = route.relay;
  const baseRelay = ctx.isRouteAllowedForCredentials(route) ? ctx.relayOptions : undefined;
  const rendezvousId = routeRelay?.rendezvousId ?? baseRelay?.rendezvousId;
  const daemonStaticPub = routeRelay?.daemonStaticPub ?? baseRelay?.daemonStaticPub;
  const relayCode = routeRelay?.relayCode ?? baseRelay?.relayCode;
  const cipherSuite = routeRelay?.cipherSuite ?? baseRelay?.cipherSuite;
  const keyAgreement = routeRelay?.keyAgreement ?? baseRelay?.keyAgreement;
  const handshakeTimeoutMs = routeRelay?.handshakeTimeoutMs ?? baseRelay?.handshakeTimeoutMs;
  const rawRelayUrl = route.url || baseRelay?.relayUrl || '';
  if (!rawRelayUrl) {
    throw new Error('Relay route is missing relayUrl');
  }
  const relayUrl = validateClientRelayUrl(rawRelayUrl).toString();
  if (!rendezvousId || !daemonStaticPub) {
    throw new Error('Relay route requires rendezvousId and daemonStaticPub');
  }
  return {
    relayUrl,
    rendezvousId,
    daemonStaticPub,
    ...(relayCode !== undefined ? { relayCode } : {}),
    ...(cipherSuite !== undefined ? { cipherSuite } : {}),
    ...(keyAgreement !== undefined ? { keyAgreement } : {}),
    ...(handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs } : {}),
    ...(baseRelay?.maxBufferedStreamBytes !== undefined ? { maxBufferedStreamBytes: baseRelay.maxBufferedStreamBytes } : {}),
    ...(ctx.options.webSocketImpl ? { webSocketImpl: ctx.options.webSocketImpl } : {}),
    ...(baseRelay?.socketFactory ? { socketFactory: baseRelay.socketFactory } : {}),
  };
}

export function attachRelayTunnel(
  ctx: ClientTransportContext,
  tunnel: RelayTunnelConnection,
  route: ClientRoute,
): void {
  detachRelayTunnel(ctx, 'replaced');
  ctx.relayTunnel = tunnel;
  ctx.activeRoute = route;
  ctx.activeTransport = 'relay';
  startRelayHeartbeat(ctx, tunnel);
  ctx.relayCloseUnsub = tunnel.onClose((err) => {
    if (ctx.relayTunnel !== tunnel) return;
    stopHeartbeat(ctx);
    ctx.relayTunnel = null;
    ctx.relayCloseUnsub = null;
    const hadActiveSse = ctx.sseAbort !== null;
    if (ctx.sseAbort) {
      // Keep ctx.sseAbort assigned until startSseStreamLoop() / connectSse() observes
      // wasCurrent === true and drives the disconnect / reconnect transition cleanly.
      try { ctx.sseAbort.abort(); } catch { /* ignore */ }
    }
    if (!ctx.closed) {
      ctx.routeSelector.markFailed(getRouteKey(route), {
        reason: err?.message ?? 'relay-closed',
        environmentId: ctx.environmentId,
      });
      if (!hadActiveSse && ctx.state.connection === 'connected') {
        if (ctx.options.reconnect === false) {
          ctx.setState({
            ...ctx.state,
            connection: 'disconnected',
            ...(err ? { lastError: asNotConnected(err) } : {}),
          });
        } else {
          scheduleMultiRouteReconnect(ctx);
        }
      }
    }
  });
}

/**
 * Until when the browser needs no other session at an address. Who dials again and again keeps this: every session opened
 * there ends the oldest of the device, and with it a page that uses that.
 */
export type SessionsUntil = Map<string, number>;

/** A session is good for the next dials during half of its time. */
async function sessionGoodUntil(res: Response): Promise<number> {
  const { expiresAt } = (await res.json().catch(() => ({}))) as { readonly expiresAt?: unknown };
  const now = Date.now();
  return typeof expiresAt === 'number' ? now + (expiresAt - now) / 2 : now;
}

/** Says why the browser got no sign-in for the next time the page is loaded; undefined when it got one. */
function noteSignIn(ctx: ClientTransportContext, problem: string | undefined, connectGen: number): void {
  if (ctx.closed || ctx.disposed || ctx.connectGen !== connectGen || ctx.state.signInProblem === problem) return;
  ctx.setState({ ...ctx.state, signInProblem: problem });
}

async function prepareBrowserWsProtocols(
  ctx: ClientTransportContext,
  route?: ClientRoute,
  signal?: AbortSignal,
  sessionsUntil?: SessionsUntil,
): Promise<string[] | undefined> {
  const effectiveRoute = route ?? ctx.activeRoute;
  const routeToken = ctx.getTokenForRoute(effectiveRoute);
  const winOrigin = getBrowserOrigin();
  if (!winOrigin || !routeToken) return undefined;
  if (signal?.aborted) return undefined;
  if (effectiveRoute?.kind === 'relay') return undefined;
  const { connectGen } = ctx;
  const fetchFn = resolveFetchImpl(ctx.options.fetchImpl);
  let base: string;
  try {
    base = route
      ? deriveHttpBaseUrl(route.url, route.httpBaseUrl)
      : ctx.resolveCurrentHttpBaseUrl();
  } catch {
    return undefined;
  }
  if (!base) return undefined;
  let isSameOrigin = false;
  try {
    if (winOrigin !== 'null') {
      isSameOrigin = new URL(base).origin === winOrigin;
    }
  } catch {
    isSameOrigin = false;
  }
  const authHeaders: Record<string, string> = {
    Authorization: `Bearer ${routeToken}`,
  };
  let isUnanswered = false;
  if (isSameOrigin) {
    if ((sessionsUntil?.get(base) ?? 0) > Date.now()) return undefined;
    const ask = (): Promise<Response> => fetchFn(`${base}/api/browser-session`, {
      method: 'POST',
      headers: authHeaders,
      credentials: 'include',
      ...(signal ? { signal } : {}),
    });
    try {
      // What is asked first after the network has changed is often lost.
      const res = await ask().catch((err: unknown) => {
        if (signal?.aborted) throw err;
        return ask();
      });
      if (res.ok) {
        if (sessionsUntil) sessionsUntil.set(base, await sessionGoodUntil(res));
        ctx.noteAddress(undefined, connectGen);
        noteSignIn(ctx, undefined, connectGen);
        return undefined;
      }
      const text = await res.text().catch(() => '');
      const removal = removalSaidIn(res.status, text);
      if (removal) {
        ctx.endAsRemoved(removal, connectGen);
        return undefined;
      }
      const refusal = addressRefusalIn(res.status, text);
      if (refusal !== undefined) {
        ctx.noteAddress(refusal, connectGen);
        return undefined;
      }
      // Whose key is refused gets no connection with it, and hears that
      if (res.status !== 401) noteSignIn(ctx, String(saidIn(text).message ?? `HTTP ${res.status}`), connectGen);
    } catch {
      if (signal?.aborted) return undefined;
      // Fall through to single-use WS ticket if browser-session exchange failed
      isUnanswered = true;
    }
  }
  if (signal?.aborted) return undefined;
  try {
    const res = await fetchFn(`${base}/api/ws-ticket`, {
      method: 'POST',
      headers: authHeaders,
      ...(signal ? { signal } : {}),
    });
    if (res.ok) {
      // GoodVibes is there, so it is not just out of reach at this address, with a relay in its place.
      if (isUnanswered) noteSignIn(ctx, 'No answer came', connectGen);
      const parsed = (await res.json().catch(() => null)) as { ok?: boolean; ticket?: string } | null;
      if (parsed?.ok && typeof parsed.ticket === 'string' && parsed.ticket.length > 0) {
        return ['goodvibes-v4', `gv-ticket.${parsed.ticket}`];
      }
    } else {
      const removal = await removalIn(res);
      if (removal) ctx.endAsRemoved(removal, connectGen);
    }
  } catch {
    // Fall back cleanly to plain WS / SSE fallback
  }
  return undefined;
}

/**
 * After a socket that did not open, Firefox holds back the next ones to that address, each time for longer and up to a minute,
 * and says nothing about it. It never does that with a request. So the service is asked with one, until it answers, and
 * what it says about not letting anybody in counts as the reason why there is no socket.
 */
async function askBeforeSocket(ctx: ClientTransportContext, route: ClientRoute | null, base: string, signal: AbortSignal): Promise<void> {
  if (!ctx.hasSocketFailed || !hasBrowserWindow()) return;
  const { connectGen } = ctx;
  const answer = await fromService(askNothing(ctx, route, base, signal), signal);
  if (answer.status === 401 || answer.status >= 500) throw await whyNotLetIn(ctx, connectGen, answer);
  await answer.text();
}

/** After a socket that did not open, which gives no reason. Where a stream is tried next, that one tells. */
function askIfRemoved(ctx: ClientTransportContext, route: ClientRoute | null): void {
  const token = ctx.getTokenForRoute(route);
  if (!route || !token || ctx.options.transport === 'auto' || hasBrowserWindow()) return;
  const { connectGen } = ctx;
  askWhyRefused(resolveFetchImpl(ctx.options.fetchImpl), deriveHttpBaseUrl(route.url, route.httpBaseUrl), token)
    .then(({ removal }) => { if (removal) ctx.endAsRemoved(removal, connectGen); }, () => undefined);
}

/** Why a socket could not even be begun. */
const whyNoSocket = (err: unknown): NotConnectedError => (err instanceof Error && err.name === 'SecurityError'
  ? new NotConnectedError("This browser doesn't let this page connect to that address", err)
  : asNotConnected(err));

function createWebSocketWithHeaders(
  WsCtor: typeof WebSocket,
  url: string,
  headers: Record<string, string>,
): WebSocket {
  return Reflect.construct(WsCtor, [url, { headers }]) as WebSocket;
}

export async function dialWsRoute(
  ctx: ClientTransportContext,
  route: ClientRoute,
  signal: AbortSignal,
  sessionsUntil?: SessionsUntil,
): Promise<WebSocket> {
  if (signal.aborted) {
    throw new Error('WebSocket dial aborted');
  }
  const routeToken = ctx.getTokenForRoute(route);
  let protocols: string[] | undefined;
  if (hasBrowserWindow() && (routeToken || ctx.hasSocketFailed)) {
    const preAuthTimeoutMs = ctx.options.preAuthTimeoutMs ?? 15_000;
    const preAuthSignal = preAuthTimeoutMs > 0
      ? AbortSignal.any([signal, AbortSignal.timeout(preAuthTimeoutMs)])
      : signal;
    [protocols] = await Promise.all([
      prepareBrowserWsProtocols(ctx, route, preAuthSignal, sessionsUntil).catch(() => undefined),
      askBeforeSocket(ctx, route, deriveHttpBaseUrl(route.url, route.httpBaseUrl), preAuthSignal),
    ]);
  }
  if (signal.aborted) {
    throw new Error('WebSocket dial aborted');
  }
  const WsCtor = resolveWebSocketCtor(ctx.options.webSocketImpl);
  const targetUrl = withWireParams(ctx.options, route.url);
  return new Promise<WebSocket>((resolve, reject) => {
    let settled = false;
    let ws: WebSocket;
    try {
      protocols ??= shareSubprotocols(ctx.options, deriveHttpBaseUrl(route.url, route.httpBaseUrl));
      ws = routeToken && !hasBrowserWindow()
        ? createWebSocketWithHeaders(WsCtor, targetUrl, { Authorization: `Bearer ${routeToken}` })
        : protocols && protocols.length > 0
          ? new WsCtor(targetUrl, protocols)
          : new WsCtor(targetUrl);
      tellReads(ws);
    } catch (err) {
      reject(whyNoSocket(err));
      return;
    }

    const cleanup = (): void => {
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      cleanup();
      try { ws.close(); } catch { /* ignore */ }
      reject(new Error('WebSocket dial aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });

    ws.addEventListener('open', () => {
      ctx.hasSocketFailed = false;
      if (settled) {
        try { ws.close(); } catch { /* ignore */ }
        return;
      }
      settled = true;
      cleanup();
      resolve(ws);
    }, { once: true });
    ws.addEventListener('error', () => {
      if (settled) return;
      settled = true;
      ctx.hasSocketFailed = true;
      cleanup();
      askIfRemoved(ctx, route);
      reject(new NotReachedError(new Error(`WebSocket failed to open (${route.url})`)));
    }, { once: true });
    ws.addEventListener('close', () => {
      if (settled) return;
      settled = true;
      ctx.hasSocketFailed = true;
      cleanup();
      reject(new NotReachedError(new Error(`WebSocket closed before open (${route.url})`)));
    }, { once: true });
  });
}

/** Takes in what the connection's socket brings, one after the other, and calls `onClosed` when it has ended behind the last of it. */
function takeMessages(ctx: ClientTransportContext, ws: WebSocket, onClosed: () => void): void {
  const pending: PendingMessages = new Map();
  /** The pieces of a long message, which arrive many at once, and whatever comes behind them. */
  const arrived = new StepQueue();
  let pieces = 0;
  ctx.larger = () => ({ pieces, isUnfinished: pending.size > 0 || arrived.isBusy });
  const take = (raw: string): void => {
    if (ctx.ws !== ws) return;
    const frame = reassembleIncomingWsMessage(pending, raw);
    if (!frame || typeof frame !== 'object') return;
    try {
      ctx.handleFrame(decodeIncomingWirePayload(ctx.options.compact, frame) as WsServerFrame);
    } catch {
      // A malformed or excessively nested server frame. The listener never throws.
      ctx.skipEvent(eventSeqIn(frame));
    }
  };
  ws.addEventListener('message', (ev) => {
    if (ctx.ws !== ws) return;
    ctx.lastHeardAt = Date.now();
    const raw = typeof ev.data === 'string' ? ev.data : '';
    if (!raw) return;
    const isPiece = raw.startsWith('{"type":"chunk"');
    if (isPiece) pieces += 1;
    if (arrived.isBusy || isPiece) arrived.add(() => take(raw));
    else take(raw);
  });
  const end = (): void => {
    if (ctx.ws === ws) onClosed();
  };
  ws.addEventListener('close', ({ reason }) => {
    if (reason === DEVICE_REMOVED && ctx.ws === ws) ctx.endAsRemoved(new DeviceRemovedError(ctx.state.serviceId), ctx.connectGen);
    if (arrived.isBusy) arrived.add(end);
    else end();
  });
}

/** Asks for the events after the last one that is here. */
export function subscribeFrame(ctx: ClientTransportContext): WsClientFrame {
  ctx.askedAt = Date.now();
  return {
    kind: 'subscribe',
    ...(ctx.options.sessionId ? { sessionId: ctx.options.sessionId } : {}),
    ...(ctx.options.domains && ctx.options.domains.length > 0 ? { domains: [...ctx.options.domains] } : {}),
    sinceSeq: ctx.state.cursor,
    readReports: true,
  };
}

/** Leaves the relay line to the calls and the old stream that go over it. It closes after the last of them. */
function leaveRelayTunnel(ctx: ClientTransportContext): void {
  const tunnel = ctx.relayTunnel;
  if (!tunnel) return;
  ctx.relayCloseUnsub?.();
  ctx.relayCloseUnsub = null;
  ctx.relayTunnel = null;
  stopHeartbeat(ctx);
  ctx.leftTunnels.add(tunnel);
  const stream = ctx.oldStream?.abort.signal;
  const streamEnded = stream && new Promise<void>((resolve) => {
    stream.addEventListener('abort', () => resolve(), { once: true });
  });
  void Promise.allSettled([...ctx.relayCalls, streamEnded]).then(() => {
    ctx.leftTunnels.delete(tunnel);
    tunnel.close('replaced-by-ws');
  });
}

/**
 * Makes an open socket the connection. `begun` when it brings the events already, beside the event stream: `goesOn` when
 * the service goes on there where the stream is, and not from a new beginning.
 */
export function adoptConnectedWebSocket(
  ctx: ClientTransportContext,
  ws: WebSocket,
  route: ClientRoute,
  begun?: { readonly goesOn: boolean },
): void {
  if (ws.readyState !== WS_READY_STATE_OPEN) {
    try { ws.close(); } catch { /* ignore */ }
    throw new Error(`WebSocket closed before adoption (${route.url})`);
  }
  endOldStream(ctx);
  if (ctx.sseAbort) {
    ctx.oldStream = { abort: ctx.sseAbort, afterSeq: ctx.state.cursor, signsOfLife: 0 };
    ctx.sseAbort = null;
    if (!begun?.goesOn) endOldStream(ctx);
  }
  leaveRelayTunnel(ctx);
  ctx.activeRoute = route;
  ctx.activeTransport = 'ws';
  ctx.ws = ws;
  takeMessages(ctx, ws, () => {
    ctx.ws = null;
    ctx.snapshotResyncInFlight = false;
    stopHeartbeat(ctx);
    resolvePendingPongWaiters(ctx, false);
    for (const p of ctx.pendingRpc.values()) {
      p.reject(new NotReachedError());
    }
    ctx.pendingRpc.clear();
    if (ctx.closed || ctx.options.reconnect === false) {
      ctx.setState({ ...ctx.state, connection: 'disconnected' });
      return;
    }
    ctx.routeSelector.markFailed(getRouteKey(route), {
      reason: NOT_REACHED,
      environmentId: ctx.environmentId,
    });
    scheduleMultiRouteReconnect(ctx);
  });
  ws.addEventListener('error', () => {
    if (ctx.ws !== ws) return;
    ctx.setState({ ...ctx.state, lastError: new NotReachedError() });
  });
  try {
    if (!begun) ctx.sendFrame(subscribeFrame(ctx));
  } catch (err) {
    if (ctx.ws === ws) {
      ctx.ws = null;
      ctx.snapshotResyncInFlight = false;
      stopHeartbeat(ctx);
    }
    try { ws.close(); } catch { /* ignore */ }
    const lastError = asNotConnected(err);
    if (!ctx.disposed) {
      ctx.setState({ ...ctx.state, connection: 'disconnected', lastError });
    }
    throw lastError;
  }
  if (ctx.ws !== ws || ctx.closed || ctx.disposed) return;
  ctx.hasOpenedWsOnce = true;
  ctx.reconnectAttempt = 0;
  ctx.routeSelector.markHealthy(getRouteKey(route), ctx.environmentId);
  startHeartbeat(ctx, ws);
  ctx.setState({ ...ctx.state, connection: 'connected', lastError: undefined, addressRefusal: undefined });
}

async function connectSpecificRoute(
  ctx: ClientTransportContext,
  route: ClientRoute,
  expectedGen: number,
): Promise<void> {
  if (ctx.closed || ctx.connectGen !== expectedGen) {
    throw new Error('Connection superseded');
  }
  ctx.activeRoute = route;
  if (route.kind === 'relay') {
    const dialOpts = resolveRelayDialOptions(ctx, route);
    const dialer = ctx.relayOptions?.dialer ?? relayDialer;
    ctx.setState({
      ...ctx.state,
      connection: ctx.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
    });
    const dialAbort = new AbortController();
    const abortThisDial = (): void => {
      dialAbort.abort(new Error('Connection superseded'));
    };
    const prevRaceAbort = ctx.activeRaceAbort;
    ctx.activeRaceAbort = abortThisDial;
    let tunnel: RelayTunnelConnection;
    try {
      tunnel = await dialer.dial(dialOpts, dialAbort.signal);
    } finally {
      if (ctx.activeRaceAbort === abortThisDial) {
        ctx.activeRaceAbort = prevRaceAbort;
      }
    }
    if (ctx.closed || ctx.connectGen !== expectedGen) {
      tunnel.close('superseded');
      throw new Error('Connection superseded');
    }
    attachRelayTunnel(ctx, tunnel, route);
    try {
      await connectSse(ctx, {
        fetchFn: (input, init) => tunnel.fetch(input, init),
        transportLabel: 'relay',
        sseUrl: buildRelativeSsePath(ctx.options, ctx.state.cursor),
      });
      if (ctx.closed || ctx.connectGen !== expectedGen) {
        throw new Error('Connection superseded');
      }
    } catch (err) {
      if (ctx.relayTunnel === tunnel) {
        detachRelayTunnel(ctx, 'sse-open-failed');
      }
      throw err;
    }
    return;
  }

  const mode = ctx.options.transport ?? 'ws';
  if (mode === 'sse') {
    ctx.activeTransport = 'sse';
    await connectSse(ctx);
    return;
  }

  ctx.activeTransport = 'ws';
  try {
    await new Promise<void>((resolve, reject) => {
      ctx.openResolve = resolve;
      ctx.openReject = reject;
      openSocket(ctx, true);
    });
  } catch (wsErr) {
    if (mode === 'auto' && !ctx.closed && ctx.connectGen === expectedGen) {
      ctx.activeTransport = 'sse';
      await connectSse(ctx);
      return;
    }
    throw wsErr;
  }
}

/** What a try that failed says. One that made way for another try says nothing, and the reason before it stays. */
const reasonIn = (err: unknown): { readonly lastError?: NotConnectedError } => (err instanceof NotConnectedError ? { lastError: err } : {});

export async function connectOrderedRoutes(ctx: ClientTransportContext): Promise<void> {
  const startGen = ctx.connectGen;
  let candidates = ctx.routeSelector.listOrderedCandidates({
    environmentId: ctx.environmentId,
    includeInCooldown: false,
  });
  if (candidates.length === 0) {
    candidates = ctx.routeSelector.listOrderedCandidates({
      environmentId: ctx.environmentId,
      includeInCooldown: true,
    });
  }
  if (candidates.length === 0) {
    throw new Error('No routes configured for GoodVibesClient');
  }

  // Single candidate or explicit SSE mode -> direct sequential dial
  if (candidates.length === 1 || (ctx.options.transport === 'sse' && candidates.every((c) => c.kind !== 'relay'))) {
    const failures: unknown[] = [];
    for (const candidate of candidates) {
      if (ctx.closed || ctx.connectGen !== startGen) {
        throw new Error('Superseded by disconnect or new connect() call');
      }
      try {
        await connectSpecificRoute(ctx, candidate, startGen);
        ctx.routeSelector.markHealthy(getRouteKey(candidate), ctx.environmentId);
        return;
      } catch (err) {
        failures.push(err);
        ctx.routeSelector.markFailed(getRouteKey(candidate), {
          reason: err instanceof Error ? err.message : String(err),
          environmentId: ctx.environmentId,
        });
      }
    }
    const lastError = mostTelling(failures);
    if (!ctx.closed && ctx.connectGen === startGen) {
      ctx.setState({ ...ctx.state, connection: 'disconnected', lastError });
    }
    throw lastError;
  }

  // Happy Eyeballs tiered race: direct routes get a head start in MultiRouteSelector tier order
  // before relay routes launch (or immediately if all direct routes fail early).
  ctx.setState({
    ...ctx.state,
    connection: ctx.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
  });

  const directCandidates = candidates.filter((c) => c.kind !== 'relay');
  const relayCandidates = candidates.filter((c) => c.kind === 'relay');
  const headStartMs = ctx.options.directHeadStartMs ?? DEFAULT_RESUME_REPLACEMENT_AFTER_MS;
  const raceTimer = ctx.options.routeRaceTimer ?? createDefaultResumeRaceTimer();

  type RaceWin =
    | { readonly kind: 'ws'; readonly ws: WebSocket; readonly route: ClientRoute }
    | { readonly kind: 'sse'; readonly response: Response; readonly abort: AbortController; readonly route: ClientRoute }
    | { readonly kind: 'relay'; readonly tunnel: RelayTunnelConnection; readonly route: ClientRoute };

  const disposeWin = (win: RaceWin): void => {
    if (win.kind === 'ws') {
      try { win.ws.close(); } catch { /* ignore */ }
    } else if (win.kind === 'sse') {
      win.abort.abort();
      void win.response.body?.cancel().catch(() => {});
    } else {
      win.tunnel.close('route-race-loser');
    }
  };

  const dialCandidate = async (route: ClientRoute, signal: AbortSignal): Promise<RaceWin> => {
    if (route.kind === 'relay') {
      const dialOpts = resolveRelayDialOptions(ctx, route);
      const dialer = ctx.relayOptions?.dialer ?? relayDialer;
      const tunnel = await dialer.dial(dialOpts, signal);
      return { kind: 'relay', tunnel, route };
    }
    if (ctx.options.transport === 'sse') {
      const sse = await dialSseRoute(ctx, route, signal);
      return { kind: 'sse', response: sse.response, abort: sse.abort, route };
    }
    if (ctx.options.transport === 'auto') {
      try {
        const ws = await dialWsRoute(ctx, route, signal);
        return { kind: 'ws', ws, route };
      } catch (wsErr) {
        if (signal.aborted) throw wsErr;
        const sse = await dialSseRoute(ctx, route, signal);
        return { kind: 'sse', response: sse.response, abort: sse.abort, route };
      }
    }
    const ws = await dialWsRoute(ctx, route, signal);
    return { kind: 'ws', ws, route };
  };

  const winner = await new Promise<RaceWin>((resolve, reject) => {
    let settled = false;
    let relayStarted = false;
    let remainingDirect = directCandidates.length;
    let remainingTotal = candidates.length;
    let cancelHeadStartTimer: (() => void) | null = null;
    const controllers = new Map<ClientRoute, AbortController>();
    const failures: unknown[] = [];

    const clearHeadStart = (): void => {
      if (cancelHeadStartTimer) {
        const fn = cancelHeadStartTimer;
        cancelHeadStartTimer = null;
        fn();
      }
    };

    const clearRaceRegistration = (): void => {
      if (ctx.activeRaceAbort === abortThisRace) {
        ctx.activeRaceAbort = null;
      }
    };

    const abortAllExcept = (winnerRoute: ClientRoute | null): void => {
      for (const [route, ctrl] of controllers.entries()) {
        if (route !== winnerRoute && !ctrl.signal.aborted) {
          ctrl.abort(new Error('Route race won by another route'));
        }
      }
    };

    const abortThisRace = (): void => {
      if (settled) return;
      settled = true;
      clearRaceRegistration();
      clearHeadStart();
      abortAllExcept(null);
      reject(new Error('Superseded by disconnect or new connect() call'));
    };
    ctx.activeRaceAbort = abortThisRace;

    const checkExhausted = (): void => {
      if (settled) return;
      if (ctx.closed || ctx.connectGen !== startGen) {
        abortThisRace();
        return;
      }
      if (remainingTotal === 0) {
        settled = true;
        clearRaceRegistration();
        clearHeadStart();
        reject(mostTelling(failures));
      }
    };

    const launchBatch = (batch: readonly ClientRoute[], isDirect: boolean): void => {
      for (const route of batch) {
        if (settled || ctx.closed || ctx.connectGen !== startGen) break;
        const ctrl = new AbortController();
        controllers.set(route, ctrl);
        void dialCandidate(route, ctrl.signal).then(
          (win) => {
            if (settled || ctrl.signal.aborted || ctx.closed || ctx.connectGen !== startGen) {
              disposeWin(win);
              if (!settled && (ctx.closed || ctx.connectGen !== startGen)) {
                abortThisRace();
              }
              return;
            }
            settled = true;
            clearRaceRegistration();
            clearHeadStart();
            abortAllExcept(route);
            resolve(win);
          },
          (err) => {
            remainingTotal -= 1;
            if (isDirect) remainingDirect -= 1;
            if (!settled && !ctrl.signal.aborted && !ctx.closed && ctx.connectGen === startGen) {
              failures.push(err);
              ctx.routeSelector.markFailed(getRouteKey(route), {
                reason: err instanceof Error ? err.message : String(err),
                environmentId: ctx.environmentId,
              });
            }
            if (!settled && !ctx.closed && ctx.connectGen === startGen && isDirect && remainingDirect === 0 && !relayStarted && relayCandidates.length > 0) {
              startRelayBatch();
            } else {
              checkExhausted();
            }
          },
        );
      }
    };

    const startRelayBatch = (): void => {
      if (settled || relayStarted) return;
      if (ctx.closed || ctx.connectGen !== startGen) {
        abortThisRace();
        return;
      }
      relayStarted = true;
      clearHeadStart();
      launchBatch(relayCandidates, false);
    };

    if (directCandidates.length > 0) {
      launchBatch(directCandidates, true);
      if (relayCandidates.length > 0) {
        if (headStartMs <= 0) {
          startRelayBatch();
        } else {
          cancelHeadStartTimer = raceTimer.schedule(headStartMs, () => {
            cancelHeadStartTimer = null;
            startRelayBatch();
          });
        }
      }
    } else {
      startRelayBatch();
    }
  }).catch((err: unknown) => {
    if (!ctx.closed && ctx.connectGen === startGen) {
      ctx.setState({ ...ctx.state, connection: 'disconnected', ...reasonIn(err) });
    }
    throw err;
  });

  if (ctx.closed || ctx.connectGen !== startGen) {
    disposeWin(winner);
    throw new Error('Superseded by disconnect or new connect() call');
  }

  if (winner.kind === 'ws') {
    try {
      adoptConnectedWebSocket(ctx, winner.ws, winner.route);
    } catch (err) {
      const lastError = asNotConnected(err);
      ctx.routeSelector.markFailed(getRouteKey(winner.route), {
        reason: lastError.message,
        environmentId: ctx.environmentId,
      });
      if (!ctx.closed && ctx.connectGen === startGen) {
        ctx.setState({ ...ctx.state, connection: 'disconnected', lastError });
      }
      throw lastError;
    }
    return;
  }
  if (winner.kind === 'sse') {
    try {
      adoptConnectedSse(ctx, winner.response, winner.abort, winner.route);
    } catch (err) {
      const lastError = asNotConnected(err);
      ctx.routeSelector.markFailed(getRouteKey(winner.route), {
        reason: lastError.message,
        environmentId: ctx.environmentId,
      });
      if (!ctx.closed && ctx.connectGen === startGen) {
        ctx.setState({ ...ctx.state, connection: 'disconnected', lastError });
      }
      throw lastError;
    }
    return;
  }

  attachRelayTunnel(ctx, winner.tunnel, winner.route);
  try {
    await connectSse(ctx, {
      fetchFn: (input, init) => winner.tunnel.fetch(input, init),
      transportLabel: 'relay',
      sseUrl: buildRelativeSsePath(ctx.options, ctx.state.cursor),
    });
    if (ctx.closed || ctx.connectGen !== startGen) {
      throw new Error('Superseded by disconnect or new connect() call');
    }
    ctx.routeSelector.markHealthy(getRouteKey(winner.route), ctx.environmentId);
  } catch (err) {
    if (ctx.relayTunnel === winner.tunnel) {
      detachRelayTunnel(ctx, 'sse-open-failed');
    }
    if (!ctx.closed && ctx.connectGen === startGen) {
      const msg = err instanceof Error ? err.message : String(err);
      ctx.routeSelector.markFailed(getRouteKey(winner.route), {
        reason: msg,
        environmentId: ctx.environmentId,
      });
    }
    throw err;
  }
}

export function openSocket(ctx: ClientTransportContext, singleAttempt = false): void {
  if (ctx.closed || ctx.disposed) return;
  const gen = singleAttempt ? ctx.connectGen : ++ctx.connectGen;
  ctx.setState({
    ...ctx.state,
    connection: ctx.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
  });
  const renewAccess = ctx.options.renewAccess;
  if (renewAccess && ctx.reconnectAttempt > 0) {
    void renewAccess()
      .catch(() => null)
      .then((access) => {
        if (ctx.closed || ctx.disposed || ctx.connectGen !== gen) return;
        if (access) ctx.applyAccess(access);
        attachSocket(ctx, undefined, singleAttempt);
      });
    return;
  }
  const routeToken = ctx.getTokenForRoute(ctx.activeRoute);
  if (hasBrowserWindow() && (routeToken || ctx.hasSocketFailed)) {
    const preAuthAbort = new AbortController();
    const pendingOpenReject = ctx.openReject;
    const settleAbortedOpen = (reason: string): void => {
      if (pendingOpenReject && ctx.openReject === pendingOpenReject) {
        ctx.openResolve = null;
        ctx.openReject = null;
        pendingOpenReject(new Error(reason));
      }
    };
    const abortPreAuth = (reason?: string): void => {
      const msg = reason ?? 'Pre-auth aborted';
      preAuthAbort.abort(new Error(msg));
      settleAbortedOpen(msg);
    };
    const prevRaceAbort = ctx.activeRaceAbort;
    ctx.activeRaceAbort = abortPreAuth;
    const preAuthTimeoutMs = ctx.options.preAuthTimeoutMs ?? 15_000;
    const preAuthSignal = preAuthTimeoutMs > 0
      ? AbortSignal.any([preAuthAbort.signal, AbortSignal.timeout(preAuthTimeoutMs)])
      : preAuthAbort.signal;
    /** False when there is no need for the socket any more. */
    const isStillWanted = (): boolean => {
      if (ctx.activeRaceAbort === abortPreAuth) {
        ctx.activeRaceAbort = prevRaceAbort;
      }
      if (!ctx.closed && !ctx.disposed && ctx.connectGen === gen && !preAuthAbort.signal.aborted) return true;
      settleAbortedOpen(
        ctx.disposed
          ? 'GoodVibesClient is disposed'
          : ctx.closed
            ? 'Client is closed'
            : 'Superseded by resume() or disconnect',
      );
      return false;
    };
    Promise.all([
      prepareBrowserWsProtocols(ctx, ctx.activeRoute ?? undefined, preAuthSignal).catch(() => undefined),
      askBeforeSocket(ctx, ctx.activeRoute, ctx.resolveCurrentHttpBaseUrl(), preAuthSignal),
    ]).then(([protocols]) => {
      if (isStillWanted()) attachSocket(ctx, protocols, singleAttempt);
    }, (why: unknown) => {
      if (isStillWanted()) goOnWithoutSocket(ctx, asNotConnected(why), singleAttempt);
    });
    return;
  }
  attachSocket(ctx, undefined, singleAttempt);
}

/** No socket could be begun: goes on with an event stream, tells who waits for the connection, or tries again later. */
function goOnWithoutSocket(ctx: ClientTransportContext, lastError: NotConnectedError, singleAttempt: boolean): void {
  const transportPref = ctx.options.transport ?? 'ws';
  if (!singleAttempt && !ctx.closed && transportPref === 'auto' && (!ctx.hasOpenedWsOnce || ctx.reconnectAttempt >= 2)) {
    ctx.activeTransport = 'sse';
    const resolvePending = ctx.openResolve;
    const rejectPending = ctx.openReject;
    ctx.openResolve = null;
    ctx.openReject = null;
    const expectedGen = ctx.connectGen;
    void connectSse(ctx).then(
      () => {
        resolvePending?.();
      },
      (sseErr: unknown) => {
        const why = mostTelling([sseErr, lastError]);
        if (rejectPending) {
          if (!ctx.closed && ctx.connectGen === expectedGen) {
            ctx.setState({ ...ctx.state, connection: 'disconnected', lastError: why });
          }
          rejectPending(why);
          return;
        }
        if (ctx.closed || ctx.connectGen !== expectedGen) return;
        ctx.setState({ ...ctx.state, connection: 'disconnected', lastError: why });
        goOnAfterNoStream(ctx, sseErr);
      },
    );
    return;
  }
  if (ctx.openReject) {
    const rej = ctx.openReject;
    ctx.openResolve = null;
    ctx.openReject = null;
    // With one of several tries that belongs to whoever makes them
    if (!singleAttempt) ctx.setState({ ...ctx.state, connection: 'disconnected', lastError });
    rej(lastError);
    return;
  }
  if (!ctx.closed && ctx.options.reconnect !== false) {
    ctx.setState({ ...ctx.state, connection: 'reconnecting', lastError });
    const delay = computeReconnectDelayMs(ctx);
    ctx.reconnectAttempt += 1;
    const expectedGen = ctx.connectGen;
    ctx.reconnectTimer = setTimeout(() => {
      ctx.reconnectTimer = null;
      if (ctx.closed || ctx.connectGen !== expectedGen) return;
      openSocket(ctx);
    }, delay);
    unrefTimer(ctx.reconnectTimer);
    return;
  }
  ctx.setState({ ...ctx.state, connection: 'disconnected', lastError });
}

function attachSocket(
  ctx: ClientTransportContext,
  protocols: string[] | undefined,
  singleAttempt = false,
): void {
  if (ctx.closed || ctx.disposed) return;
  const routeToken = ctx.getTokenForRoute(ctx.activeRoute);
  let ws: WebSocket;
  try {
    const WsCtor = resolveWebSocketCtor(ctx.options.webSocketImpl);
    protocols ??= shareSubprotocols(ctx.options, ctx.resolveCurrentHttpBaseUrl());
    ws = routeToken && !hasBrowserWindow()
      ? createWebSocketWithHeaders(WsCtor, buildWsUrl(ctx), { Authorization: `Bearer ${routeToken}` })
      : protocols && protocols.length > 0
        ? new WsCtor(buildWsUrl(ctx), protocols)
        : new WsCtor(buildWsUrl(ctx));
    tellReads(ws);
  } catch (err) {
    goOnWithoutSocket(ctx, whyNoSocket(err), singleAttempt);
    return;
  }
  ctx.ws = ws;
  /** Whether an event stream is tried right after this socket failed. What that one says counts: the service may be starting. */
  const isStreamNext = (): boolean =>
    ctx.options.transport === 'auto' && ((singleAttempt && ctx.openReject !== null) || !ctx.hasOpenedWsOnce || ctx.reconnectAttempt >= 2);
  let wasOpen = false;

  ws.addEventListener('open', () => {
    wasOpen = true;
    ctx.hasSocketFailed = false;
    if (ctx.ws !== ws || ctx.closed || ctx.disposed) return;
    try {
      ctx.sendFrame(subscribeFrame(ctx));
    } catch (err) {
      const lastError = asNotConnected(err);
      if (ctx.ws === ws) {
        ctx.ws = null;
        ctx.snapshotResyncInFlight = false;
        stopHeartbeat(ctx);
        resolvePendingPongWaiters(ctx, false);
      }
      try { ws.close(); } catch { /* ignore */ }
      if (ctx.openReject) {
        const rej = ctx.openReject;
        ctx.openResolve = null;
        ctx.openReject = null;
        if (!ctx.closed && !ctx.disposed) {
          ctx.setState({ ...ctx.state, connection: 'disconnected', lastError });
        }
        rej(lastError);
        return;
      }
      if (ctx.closed || ctx.disposed || ctx.options.reconnect === false) {
        if (!ctx.disposed) {
          ctx.setState({ ...ctx.state, connection: 'disconnected', lastError });
        }
        return;
      }
      if (ctx.activeRoute) {
        ctx.routeSelector.markFailed(getRouteKey(ctx.activeRoute), {
          reason: lastError.message,
          environmentId: ctx.environmentId,
        });
      }
      ctx.setState({ ...ctx.state, connection: 'reconnecting', lastError });
      const delay = computeReconnectDelayMs(ctx);
      ctx.reconnectAttempt += 1;
      const scheduledGen = ctx.connectGen;
      ctx.reconnectTimer = setTimeout(() => {
        ctx.reconnectTimer = null;
        if (ctx.closed || ctx.connectGen !== scheduledGen) return;
        const expectedGen = ctx.connectGen;
        if (ctx.hasMultiRouteOrRelay()) {
          void connectOrderedRoutes(ctx).catch(() => {
            if (ctx.closed || ctx.connectGen !== expectedGen) return;
            if (ctx.options.reconnect !== false) {
              scheduleMultiRouteReconnect(ctx);
            }
          });
        } else {
          openSocket(ctx);
        }
      }, delay);
      unrefTimer(ctx.reconnectTimer);
      return;
    }
    if (ctx.ws !== ws || ctx.closed || ctx.disposed) return;
    ctx.hasOpenedWsOnce = true;
    ctx.activeTransport = 'ws';
    ctx.reconnectAttempt = 0;
    if (ctx.activeRoute) {
      ctx.routeSelector.markHealthy(getRouteKey(ctx.activeRoute), ctx.environmentId);
    }
    startHeartbeat(ctx, ws);
    ctx.setState({ ...ctx.state, connection: 'connected', lastError: undefined, addressRefusal: undefined });
    if (ctx.ws !== ws || ctx.closed || ctx.disposed) return;
    if (ctx.openResolve) {
      const r = ctx.openResolve;
      ctx.openResolve = null;
      ctx.openReject = null;
      r();
    }
  });

  takeMessages(ctx, ws, () => {
    ctx.ws = null;
    ctx.snapshotResyncInFlight = false;
    stopHeartbeat(ctx);
    resolvePendingPongWaiters(ctx, false);
    for (const p of ctx.pendingRpc.values()) {
      p.reject(new NotReachedError());
    }
    ctx.pendingRpc.clear();
    if (!wasOpen) {
      ctx.hasSocketFailed = true;
      askIfRemoved(ctx, ctx.activeRoute);
    }
    if (singleAttempt && ctx.openReject) {
      const rej = ctx.openReject;
      ctx.openResolve = null;
      ctx.openReject = null;
      rej(new NotReachedError());
      return;
    }
    if (!ctx.closed && isStreamNext()) {
      ctx.activeTransport = 'sse';
      const resolvePending = ctx.openResolve;
      const rejectPending = ctx.openReject;
      ctx.openResolve = null;
      ctx.openReject = null;
      const expectedGen = ctx.connectGen;
      connectSse(ctx).then(
        () => resolvePending?.(),
        (err: unknown) => {
          const lastError = asNotConnected(err);
          if (rejectPending) {
            if (!ctx.closed && ctx.connectGen === expectedGen) {
              ctx.setState({ ...ctx.state, connection: 'disconnected', lastError });
            }
            rejectPending(lastError);
            return;
          }
          if (ctx.closed || ctx.connectGen !== expectedGen) return;
          ctx.setState({ ...ctx.state, connection: 'disconnected', lastError });
          goOnAfterNoStream(ctx, err);
        },
      );
      return;
    }
    if (ctx.closed || ctx.options.reconnect === false) {
      if (ctx.openReject) {
        const rej = ctx.openReject;
        ctx.openResolve = null;
        ctx.openReject = null;
        rej(new NotReachedError());
      }
      ctx.setState({ ...ctx.state, connection: 'disconnected' });
      return;
    }
    if (ctx.activeRoute) {
      ctx.routeSelector.markFailed(getRouteKey(ctx.activeRoute), {
        reason: NOT_REACHED,
        environmentId: ctx.environmentId,
      });
    }
    ctx.setState({ ...ctx.state, connection: 'reconnecting' });
    const delay = computeReconnectDelayMs(ctx);
    ctx.reconnectAttempt += 1;
    const scheduledGen = ctx.connectGen;
    ctx.reconnectTimer = setTimeout(() => {
      ctx.reconnectTimer = null;
      if (ctx.closed || ctx.connectGen !== scheduledGen) return;
      const expectedGen = ctx.connectGen;
      if (ctx.hasMultiRouteOrRelay()) {
        void connectOrderedRoutes(ctx).catch(() => {
          if (ctx.closed || ctx.connectGen !== expectedGen) return;
          if (ctx.options.reconnect !== false) {
            scheduleMultiRouteReconnect(ctx);
          }
        });
      } else {
        openSocket(ctx);
      }
    }, delay);
    unrefTimer(ctx.reconnectTimer);
  });

  ws.addEventListener('error', () => {
    if (ctx.ws !== ws || isStreamNext()) return;
    ctx.setState({ ...ctx.state, lastError: new NotReachedError() });
  });
}

export function hasLiveTransportForReconnectGuard(ctx: ClientTransportContext): boolean {
  if (ctx.ws !== null && (ctx.ws.readyState === WS_READY_STATE_OPEN || ctx.ws.readyState === WS_READY_STATE_CONNECTING)) {
    return true;
  }
  if (ctx.relayTunnel !== null && ctx.relayTunnel.isConnected && ctx.sseAbort !== null && !ctx.sseAbort.signal.aborted) {
    return true;
  }
  if (ctx.activeTransport === 'sse' && ctx.sseAbort !== null && !ctx.sseAbort.signal.aborted) {
    return true;
  }
  return false;
}

export function scheduleSingleWsReconnect(ctx: ClientTransportContext, lastError?: NotConnectedError): void {
  if (ctx.closed || ctx.disposed || ctx.options.reconnect === false) return;
  if (ctx.reconnectTimer) {
    clearTimeout(ctx.reconnectTimer);
    ctx.reconnectTimer = null;
  }
  ctx.setState({
    ...ctx.state,
    connection: 'reconnecting',
    ...(lastError !== undefined ? { lastError } : {}),
  });
  const delay = computeReconnectDelayMs(ctx);
  ctx.reconnectAttempt += 1;
  const scheduledGen = ctx.connectGen;
  ctx.reconnectTimer = setTimeout(() => {
    ctx.reconnectTimer = null;
    if (ctx.closed || ctx.disposed || ctx.connectGen !== scheduledGen) return;
    const expectedGen = ctx.connectGen;
    if (ctx.hasMultiRouteOrRelay()) {
      void connectOrderedRoutes(ctx).catch(() => {
        if (ctx.closed || ctx.disposed || ctx.connectGen !== expectedGen) return;
        if (ctx.options.reconnect !== false) {
          scheduleMultiRouteReconnect(ctx);
        }
      });
    } else {
      openSocket(ctx);
    }
  }, delay);
  unrefTimer(ctx.reconnectTimer);
}

export function scheduleReconnectAfterFailure(
  ctx: ClientTransportContext,
  expectedGen: number,
  lastError?: NotConnectedError,
): void {
  if (
    ctx.closed
    || ctx.disposed
    || ctx.options.reconnect === false
    || ctx.connectGen !== expectedGen
    || ctx.reconnectTimer !== null
    || hasLiveTransportForReconnectGuard(ctx)
  ) {
    return;
  }
  if (lastError !== undefined) {
    ctx.setState({ ...ctx.state, lastError });
  }
  if (ctx.hasMultiRouteOrRelay() || ctx.activeTransport === 'relay') {
    scheduleMultiRouteReconnect(ctx);
  } else if (ctx.options.transport === 'sse' || ctx.activeTransport === 'sse') {
    scheduleSseReconnect(ctx);
  } else {
    scheduleSingleWsReconnect(ctx, lastError);
  }
}

export function scheduleMultiRouteReconnect(ctx: ClientTransportContext): void {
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
    void connectOrderedRoutes(ctx).catch((err) => {
      if (ctx.closed || ctx.connectGen !== expectedGen) return;
      ctx.setState({
        ...ctx.state,
        connection: 'disconnected',
        ...reasonIn(err),
      });
      scheduleMultiRouteReconnect(ctx);
    });
  }, delay);
  unrefTimer(ctx.reconnectTimer);
}
