import type {
  ApprovalRecord,
  AutonomyLevel,
  CheckpointRecord,
  DriverId,
  DriverStatusRecord,
  EventDomain,
  EventEnvelope,
  FleetNodeRecord,
  MessageRecord,
  PermissionMode,
  PreviewTargetRecord,
  ProjectRecord,
  QueuedMessageRecord,
  SessionDetailSnapshot,
  SessionEvent,
  SessionRecord,
  ShellSnapshot,
  TurnUsage,
  WsClientFrame,
  WsServerFrame,
} from '@goodvibes/contracts';
import {
  permissionModeToAutonomyLevel,
  WEBSOCKET_CHUNK_CHARS,
  WEBSOCKET_MAX_MESSAGE_CHARS,
  WsChunkFrameSchema,
} from '@goodvibes/contracts';

export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface ClientRuntimeState {
  readonly connection: ConnectionState;
  readonly cursor: number;
  readonly permissionMode: PermissionMode;
  readonly autonomyLevel: AutonomyLevel;
  readonly defaultDriver: DriverId;
  readonly providerDrivers: Readonly<Record<string, DriverId>>;
  readonly drivers: readonly DriverStatusRecord[];
  readonly projects: readonly ProjectRecord[];
  readonly sessions: readonly SessionRecord[];
  readonly approvals: readonly ApprovalRecord[];
  readonly fleet: readonly FleetNodeRecord[];
  readonly previews: readonly PreviewTargetRecord[];
  readonly messagesBySession: Readonly<Record<string, readonly MessageRecord[]>>;
  readonly queuedBySession: Readonly<Record<string, readonly QueuedMessageRecord[]>>;
  readonly checkpointsBySession: Readonly<Record<string, readonly CheckpointRecord[]>>;
  readonly ptyOutputById: Readonly<Record<string, string>>;
  readonly ptyTotalLenById: Readonly<Record<string, number>>;
  readonly thinkingByMessage: Readonly<Record<string, string>>;
  readonly lastUsageBySession: Readonly<Record<string, TurnUsage>>;
  readonly lastError?: string | undefined;
}

export function createInitialClientState(): ClientRuntimeState {
  return {
    connection: 'disconnected',
    cursor: 0,
    permissionMode: 'jev-decides',
    autonomyLevel: 'medium',
    defaultDriver: 'native',
    providerDrivers: {},
    drivers: [],
    projects: [],
    sessions: [],
    approvals: [],
    fleet: [],
    previews: [],
    messagesBySession: {},
    queuedBySession: {},
    checkpointsBySession: {},
    ptyOutputById: {},
    ptyTotalLenById: {},
    thinkingByMessage: {},
    lastUsageBySession: {},
  };
}

export function applyShellSnapshot(state: ClientRuntimeState, snap: ShellSnapshot): ClientRuntimeState {
  return {
    ...state,
    cursor: snap.cursor,
    permissionMode: snap.permissionMode,
    autonomyLevel: snap.autonomyLevel ?? permissionModeToAutonomyLevel(snap.permissionMode),
    defaultDriver: snap.defaultDriver,
    providerDrivers: snap.providerDrivers,
    drivers: snap.drivers,
    projects: snap.projects,
    sessions: snap.sessions,
    approvals: snap.approvals,
    fleet: snap.fleet,
    previews: snap.previews,
  };
}

export function applySessionDetail(state: ClientRuntimeState, detail: SessionDetailSnapshot): ClientRuntimeState {
  const sid = detail.session.id;
  let thinkingByMessage: Record<string, string> | undefined;
  for (const m of detail.messages) {
    if (m.thinking) {
      if (!thinkingByMessage) thinkingByMessage = { ...state.thinkingByMessage };
      thinkingByMessage[m.id] = m.thinking;
    }
  }
  const lastUsageBySession = detail.session.lastUsage
    ? { ...state.lastUsageBySession, [sid]: detail.session.lastUsage }
    : state.lastUsageBySession;
  return {
    ...state,
    cursor: Math.max(state.cursor, detail.cursor),
    sessions: upsertById(state.sessions, detail.session),
    messagesBySession: { ...state.messagesBySession, [sid]: detail.messages },
    queuedBySession: { ...state.queuedBySession, [sid]: detail.queued },
    checkpointsBySession: { ...state.checkpointsBySession, [sid]: detail.checkpoints },
    thinkingByMessage: thinkingByMessage ?? state.thinkingByMessage,
    lastUsageBySession,
  };
}

