import {
  lastChars,
  type DaemonProtocolInfo,
  type EventEnvelope,
  type MessageRecord,
  type ProtocolCompatibilityResult,
  type SessionDetailSnapshot,
  type WsClientFrame,
  type WsServerFrame,
} from '@goodvibes/contracts';
import { ANSWER_LATER_STATUS, CALL_ENDED, SOCKET_FILES_CHARS, type CallFate } from '@goodvibes/contracts/rpc-parts';
import { isLoopbackRelayHost } from '@goodvibes/relay-protocol';
import { callUntilAnswered, resultOf, type CallLine, type CallRequest, type WaitingCall } from './answered-call.ts';
import {
  checkProtocolCompatibility,
  PROTOCOL_VERSION,
  unrefTimer,
} from './runtime-helpers.ts';
import {
  WS_READY_STATE_OPEN,
  hasBrowserWindow,
  resolveFetchImpl,
} from './mobile-adapter.ts';
import {
  adoptConnectedSse,
  connectSse,
  dialSseRoute,
  scheduleSseReconnect,
} from './client-sse.ts';
import {
  adoptConnectedWebSocket,
  attachRelayTunnel,
  checkRelayLine,
  cleanupActiveTransport,
  connectOrderedRoutes,
  dialWsRoute,
  hasLiveTransportForReconnectGuard,
  openSocket,
  resolvePendingPongWaiters,
  resolveRelayDialOptions,
  scheduleMultiRouteReconnect,
  scheduleReconnectAfterFailure,
} from './client-transport.ts';
import { DeviceRemovedError, removalSaidIn } from './device-removed.ts';
import { LateFiles } from './late-files.ts';
import { asNotConnected, NotReachedError } from './not-reached.ts';
import {
  loadRelayTunnel,
  relayDialer,
  type ClientRelayOptions,
  type RelayTunnelConnection,
} from './relay-client.ts';
import {
  applyDetailAgain,
  applyFirstDetail,
  applyReply,
  askForReply,
  askForSession,
  isAboutMessagesOf,
  lackingAfter,
  withTextOnItsWay,
  withTextsHere,
  type LackingReply,
} from './replies-here.ts';
import {
  DEFAULT_RESUME_REPLACEMENT_AFTER_MS,
  DEFAULT_ROUTE_ENVIRONMENT,
  MultiRouteSelector,
  computeRouteEndpointIdentityKeys,
  deriveHttpBaseUrl,
  getRouteEndpointIdentityKey,
  getRouteKey,
  inferRouteKindFromUrl,
  normalizeEndpointUrlForMatch,
  type CandidateDialer,
  type ClientRoute,
  type ResumeProbeResult,
} from './routes.ts';
import {
  newIdempotencyKey,
  parseStructuredRpcError,
  serializeStepUpAssertion,
  type GoodVibesRpcCallOptions,
} from './rpc-error.ts';
import { postRpc, resultIn, type SendRequest } from './rpc-post.ts';
import {
  applyEnvelope,
  applyOlderMessages,
  applyShellSnapshot,
  createInitialClientState,
  getOwn,
  renewOlderMessages,
  setOwnRecordEntry,
  type ClientRuntimeState,
} from './state-reducer.ts';
import { shareHeaders } from './share-sign-in.ts';
import { isWithCookie, relaySignIn, type SignInToEnd } from './sign-out.ts';
import { seekSocket } from './socket-seek.ts';
import {
  areRoutesEquivalent,
  buildRelativeSsePath,
  detachRelayTunnel,
  SocketSender,
  type ActiveClientTransport,
  type ClientAccess,
  type ClientTransportContext,
  type ClientWireOptions,
  type EventListener,
  type GoodVibesClientOptions,
  type GoodVibesResumeOptions,
  type PendingRpc,
  type StateListener,
} from './ws-framing.ts';

const MAX_PTY_BUFFER_CHARS = 64 * 1024;
const MAX_PTY_BUFFER_CHUNKS = 64;
const MAX_BUFFERED_PTYS = 64;
/** A call over a relay that was silent for longer first asks whether the line still works. */
const RECENTLY_HEARD_MS = 5_000;
/** How long a connection may take to answer before another one is tried beside it. */
const CONNECTION_ANSWER_MS = 10_000;
/** The pause before a client that does not connect again by itself tries it once more for an answer. */
const CONNECT_AGAIN_MS = 1_000;
/** How much of a session one answer brings when all of it is wanted, so that no session is too large to be sent. */
const LARGEST_PART_CHARS = 16 * 1024 * 1024;
/** What comes in pieces, many of them a second. */
const PIECES: ReadonlySet<string | undefined> = new Set(['turn.delta', 'turn.thinking_delta', 'turn.delta_ack', 'turn.tool_progress', 'pty.output']);

/** A session that is being loaded, with the events that have come of it since. */
interface SessionLoad {
  readonly sessionId: string;
  readonly events: EventEnvelope[];
}

/** What a route needs is loaded as soon as the route is known. When that fails, the connection over it says so. */
function prepareFor(routes: readonly ClientRoute[]): void {
  if (routes.some(({ kind }) => kind === 'relay')) void loadRelayTunnel().catch(() => undefined);
}

/**
 * Single shared WebSocket (+ SSE fallback) cursor-resumable projection client used by
 * WebUI (`apps/web`), Tauri Desktop (`apps/desktop`), and CLI/TUI (`apps/cli`).
 */
export class GoodVibesClient {
  private readonly listeners = new Set<StateListener>();
  private readonly eventListeners = new Set<EventListener>();
  private readonly pendingRpc = new Map<string, PendingRpc>();
  private readonly pendingPongWaiters = new Set<(alive: boolean) => void>();
  private sender: SocketSender | undefined;
  private readonly environmentId: string;
  private authToken: string | undefined;
  private boundEndpointKeys: ReadonlySet<string> | null = null;
  private reqCounter = 1;
  private pendingGapReset = false;
  private readonly deliveredDeltaLen = new Map<string, number>();
  private readonly deliveredThinkingLen = new Map<string, number>();
  private readonly ptyBuffers = new Map<string, { chunks: string[]; chars: number }>();
  /** Loads of sessions that an event began, with the state the client had then. */
  private readonly loadsAgain = new Map<string, { readonly cursor: number; readonly load: Promise<SessionDetailSnapshot> }>();
  private readonly olderLoads = new Map<string, Promise<boolean>>();
  private readonly openedSessions = new Set<string>();
  /** The session the app shows. After a gap in the events it is loaded again at once. */
  private lastOpened: string | undefined;
  private readonly sessionLoads = new Set<SessionLoad>();
  /** The replies that are asked for right now, because they are not here as the service has them. */
  private readonly repliesAsked = new Set<string>();
  private readonly lateFiles = new LateFiles(
    async ({ id, sessionId }, file, signal) => {
      const params = { sessionId, messageId: id, fileId: file.id };
      const { dataBase64 } = await this.callUntilAnswered<{ readonly dataBase64: string }>('session.file', params, { signal });
      return dataBase64;
    },
    (sessionId) => this.setState(this.withFiles(this.transport.state, sessionId)),
  );
  private readonly waitingCalls = new Map<string, { readonly call: WaitingCall; readonly stop: () => string | undefined }>();
  private readonly callLine: CallLine = {
    connection: () => this.currentConnection(),
    isInOrder: () => this.transport.ws !== null,
    larger: () => {
      const { ws, larger, relayTunnel } = this.transport;
      return ws ? larger?.() : relayTunnel?.largerMessages;
    },
    traffic: () => {
      const { ws, relayTunnel, lastHeardAt } = this.transport;
      return ws ? `${lastHeardAt} ${ws.bufferedAmount}` : `${relayTunnel?.lastReceivedAt} ${relayTunnel?.bufferedAmount}`;
    },
    send: (request) => this.sendRequest(request),
    nextConnection: (failed, giveUpAt, signal) => this.nextConnection(failed, giveUpAt, signal),
    onWaiting: (call, stop) => {
      this.waitingCalls.set(call.callId, { call, stop });
      const shown = this.transport.state.waitingCalls?.find(({ callId }) => callId === call.callId);
      if (shown?.canStop !== call.canStop) this.showWaitingCalls();
    },
    onEnded: (callId) => {
      if (this.waitingCalls.delete(callId)) this.showWaitingCalls();
    },
  };
  private connectingAgain: Promise<boolean> | undefined;
  /** Goes up when sessions asked for before must not be shown any more: after a logout, a disconnect, a change of computer. */
  private sourceEpoch = 0;
  private stateFlushScheduled = false;
  private stateFlushPending = false;
  private stateFlushRafId: number | null = null;
  private stateFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly transport: ClientTransportContext;
  private readonly options: ClientWireOptions;

