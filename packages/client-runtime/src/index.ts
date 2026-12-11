import type {
  ApprovalRecord,
  CheckpointRecord,
  DriverId,
  DriverStatusRecord,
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

export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface ClientRuntimeState {
  readonly connection: ConnectionState;
  readonly cursor: number;
  readonly permissionMode: PermissionMode;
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

export function applyEnvelope(state: ClientRuntimeState, env: EventEnvelope): ClientRuntimeState {
  if (env.seq <= state.cursor) return state;
  const next = applySessionEvent(state, env.event);
  return { ...next, cursor: env.seq };
}

export function applySessionEvent(state: ClientRuntimeState, ev: SessionEvent): ClientRuntimeState {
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
          ? { ...m, content: m.content + ev.delta, deliveryState: 'streaming' as const, updatedAt: Date.now() }
          : m,
      );
      return { ...state, messagesBySession: { ...state.messagesBySession, [ev.sessionId]: updated } };
    }
    case 'turn.thinking_delta': {
      const prev = state.thinkingByMessage[ev.assistantMessageId] ?? '';
      return {
        ...state,
        thinkingByMessage: { ...state.thinkingByMessage, [ev.assistantMessageId]: prev + ev.delta },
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
        defaultDriver: ev.defaultDriver,
        providerDrivers: ev.providerDrivers,
      };
  }
}

export interface GoodVibesClientOptions {
  readonly wsUrl: string;
  readonly token?: string | undefined;
  readonly reconnect?: boolean | undefined;
  readonly maxReconnectDelayMs?: number | undefined;
}

type StateListener = (state: ClientRuntimeState) => void;
type EventListener = (envelope: EventEnvelope) => void;

interface PendingRpc {
  readonly resolve: (val: unknown) => void;
  readonly reject: (err: Error) => void;
}

/**
 * Single shared WebSocket + cursor-resumable projection client used by
 * WebUI (`apps/web`), Tauri Desktop (`apps/desktop`), and CLI/TUI (`apps/cli`).
 */
export class GoodVibesClient {
  private state: ClientRuntimeState = createInitialClientState();
  private readonly listeners = new Set<StateListener>();
  private readonly eventListeners = new Set<EventListener>();
  private readonly pendingRpc = new Map<string, PendingRpc>();
  private ws: WebSocket | null = null;
  private reqCounter = 1;
  private closed = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private openResolve: (() => void) | null = null;
  private openReject: ((err: Error) => void) | null = null;

  constructor(private readonly options: GoodVibesClientOptions) {}

  getState(): ClientRuntimeState {
    return this.state;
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

  private openSocket(): void {
    if (this.closed) return;
    this.setState({
      ...this.state,
      connection: this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
    });
    const ws = new WebSocket(this.buildUrl());
    this.ws = ws;

    ws.addEventListener('open', () => {
      this.reconnectAttempt = 0;
      this.setState({ ...this.state, connection: 'connected', lastError: undefined });
      this.sendFrame({ kind: 'subscribe', sinceSeq: this.state.cursor });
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
      let frame: WsServerFrame;
      try {
        frame = JSON.parse(raw) as WsServerFrame;
      } catch {
        return;
      }
      this.handleFrame(frame);
    });

    ws.addEventListener('close', () => {
      this.ws = null;
      for (const p of this.pendingRpc.values()) {
        p.reject(new Error('WebSocket disconnected'));
      }
      this.pendingRpc.clear();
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
    }
  }

  private sendFrame(frame: WsClientFrame): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('GoodVibes client is not connected');
    }
    this.ws.send(JSON.stringify(frame));
  }

  async call<TResult = unknown>(
    method: string,
    params?: unknown,
    idempotencyKey?: string,
  ): Promise<TResult> {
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
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try { this.ws.close(); } catch { /* ignore */ }
      this.ws = null;
    }
    this.setState({ ...this.state, connection: 'disconnected' });
  }
}