function upsertById<T extends { readonly id: string }>(list: readonly T[], item: T): T[] {
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx === -1) return [item, ...list];
  const copy = [...list];
  copy[idx] = item;
  return copy;
}

function upsertMessage(list: readonly MessageRecord[], item: MessageRecord): MessageRecord[] {
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx === -1) return [...list, item];
  const copy = [...list];
  copy[idx] = item;
  return copy;
}

function mergeDeltaText(existing: string, delta: string, offset?: number, isEphemeral = false): string {
  if (offset === undefined) return existing + delta;
  if (offset === existing.length) return existing + delta;
  if (offset < existing.length) {
    if (offset + delta.length <= existing.length) return existing;
    return existing + delta.slice(existing.length - offset);
  }
  // offset > existing.length: drop out-of-order ephemeral chunk so durable catch-up doesn't shift indices
  if (isEphemeral) return existing;
  return existing + delta;
}

export function applyEnvelope(state: ClientRuntimeState, env: EventEnvelope): ClientRuntimeState {
  if (env.seq === 0) {
    // Ephemeral live streaming delta (does not advance durable cursor)
    return applySessionEvent(state, env.event, true);
  }
  if (env.seq <= state.cursor) return state;
  const next = applySessionEvent(state, env.event, false);
  return { ...next, cursor: env.seq };
}