  constructor(given: GoodVibesClientOptions) {
    const options: ClientWireOptions = given.textsOnce ? { ...given, stream: newIdempotencyKey() } : given;
    this.options = options;
    this.environmentId = options.environmentId ?? DEFAULT_ROUTE_ENVIRONMENT;
    this.authToken = options.token;
    const routeSelector = options.routeSelector ?? new MultiRouteSelector();
    if (options.routes && options.routes.length > 0) {
      routeSelector.setRoutes(options.routes, this.environmentId);
    } else if (routeSelector.getRoutes(this.environmentId).length === 0) {
      if (options.wsUrl) {
        routeSelector.setRoutes(
          [{
            id: 'default',
            kind: inferRouteKindFromUrl(options.wsUrl),
            url: options.wsUrl,
            ...(options.httpBaseUrl ? { httpBaseUrl: options.httpBaseUrl } : {}),
            primary: true,
          }],
          this.environmentId,
        );
      } else if (options.relay?.relayUrl) {
        routeSelector.setRoutes(
          [{
            id: 'relay',
            kind: 'relay',
            url: options.relay.relayUrl,
            primary: true,
          }],
          this.environmentId,
        );
      }
    }
    const relayOptions: ClientRelayOptions | undefined = options.relay;
    const initialRoutes = routeSelector.getRoutes(this.environmentId);
    prepareFor(initialRoutes);
    if (initialRoutes.length > 0) {
      this.boundEndpointKeys = new Set(computeRouteEndpointIdentityKeys(initialRoutes, relayOptions));
    } else if (options.httpBaseUrl) {
      const normHttp = normalizeEndpointUrlForMatch(deriveHttpBaseUrl('', options.httpBaseUrl));
      this.boundEndpointKeys = normHttp ? new Set([`direct:\0${normHttp}`]) : new Set();
    }
    const activeRoute = routeSelector.selectBestRoute({
      environmentId: this.environmentId,
      allowCooldownFallback: true,
    });
    const activeTransport: ActiveClientTransport = activeRoute?.kind === 'relay'
      ? 'relay'
      : (options.transport === 'sse' ? 'sse' : 'ws');

    this.transport = {
      options,
      environmentId: this.environmentId,
      pendingRpc: this.pendingRpc,
      pendingPongWaiters: this.pendingPongWaiters,
      state: createInitialClientState(),
      routeSelector,
      relayOptions,
      disposed: false,
      activeRoute,
      ws: null,
      relayTunnel: null,
      relayCloseUnsub: null,
      sseAbort: null,
      activeRaceAbort: null,
      activeTransport,
      connectGen: 0,
      closed: false,
      hasOpenedWsOnce: false,
      reconnectAttempt: 0,
      reconnectTimer: null,
      heartbeatTimer: null,
      relayCheckTimer: null,
      lastHeardAt: 0,
      larger: null,
      snapshotResyncInFlight: false,
      openResolve: null,
      openReject: null,
      relayCalls: new Set(),
      leftTunnels: new Set(),
      cameOnce: { both: false, eventIds: new Set() },
      oldStream: null,
      setState: (next) => this.setState(next),
      isRouteAllowedForCredentials: (route) => this.isRouteAllowedForCredentials(route),
      getTokenForRoute: (route) => this.getTokenForRoute(route),
      applyAccess: (access) => this.applyAccess(access),
      endAsRemoved: (removal, connectGen) => this.endAsRemoved(removal, connectGen),
      resolveCurrentWsUrl: () => this.resolveCurrentWsUrl(),
      resolveCurrentHttpBaseUrl: () => this.resolveCurrentHttpBaseUrl(),
      hasMultiRouteOrRelay: () => this.hasMultiRouteOrRelay(),
      handleFrame: (frame) => this.handleFrame(frame),
      sendFrame: (frame) => this.sendFrame(frame),
      triggerSnapshotResync: () => this.triggerSnapshotResync(),
      skipEvent: (seq) => {
        if (seq > this.transport.state.cursor) this.triggerSnapshotResync();
      },
      scheduleMultiRouteReconnect: () => scheduleMultiRouteReconnect(this.transport),
      seekSocket: (stream) => { void seekSocket(this.transport, stream); },
    };
  }

  getState(): ClientRuntimeState {
    return this.transport.state;
  }

  /**
   * Evaluate daemon protocol compatibility from `/health` or WS `hello`/`subscribed` metadata.
   * Never blocks or disconnects v1 clients/daemons; records a non-blocking warning only when
   * an incompatible future major protocol version is detected.
   */
  inspectDaemonProtocol(info: DaemonProtocolInfo | null | undefined): ProtocolCompatibilityResult {
    const result = checkProtocolCompatibility(info, PROTOCOL_VERSION);
    const t = this.transport;
    const nextWarning = result.compatible ? undefined : result.reason;
    if (
      t.state.daemonProtocolVersion !== result.daemonProtocolVersion
      || t.state.protocolWarning !== nextWarning
    ) {
      this.setState({
        ...t.state,
        daemonProtocolVersion: result.daemonProtocolVersion,
        ...(nextWarning !== undefined ? { protocolWarning: nextWarning } : { protocolWarning: undefined }),
      });
    }
    if (!result.compatible) {
      try {
        this.options.onProtocolWarning?.(result.reason, {
          daemonProtocolVersion: result.daemonProtocolVersion,
          clientProtocolVersion: result.clientProtocolVersion,
        });
      } catch {
        // Isolate observer errors
      }
    }
    return result;
  }

  /**
   * Non-blocking `/health` protocol check against the active direct HTTP base URL.
   * Returns `null` if on a relay route, unconfigured, or unreachable.
   */
  async checkHealthProtocol(signal?: AbortSignal): Promise<ProtocolCompatibilityResult | null> {
    const base = this.resolveCurrentHttpBaseUrl();
    if (!base) return null;
    const fetchFn = resolveFetchImpl(this.options.fetchImpl);
    try {
      const res = await fetchFn(`${base}/health`, {
        method: 'GET',
        ...(hasBrowserWindow() ? { credentials: 'include' as RequestCredentials } : {}),
        ...(signal ? { signal } : {}),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        return null;
      }
      const parsed: unknown = await res.json().catch(() => null);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return this.inspectDaemonProtocol(undefined);
      }
      const rec = parsed as Record<string, unknown>;
      return this.inspectDaemonProtocol({
        protocolVersion: typeof rec['protocolVersion'] === 'number' ? rec['protocolVersion'] : undefined,
        minClientProtocolVersion: typeof rec['minClientProtocolVersion'] === 'number' ? rec['minClientProtocolVersion'] : undefined,
        version: typeof rec['version'] === 'string' ? rec['version'] : undefined,
      });
    } catch {
      return null;
    }
  }

  /** Return the bounded 64 KiB ring-buffered output for `ptyId` without subscribing to React state updates. */
  getPtyBufferedOutput(ptyId: string): string {
    const entry = this.ptyBuffers.get(ptyId);
    if (!entry) return '';
    if (entry.chunks.length > 1 || entry.chars > MAX_PTY_BUFFER_CHARS) {
      const compacted = lastChars(entry.chunks.join(''), MAX_PTY_BUFFER_CHARS);
      entry.chunks = compacted ? [compacted] : [];
      entry.chars = compacted.length;
    }
    return entry.chunks[0] ?? '';
  }

  private appendPtyOutput(ptyId: string, chunk: string): void {
    if (!chunk) return;
    let entry = this.ptyBuffers.get(ptyId);
    if (!entry) {
      if (this.ptyBuffers.size >= MAX_BUFFERED_PTYS) {
        const oldestKey = this.ptyBuffers.keys().next().value;
        if (oldestKey !== undefined) this.ptyBuffers.delete(oldestKey);
      }
      entry = { chunks: [], chars: 0 };
      this.ptyBuffers.set(ptyId, entry);
    } else {
      // Refresh LRU order
      this.ptyBuffers.delete(ptyId);
      this.ptyBuffers.set(ptyId, entry);
    }
    entry.chunks.push(chunk);
    entry.chars += chunk.length;
    if (entry.chunks.length > MAX_PTY_BUFFER_CHUNKS || entry.chars > MAX_PTY_BUFFER_CHARS * 2) {
      const compacted = lastChars(entry.chunks.join(''), MAX_PTY_BUFFER_CHARS);
      entry.chunks = compacted ? [compacted] : [];
      entry.chars = compacted.length;
    }
  }

  get isClosed(): boolean {
    return this.transport.closed;
  }

  get isDisposed(): boolean {
    return this.transport.disposed;
  }

  getActiveTransport(): ActiveClientTransport {
    return this.transport.activeTransport;
  }

  getActiveRoute(): ClientRoute | null {
    return this.transport.activeRoute;
  }

  getRouteSelector(): MultiRouteSelector {
    return this.transport.routeSelector;
  }

  getRelayTunnel(): RelayTunnelConnection | null {
    return this.transport.relayTunnel;
  }

  /** Return the active in-memory bearer token configured on this client, if allowed for the active route. */
  getAuthToken(): string | undefined {
    const token = this.getTokenForRoute(this.transport.activeRoute)?.trim();
    return token ? token : undefined;
  }

  private isRouteAllowedForCredentials(route: ClientRoute | null): boolean {
    if (this.transport.disposed) return false;
    if (this.boundEndpointKeys === null) return true;
    if (route !== null) {
      const key = getRouteEndpointIdentityKey(route, this.transport.relayOptions);
      return key !== null && this.boundEndpointKeys.has(key);
    }
    const base = this.resolveCurrentHttpBaseUrl();
    const normHttp = normalizeEndpointUrlForMatch(base);
    return normHttp.length > 0 && this.boundEndpointKeys.has(`direct:\0${normHttp}`);
  }

  private getTokenForRoute(route: ClientRoute | null): string | undefined {
    if (!this.authToken || this.transport.disposed) return undefined;
    return this.isRouteAllowedForCredentials(route) ? this.authToken : undefined;
  }

  /** The daemon restarted: from here on the client talks to this address with this key, and with no other. */
  private applyAccess(access: ClientAccess): void {
    const t = this.transport;
    this.authToken = access.token || undefined;
    if (t.activeRoute && normalizeEndpointUrlForMatch(t.activeRoute.url) === normalizeEndpointUrlForMatch(access.wsUrl)) {
      // After a removal or a sign-out no address may be told a key any more, until there is a new one
      if (this.boundEndpointKeys?.size === 0) this.boundEndpointKeys = new Set(computeRouteEndpointIdentityKeys([t.activeRoute], t.relayOptions));
      return;
    }
    const route: ClientRoute = {
      id: t.activeRoute?.id ?? 'default',
      kind: inferRouteKindFromUrl(access.wsUrl),
      url: access.wsUrl,
      httpBaseUrl: deriveHttpBaseUrl(access.wsUrl),
      ...(t.activeRoute?.label ? { label: t.activeRoute.label } : {}),
      primary: true,
    };
    this.boundEndpointKeys = new Set(computeRouteEndpointIdentityKeys([route], t.relayOptions));
    t.routeSelector.setRoutes([route], this.environmentId);
    t.activeRoute = route;
  }