export function applySessionEvent(state: ClientRuntimeState, ev: SessionEvent, isEphemeral = false): ClientRuntimeState {
  switch (ev.type) {
    case 'project.upserted':
      return { ...state, projects: upsertById(state.projects, ev.project) };
    case 'project.deleted':
      return { ...state, projects: state.projects.filter((p) => p.id !== ev.projectId) };
    case 'session.created':
    case 'session.updated':
      return { ...state, sessions: upsertById(state.sessions, ev.session) };
    case 'session.deleted':
      return { ...state, sessions: state.sessions.filter((s) => s.id !== ev.sessionId) };
    case 'message.upserted': {
      const prev = state.messagesBySession[ev.message.sessionId] ?? [];
      return {
        ...state,
        messagesBySession: { ...state.messagesBySession, [ev.message.sessionId]: upsertMessage(prev, ev.message) },
      };
    }
    case 'queue.enqueued': {
      const prev = state.queuedBySession[ev.item.sessionId] ?? [];
      const next = [...prev.filter((q) => q.id !== ev.item.id), ev.item].sort((a, b) => a.position - b.position);
      return { ...state, queuedBySession: { ...state.queuedBySession, [ev.item.sessionId]: next } };
    }
    case 'queue.edited': {
      const prev = state.queuedBySession[ev.sessionId] ?? [];
      return {
        ...state,
        queuedBySession: {
          ...state.queuedBySession,
          [ev.sessionId]: prev.map((q) => (q.id === ev.itemId ? { ...q, content: ev.content } : q)),
        },
      };
    }
    case 'queue.deleted':
    case 'queue.dequeued': {
      const prev = state.queuedBySession[ev.sessionId] ?? [];
      return {
        ...state,
        queuedBySession: { ...state.queuedBySession, [ev.sessionId]: prev.filter((q) => q.id !== ev.itemId) },
      };
    }
    case 'turn.started': {
      const now = Date.now();
      const prev = state.messagesBySession[ev.sessionId] ?? [];
      const placeholder: MessageRecord = {
        id: ev.assistantMessageId,
        sessionId: ev.sessionId,
        turnId: ev.turnId,
        role: 'assistant',
        content: '',
        driverId: ev.driverId,
        deliveryState: 'streaming',
        tools: [],
        createdAt: now,
        updatedAt: now,
      };
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === ev.sessionId ? { ...s, status: 'running', activeTurnId: ev.turnId, updatedAt: now } : s,
        ),
        messagesBySession: { ...state.messagesBySession, [ev.sessionId]: upsertMessage(prev, placeholder) },
      };
    }
    case 'turn.delta': {
      const prev = state.messagesBySession[ev.sessionId] ?? [];
      const updated = prev.map((m) =>
        m.id === ev.assistantMessageId
          ? {
              ...m,
              content: mergeDeltaText(m.content, ev.delta, ev.offset, isEphemeral),
              deliveryState: 'streaming' as const,
              updatedAt: Date.now(),
            }
          : m,
      );
      return { ...state, messagesBySession: { ...state.messagesBySession, [ev.sessionId]: updated } };
    }
    case 'turn.thinking_delta': {
      const prev = state.thinkingByMessage[ev.assistantMessageId] ?? '';
      return {
        ...state,
        thinkingByMessage: {
          ...state.thinkingByMessage,
          [ev.assistantMessageId]: mergeDeltaText(prev, ev.delta, ev.offset, isEphemeral),
        },
      };
    }
    case 'turn.usage': {
      return {
        ...state,
        lastUsageBySession: { ...state.lastUsageBySession, [ev.sessionId]: ev.usage },
      };
    }
    case 'turn.tool_call': {
      const prev = state.messagesBySession[ev.sessionId] ?? [];
      const updated = prev.map((m) => {
        if (m.turnId !== ev.turnId || m.role !== 'assistant') return m;
        const tools = [...(m.tools ?? []).filter((t) => t.callId !== ev.tool.callId), ev.tool];
        return { ...m, tools, updatedAt: Date.now() };
      });
      return { ...state, messagesBySession: { ...state.messagesBySession, [ev.sessionId]: updated } };
    }
    case 'turn.tool_result': {
      const prev = state.messagesBySession[ev.sessionId] ?? [];
      const updated = prev.map((m) => {
        if (m.turnId !== ev.turnId || m.role !== 'assistant') return m;
        const tools = (m.tools ?? []).map((t) =>
          t.callId === ev.callId
            ? {
                ...t,
                status: ev.status,
                ...(ev.detail !== undefined ? { detail: ev.detail } : {}),
                ...(ev.error !== undefined ? { error: ev.error } : {}),
                finishedAt: ev.finishedAt,
              }
            : t,
        );
        return { ...m, tools, updatedAt: Date.now() };
      });
      return { ...state, messagesBySession: { ...state.messagesBySession, [ev.sessionId]: updated } };
    }
    case 'turn.completed': {
      const prev = state.messagesBySession[ev.sessionId] ?? [];
      const updated = prev.map((m) =>
        m.id === ev.assistantMessageId
          ? { ...m, content: ev.content, deliveryState: 'sent' as const, updatedAt: Date.now() }
          : m,
      );
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === ev.sessionId ? { ...s, status: 'idle', activeTurnId: null, updatedAt: Date.now() } : s,
        ),
        messagesBySession: { ...state.messagesBySession, [ev.sessionId]: updated },
      };
    }
    case 'turn.cancelled': {
      const prev = state.messagesBySession[ev.sessionId] ?? [];
      const updated = prev.map((m) =>
        m.id === ev.assistantMessageId
          ? { ...m, content: ev.partialContent, deliveryState: 'cancelled' as const, updatedAt: Date.now() }
          : m,
      );
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === ev.sessionId ? { ...s, status: 'idle', activeTurnId: null, updatedAt: Date.now() } : s,
        ),
        messagesBySession: { ...state.messagesBySession, [ev.sessionId]: updated },
      };
    }
    case 'turn.failed': {
      const prev = state.messagesBySession[ev.sessionId] ?? [];
      const updated = prev.map((m) =>
        m.id === ev.assistantMessageId
          ? {
              ...m,
              content: m.content
                ? (m.content.includes(ev.error) ? m.content : `${m.content}\n\n> **Error:** ${ev.error}`)
                : `Error: ${ev.error}`,
              deliveryState: 'failed' as const,
              updatedAt: Date.now(),
            }
          : m,
      );
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === ev.sessionId ? { ...s, status: 'idle', activeTurnId: null, updatedAt: Date.now() } : s,
        ),
        messagesBySession: { ...state.messagesBySession, [ev.sessionId]: updated },
      };
    }
    case 'approval.requested':
      return {
        ...state,
        approvals: upsertById(state.approvals, ev.approval),
        sessions: state.sessions.map((s) =>
          s.id === ev.approval.sessionId ? { ...s, status: 'waiting_approval' } : s,
        ),
      };
    case 'approval.resolved': {
      const remaining = state.approvals.filter((a) => a.id !== ev.approval.id);
      const stillWaiting = remaining.some((a) => a.sessionId === ev.approval.sessionId);
      return {
        ...state,
        approvals: remaining,
        sessions: state.sessions.map((s) =>
          s.id === ev.approval.sessionId && s.status === 'waiting_approval'
            ? { ...s, status: stillWaiting ? 'waiting_approval' : (s.activeTurnId ? 'running' : 'idle') }
            : s,
        ),
      };
    }
    case 'checkpoint.created': {
      const prev = state.checkpointsBySession[ev.checkpoint.sessionId] ?? [];
      return {
        ...state,
        checkpointsBySession: {
          ...state.checkpointsBySession,
          [ev.checkpoint.sessionId]: [ev.checkpoint, ...prev.filter((c) => c.id !== ev.checkpoint.id)],
        },
      };
    }
    case 'fleet.upserted':
      return { ...state, fleet: upsertById(state.fleet, ev.node) };
    case 'fleet.removed':
      return { ...state, fleet: state.fleet.filter((n) => n.id !== ev.nodeId) };
    case 'preview.updated':
      return { ...state, previews: ev.targets };
    case 'pty.output': {
      const prev = state.ptyOutputById[ev.ptyId] ?? '';
      const next = (prev + ev.chunk).slice(-64 * 1024);
      const prevTotal = state.ptyTotalLenById[ev.ptyId] ?? 0;
      return {
        ...state,
        ptyOutputById: { ...state.ptyOutputById, [ev.ptyId]: next },
        ptyTotalLenById: { ...state.ptyTotalLenById, [ev.ptyId]: prevTotal + ev.chunk.length },
      };
    }
    case 'pty.exited':
      return state;
    case 'settings.updated':
      return {
        ...state,
        permissionMode: ev.permissionMode,
        autonomyLevel: ev.autonomyLevel ?? permissionModeToAutonomyLevel(ev.permissionMode),
        defaultDriver: ev.defaultDriver,
        providerDrivers: ev.providerDrivers,
      };
  }
}

export type ClientTransportMode = 'ws' | 'sse' | 'auto';

export interface GoodVibesClientOptions {
  readonly wsUrl: string;
  readonly httpBaseUrl?: string | undefined;
  readonly token?: string | undefined;
  readonly transport?: ClientTransportMode | undefined;
  readonly sessionId?: string | undefined;
  readonly domains?: readonly EventDomain[] | undefined;
  readonly reconnect?: boolean | undefined;
  readonly maxReconnectDelayMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
}

type StateListener = (state: ClientRuntimeState) => void;
type EventListener = (envelope: EventEnvelope) => void;

interface PendingRpc {
  readonly resolve: (val: unknown) => void;
  readonly reject: (err: Error) => void;
}

interface PendingChunkStream {
  id: string | undefined;
  parts: string[];
  chars: number;
}

function deriveHttpBaseUrl(wsUrl: string, override?: string): string {
  if (override) return override.replace(/\/+$/, '');
  const u = new URL(wsUrl);
  u.protocol = u.protocol === 'wss:' ? 'https:' : 'http:';
  u.pathname = u.pathname.replace(/\/ws\/?$/, '') || '';
  u.search = '';
  u.hash = '';
  return u.toString().replace(/\/+$/, '');
}

function encodeOutboundWsFrames(serialized: string): string[] {
  if (serialized.length > WEBSOCKET_MAX_MESSAGE_CHARS) {
    throw new Error(`WebSocket message of ${serialized.length} characters exceeds the ${WEBSOCKET_MAX_MESSAGE_CHARS} character limit`);
  }
  if (serialized.length <= WEBSOCKET_CHUNK_CHARS) return [serialized];
  const id = `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
  const out: string[] = [];
  for (let offset = 0, index = 0; offset < serialized.length; offset += WEBSOCKET_CHUNK_CHARS, index += 1) {
    out.push(JSON.stringify({
      type: 'chunk',
      id,
      index,
      final: offset + WEBSOCKET_CHUNK_CHARS >= serialized.length,
      data: serialized.slice(offset, offset + WEBSOCKET_CHUNK_CHARS),
    }));
  }
  return out;
}

/**
 * Single shared WebSocket (+ SSE fallback) cursor-resumable projection client used by
 * WebUI (`apps/web`), Tauri Desktop (`apps/desktop`), and CLI/TUI (`apps/cli`).
 */
export class GoodVibesClient {
  private state: ClientRuntimeState = createInitialClientState();
  private readonly listeners = new Set<StateListener>();
  private readonly eventListeners = new Set<EventListener>();
  private readonly pendingRpc = new Map<string, PendingRpc>();
  private readonly chunkState: PendingChunkStream = { id: undefined, parts: [], chars: 0 };
  private ws: WebSocket | null = null;
  private sseAbort: AbortController | null = null;
  private activeTransport: 'ws' | 'sse' = 'ws';
  private reqCounter = 1;
  private closed = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private openResolve: (() => void) | null = null;
  private openReject: ((err: Error) => void) | null = null;

  constructor(private readonly options: GoodVibesClientOptions) {
    this.activeTransport = options.transport === 'sse' ? 'sse' : 'ws';
  }

  getState(): ClientRuntimeState {
    return this.state;
  }

  getActiveTransport(): 'ws' | 'sse' {
    return this.activeTransport;
  }

  subscribeState(fn: StateListener): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  }

  subscribeEvents(fn: EventListener): () => void {
    this.eventListeners.add(fn);
    return () => { this.eventListeners.delete(fn); };
  }

  private setState(next: ClientRuntimeState): void {
    this.state = next;
    for (const fn of this.listeners) fn(next);
  }

  async connect(): Promise<void> {
    this.closed = false;
    const mode = this.options.transport ?? 'ws';
    if (mode === 'sse') {
      this.activeTransport = 'sse';
      return this.connectSse();
    }
    this.activeTransport = 'ws';
    return new Promise<void>((resolve, reject) => {
      this.openResolve = resolve;
      this.openReject = reject;
      this.openSocket();
    });
  }

  private buildUrl(): string {
    if (!this.options.token) return this.options.wsUrl;
    const sep = this.options.wsUrl.includes('?') ? '&' : '?';
    return `${this.options.wsUrl}${sep}token=${encodeURIComponent(this.options.token)}`;
  }

  private buildSseUrl(): string {
    const base = deriveHttpBaseUrl(this.options.wsUrl, this.options.httpBaseUrl);
    const params = new URLSearchParams();
    if (this.options.sessionId) params.set('sessionId', this.options.sessionId);
    if (this.options.domains && this.options.domains.length > 0) {
      params.set('domains', this.options.domains.join(','));
    }
    if (this.state.cursor > 0) {
      params.set('sinceSeq', String(this.state.cursor));
    }
    const qs = params.toString();
    return `${base}/api/events${qs ? `?${qs}` : ''}`;
  }

  private resetChunkState(): void {
    this.chunkState.id = undefined;
    this.chunkState.parts = [];
    this.chunkState.chars = 0;
  }

  private reassembleIncomingWsMessage(raw: string): unknown | undefined {
    if (raw.length > WEBSOCKET_MAX_MESSAGE_CHARS) return undefined;
    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(raw);
    } catch {
      return undefined;
    }
    if (!parsedJson || typeof parsedJson !== 'object' || (parsedJson as { type?: unknown }).type !== 'chunk') {
      return parsedJson;
    }
    const chunk = WsChunkFrameSchema.safeParse(parsedJson);
    if (!chunk.success) {
      this.resetChunkState();
      return undefined;
    }
    const { id, index, final, data } = chunk.data;
    if (
      data.length > WEBSOCKET_CHUNK_CHARS
      || index !== this.chunkState.parts.length
      || (this.chunkState.id !== undefined && id !== this.chunkState.id)
      || this.chunkState.chars + data.length > WEBSOCKET_MAX_MESSAGE_CHARS
    ) {
      this.resetChunkState();
      return undefined;
    }
    this.chunkState.id = id;
    this.chunkState.parts.push(data);
    this.chunkState.chars += data.length;
    if (!final) return undefined;
    const joined = this.chunkState.parts.join('');
    this.resetChunkState();
    try {
      return JSON.parse(joined) as unknown;
    } catch {
      return undefined;
    }
  }

  private openSocket(): void {
    if (this.closed) return;
    this.setState({
      ...this.state,
      connection: this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
    });
    const ws = new WebSocket(this.buildUrl());
    this.ws = ws;
    let openedOnce = false;

    ws.addEventListener('open', () => {
      openedOnce = true;
      this.activeTransport = 'ws';
      this.reconnectAttempt = 0;
      this.setState({ ...this.state, connection: 'connected', lastError: undefined });
      this.sendFrame({
        kind: 'subscribe',
        ...(this.options.sessionId ? { sessionId: this.options.sessionId } : {}),
        ...(this.options.domains && this.options.domains.length > 0 ? { domains: [...this.options.domains] } : {}),
        sinceSeq: this.state.cursor,
      });
      if (this.openResolve) {
        const r = this.openResolve;
        this.openResolve = null;
        this.openReject = null;
        r();
      }
    });

    ws.addEventListener('message', (ev) => {
      const raw = typeof ev.data === 'string' ? ev.data : '';
      if (!raw) return;
      const assembled = this.reassembleIncomingWsMessage(raw);
      if (assembled === undefined) return;
      this.handleFrame(assembled as WsServerFrame);
    });

    ws.addEventListener('close', () => {
      this.ws = null;
      this.resetChunkState();
      for (const p of this.pendingRpc.values()) {
        p.reject(new Error('WebSocket disconnected'));
      }
      this.pendingRpc.clear();
      if (!openedOnce && !this.closed && this.options.transport === 'auto') {
        // Automatic fallback to SSE transport when WebSocket upgrade is blocked/unavailable
        this.activeTransport = 'sse';
        const resolvePending = this.openResolve;
        const rejectPending = this.openReject;
        this.openResolve = null;
        this.openReject = null;
        this.connectSse().then(
          () => resolvePending?.(),
          (err) => {
            const errorObj = err instanceof Error ? err : new Error(String(err));
            if (rejectPending) {
              rejectPending(errorObj);
            } else {
              this.setState({ ...this.state, lastError: errorObj.message });
              this.scheduleSseReconnect();
            }
          },
        );
        return;
      }
      if (this.closed || this.options.reconnect === false) {
        if (this.openReject) {
          const rej = this.openReject;
          this.openResolve = null;
          this.openReject = null;
          rej(new Error('WebSocket failed to connect'));
        }
        this.setState({ ...this.state, connection: 'disconnected' });
        return;
      }
      this.setState({ ...this.state, connection: 'reconnecting' });
      const maxDelay = this.options.maxReconnectDelayMs ?? 10_000;
      const delay = Math.min(maxDelay, 250 * 2 ** Math.min(this.reconnectAttempt, 6));
      this.reconnectAttempt += 1;
      this.reconnectTimer = setTimeout(() => this.openSocket(), delay);
    });

    ws.addEventListener('error', () => {
      this.setState({ ...this.state, lastError: 'WebSocket connection error' });
    });
  }

  private async connectSse(): Promise<void> {
    if (this.closed) return;
    this.setState({
      ...this.state,
      connection: this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
    });
    const fetchFn = this.options.fetchImpl ?? globalThis.fetch;
    const abort = new AbortController();
    this.sseAbort = abort;
    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
    };
    if (this.options.token) {
      headers['Authorization'] = `Bearer ${this.options.token}`;
    }
    if (this.state.cursor > 0) {
      headers['Last-Event-ID'] = String(this.state.cursor);
    }

    const res = await fetchFn(this.buildSseUrl(), {
      method: 'GET',
      headers,
      signal: abort.signal,
    });
    if (!res.ok || !res.body) {
      throw new Error(`SSE connection failed (${res.status})`);
    }

    this.reconnectAttempt = 0;
    this.setState({ ...this.state, connection: 'connected', lastError: undefined });

    // Consume SSE stream in the background; resolve connect() as soon as the stream headers open.
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    void (async () => {
      let buffer = '';
      let eventType = 'message';
      let dataLines: string[] = [];
      const flushBlock = (): void => {
        if (dataLines.length === 0) {
          eventType = 'message';
          return;
        }
        const payload = dataLines.join('\n');
        dataLines = [];
        try {
          const parsed = JSON.parse(payload) as unknown;
          if (eventType === 'snapshot') {
            this.handleFrame({ kind: 'snapshot', snapshot: parsed as ShellSnapshot });
          } else if (eventType === 'gap') {
            const g = parsed as { expectedSeq: number; currentSeq: number };
            this.handleFrame({ kind: 'gap', expectedSeq: g.expectedSeq, currentSeq: g.currentSeq });
          } else if (eventType === 'event' || eventType === 'message') {
            this.handleFrame({ kind: 'event', envelope: parsed as EventEnvelope });
          }
        } catch {
          // Ignore malformed SSE payloads
        }
        eventType = 'message';
      };

      try {
        while (!this.closed) {
          const chunk = await reader.read();
          if (chunk.done) break;
          buffer += decoder.decode(chunk.value, { stream: true });
          let nl = buffer.indexOf('\n');
          while (nl !== -1) {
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
              else if (field === 'data') dataLines.push(val);
            }
            nl = buffer.indexOf('\n');
          }
        }
      } catch {
        // Stream aborted or disconnected
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
        if (this.sseAbort === abort) this.sseAbort = null;
        if (!this.closed) {
          if (this.options.reconnect === false) {
            this.setState({ ...this.state, connection: 'disconnected' });
          } else {
            this.scheduleSseReconnect();
          }
        }
      }
    })();
  }

  private scheduleSseReconnect(): void {
    if (this.closed || this.options.reconnect === false) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.setState({ ...this.state, connection: 'reconnecting' });
    const maxDelay = this.options.maxReconnectDelayMs ?? 10_000;
    const delay = Math.min(maxDelay, 250 * 2 ** Math.min(this.reconnectAttempt, 6));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectSse().catch((err) => {
        this.setState({
          ...this.state,
          lastError: err instanceof Error ? err.message : String(err),
        });
        this.scheduleSseReconnect();
      });
    }, delay);
  }

  private handleFrame(frame: WsServerFrame): void {
    switch (frame.kind) {
      case 'snapshot':
        this.setState(applyShellSnapshot(this.state, frame.snapshot));
        break;
      case 'event':
        this.setState(applyEnvelope(this.state, frame.envelope));
        for (const fn of this.eventListeners) fn(frame.envelope);
        break;
      case 'gap':
        this.setState({ ...this.state, cursor: 0 });
        break;
      case 'rpc.response': {
        const p = this.pendingRpc.get(frame.requestId);
        if (p) {
          this.pendingRpc.delete(frame.requestId);
          if (frame.ok) p.resolve(frame.result);
          else p.reject(new Error(frame.error?.message ?? 'RPC error'));
        }
        break;
      }
      case 'pong':
        break;
      case 'error':
        this.setState({ ...this.state, lastError: `${frame.code}: ${frame.message}` });
        break;
    }
  }

  private sendFrame(frame: WsClientFrame): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('GoodVibes client is not connected');
    }
    const serialized = JSON.stringify(frame);
    for (const part of encodeOutboundWsFrames(serialized)) {
      this.ws.send(part);
    }
  }

  async call<TResult = unknown>(
    method: string,
    params?: unknown,
    idempotencyKey?: string,
  ): Promise<TResult> {
    if (this.activeTransport === 'sse' || !this.ws || this.ws.readyState !== WebSocket.OPEN) {
      if (this.activeTransport === 'sse') {
        const fetchFn = this.options.fetchImpl ?? globalThis.fetch;
        const base = deriveHttpBaseUrl(this.options.wsUrl, this.options.httpBaseUrl);
        const headers: Record<string, string> = {
          'Content-Type': 'application/json',
        };
        if (this.options.token) headers['Authorization'] = `Bearer ${this.options.token}`;
        if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
        const res = await fetchFn(`${base}/api/rpc`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ method, ...(params !== undefined ? { params } : {}) }),
        });
        const body = await res.json() as { ok?: boolean; result?: unknown; error?: { message?: string } };
        if (!res.ok || body.ok === false) {
          throw new Error(body.error?.message ?? `RPC failed (${res.status})`);
        }
        return body.result as TResult;
      }
    }
    const requestId = `req_${this.reqCounter++}`;
    return new Promise<TResult>((resolve, reject) => {
      this.pendingRpc.set(requestId, {
        resolve: (v) => resolve(v as TResult),
        reject,
      });
      try {
        this.sendFrame({
          kind: 'rpc.request',
          requestId,
          method,
          ...(params !== undefined ? { params } : {}),
          ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
        });
      } catch (err) {
        this.pendingRpc.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async loadSessionDetail(sessionId: string): Promise<SessionDetailSnapshot> {
    const detail = await this.call<SessionDetailSnapshot>('session.detail', { sessionId });
    this.setState(applySessionDetail(this.state, detail));
    return detail;
  }

  disconnect(): void {
    this.closed = true;
    this.resetChunkState();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sseAbort) {
      try { this.sseAbort.abort(); } catch { /* ignore */ }
      this.sseAbort = null;
    }
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
    this.setState({ ...this.state, connection: 'disconnected' });
  }
}