  /** Connects to the same service with another key or address, and keeps everything it holds. */
  async goOnWith(access: ClientAccess): Promise<void> {
    this.applyAccess(access);
    if (this.transport.closed) await this.connect();
    else await this.resume();
  }

  setRoutes(routes: readonly ClientRoute[], opts?: { readonly reconnect?: boolean | undefined }): void {
    const t = this.transport;
    if (t.disposed) {
      throw new Error('GoodVibesClient is disposed');
    }
    if (routes.length > 0 && (this.authToken !== undefined || t.relayOptions !== undefined)) {
      const nextKeys = computeRouteEndpointIdentityKeys(routes, t.relayOptions);
      if (this.boundEndpointKeys === null) {
        if (nextKeys.length === routes.length) {
          this.boundEndpointKeys = new Set(nextKeys);
        } else {
          this.authToken = undefined;
          t.relayOptions = undefined;
          this.boundEndpointKeys = null;
        }
      } else if (nextKeys.length !== routes.length || nextKeys.some((k) => !this.boundEndpointKeys!.has(k))) {
        // Fail closed against cross-host bearer token / relay credential exfiltration:
        // switching to any unbound endpoint immediately clears credentials and tears down active transports.
        this.authToken = undefined;
        t.relayOptions = undefined;
        this.boundEndpointKeys = null;
        cleanupActiveTransport(t, 'Credentials cleared due to endpoint change');
        this.setState({ ...t.state, connection: 'disconnected' });
      }
    }
    t.routeSelector.setRoutes(routes, this.environmentId);
    const currentRoutes = t.routeSelector.getRoutes(this.environmentId);
    prepareFor(currentRoutes);
    const prevActive = t.activeRoute;
    const matchingUpdated = prevActive
      ? currentRoutes.find(
          (r) =>
            getRouteKey(r) === getRouteKey(prevActive)
            && r.url === prevActive.url
            && r.kind === prevActive.kind,
        )
      : undefined;
    if (prevActive && !matchingUpdated) this.sourceEpoch += 1;

    if (t.state.connection === 'disconnected' || !matchingUpdated) {
      t.activeRoute = t.routeSelector.selectBestRoute({
        environmentId: this.environmentId,
        allowCooldownFallback: true,
      });
    } else {
      t.activeRoute = matchingUpdated;
    }

    const hasLiveTransport =
      (t.ws !== null && t.ws.readyState === WS_READY_STATE_OPEN)
      || (t.relayTunnel !== null && t.relayTunnel.isConnected)
      || t.sseAbort !== null;
    if (t.state.connection === 'disconnected' || !hasLiveTransport) {
      t.activeTransport = t.activeRoute?.kind === 'relay'
        ? 'relay'
        : (this.options.transport === 'sse' ? 'sse' : 'ws');
    }

    if (
      opts?.reconnect
      && !areRoutesEquivalent(prevActive, t.activeRoute)
      && t.state.connection !== 'disconnected'
      && !t.closed
    ) {
      const reconnectAttempt = this.connect();
      const attemptGen = t.connectGen;
      void reconnectAttempt.catch((err) => {
        scheduleReconnectAfterFailure(t, attemptGen, asNotConnected(err));
      });
    }
  }

  subscribeState(fn: StateListener): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  subscribeEvents(fn: EventListener): () => void {
    this.eventListeners.add(fn);
    return () => { this.eventListeners.delete(fn); };
  }

  private cancelScheduledStateFlush(): void {
    if (this.stateFlushRafId !== null) {
      if (typeof globalThis.cancelAnimationFrame === 'function') {
        globalThis.cancelAnimationFrame(this.stateFlushRafId);
      }
      this.stateFlushRafId = null;
    }
    if (this.stateFlushTimer !== null) {
      clearTimeout(this.stateFlushTimer);
      this.stateFlushTimer = null;
    }
    this.stateFlushScheduled = false;
  }

  private flushPendingState(): void {
    this.stateFlushScheduled = false;
    if (!this.stateFlushPending) return;
    this.stateFlushPending = false;
    if (this.transport.disposed) return;
    const latest = this.transport.state;
    for (const fn of [...this.listeners]) {
      if (this.listeners.has(fn)) fn(latest);
    }
  }

  private setState(state: ClientRuntimeState, immediate = false): void {
    // The service that answers next is not the one that was ending.
    const next = state.endsAfter !== undefined && state.connection !== 'connected' ? { ...state, endsAfter: undefined } : state;
    if (next.connection !== this.transport.state.connection) this.options.onBeforeNews?.();
    this.transport.state = next;
    const mode = this.options.stateFlushMode ?? 'sync';
    if (immediate || mode === 'sync') {
      this.cancelScheduledStateFlush();
      this.stateFlushPending = false;
      for (const fn of [...this.listeners]) {
        if (this.listeners.has(fn)) fn(next);
      }
      return;
    }
    this.stateFlushPending = true;
    if (this.stateFlushScheduled) return;
    this.stateFlushScheduled = true;
    if (mode === 'microtask') {
      queueMicrotask(() => this.flushPendingState());
      return;
    }
    if (typeof globalThis.requestAnimationFrame === 'function') {
      this.stateFlushRafId = globalThis.requestAnimationFrame(() => {
        this.stateFlushRafId = null;
        this.flushPendingState();
      });
    } else {
      this.stateFlushTimer = setTimeout(() => {
        this.stateFlushTimer = null;
        this.flushPendingState();
      }, 16);
      unrefTimer(this.stateFlushTimer);
    }
  }

  private dispatchEventToListeners(envelope: EventEnvelope): void {
    if (this.options.onEvent) {
      try { this.options.onEvent(envelope); } catch { /* isolate observer errors */ }
    }
    for (const fn of [...this.eventListeners]) {
      try { fn(envelope); } catch { /* isolate observer errors */ }
    }
  }

  private resolveCurrentWsUrl(): string {
    return this.transport.activeRoute?.url ?? this.options.wsUrl ?? '';
  }

  private resolveCurrentHttpBaseUrl(): string {
    // Fail closed: NEVER derive a direct HTTP base URL from an untrusted relay server's WebSocket URL
    // or fall back to single-route `options.httpBaseUrl` when on a relay route or an alternate route.
    if (this.transport.activeRoute?.kind === 'relay' || this.transport.activeTransport === 'relay') {
      return '';
    }
    if (this.transport.activeRoute) {
      return deriveHttpBaseUrl(this.transport.activeRoute.url, this.transport.activeRoute.httpBaseUrl);
    }
    const wsUrl = this.options.wsUrl ?? '';
    const override = this.options.httpBaseUrl;
    if (!wsUrl && override) return deriveHttpBaseUrl('', override);
    return deriveHttpBaseUrl(wsUrl, override);
  }

  private hasMultiRouteOrRelay(): boolean {
    const routes = this.transport.routeSelector.getRoutes(this.environmentId);
    if (routes.length > 1) return true;
    return routes[0]?.kind === 'relay';
  }

  async connect(): Promise<void> {
    const t = this.transport;
    if (t.disposed) {
      throw new Error('GoodVibesClient is disposed');
    }
    cleanupActiveTransport(t, 'Superseded by a new connect() call', 'WebSocket reconnecting');
    t.closed = false;
    if (t.state.isRemoved) this.setState({ ...t.state, isRemoved: undefined, lastError: undefined });
    try {
      await this.connectOnce();
    } catch (err) {
      throw this.whyEnded(err);
    }
  }

  /** What ended because the service removed this device fails for that reason, whatever broke first. */
  private whyEnded(err: unknown): unknown {
    const { isRemoved, serviceId } = this.transport.state;
    return isRemoved ? new DeviceRemovedError(serviceId) : err;
  }

  private async connectOnce(): Promise<void> {
    const t = this.transport;

    if (this.hasMultiRouteOrRelay()) {
      return connectOrderedRoutes(t);
    }

    const bestSingleRoute = t.routeSelector.selectBestRoute({
      environmentId: this.environmentId,
      allowCooldownFallback: true,
    });
    if (bestSingleRoute) {
      t.activeRoute = bestSingleRoute;
    }

    const mode = this.options.transport ?? 'ws';
    if (mode === 'sse') {
      t.activeTransport = 'sse';
      return connectSse(t);
    }
    t.activeTransport = 'ws';
    return new Promise<void>((resolve, reject) => {
      t.openResolve = resolve;
      t.openReject = reject;
      openSocket(t);
    });
  }

  private deduplicateDeltaForSubscribers(envelope: EventEnvelope): EventEnvelope | null {
    const ev = envelope.event;
    if (ev.type === 'turn.started') {
      this.deliveredDeltaLen.set(ev.assistantMessageId, 0);
      this.deliveredThinkingLen.set(ev.assistantMessageId, 0);
      return envelope;
    }
    if (ev.type === 'turn.completed' || ev.type === 'turn.cancelled' || ev.type === 'turn.failed') {
      this.deliveredDeltaLen.delete(ev.assistantMessageId);
      this.deliveredThinkingLen.delete(ev.assistantMessageId);
      return envelope;
    }
    if (ev.type === 'message.upserted') {
      // What follows of a reply that came with text goes on after that text.
      if (ev.message.deliveryState === 'streaming') this.deliveredDeltaLen.set(ev.message.id, ev.message.content.length);
      else this.deliveredDeltaLen.delete(ev.message.id);
      return envelope;
    }
    if (ev.type === 'turn.delta' || ev.type === 'turn.thinking_delta') {
      const tracker = ev.type === 'turn.delta' ? this.deliveredDeltaLen : this.deliveredThinkingLen;
      const known = tracker.get(ev.assistantMessageId);
      const delivered = known ?? 0;
      const offset = ev.offset;
      if (offset === undefined || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
        tracker.set(ev.assistantMessageId, delivered + ev.delta.length);
        return envelope;
      }
      const end = offset + ev.delta.length;
      if (end <= delivered) return null;
      if (offset < delivered) {
        const unseen = ev.delta.slice(delivered - offset);
        tracker.set(ev.assistantMessageId, end);
        return { ...envelope, event: { ...ev, delta: unseen, offset: delivered } };
      }
      if (offset > delivered) {
        if (envelope.seq === 0) return null;
        // The beginning came before a gap in the events. Where this piece belongs tells who listens what they lack.
        if (known === undefined) {
          tracker.set(ev.assistantMessageId, end);
          return envelope;
        }
        // Durable delta with offset gap: align with mergeDeltaText(), which appends `delta`
        // onto `existing` so the resulting length is `delivered + ev.delta.length`.
        tracker.set(ev.assistantMessageId, delivered + ev.delta.length);
        return { ...envelope, event: { ...ev, offset: delivered } };
      }
      tracker.set(ev.assistantMessageId, end);
      return envelope;
    }
    return envelope;
  }

  private triggerSnapshotResync(): void {
    const t = this.transport;
    this.pendingGapReset = true;
    this.deliveredDeltaLen.clear();
    this.deliveredThinkingLen.clear();
    if (t.state.cursor !== 0) {
      this.setState({ ...t.state, cursor: 0 });
    }
    if (t.snapshotResyncInFlight) {
      return;
    }
    if (t.ws && t.ws.readyState === WS_READY_STATE_OPEN) {
      t.snapshotResyncInFlight = true;
      try {
        this.sendFrame({
          kind: 'subscribe',
          ...(this.options.sessionId ? { sessionId: this.options.sessionId } : {}),
          ...(this.options.domains && this.options.domains.length > 0 ? { domains: [...this.options.domains] } : {}),
          sinceSeq: 0,
        });
      } catch {
        t.snapshotResyncInFlight = false;
        // Socket close handler will drive reconnect
      }
      return;
    }
    if (t.sseAbort) {
      t.snapshotResyncInFlight = true;
      const prev = t.sseAbort;
      t.sseAbort = null;
      try { prev.abort(); } catch { /* ignore */ }
      if (t.closed) {
        t.snapshotResyncInFlight = false;
        return;
      }
      if (this.options.reconnect === false) {
        t.snapshotResyncInFlight = false;
        if (t.activeTransport === 'relay') {
          detachRelayTunnel(t, 'sse-resync-aborted');
        }
        this.setState({ ...t.state, connection: 'disconnected' });
        return;
      }
      if (t.activeTransport === 'relay' && t.relayTunnel?.isConnected) {
        const tunnel = t.relayTunnel;
        const expectedGen = t.connectGen;
        void connectSse(t, {
          fetchFn: (input, init) => tunnel.fetch(input, init),
          transportLabel: 'relay',
          sseUrl: buildRelativeSsePath(this.options, t.state.cursor),
        }).catch(() => {
          if (t.closed || t.connectGen !== expectedGen) return;
          t.snapshotResyncInFlight = false;
          if (t.relayTunnel === tunnel) {
            detachRelayTunnel(t, 'sse-resync-failed');
          }
          scheduleMultiRouteReconnect(t);
        });
      } else if (t.activeTransport === 'relay' || this.hasMultiRouteOrRelay()) {
        t.snapshotResyncInFlight = false;
        detachRelayTunnel(t, 'sse-resync-reconnect');
        scheduleMultiRouteReconnect(t);
      } else {
        t.snapshotResyncInFlight = false;
        scheduleSseReconnect(t);
      }
    }
  }

  private handleFrame(frame: WsServerFrame): void {
    const t = this.transport;
    if (frame.kind !== 'pong' && !(frame.kind === 'event' && PIECES.has(frame.envelope?.event?.type))) this.options.onBeforeNews?.();
    switch (frame.kind) {
      case 'hello':
      case 'subscribed': {
        this.inspectDaemonProtocol({
          protocolVersion: frame.protocolVersion,
          minClientProtocolVersion: frame.minClientProtocolVersion,
          version: frame.version,
        });
        break;
      }
      case 'snapshot': {
        if (frame.protocolVersion !== undefined || frame.minClientProtocolVersion !== undefined) {
          this.inspectDaemonProtocol({
            protocolVersion: frame.protocolVersion,
            minClientProtocolVersion: frame.minClientProtocolVersion,
          });
        }
        const isAfterGap = this.pendingGapReset;
        this.pendingGapReset = false;
        t.snapshotResyncInFlight = false;
        this.deliveredDeltaLen.clear();
        this.deliveredThinkingLen.clear();
        this.ptyBuffers.clear();
        this.loadsAgain.clear();
        this.setState(applyShellSnapshot(t.state, frame.snapshot, isAfterGap));
        if (this.lastOpened !== undefined && this.isBehind(this.lastOpened) && !this.loadsAgain.has(this.lastOpened)) this.loadAgain(this.lastOpened);
        // A daemon that just started has not read the drivers' status yet.
        if (Array.isArray(frame.snapshot.drivers) && frame.snapshot.drivers.length === 0) {
          void this.refreshDrivers().catch(() => {});
        }
        break;
      }
      case 'event': {
        if (
          !frame.envelope
          || !frame.envelope.event
          || typeof (frame.envelope.event as { type?: unknown }).type !== 'string'
          || typeof frame.envelope.seq !== 'number'
          || !Number.isSafeInteger(frame.envelope.seq)
          || frame.envelope.seq < 0
        ) {
          break;
        }
        if (this.pendingGapReset) {
          // A prior `gap` frame has not been followed by a full `snapshot` yet; do not apply
          // out-of-order live events or advance `cursor` past 0 — force a clean snapshot resync.
          this.triggerSnapshotResync();
          break;
        }
        if (this.cameOverTheOther(frame.envelope)) break;
        const isDuplicateDurable = frame.envelope.seq > 0 && frame.envelope.seq <= t.state.cursor;
        /** What is missing of its text comes with the session. */
        let isBeingLoaded = false;
        if (!isDuplicateDurable) {
          for (const { sessionId, events } of this.sessionLoads) {
            if (!isAboutMessagesOf(sessionId, frame.envelope)) continue;
            events.push(frame.envelope);
            isBeingLoaded = true;
          }
        }
        const { envelope, lacking } = withTextsHere(t.state, frame.envelope);
        const ev = envelope.event;
        const trackPtyInState = this.options.trackPtyOutputInState === true;

        if (ev.type === 'pty.output') {
          if (!isDuplicateDurable) {
            this.appendPtyOutput(ev.ptyId, ev.chunk);
          }
          if (!trackPtyInState) {
            if (!isDuplicateDurable && frame.envelope.seq > t.state.cursor) {
              // Advance cursor silently so reconnect `sinceSeq` stays accurate without triggering React re-renders.
              t.state = { ...t.state, cursor: frame.envelope.seq };
            }
            if (!isDuplicateDurable) {
              this.dispatchEventToListeners(frame.envelope);
            }
            break;
          }
        } else if (ev.type === 'pty.exited') {
          if (!isDuplicateDurable) {
            this.ptyBuffers.delete(ev.ptyId);
          }
          if (!trackPtyInState && !getOwn(t.state.ptyOutputById, ev.ptyId) && !getOwn(t.state.ptyTotalLenById, ev.ptyId)) {
            if (!isDuplicateDurable && frame.envelope.seq > t.state.cursor) {
              t.state = { ...t.state, cursor: frame.envelope.seq };
            }
            if (!isDuplicateDurable) {
              this.dispatchEventToListeners(frame.envelope);
            }
            break;
          }
        }

        const prevMessages = ev.type === 'session.deleted' || ev.type === 'session.rewound'
          ? getOwn(t.state.messagesBySession, ev.sessionId)
          : undefined;
        const eventState = applyEnvelope(
          t.state,
          envelope,
          trackPtyInState ? { trackPtyOutputInState: true } : undefined,
        );
        const withItsFiles = ev.type === 'message.upserted'
          ? this.withFiles(eventState, ev.message.sessionId)
          : ev.type === 'turn.tool_result' || ev.type === 'turn.files' ? this.withFiles(eventState, ev.sessionId) : eventState;
        const nextState = lacking && !isDuplicateDurable ? withTextOnItsWay(withItsFiles, lacking) : withItsFiles;
        if (nextState !== t.state) {
          this.setState(nextState);
        }
        if (!isDuplicateDurable && !t.closed && !t.disposed) {
          if (lacking) {
            if (!isBeingLoaded) void this.loadReply(lacking);
          } else if (ev.type === 'session.updated') {
            // Also when a load runs already, which may have begun before the switch
            if (ev.branchSwitched && this.openedSessions.has(ev.session.id)) this.loadAgain(ev.session.id);
          } else if (
            (ev.type === 'turn.delta_ack' || ev.type === 'turn.delta' || ev.type === 'turn.thinking_delta' || ev.type === 'session.rewound')
            && nextState.needsResync
            && nextState.resyncSessionIds?.includes(ev.sessionId)
            && !isBeingLoaded
            && !this.loadsAgain.has(ev.sessionId)
            // Others that are behind are loaded when they are opened
            && (!this.isBehind(ev.sessionId) || ev.sessionId === this.lastOpened)
          ) {
            this.loadAgain(ev.sessionId);
          }
        }
        if (!isDuplicateDurable && prevMessages && prevMessages.length > 0 && (ev.type === 'session.deleted' || ev.type === 'session.rewound')) {
          const remainingIds = new Set((getOwn(nextState.messagesBySession, ev.sessionId) ?? []).map((m) => m.id));
          for (const msg of prevMessages) {
            if (!remainingIds.has(msg.id)) {
              this.deliveredDeltaLen.delete(msg.id);
              this.deliveredThinkingLen.delete(msg.id);
            }
          }
        }
        if (!isDuplicateDurable) {
          const emitEnv = this.deduplicateDeltaForSubscribers(envelope);
          if (emitEnv) {
            this.dispatchEventToListeners(emitEnv);
          }
        }
        break;
      }
      case 'gap':
        this.pendingGapReset = true;
        this.deliveredDeltaLen.clear();
        this.deliveredThinkingLen.clear();
        this.setState({ ...t.state, cursor: 0 });
        break;
      case 'rpc.response': {
        const p = this.pendingRpc.get(frame.requestId);
        if (p) {
          this.pendingRpc.delete(frame.requestId);
          if (frame.ok) p.resolve(frame.result);
          else p.reject(parseStructuredRpcError(frame.error ? { error: frame.error } : undefined));
        }
        break;
      }
      case 'pong': {
        resolvePendingPongWaiters(t, true);
        break;
      }
      case 'error':
        // What it answers to a message it can't use. It says nothing of the connection.
        break;
    }
  }

  /** Whether an event without a number is here already, while a socket takes over from another connection. */
  private cameOverTheOther(envelope: EventEnvelope): boolean {
    const { both, eventIds } = this.transport.cameOnce;
    // Of the pieces of an answer the later copy may be the one that fits, and what is there already is left out anyway
    if (envelope.seq !== 0 || envelope.event.type === 'turn.delta' || envelope.event.type === 'turn.thinking_delta') return false;
    if (eventIds.delete(envelope.eventId)) return true;
    if (both) eventIds.add(envelope.eventId);
    return false;
  }

  private sendFrame(frame: WsClientFrame): void {
    const ws = this.transport.ws;
    if (!ws || ws.readyState !== WS_READY_STATE_OPEN) {
      throw new NotReachedError();
    }
    if (this.sender?.ws !== ws) {
      this.sender = new SocketSender(ws, (unsent, err) => {
        if (unsent.kind !== 'rpc.request') return;
        const call = this.pendingRpc.get(unsent.requestId);
        this.pendingRpc.delete(unsent.requestId);
        call?.reject(err instanceof Error ? err : new Error(String(err)));
      });
    }
    this.sender.send(frame);
  }

  async call<TResult = unknown>(
    method: string,
    params?: unknown,
    idempotencyKeyOrOptions?: string | GoodVibesRpcCallOptions,
    timeoutMs?: number,
  ): Promise<TResult> {
    const t = this.transport;
    if (t.disposed) {
      throw new Error('GoodVibesClient is disposed');
    }
    if (t.closed) {
      throw this.whyEnded(new Error('Client is closed'));
    }
    const callOptions: GoodVibesRpcCallOptions = typeof idempotencyKeyOrOptions === 'object' && idempotencyKeyOrOptions !== null
      ? { ...idempotencyKeyOrOptions, timeoutMs: idempotencyKeyOrOptions.timeoutMs ?? timeoutMs }
      : { idempotencyKey: idempotencyKeyOrOptions, timeoutMs };
    if (this.options.showsFiles) this.lateFiles.keep(params);
    return this.callUntilAnswered<TResult>(method, params, callOptions, callOptions.isRepeatable ?? callOptions.idempotencyKey !== undefined);
  }

  /**
   * Stops a call that takes long (`state.waitingCalls`), or the waiting for it when the service can't stop it. When only
   * the waiting ended, it gives what to say of the work: the screen that made the call can be closed by now.
   */
  stopCall(callId: string): string | undefined {
    return this.waitingCalls.get(callId)?.stop();
  }

  /** The same for several calls that are shown as one. */
  stopCalls(callIds: readonly string[]): string | undefined {
    return callIds.map((callId) => this.stopCall(callId)).find((said) => said !== undefined);
  }

  private async callUntilAnswered<TResult>(
    method: string,
    params: unknown,
    callOptions: GoodVibesRpcCallOptions = {},
    repeatable = true,
  ): Promise<TResult> {
    try {
      return await callUntilAnswered(this.callLine, method, params, callOptions, repeatable) as TResult;
    } catch (err) {
      throw this.whyEnded(err);
    }
  }

  private showWaitingCalls(): void {
    const { waitingCalls: _before, ...state } = this.transport.state;
    this.setState(this.waitingCalls.size > 0
      ? { ...state, waitingCalls: [...this.waitingCalls.values()].map(({ call }) => call) }
      : state);
  }

  private currentConnection(): object | null {
    const t = this.transport;
    if (t.ws) return t.ws.readyState === WS_READY_STATE_OPEN ? t.ws : null;
    if (t.activeTransport === 'relay' || t.relayTunnel) return t.relayTunnel?.isConnected ? t.relayTunnel : null;
    return t.sseAbort?.signal.aborted ? null : t.sseAbort;
  }

  /** Connects a client that does not do so by itself, for the answer to a call under way. */
  private connectAgain(): Promise<boolean> {
    const t = this.transport;
    this.connectingAgain ??= (async () => {
      const access = await this.options.renewAccess?.();
      if (t.closed || t.disposed) return false;
      if (access) this.applyAccess(access);
      await this.connect();
      return true;
    })().catch(() => false).finally(() => { this.connectingAgain = undefined; });
    return this.connectingAgain;
  }

  /** After a call that got no answer: `same` when `failed` still works, or else `other` once there is another connection. */
  private async nextConnection(
    failed: object | null,
    giveUpAt: number,
    signal: AbortSignal,
  ): Promise<'same' | 'other' | 'none' | 'closed'> {
    const t = this.transport;
    const isUnchanged = (): boolean => failed !== null && this.currentConnection() === failed;
    if (t.closed || t.disposed) return 'closed';
    if (this.options.reconnect === false) {
      // Its owner is only just connecting it, and hears of the error
      if (!this.connectingAgain && t.state.connection === 'connecting') return 'closed';
      while (this.currentConnection() === null && Date.now() < giveUpAt && !signal.aborted) {
        if (!await this.connectAgain()) await new Promise<void>((go) => { setTimeout(go, CONNECT_AGAIN_MS); });
        if (t.closed || t.disposed) return 'closed';
      }
      return this.currentConnection() === null ? 'none' : isUnchanged() ? 'same' : 'other';
    }
    if (isUnchanged()) {
      // Without a word from the connection: ask it, and replace it if it doesn't answer.
      let onGivenUp = (): void => {};
      const givenUp = new Promise<void>((resolve) => { onGivenUp = resolve; });
      signal.addEventListener('abort', onGivenUp, { once: true });
      await Promise.race([givenUp, this.resume({
        resumeReplacementAfterMs: CONNECTION_ANSWER_MS,
        existingProbeTimeoutMs: CONNECTION_ANSWER_MS * 2,
      }).catch(() => {})]);
      signal.removeEventListener('abort', onGivenUp);
      if (isUnchanged()) return signal.aborted ? 'none' : 'same';
    }
    if (signal.aborted) return 'none';
    const isThere = (): boolean => t.state.connection === 'connected' && this.currentConnection() !== null;
    return new Promise((resolve) => {
      const finish = (next: 'other' | 'none' | 'closed'): void => {
        unsubscribe();
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        resolve(next);
      };
      const onAbort = (): void => finish('none');
      const look = (): void => {
        if (t.closed || t.disposed) finish('closed');
        else if (isThere()) finish('other');
      };
      const unsubscribe = this.subscribeState(look);
      // Keeps a command running that waits for its answer
      const timer = setTimeout(() => finish('none'), Math.max(0, giveUpAt - Date.now()));
      signal.addEventListener('abort', onAbort, { once: true });
      look();
    });
  }

  /** Resolves once the service says over the event stream that a call has ended. Rejects when the stream breaks, or the call is given up. */
  private endOf(callId: string, stream: AbortSignal, signal: AbortSignal): Promise<void> {
    const ended = new Promise<void>((resolve, reject) => {
      const unsubscribe = this.subscribeEvents(({ event }) => {
        const said = event as { readonly type: string; readonly callId?: unknown };
        if (said.type === CALL_ENDED && said.callId === callId) resolve();
      });
      AbortSignal.any([signal, stream]).addEventListener('abort', () => {
        unsubscribe();
        reject(signal.aborted ? signal.reason : new NotReachedError());
      }, { once: true });
    });
    ended.catch(() => {});
    return ended;
  }

  /** Makes one request over the connection in use, and waits for its answer until `signal` aborts, which it does at the end of the call. */
  private async sendRequest({
    method, params, callId, idempotencyKey, stepUpAssertion, repeatable, signal, onMoved,
  }: CallRequest): Promise<unknown> {
    const t = this.transport;
    if (t.disposed) {
      throw new Error('GoodVibesClient is disposed');
    }
    if (t.closed) {
      throw new Error('Client is closed');
    }
    signal.throwIfAborted();
    const serializedStepUpAssertion = serializeStepUpAssertion(stepUpAssertion);

    const hasLiveDirectWs = t.activeTransport === 'ws' && t.ws !== null && t.ws.readyState === WS_READY_STATE_OPEN;
    const useRelayTransport = !hasLiveDirectWs && (
      t.activeTransport === 'relay'
      || (t.activeTransport !== 'sse' && t.activeRoute?.kind === 'relay' && t.ws === null)
    );
    if (t.activeTransport === 'sse' || useRelayTransport) {
      // All of a call goes to where it began, also when it takes several requests
      const { relayTunnel: tunnel, connectGen } = t;
      const events = useRelayTransport ? undefined : t.sseAbort?.signal;
      const stream = events?.aborted === false ? this.options.stream : undefined;
      const id = stream ? callId ?? newIdempotencyKey() : callId;
      const hasEnded = events && stream && id ? this.endOf(id, events, signal) : undefined;
      const base = this.resolveCurrentHttpBaseUrl();
      const sendOverRelay: SendRequest = async (path, init) => {
        if (!tunnel || !tunnel.isConnected) {
          throw new NotReachedError();
        }
        const sentAt = Date.now();
        const wasSilent = sentAt - (tunnel.lastReceivedAt ?? 0) > RECENTLY_HEARD_MS;
        const silenceTimer = setTimeout(() => {
          if ((tunnel.lastReceivedAt ?? 0) <= sentAt) checkRelayLine(t, tunnel);
        }, wasSilent ? 0 : RECENTLY_HEARD_MS);
        unrefTimer(silenceTimer);
        try {
          return await tunnel.fetch(path, init);
        } finally {
          clearTimeout(silenceTimer);
        }
      };
      const sendOverHttp: SendRequest = async (path, init) => {
        const fetchFn = resolveFetchImpl(this.options.fetchImpl);
        if (!base) {
          throw new Error('GoodVibes HTTP base URL is not configured');
        }
        return fetchFn(`${base}${path}`, {
          ...init,
          headers: { ...init.headers as Record<string, string> | undefined, ...shareHeaders(this.options, base) },
          ...(hasBrowserWindow() ? { credentials: 'include' as RequestCredentials } : {}),
        });
      };
      const posted = postRpc(useRelayTransport ? sendOverRelay : sendOverHttp, {
        method,
        params,
        token: this.getTokenForRoute(t.activeRoute),
        callId: id,
        stream,
        idempotencyKey,
        stepUpAssertion: serializedStepUpAssertion,
        repeatable,
        signal,
        onMoved,
      }, useRelayTransport ? tunnel : null);
      if (useRelayTransport) t.relayCalls.add(posted);
      const res = await posted.finally(() => { t.relayCalls.delete(posted); });
      this.options.onBeforeNews?.();
      const removal = removalSaidIn(res.status, res.text);
      if (removal) {
        this.endAsRemoved(removal, connectGen);
        throw removal;
      }
      if (hasEnded && res.status === ANSWER_LATER_STATUS) {
        await hasEnded;
        const fate = await this.sendRequest({
          method: 'calls.follow', params: { callId: id, method, waitMs: 0 }, repeatable: true, signal, onMoved,
        }) as CallFate;
        // A service that has started anew meanwhile knows nothing of it
        if (fate.state !== 'done') throw new NotReachedError();
        return resultOf(fate.outcome);
      }
      return resultIn(res);
    }
    const requestId = `req_${this.reqCounter++}`;
    return new Promise((resolve, reject) => {
      const cleanup = (): void => { signal.removeEventListener('abort', onAbort); };
      const onAbort = (): void => {
        if (this.pendingRpc.delete(requestId)) {
          cleanup();
          reject(signal.reason);
        }
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.pendingRpc.set(requestId, {
        resolve: (v) => {
          cleanup();
          resolve(v);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      });
      try {
        this.sendFrame({
          kind: 'rpc.request',
          requestId,
          method,
          ...(params !== undefined ? { params } : {}),
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
          ...(callId !== undefined ? { callId } : {}),
          ...(serializedStepUpAssertion !== undefined ? { stepUpAssertion: serializedStepUpAssertion } : {}),
        });
      } catch (err) {
        cleanup();
        this.pendingRpc.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  /** Ask the daemon for the drivers' current state and put it in `state.drivers`. */
  async refreshDrivers(): Promise<void> {
    await this.readDrivers({});
  }

  /** For a list of the programs that the user opens: at once what is known, then what the programs say now. */
  async openDrivers(): Promise<void> {
    await this.readDrivers({});
    await this.readDrivers({ refresh: true });
  }

  private async readDrivers(params: { readonly refresh?: true }): Promise<void> {
    const t = this.transport;
    const startGen = t.connectGen;
    const res = await this.call<{ drivers?: ClientRuntimeState['drivers'] }>('drivers.status', params);
    if (t.closed || t.connectGen !== startGen || !Array.isArray(res?.drivers)) return;
    this.setState({ ...t.state, drivers: res.drivers });
  }

  /** Whether the daemon runs on the same computer as this client. */
  isDaemonHere(): boolean {
    const url = this.resolveCurrentWsUrl();
    return this.transport.activeRoute?.kind !== 'relay' && URL.canParse(url) && isLoopbackRelayHost(new URL(url).hostname);
  }

  /** How much of a session to load at once, or undefined for all of it. */
  private partChars(): number | undefined {
    return this.isDaemonHere() ? undefined : this.options.sessionPartChars;
  }

  /** How much of the files of its messages a session is asked for with. The rest comes later, each file by itself. */
  private filesAlong(): { readonly filesLater?: true; readonly filesUpTo?: number } {
    if (this.options.showsFiles === undefined) return {};
    return this.transport.activeTransport === 'ws' ? { filesUpTo: SOCKET_FILES_CHARS } : { filesLater: true };
  }

  /** The state with the contents of a session's large files, as far as they are here. */
  private withFiles(state: ClientRuntimeState, sessionId: string): ClientRuntimeState {
    const messages = getOwn(state.messagesBySession, sessionId);
    if (!messages) return state;
    const whole = this.lateFiles.putIn(messages, this.options.showsFiles === true && this.openedSessions.has(sessionId));
    return whole === messages
      ? state
      : { ...state, messagesBySession: setOwnRecordEntry(state.messagesBySession, sessionId, whole) };
  }

  /** A message with the contents of its files, for sending it again. */
  wholeMessage(message: MessageRecord): Promise<MessageRecord> {
    return this.lateFiles.wholeMessage(message);
  }

  private loadAgain(sessionId: string): void {
    const again = { cursor: this.transport.state.cursor, load: this.loadWhole(sessionId) };
    this.loadsAgain.set(sessionId, again);
    void again.load.catch(() => {}).finally(() => {
      if (this.loadsAgain.get(sessionId) === again) this.loadsAgain.delete(sessionId);
    });
  }

  private isBehind(sessionId: string): boolean {
    return getOwn(this.transport.state.behindSessions, sessionId) === true;
  }

  /** Loads a session: its newest messages when it is large and the daemon runs elsewhere, else all of them. */
  loadSessionDetail(sessionId: string): Promise<SessionDetailSnapshot> {
    this.lastOpened = sessionId;
    return this.loadNow(sessionId);
  }

  private loadNow(sessionId: string): Promise<SessionDetailSnapshot> {
    const isBehind = this.isBehind(sessionId);
    if (isBehind && !this.loadsAgain.has(sessionId)) this.loadAgain(sessionId);
    const again = this.loadsAgain.get(sessionId);
    return again && (isBehind || again.cursor === this.transport.state.cursor) ? again.load : this.loadWhole(sessionId);
  }

  private async loadWhole(sessionId: string): Promise<SessionDetailSnapshot> {
    const detail = await this.loadNewestPart(sessionId);
    if (this.partChars() !== undefined || !detail.olderMessages) return detail;
    for (let hasMore = true; hasMore;) hasMore = await this.loadOlderMessages(sessionId);
    const { olderMessages: _loaded, ...rest } = detail;
    return { ...rest, messages: [...(getOwn(this.transport.state.messagesBySession, sessionId) ?? detail.messages)] };
  }

  /** Puts a reply right that is not here as the service has it. */
  private async loadReply(lacking: LackingReply): Promise<void> {
    const { sessionId, messageId } = lacking;
    if (this.repliesAsked.has(messageId)) return;
    this.repliesAsked.add(messageId);
    const t = this.transport;
    const epoch = this.sourceEpoch;
    const isOver = (): boolean => t.closed || this.sourceEpoch !== epoch;
    try {
      for (let next: ClientRuntimeState | undefined; !next;) {
        const reply = await askForReply(t.state, lacking, (params) => this.callUntilAnswered('session.reply', { ...params, ...this.filesAlong() }));
        if (isOver()) return;
        next = applyReply(t.state, reply);
        if (next) this.setState(this.withFiles(next, sessionId));
      }
    } catch {
      if (!isOver()) this.loadAgain(sessionId);
    } finally {
      this.repliesAsked.delete(messageId);
    }
  }

  /** Asks for the newest part of a session, or for the one before the message `before` that is here from before a gap. */
  private askForPart(sessionId: string, before?: string): Promise<SessionDetailSnapshot> {
    const part = { sessionId, maxChars: this.partChars() ?? LARGEST_PART_CHARS, ...(before === undefined ? {} : { before }) };
    const { stream } = this.options;
    const ask = (more: object): Promise<SessionDetailSnapshot> => this.callUntilAnswered(
      'session.detail',
      { ...part, ...this.filesAlong(), ...more },
      { isShown: before !== undefined },
    );
    if (!stream) return ask({});
    return askForSession(this.transport.state, part, (held) => ask({ ...held, ...(before === undefined ? { stream } : {}) }));
  }

  private async loadNewestPart(sessionId: string): Promise<SessionDetailSnapshot> {
    const t = this.transport;
    const epoch = this.sourceEpoch;
    const gaps = t.state.resyncEpoch;
    const wasBehind = this.isBehind(sessionId);
    this.openedSessions.add(sessionId);
    const isLoaded = (): boolean => getOwn(t.state.loadedSessions, sessionId) === true && !this.isBehind(sessionId);
    const isFirst = !isLoaded();
    const load: SessionLoad = { sessionId, events: [] };
    this.sessionLoads.add(load);
    let detail: SessionDetailSnapshot;
    try {
      detail = await this.askForPart(sessionId);
    } catch (err) {
      this.sessionLoads.delete(load);
      if (!t.closed && this.sourceEpoch === epoch) {
        for (const reply of lackingAfter(t.state, load.events)) void this.loadReply(reply);
      }
      throw err;
    }
    this.sessionLoads.delete(load);
    if (t.closed || this.sourceEpoch !== epoch) return detail;
    // What came in with a gap is shown until the session is here whole
    const hasGap = t.state.resyncEpoch !== gaps;
    if (hasGap && isLoaded()) return this.loadNow(sessionId);
    const loaded = (isFirst && !isLoaded() ? applyFirstDetail : applyDetailAgain)(t.state, detail, load.events);
    const filled = this.withFiles(loaded.lacking.reduce(withTextOnItsWay, loaded.state), detail.session.id);
    const nextState = hasGap && filled !== t.state
      ? { ...filled, behindSessions: setOwnRecordEntry(filled.behindSessions, sessionId, true as const) }
      : filled;
    if (nextState === t.state) {
      return hasGap ? this.loadNow(sessionId) : detail;
    }
    this.setState(nextState);
    for (const reply of loaded.lacking) void this.loadReply(reply);
    const mergedMessages = getOwn(nextState.messagesBySession, detail.session.id) ?? [];
    for (const m of mergedMessages) {
      if (m.deliveryState === 'streaming') {
        this.deliveredDeltaLen.set(m.id, Math.max(this.deliveredDeltaLen.get(m.id) ?? 0, m.content.length));
        const mergedThinking = getOwn(nextState.thinkingByMessage, m.id) ?? m.thinking;
        if (mergedThinking) {
          this.deliveredThinkingLen.set(m.id, Math.max(this.deliveredThinkingLen.get(m.id) ?? 0, mergedThinking.length));
        }
      }
    }
    if (hasGap) return this.loadNow(sessionId);
    // A piece that came meanwhile goes on after text that is in neither
    if (nextState.resyncSessionIds?.includes(sessionId)) this.loadAgain(sessionId);
    const firstId = detail.messages[0]?.id;
    if (wasBehind && firstId !== undefined && mergedMessages[0]?.id !== firstId) void this.renewBefore(sessionId, firstId).catch(() => {});
    return detail;
  }

  /** Reads the older messages that were kept over a gap once more, from `before` back, behind what is on the screen already. */
  private async renewBefore(sessionId: string, before: string): Promise<void> {
    const t = this.transport;
    const epoch = this.sourceEpoch;
    const gaps = t.state.resyncEpoch;
    for (let next: string | undefined = before; next !== undefined;) {
      const detail: SessionDetailSnapshot = await this.askForPart(sessionId, next);
      if (t.closed || this.sourceEpoch !== epoch || t.state.resyncEpoch !== gaps) return;
      const renewed = renewOlderMessages(t.state, detail, next);
      if (renewed === t.state) return;
      this.setState(this.withFiles(renewed, sessionId));
      const firstId = detail.messages[0]?.id;
      next = getOwn(renewed.messagesBySession, sessionId)?.[0]?.id === firstId ? undefined : firstId;
    }
  }

  /** Loads the messages before the ones loaded so far. False when there are none, or the session changed meanwhile. */
  async loadOlderMessages(sessionId: string): Promise<boolean> {
    const running = this.olderLoads.get(sessionId);
    if (running) return running;
    const load = this.loadPartBefore(sessionId).finally(() => { this.olderLoads.delete(sessionId); });
    this.olderLoads.set(sessionId, load);
    return load;
  }

  private async loadPartBefore(sessionId: string): Promise<boolean> {
    const t = this.transport;
    const epoch = this.sourceEpoch;
    const before = getOwn(t.state.messagesBySession, sessionId)?.[0]?.id;
    if (before === undefined || !getOwn(t.state.olderMessagesBySession, sessionId)) return false;
    const detail = await this.callUntilAnswered<SessionDetailSnapshot>(
      'session.detail',
      { sessionId, maxChars: this.partChars() ?? LARGEST_PART_CHARS, before, ...this.filesAlong() },
    );
    if (t.closed || this.sourceEpoch !== epoch) return false;
    const nextState = this.withFiles(applyOlderMessages(t.state, detail, before), sessionId);
    if (nextState === t.state) return false;
    this.setState(nextState, true);
    return true;
  }

  /**
   * Wake/resume handler: probes the existing socket/tunnel and if it does not answer
   * within `resumeReplacementAfterMs` (default 150ms), races healthy replacement routes
   * in tier order and cancels losing attempts as soon as the first route wins.
   */
  async resume(opts?: GoodVibesResumeOptions): Promise<ClientRoute | null> {
    const t = this.transport;
    if (t.disposed) {
      throw new Error('GoodVibesClient is disposed');
    }
    if (t.closed) {
      throw new Error('Client is closed');
    }
    if (t.reconnectTimer) {
      clearTimeout(t.reconnectTimer);
      t.reconnectTimer = null;
    }
    // Increment connectGen BEFORE aborting any prior in-flight connectOrderedRoutes() race so
    // stale reconnect `.catch()` handlers see `connectGen !== expectedGen` and never clobber state
    // or schedule duplicate reconnect timers.
    t.connectGen += 1;
    const resumeGen = t.connectGen;
    type LiveResumeHandle =
      | { readonly kind: 'existing' }
      | { readonly kind: 'ws'; readonly ws: WebSocket; readonly route: ClientRoute }
      | { readonly kind: 'sse'; readonly response: Response; readonly abort: AbortController; readonly route: ClientRoute }
      | { readonly kind: 'relay'; readonly tunnel: RelayTunnelConnection; readonly route: ClientRoute };

    const disposeHandle = (conn: LiveResumeHandle, reason: string): void => {
      if (conn.kind === 'ws') {
        try { conn.ws.close(); } catch { /* ignore */ }
      } else if (conn.kind === 'sse') {
        conn.abort.abort();
        void conn.response.body?.cancel().catch(() => {});
      } else if (conn.kind === 'relay') {
        conn.tunnel.close(reason);
      }
    };

    const existingProbe = (signal: AbortSignal): Promise<ResumeProbeResult<LiveResumeHandle>> => {
      if (signal.aborted || t.closed || t.disposed || t.connectGen !== resumeGen) {
        return Promise.resolve({ ok: false });
      }
      if (t.activeTransport === 'relay' && t.relayTunnel?.isConnected && t.sseAbort !== null) {
        const tunnel = t.relayTunnel;
        return new Promise<ResumeProbeResult<LiveResumeHandle>>((resolve) => {
          let done = false;
          const finish = (result: ResumeProbeResult<LiveResumeHandle>): void => {
            if (done) return;
            done = true;
            signal.removeEventListener('abort', onAbort);
            resolve(result);
          };
          const onAbort = (): void => finish({ ok: false });
          signal.addEventListener('abort', onAbort, { once: true });
          void tunnel.ping().then(
            () => {
              finish(signal.aborted || t.closed || t.disposed || t.connectGen !== resumeGen
                ? { ok: false }
                : { ok: true, connection: { kind: 'existing' } });
            },
            () => {
              finish({ ok: false });
            },
          );
        });
      }
      if (t.ws && t.ws.readyState === WS_READY_STATE_OPEN) {
        return new Promise<ResumeProbeResult<LiveResumeHandle>>((resolve) => {
          const onPong = (alive: boolean): void => {
            signal.removeEventListener('abort', onAbort);
            resolve(!alive || signal.aborted || t.closed || t.connectGen !== resumeGen
              ? { ok: false }
              : { ok: true, connection: { kind: 'existing' } });
          };
          const onAbort = (): void => {
            this.pendingPongWaiters.delete(onPong);
            resolve({ ok: false });
          };
          signal.addEventListener('abort', onAbort, { once: true });
          this.pendingPongWaiters.add(onPong);
          try {
            this.sendFrame({ kind: 'ping', ts: Date.now() });
          } catch {
            this.pendingPongWaiters.delete(onPong);
            signal.removeEventListener('abort', onAbort);
            resolve({ ok: false });
          }
        });
      }
      if (t.activeTransport === 'sse' && t.sseAbort !== null && !t.sseAbort.signal.aborted) {
        const base = this.resolveCurrentHttpBaseUrl();
        if (!base) return Promise.resolve({ ok: false });
        const fetchFn = resolveFetchImpl(this.options.fetchImpl);
        const activeSseAbort = t.sseAbort;
        return fetchFn(`${base}/health`, {
          method: 'GET',
          ...(hasBrowserWindow() ? { credentials: 'include' as RequestCredentials } : {}),
          signal,
        }).then(
          async (res) => {
            if (
              signal.aborted
              || t.closed
              || t.disposed
              || t.connectGen !== resumeGen
              || t.sseAbort !== activeSseAbort
              || activeSseAbort.signal.aborted
            ) {
              await res.body?.cancel().catch(() => {});
              return { ok: false };
            }
            if (!res.ok) {
              await res.body?.cancel().catch(() => {});
              return { ok: false };
            }
            const parsed: unknown = await res.json().catch(() => null);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              const rec = parsed as Record<string, unknown>;
              this.inspectDaemonProtocol({
                protocolVersion: typeof rec['protocolVersion'] === 'number' ? rec['protocolVersion'] : undefined,
                minClientProtocolVersion: typeof rec['minClientProtocolVersion'] === 'number' ? rec['minClientProtocolVersion'] : undefined,
                version: typeof rec['version'] === 'string' ? rec['version'] : undefined,
              });
            }
            return { ok: true, connection: { kind: 'existing' as const } };
          },
          () => ({ ok: false }),
        );
      }
      return Promise.resolve({ ok: false });
    };

    let candidates = t.routeSelector.listOrderedCandidates({
      environmentId: this.environmentId,
      includeInCooldown: false,
    });
    if (candidates.length === 0) {
      candidates = t.routeSelector.listOrderedCandidates({
        environmentId: this.environmentId,
        includeInCooldown: true,
      });
    }

    const dialers: CandidateDialer<LiveResumeHandle>[] = candidates.map((route) => ({
      route,
      dial: async (signal: AbortSignal): Promise<LiveResumeHandle> => {
        if (signal.aborted) throw new Error('Aborted');
        if (route.kind === 'relay') {
          const dialOpts = resolveRelayDialOptions(t, route);
          const dialer = t.relayOptions?.dialer ?? relayDialer;
          const tunnel = await dialer.dial(dialOpts, signal);
          return { kind: 'relay', tunnel, route };
        }
        if (this.options.transport === 'sse') {
          const sse = await dialSseRoute(t, route, signal);
          return { kind: 'sse', response: sse.response, abort: sse.abort, route };
        }
        if (this.options.transport === 'auto') {
          try {
            const ws = await dialWsRoute(t, route, signal);
            return { kind: 'ws', ws, route };
          } catch (wsErr) {
            if (signal.aborted) throw wsErr;
            const sse = await dialSseRoute(t, route, signal);
            return { kind: 'sse', response: sse.response, abort: sse.abort, route };
          }
        }
        const ws = await dialWsRoute(t, route, signal);
        return { kind: 'ws', ws, route };
      },
      dispose: (conn) => {
        disposeHandle(conn, 'resume-loser');
      },
    }));

    const resumeAbort = new AbortController();
    const externalSignal = opts?.signal;
    const onExternalAbort = (): void => {
      resumeAbort.abort(externalSignal?.reason);
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        resumeAbort.abort(externalSignal.reason);
      } else {
        externalSignal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    const abortThisResume = (): void => {
      resumeAbort.abort();
    };
    if (t.activeRaceAbort) {
      const prevAbort = t.activeRaceAbort;
      t.activeRaceAbort = null;
      prevAbort('Superseded by resume()');
    }
    t.activeRaceAbort = abortThisResume;

    let won: Awaited<ReturnType<typeof t.routeSelector.raceResumeConnection<LiveResumeHandle>>>;
    try {
      won = await t.routeSelector.raceResumeConnection(existingProbe, dialers, {
        environmentId: this.environmentId,
        resumeReplacementAfterMs: opts?.resumeReplacementAfterMs ?? this.options.resumeReplacementAfterMs ?? DEFAULT_RESUME_REPLACEMENT_AFTER_MS,
        ...(opts?.existingProbeTimeoutMs !== undefined ? { existingProbeTimeoutMs: opts.existingProbeTimeoutMs } : {}),
        timer: opts?.timer,
        signal: resumeAbort.signal,
      });
    } catch (err) {
      if (t.activeRaceAbort === abortThisResume) {
        t.activeRaceAbort = null;
      }
      if (!resumeAbort.signal.aborted && !t.closed && !t.disposed && t.connectGen === resumeGen) {
        const lastError = asNotConnected(err);
        let reconnectGen = resumeGen;
        if (hasLiveTransportForReconnectGuard(t)) {
          // Existing half-open transport failed its wake probe and all replacement routes failed:
          // tear down the confirmed-dead transport so reconnect is not suppressed and state cannot stick in 'connected'.
          cleanupActiveTransport(t, lastError.message);
          reconnectGen = t.connectGen;
          this.setState({ ...t.state, connection: 'disconnected', lastError });
        }
        scheduleReconnectAfterFailure(t, reconnectGen, lastError);
      } else {
        // It was stopped, which is no reason for a person to read
        scheduleReconnectAfterFailure(t, resumeGen);
      }
      throw err;
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort);
      if (t.activeRaceAbort === abortThisResume) {
        t.activeRaceAbort = null;
      }
    }

    if (t.closed || t.disposed || t.connectGen !== resumeGen) {
      if (won.source === 'replacement') {
        disposeHandle(won.connection, t.closed ? 'client-closed' : 'resume-superseded');
      }
      throw new Error(
        t.disposed
          ? 'GoodVibesClient is disposed'
          : t.closed
            ? 'Client is closed'
            : 'Superseded by disconnect or new connect() call',
      );
    }

    if (won.source === 'existing') {
      if (t.activeRoute) {
        t.routeSelector.markHealthy(getRouteKey(t.activeRoute), this.environmentId);
      }
      return t.activeRoute;
    }

    const conn = won.connection;
    if (conn.kind === 'relay') {
      cleanupActiveTransport(t, 'Connection replaced by resume()');
      const adoptGen = t.connectGen;
      attachRelayTunnel(t, conn.tunnel, conn.route);
      try {
        await connectSse(t, {
          fetchFn: (input, init) => conn.tunnel.fetch(input, init),
          transportLabel: 'relay',
          sseUrl: buildRelativeSsePath(this.options, t.state.cursor),
        });
        if (t.closed || t.disposed || t.connectGen !== adoptGen) {
          throw new Error('Connection superseded');
        }
        t.routeSelector.markHealthy(getRouteKey(conn.route), this.environmentId);
      } catch (err) {
        if (t.relayTunnel === conn.tunnel) {
          detachRelayTunnel(t, 'sse-open-failed');
        }
        if (!t.closed && !t.disposed && t.connectGen === adoptGen) {
          const lastError = asNotConnected(err);
          t.routeSelector.markFailed(getRouteKey(conn.route), {
            reason: lastError.message,
            environmentId: this.environmentId,
          });
          scheduleReconnectAfterFailure(t, adoptGen, lastError);
        }
        throw err;
      }
      return conn.route;
    }
    if (conn.kind === 'ws') {
      cleanupActiveTransport(t, 'Connection replaced by resume()');
      const adoptGen = t.connectGen;
      try {
        adoptConnectedWebSocket(t, conn.ws, conn.route);
      } catch (err) {
        const lastError = asNotConnected(err);
        t.routeSelector.markFailed(getRouteKey(conn.route), {
          reason: lastError.message,
          environmentId: this.environmentId,
        });
        if (!t.closed && !t.disposed && t.connectGen === adoptGen) {
          this.setState({ ...t.state, connection: 'disconnected', lastError });
          scheduleReconnectAfterFailure(t, adoptGen, lastError);
        }
        throw lastError;
      }
      return conn.route;
    }
    if (conn.kind === 'sse') {
      cleanupActiveTransport(t, 'Connection replaced by resume()');
      const adoptGen = t.connectGen;
      try {
        adoptConnectedSse(t, conn.response, conn.abort, conn.route);
      } catch (err) {
        const lastError = asNotConnected(err);
        t.routeSelector.markFailed(getRouteKey(conn.route), {
          reason: lastError.message,
          environmentId: this.environmentId,
        });
        if (!t.closed && !t.disposed && t.connectGen === adoptGen) {
          this.setState({ ...t.state, connection: 'disconnected', lastError });
          scheduleReconnectAfterFailure(t, adoptGen, lastError);
        }
        throw lastError;
      }
      return conn.route;
    }
    return t.activeRoute;
  }

  private teardownTransport(reason: string): void {
    const t = this.transport;
    t.closed = true;
    this.sourceEpoch += 1;
    cleanupActiveTransport(t, reason);
    this.pendingGapReset = false;
    t.snapshotResyncInFlight = false;
    this.deliveredDeltaLen.clear();
    this.deliveredThinkingLen.clear();
    this.loadsAgain.clear();
    this.repliesAsked.clear();
  }

  /** Forgets how to get into the service, and everything that is held of it. */
  private leaveService(reason: string, next: ClientRuntimeState): void {
    const t = this.transport;
    this.authToken = undefined;
    t.relayOptions = undefined;
    this.boundEndpointKeys = new Set();
    this.ptyBuffers.clear();
    this.lateFiles.clear();
    this.teardownTransport(reason);
    t.reconnectAttempt = 0;
    t.hasOpenedWsOnce = false;
    this.setState(next, true);
  }

  private endAsRemoved(removal: DeviceRemovedError, connectGen: number): void {
    const t = this.transport;
    const { message, serviceId = t.state.serviceId } = removal;
    // Of a connection that was replaced since, with another key it may be
    if (t.closed || t.disposed || t.connectGen !== connectGen) return;
    this.leaveService(message, { ...createInitialClientState(), serviceId, isRemoved: true, lastError: removal });
  }

  private signInToEnd(): SignInToEnd | undefined {
    const t = this.transport;
    if (t.disposed) return undefined;
    const route = t.activeRoute ?? t.routeSelector.getRoutes(this.environmentId)[0] ?? null;
    const token = this.getTokenForRoute(route);
    try {
      if (route?.kind === 'relay') return token ? relaySignIn(token, resolveRelayDialOptions(t, route)) : undefined;
      const base = route ? deriveHttpBaseUrl(route.url, route.httpBaseUrl) : this.resolveCurrentHttpBaseUrl();
      return base && (token || isWithCookie({ base })) ? { base, token, headers: shareHeaders(this.options, base) } : undefined;
    } catch {
      // Without a usable address it was never signed in
      return undefined;
    }
  }

  /** Disconnects and wipes what this client holds, at once. Answers what it was signed in with, which `endSignIn` ends in the service. */
  logout(): SignInToEnd | undefined {
    const signIn = this.signInToEnd();
    this.leaveService('Client logged out', createInitialClientState());
    return signIn;
  }

  disconnect(): void {
    this.teardownTransport('Client disconnected');
    this.setState({ ...this.transport.state, connection: 'disconnected' }, true);
  }

  /**
   * Permanently seal and detach this client from any shared `MultiRouteSelector`, wiping
   * in-memory bearer/relay credentials so subsequent `connect()` / `resume()` / `call()`
   * invocations fail closed and can never exfiltrate credentials to reassigned hosts.
   */
  dispose(): void {
    const t = this.transport;
    if (t.disposed) return;
    t.disposed = true;
    this.authToken = undefined;
    t.relayOptions = undefined;
    this.boundEndpointKeys = new Set();
    t.routeSelector = new MultiRouteSelector();
    t.activeRoute = null;
    this.ptyBuffers.clear();
    this.lateFiles.clear();
    this.teardownTransport('Client disposed');
    this.setState({ ...t.state, connection: 'disconnected' }, true);
    this.listeners.clear();
    this.eventListeners.clear();
  }
}
