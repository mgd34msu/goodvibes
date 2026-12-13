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

export interface SessionRewindWatermark {
  readonly clearedAtCursor?: number | undefined;
  readonly upToRewinds?: readonly { readonly cursor: number; readonly upToMessageId: string }[] | undefined;
}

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
  readonly rewindBySession?: Readonly<Record<string, SessionRewindWatermark>> | undefined;
  readonly deletedAtCursorBySession?: Readonly<Record<string, number>> | undefined;
  readonly lastError?: string | undefined;
}

const MAX_DELETED_SESSION_TOMBSTONES = 128;

function recordDeletedSessionCursor(
  prev: Readonly<Record<string, number>> | undefined,
  sessionId: string,
  cursor: number,
): Record<string, number> {
  const next: Record<string, number> = prev ? { ...prev } : {};
  delete next[sessionId];
  next[sessionId] = cursor;
  const keys = Object.keys(next);
  if (keys.length > MAX_DELETED_SESSION_TOMBSTONES) {
    const overflow = keys.length - MAX_DELETED_SESSION_TOMBSTONES;
    for (let i = 0; i < overflow; i += 1) {
      delete next[keys[i]!];
    }
  }
  return next;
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

export function applyShellSnapshot(state: ClientRuntimeState, snap: ShellSnapshot, clearDetailCaches = false): ClientRuntimeState {
  const validSessionIds = new Set(snap.sessions.map((s) => s.id));
  const messagesBySession: Record<string, readonly MessageRecord[]> = {};
  const queuedBySession: Record<string, readonly QueuedMessageRecord[]> = {};
  const checkpointsBySession: Record<string, readonly CheckpointRecord[]> = {};
  const lastUsageBySession: Record<string, NonNullable<SessionRecord['lastUsage']>> = {};
  const thinkingByMessage: Record<string, string> = {};
  let rewindBySession: Record<string, SessionRewindWatermark> | undefined;
  if (!clearDetailCaches) {
    const validMessageIds = new Set<string>();
    for (const [sid, msgs] of Object.entries(state.messagesBySession)) {
      if (validSessionIds.has(sid)) {
        messagesBySession[sid] = msgs;
        for (const msg of msgs) validMessageIds.add(msg.id);
      }
    }
    for (const [sid, q] of Object.entries(state.queuedBySession)) {
      if (validSessionIds.has(sid)) queuedBySession[sid] = q;
    }
    for (const [sid, cp] of Object.entries(state.checkpointsBySession)) {
      if (validSessionIds.has(sid)) checkpointsBySession[sid] = cp;
    }
    for (const [sid, u] of Object.entries(state.lastUsageBySession)) {
      if (validSessionIds.has(sid)) lastUsageBySession[sid] = u;
    }
    for (const [mid, thinking] of Object.entries(state.thinkingByMessage)) {
      if (validMessageIds.has(mid)) thinkingByMessage[mid] = thinking;
    }
    if (state.rewindBySession) {
      for (const [sid, rw] of Object.entries(state.rewindBySession)) {
        if (validSessionIds.has(sid)) {
          if (!rewindBySession) rewindBySession = {};
          rewindBySession[sid] = rw;
        }
      }
    }
  }
  let deletedAtCursorBySession: Record<string, number> | undefined = state.deletedAtCursorBySession
    ? { ...state.deletedAtCursorBySession }
    : undefined;
  if (deletedAtCursorBySession) {
    for (const sid of validSessionIds) {
      delete deletedAtCursorBySession[sid];
    }
  }
  for (const prevSession of state.sessions) {
    if (!validSessionIds.has(prevSession.id)) {
      deletedAtCursorBySession = recordDeletedSessionCursor(
        deletedAtCursorBySession,
        prevSession.id,
        snap.cursor,
      );
    }
  }
  if (deletedAtCursorBySession && Object.keys(deletedAtCursorBySession).length === 0) {
    deletedAtCursorBySession = undefined;
  }
  const { rewindBySession: _prevRewind, deletedAtCursorBySession: _prevDeleted, ...baseState } = state;
  return {
    ...baseState,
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
    messagesBySession,
    queuedBySession,
    checkpointsBySession,
    thinkingByMessage,
    lastUsageBySession,
    ...(rewindBySession ? { rewindBySession } : {}),
    ...(deletedAtCursorBySession ? { deletedAtCursorBySession } : {}),
  };
}

export function applySessionDetail(state: ClientRuntimeState, detail: SessionDetailSnapshot): ClientRuntimeState {
  const sid = detail.session.id;
  const deletedAt = state.deletedAtCursorBySession?.[sid];
  if (deletedAt !== undefined && detail.cursor <= deletedAt) {
    return state;
  }
  const isStaleSnapshot = typeof detail.cursor === 'number' && state.cursor > 0 && detail.cursor < state.cursor;
  const existingMessages = state.messagesBySession[sid] ?? [];
  const existingById = new Map<string, MessageRecord>();
  for (const existing of existingMessages) {
    existingById.set(existing.id, existing);
  }
  let incomingMessages: readonly MessageRecord[] = detail.messages;
  const rewind = state.rewindBySession?.[sid];
  if (isStaleSnapshot && rewind) {
    if (rewind.clearedAtCursor !== undefined && detail.cursor < rewind.clearedAtCursor) {
      incomingMessages = [];
    } else if (rewind.upToRewinds) {
      for (const rw of rewind.upToRewinds) {
        if (detail.cursor < rw.cursor) {
          const idx = incomingMessages.findIndex((m) => m.id === rw.upToMessageId);
          if (idx !== -1) {
            incomingMessages = incomingMessages.slice(0, idx + 1);
          }
        }
      }
    }
  }
  const detailIds = new Set<string>(incomingMessages.map((m) => m.id));
  let thinkingByMessage: Record<string, string> | undefined;
  const mergedMessages = incomingMessages.map((m) => {
    if (m.deliveryState === 'streaming') {
      const existing = existingById.get(m.id);
      if (isStaleSnapshot && existing && existing.turnId === m.turnId && existing.deliveryState !== 'streaming') {
        if (existing.thinking && !(existing.id in (thinkingByMessage ?? state.thinkingByMessage))) {
          if (!thinkingByMessage) thinkingByMessage = { ...state.thinkingByMessage };
          thinkingByMessage[existing.id] = existing.thinking;
        }
        return existing;
      }
      const keepContent = existing
        && existing.deliveryState === 'streaming'
        && existing.turnId === m.turnId
        && existing.content.length > m.content.length
        && existing.content.startsWith(m.content)
        ? existing.content
        : m.content;
      const existingThinking = state.thinkingByMessage[m.id];
      const incomingThinking = m.thinking ?? '';
      const keepThinking = existingThinking
        && existing?.deliveryState === 'streaming'
        && existing.turnId === m.turnId
        && existingThinking.length > incomingThinking.length
        && existingThinking.startsWith(incomingThinking)
        ? existingThinking
        : m.thinking;
      if (keepThinking) {
        if (!thinkingByMessage) thinkingByMessage = { ...state.thinkingByMessage };
        thinkingByMessage[m.id] = keepThinking;
      }
      let mergedTools = m.tools;
      if (isStaleSnapshot && existing && existing.turnId === m.turnId && existing.tools && existing.tools.length > 0) {
        const existingToolsByCallId = new Map(existing.tools.map((t) => [t.callId, t] as const));
        const seenCallIds = new Set<string>();
        const combined = (m.tools ?? []).map((t) => {
          seenCallIds.add(t.callId);
          return existingToolsByCallId.get(t.callId) ?? t;
        });
        for (const t of existing.tools) {
          if (!seenCallIds.has(t.callId)) {
            combined.push(t);
          }
        }
        mergedTools = combined;
      }
      if (keepContent !== m.content || keepThinking !== m.thinking || mergedTools !== m.tools) {
        return {
          ...m,
          content: keepContent,
          ...(keepThinking !== undefined ? { thinking: keepThinking } : {}),
          ...(mergedTools !== undefined ? { tools: mergedTools } : {}),
        };
      }
      return m;
    }
    if (isStaleSnapshot) {
      const existing = existingById.get(m.id);
      if (existing && existing.updatedAt >= m.updatedAt) {
        if (existing.thinking && !(existing.id in (thinkingByMessage ?? state.thinkingByMessage))) {
          if (!thinkingByMessage) thinkingByMessage = { ...state.thinkingByMessage };
          thinkingByMessage[existing.id] = existing.thinking;
        }
        return existing;
      }
    }
    if (m.thinking) {
      if (!thinkingByMessage) thinkingByMessage = { ...state.thinkingByMessage };
      thinkingByMessage[m.id] = m.thinking;
    } else if (m.id in state.thinkingByMessage) {
      if (!thinkingByMessage) thinkingByMessage = { ...state.thinkingByMessage };
      delete thinkingByMessage[m.id];
    }
    return m;
  });
  if (isStaleSnapshot) {
    for (const existing of existingMessages) {
      if (!detailIds.has(existing.id)) {
        mergedMessages.push(existing);
      }
    }
  } else {
    for (const existing of existingMessages) {
      if (!detailIds.has(existing.id) && existing.id in (thinkingByMessage ?? state.thinkingByMessage)) {
        if (!thinkingByMessage) thinkingByMessage = { ...state.thinkingByMessage };
        delete thinkingByMessage[existing.id];
      }
    }
  }
  const existingSession = state.sessions.find((s) => s.id === sid);
  const nextSessions = isStaleSnapshot && existingSession
    ? state.sessions
    : upsertById(state.sessions, detail.session);
  const lastUsageBySession = detail.session.lastUsage && !(isStaleSnapshot && state.lastUsageBySession[sid])
    ? { ...state.lastUsageBySession, [sid]: detail.session.lastUsage }
    : state.lastUsageBySession;
  return {
    ...state,
    sessions: nextSessions,
    messagesBySession: { ...state.messagesBySession, [sid]: mergedMessages },
    queuedBySession: isStaleSnapshot && sid in state.queuedBySession
      ? state.queuedBySession
      : { ...state.queuedBySession, [sid]: detail.queued },
    checkpointsBySession: isStaleSnapshot && sid in state.checkpointsBySession
      ? state.checkpointsBySession
      : { ...state.checkpointsBySession, [sid]: detail.checkpoints },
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
  const next = applySessionEvent(state, env.event, false, env.seq);
  return { ...next, cursor: env.seq };
}

export function applySessionEvent(
  state: ClientRuntimeState,
  ev: SessionEvent,
  isEphemeral = false,
  eventSeq?: number,
): ClientRuntimeState {
  switch (ev.type) {
    case 'project.upserted':
      return { ...state, projects: upsertById(state.projects, ev.project) };
    case 'project.deleted':
      return { ...state, projects: state.projects.filter((p) => p.id !== ev.projectId) };
    case 'session.created': {
      if (state.deletedAtCursorBySession && ev.session.id in state.deletedAtCursorBySession) {
        const { [ev.session.id]: _del, ...restDeleted } = state.deletedAtCursorBySession;
        const { deletedAtCursorBySession: _prevDel, ...baseState } = state;
        return {
          ...baseState,
          sessions: upsertById(state.sessions, ev.session),
          ...(Object.keys(restDeleted).length > 0 ? { deletedAtCursorBySession: restDeleted } : {}),
        };
      }
      return { ...state, sessions: upsertById(state.sessions, ev.session) };
    }
    case 'session.updated':
      return { ...state, sessions: upsertById(state.sessions, ev.session) };
    case 'session.deleted': {
      const deletedMessages = state.messagesBySession[ev.sessionId] ?? [];
      const { [ev.sessionId]: _m, ...restMessages } = state.messagesBySession;
      const { [ev.sessionId]: _q, ...restQueued } = state.queuedBySession;
      const { [ev.sessionId]: _c, ...restCheckpoints } = state.checkpointsBySession;
      const { [ev.sessionId]: _u, ...restUsage } = state.lastUsageBySession;
      let nextThinking = state.thinkingByMessage;
      if (deletedMessages.length > 0) {
        const copy = { ...state.thinkingByMessage };
        for (const msg of deletedMessages) delete copy[msg.id];
        nextThinking = copy;
      }
      let nextRewindBySession: Record<string, SessionRewindWatermark> | undefined;
      if (state.rewindBySession) {
        const { [ev.sessionId]: _rw, ...restRewind } = state.rewindBySession;
        if (Object.keys(restRewind).length > 0) {
          nextRewindBySession = restRewind;
        }
      }
      const nextDeletedBySession = recordDeletedSessionCursor(
        state.deletedAtCursorBySession,
        ev.sessionId,
        eventSeq ?? state.cursor,
      );
      const { rewindBySession: _prevRw, deletedAtCursorBySession: _prevDel, ...baseState } = state;
      return {
        ...baseState,
        sessions: state.sessions.filter((s) => s.id !== ev.sessionId),
        approvals: state.approvals.filter((a) => a.sessionId !== ev.sessionId),
        fleet: state.fleet.filter((f) => f.sessionId !== ev.sessionId),
        messagesBySession: restMessages,
        queuedBySession: restQueued,
        checkpointsBySession: restCheckpoints,
        lastUsageBySession: restUsage,
        thinkingByMessage: nextThinking,
        ...(nextRewindBySession ? { rewindBySession: nextRewindBySession } : {}),
        deletedAtCursorBySession: nextDeletedBySession,
      };
    }
    case 'session.rewound': {
      const existing = state.messagesBySession[ev.sessionId];
      const cursorAtRewind = eventSeq ?? state.cursor;
      const prevWatermark = state.rewindBySession?.[ev.sessionId];
      let nextMessagesBySession = state.messagesBySession;
      let nextThinking = state.thinkingByMessage;
      let nextWatermark: SessionRewindWatermark | undefined;

      if (ev.clearAll) {
        const removed = existing ?? [];
        if (removed.length > 0) {
          let copied: Record<string, string> | undefined;
          for (const msg of removed) {
            if (msg.id in state.thinkingByMessage) {
              if (!copied) copied = { ...state.thinkingByMessage };
              delete copied[msg.id];
            }
          }
          if (copied) nextThinking = copied;
        }
        nextMessagesBySession = { ...state.messagesBySession, [ev.sessionId]: [] };
        nextWatermark = { clearedAtCursor: cursorAtRewind };
      } else if (ev.upToMessageId !== undefined) {
        const msgs = existing ?? [];
        const idx = msgs.findIndex((m) => m.id === ev.upToMessageId);
        if (idx !== -1) {
          const kept = msgs.slice(0, idx + 1);
          const removed = msgs.slice(idx + 1);
          if (removed.length > 0) {
            let copied: Record<string, string> | undefined;
            for (const msg of removed) {
              if (msg.id in state.thinkingByMessage) {
                if (!copied) copied = { ...state.thinkingByMessage };
                delete copied[msg.id];
              }
            }
            if (copied) nextThinking = copied;
          }
          nextMessagesBySession = { ...state.messagesBySession, [ev.sessionId]: kept };
        }
        const prevList = prevWatermark?.upToRewinds ?? [];
        const nextList = [...prevList, { cursor: cursorAtRewind, upToMessageId: ev.upToMessageId }].slice(-32);
        nextWatermark = {
          ...(prevWatermark?.clearedAtCursor !== undefined ? { clearedAtCursor: prevWatermark.clearedAtCursor } : {}),
          upToRewinds: nextList,
        };
      } else {
        return state;
      }

      return {
        ...state,
        messagesBySession: nextMessagesBySession,
        thinkingByMessage: nextThinking,
        rewindBySession: {
          ...state.rewindBySession,
          [ev.sessionId]: nextWatermark,
        },
      };
    }
    case 'message.upserted': {
      const prev = state.messagesBySession[ev.message.sessionId] ?? [];
      const nextThinking = ev.message.thinking !== undefined
        ? { ...state.thinkingByMessage, [ev.message.id]: ev.message.thinking }
        : state.thinkingByMessage;
      return {
        ...state,
        messagesBySession: { ...state.messagesBySession, [ev.message.sessionId]: upsertMessage(prev, ev.message) },
        thinkingByMessage: nextThinking,
      };
    }
    case 'queue.enqueued': {
      const prev = (state.queuedBySession[ev.item.sessionId] ?? []).filter((q) => q.id !== ev.item.id);
      const shifted = ev.item.position === 0
        ? prev.map((q) => ({ ...q, position: q.position + 1 }))
        : prev;
      const next = [...shifted, ev.item].sort((a, b) => a.position - b.position || a.createdAt - b.createdAt);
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
      const nextThinking = { ...state.thinkingByMessage };
      delete nextThinking[ev.assistantMessageId];
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === ev.sessionId ? { ...s, status: 'running', activeTurnId: ev.turnId, updatedAt: now } : s,
        ),
        messagesBySession: { ...state.messagesBySession, [ev.sessionId]: upsertMessage(prev, placeholder) },
        thinkingByMessage: nextThinking,
      };
    }
    case 'turn.delta': {
      const prev = state.messagesBySession[ev.sessionId];
      if (!prev) return state;
      let changed = false;
      const updated = prev.map((m) => {
        if (m.id === ev.assistantMessageId && m.deliveryState === 'streaming') {
          changed = true;
          return {
            ...m,
            content: mergeDeltaText(m.content, ev.delta, ev.offset, isEphemeral),
            deliveryState: 'streaming' as const,
            updatedAt: Date.now(),
          };
        }
        return m;
      });
      if (!changed) return state;
      return { ...state, messagesBySession: { ...state.messagesBySession, [ev.sessionId]: updated } };
    }
    case 'turn.thinking_delta': {
      const sessionKnown = state.sessions.some((s) => s.id === ev.sessionId);
      const hasMessagesForSession = ev.sessionId in state.messagesBySession;
      if (!sessionKnown && (state.sessions.length > 0 || (state.cursor > 0 && !hasMessagesForSession))) {
        return state;
      }
      const existingMsg = (state.messagesBySession[ev.sessionId] ?? []).find((m) => m.id === ev.assistantMessageId);
      if (existingMsg && existingMsg.deliveryState !== 'streaming') {
        return state;
      }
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
      const sessionKnown = state.sessions.some((s) => s.id === ev.sessionId);
      const hasMessagesForSession = ev.sessionId in state.messagesBySession;
      if (!sessionKnown && (state.sessions.length > 0 || (state.cursor > 0 && !hasMessagesForSession))) {
        return state;
      }
      return {
        ...state,
        lastUsageBySession: { ...state.lastUsageBySession, [ev.sessionId]: ev.usage },
      };
    }
    case 'turn.tool_call': {
      const prev = state.messagesBySession[ev.sessionId];
      if (!prev) return state;
      const updated = prev.map((m) => {
        if (m.turnId !== ev.turnId || m.role !== 'assistant') return m;
        const tools = [...(m.tools ?? []).filter((t) => t.callId !== ev.tool.callId), ev.tool];
        return { ...m, tools, updatedAt: Date.now() };
      });
      return { ...state, messagesBySession: { ...state.messagesBySession, [ev.sessionId]: updated } };
    }
    case 'turn.tool_result': {
      const prev = state.messagesBySession[ev.sessionId];
      if (!prev) return state;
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
      const prev = state.messagesBySession[ev.sessionId];
      const nextMessagesBySession = prev
        ? {
            ...state.messagesBySession,
            [ev.sessionId]: prev.map((m) =>
              m.id === ev.assistantMessageId
                ? { ...m, content: ev.content, deliveryState: 'sent' as const, updatedAt: Date.now() }
                : m,
            ),
          }
        : state.messagesBySession;
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === ev.sessionId && s.activeTurnId === ev.turnId
            ? { ...s, status: 'idle', activeTurnId: null, updatedAt: Date.now() }
            : s,
        ),
        messagesBySession: nextMessagesBySession,
      };
    }
    case 'turn.cancelled': {
      const prev = state.messagesBySession[ev.sessionId];
      const nextMessagesBySession = prev
        ? {
            ...state.messagesBySession,
            [ev.sessionId]: prev.map((m) =>
              m.id === ev.assistantMessageId
                ? { ...m, content: ev.partialContent, deliveryState: 'cancelled' as const, updatedAt: Date.now() }
                : m,
            ),
          }
        : state.messagesBySession;
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === ev.sessionId && s.activeTurnId === ev.turnId
            ? { ...s, status: 'idle', activeTurnId: null, updatedAt: Date.now() }
            : s,
        ),
        messagesBySession: nextMessagesBySession,
      };
    }
    case 'turn.failed': {
      const prev = state.messagesBySession[ev.sessionId];
      const nextMessagesBySession = prev
        ? {
            ...state.messagesBySession,
            [ev.sessionId]: prev.map((m) =>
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
            ),
          }
        : state.messagesBySession;
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === ev.sessionId && s.activeTurnId === ev.turnId
            ? { ...s, status: 'idle', activeTurnId: null, updatedAt: Date.now() }
            : s,
        ),
        messagesBySession: nextMessagesBySession,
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
    case 'pty.exited': {
      const { [ev.ptyId]: _out, ...restOut } = state.ptyOutputById;
      const { [ev.ptyId]: _len, ...restLen } = state.ptyTotalLenById;
      return {
        ...state,
        ptyOutputById: restOut,
        ptyTotalLenById: restLen,
      };
    }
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
  readonly rpcTimeoutMs?: number | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly webSocketImpl?: typeof WebSocket | undefined;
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
  private connectGen = 0;
  private closed = false;
  private hasOpenedWsOnce = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastPongAt = 0;
  private pendingGapReset = false;
  private readonly deliveredDeltaLen = new Map<string, number>();
  private readonly deliveredThinkingLen = new Map<string, number>();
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
    this.cleanupActiveTransport();
    if (this.openReject) {
      const rej = this.openReject;
      this.openResolve = null;
      this.openReject = null;
      rej(new Error('Superseded by a new connect() call'));
    }
    for (const p of this.pendingRpc.values()) {
      p.reject(new Error('WebSocket reconnecting'));
    }
    this.pendingRpc.clear();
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

  private cleanupActiveTransport(): void {
    this.connectGen += 1;
    this.stopHeartbeat();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.sseAbort) {
      try { this.sseAbort.abort(); } catch { /* ignore */ }
      this.sseAbort = null;
    }
    if (this.ws) {
      const prev = this.ws;
      this.ws = null;
      try { prev.close(); } catch { /* ignore */ }
    }
    this.resetChunkState();
  }

  private computeReconnectDelayMs(): number {
    const maxDelay = this.options.maxReconnectDelayMs ?? 10_000;
    const base = Math.min(maxDelay, 250 * 2 ** Math.min(this.reconnectAttempt, 6));
    const jitter = Math.floor(Math.random() * Math.max(25, Math.floor(base * 0.25)));
    return Math.min(maxDelay, base + jitter);
  }

  private startHeartbeat(ws: WebSocket): void {
    this.stopHeartbeat();
    const interval = this.options.heartbeatIntervalMs ?? 25_000;
    if (interval <= 0) return;
    this.lastPongAt = Date.now();
    this.heartbeatTimer = setInterval(() => {
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN) {
        this.stopHeartbeat();
        return;
      }
      if (Date.now() - this.lastPongAt > interval * 2.5) {
        try { ws.close(); } catch { /* ignore */ }
        return;
      }
      try {
        this.sendFrame({ kind: 'ping', ts: Date.now() });
      } catch {
        // close handler will drive reconnect
      }
    }, interval);
    (this.heartbeatTimer as unknown as { unref?: () => void }).unref?.();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  private buildUrl(): string {
    // Never embed bearer tokens in URL query strings (prevents leakage into logs/history/diagnostics)
    return this.options.wsUrl;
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
      if (this.chunkState.id !== undefined) {
        this.resetChunkState();
      }
      return parsedJson;
    }
    const chunk = WsChunkFrameSchema.safeParse(parsedJson);
    if (!chunk.success) {
      this.resetChunkState();
      return undefined;
    }
    const { id, index, final, data } = chunk.data;
    const maxChunkParts = Math.ceil(WEBSOCKET_MAX_MESSAGE_CHARS / WEBSOCKET_CHUNK_CHARS) + 16;
    if (
      data.length > WEBSOCKET_CHUNK_CHARS
      || index !== this.chunkState.parts.length
      || (this.chunkState.id !== undefined && id !== this.chunkState.id)
      || this.chunkState.chars + data.length > WEBSOCKET_MAX_MESSAGE_CHARS
      || (!final && data.length === 0)
      || this.chunkState.parts.length >= maxChunkParts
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

  private async prepareBrowserWsProtocols(): Promise<string[] | undefined> {
    if (typeof globalThis.window === 'undefined' || !this.options.token) return undefined;
    const fetchFn = this.options.fetchImpl ?? globalThis.fetch;
    let base: string;
    try {
      base = deriveHttpBaseUrl(this.options.wsUrl, this.options.httpBaseUrl);
    } catch {
      return undefined;
    }
    let isSameOrigin = false;
    try {
      const winOrigin = globalThis.window.location?.origin;
      if (winOrigin && winOrigin !== 'null') {
        isSameOrigin = new URL(base).origin === winOrigin;
      }
    } catch {
      isSameOrigin = false;
    }
    const authHeaders: Record<string, string> = {
      Authorization: `Bearer ${this.options.token}`,
    };
    if (isSameOrigin) {
      try {
        const res = await fetchFn(`${base}/api/browser-session`, {
          method: 'POST',
          headers: authHeaders,
          credentials: 'include',
        });
        await res.body?.cancel().catch(() => {});
        if (res.ok) return undefined;
      } catch {
        // Fall through to single-use WS ticket if browser-session exchange failed
      }
    }
    try {
      const res = await fetchFn(`${base}/api/ws-ticket`, {
        method: 'POST',
        headers: authHeaders,
      });
      if (res.ok) {
        const parsed = (await res.json().catch(() => null)) as { ok?: boolean; ticket?: string } | null;
        if (parsed?.ok && typeof parsed.ticket === 'string' && parsed.ticket.length > 0) {
          return ['goodvibes-v4', `gv-ticket.${parsed.ticket}`];
        }
      } else {
        await res.body?.cancel().catch(() => {});
      }
    } catch {
      // Fall back cleanly to plain WS / SSE fallback
    }
    return undefined;
  }

  private openSocket(): void {
    if (this.closed) return;
    const gen = ++this.connectGen;
    this.setState({
      ...this.state,
      connection: this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
    });
    if (typeof globalThis.window !== 'undefined' && this.options.token) {
      void this.prepareBrowserWsProtocols()
        .catch(() => undefined)
        .then((protocols) => {
          if (this.closed || this.connectGen !== gen) return;
          this.attachSocket(protocols);
        });
      return;
    }
    this.attachSocket(undefined);
  }

  private attachSocket(protocols: string[] | undefined): void {
    if (this.closed) return;
    const WsCtor = this.options.webSocketImpl ?? WebSocket;
    let ws: WebSocket;
    try {
      ws = this.options.token && typeof globalThis.window === 'undefined'
        ? new (WsCtor as unknown as new (url: string, opts?: { readonly headers?: Record<string, string> }) => WebSocket)(
            this.buildUrl(),
            { headers: { Authorization: `Bearer ${this.options.token}` } },
          )
        : protocols && protocols.length > 0
          ? new WsCtor(this.buildUrl(), protocols)
          : new WsCtor(this.buildUrl());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const transportPref = this.options.transport ?? 'ws';
      if (!this.closed && transportPref === 'auto' && (!this.hasOpenedWsOnce || this.reconnectAttempt >= 2)) {
        this.activeTransport = 'sse';
        const resolvePending = this.openResolve;
        const rejectPending = this.openReject;
        this.openResolve = null;
        this.openReject = null;
        void this.connectSse().then(
          () => {
            resolvePending?.();
          },
          (sseErr) => {
            const sseMsg = sseErr instanceof Error ? sseErr.message : String(sseErr);
            if (!this.closed) {
              this.setState({ ...this.state, connection: 'disconnected', lastError: `${msg}; SSE fallback failed: ${sseMsg}` });
            }
            if (rejectPending) {
              rejectPending(sseErr instanceof Error ? sseErr : new Error(sseMsg));
            } else if (!this.closed) {
              this.scheduleSseReconnect();
            }
          },
        );
        return;
      }
      if (this.openReject) {
        const rej = this.openReject;
        this.openResolve = null;
        this.openReject = null;
        this.setState({ ...this.state, connection: 'disconnected', lastError: msg });
        rej(err instanceof Error ? err : new Error(msg));
        return;
      }
      if (!this.closed && this.options.reconnect !== false) {
        this.setState({ ...this.state, connection: 'reconnecting', lastError: msg });
        const delay = this.computeReconnectDelayMs();
        this.reconnectAttempt += 1;
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          this.openSocket();
        }, delay);
        (this.reconnectTimer as unknown as { unref?: () => void }).unref?.();
        return;
      }
      this.setState({ ...this.state, connection: 'disconnected', lastError: msg });
      return;
    }
    this.ws = ws;

    ws.addEventListener('open', () => {
      if (this.ws !== ws) return;
      this.hasOpenedWsOnce = true;
      this.activeTransport = 'ws';
      this.reconnectAttempt = 0;
      this.startHeartbeat(ws);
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
      if (this.ws !== ws) return;
      const raw = typeof ev.data === 'string' ? ev.data : '';
      if (!raw) return;
      const assembled = this.reassembleIncomingWsMessage(raw);
      if (!assembled || typeof assembled !== 'object') return;
      try {
        this.handleFrame(assembled as WsServerFrame);
      } catch {
        // Ignore malformed server frame so WS message listener never throws uncaught
      }
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.stopHeartbeat();
      this.resetChunkState();
      for (const p of this.pendingRpc.values()) {
        p.reject(new Error('WebSocket disconnected'));
      }
      this.pendingRpc.clear();
      if (!this.closed && this.options.transport === 'auto' && (!this.hasOpenedWsOnce || this.reconnectAttempt >= 2)) {
        this.activeTransport = 'sse';
        const resolvePending = this.openResolve;
        const rejectPending = this.openReject;
        this.openResolve = null;
        this.openReject = null;
        this.connectSse().then(
          () => resolvePending?.(),
          (err) => {
            const errorObj = err instanceof Error ? err : new Error(String(err));
            if (!this.closed) {
              this.setState({ ...this.state, connection: 'disconnected', lastError: errorObj.message });
            }
            if (rejectPending) {
              rejectPending(errorObj);
            } else if (!this.closed) {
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
      const delay = this.computeReconnectDelayMs();
      this.reconnectAttempt += 1;
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        this.openSocket();
      }, delay);
      (this.reconnectTimer as unknown as { unref?: () => void }).unref?.();
    });

    ws.addEventListener('error', () => {
      if (this.ws !== ws) return;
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

    let res: Response;
    try {
      res = await fetchFn(this.buildSseUrl(), {
        method: 'GET',
        headers,
        ...(typeof globalThis.window !== 'undefined' ? { credentials: 'include' as RequestCredentials } : {}),
        signal: abort.signal,
      });
      if (this.closed || this.sseAbort !== abort) {
        await res.body?.cancel().catch(() => {});
        return;
      }
      if (!res.ok || !res.body) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`SSE connection failed (${res.status})`);
      }
    } catch (err) {
      const wasCurrent = this.sseAbort === abort;
      if (wasCurrent) {
        this.sseAbort = null;
      }
      if (wasCurrent && !this.closed) {
        this.setState({
          ...this.state,
          connection: 'disconnected',
          lastError: err instanceof Error ? err.message : String(err),
        });
      }
      throw err;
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
      let dataChars = 0;
      const MAX_SSE_BUFFER_CHARS = 4 * 1024 * 1024;
      const MAX_SSE_DATA_LINES = 4096;
      const pushDataLine = (val: string): void => {
        dataChars += val.length + 1;
        if (dataChars > MAX_SSE_BUFFER_CHARS || dataLines.length >= MAX_SSE_DATA_LINES) {
          throw new Error('SSE event payload exceeded 4 MiB / line-count limit');
        }
        dataLines.push(val);
      };
      const flushBlock = (): void => {
        if (dataLines.length === 0) {
          eventType = 'message';
          dataChars = 0;
          return;
        }
        const payload = dataLines.join('\n');
        dataLines = [];
        dataChars = 0;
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
        while (!this.closed && this.sseAbort === abort) {
          const chunk = await reader.read();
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
            flushBlock();
            break;
          }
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
              else if (field === 'data') pushDataLine(val);
            }
            nl = buffer.indexOf('\n');
          }
          if (buffer.length > MAX_SSE_BUFFER_CHARS) {
            throw new Error('SSE line buffer exceeded 4 MiB limit');
          }
        }
      } catch {
        // Stream aborted or disconnected
      } finally {
        try { reader.releaseLock(); } catch { /* ignore */ }
        const wasCurrent = this.sseAbort === abort;
        if (wasCurrent) this.sseAbort = null;
        if (wasCurrent && !this.closed) {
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
    const delay = this.computeReconnectDelayMs();
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.connectSse().catch((err) => {
        if (this.closed) return;
        this.setState({
          ...this.state,
          connection: 'disconnected',
          lastError: err instanceof Error ? err.message : String(err),
        });
        this.scheduleSseReconnect();
      });
    }, delay);
    (this.reconnectTimer as unknown as { unref?: () => void }).unref?.();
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
    if (ev.type === 'turn.delta' || ev.type === 'turn.thinking_delta') {
      const tracker = ev.type === 'turn.delta' ? this.deliveredDeltaLen : this.deliveredThinkingLen;
      const delivered = tracker.get(ev.assistantMessageId) ?? 0;
      const offset = ev.offset;
      if (offset === undefined) {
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
      if (offset > delivered && envelope.seq === 0) return null;
      tracker.set(ev.assistantMessageId, end);
      return envelope;
    }
    return envelope;
  }

  private handleFrame(frame: WsServerFrame): void {
    switch (frame.kind) {
      case 'snapshot': {
        const clearCaches = this.pendingGapReset;
        this.pendingGapReset = false;
        this.deliveredDeltaLen.clear();
        this.deliveredThinkingLen.clear();
        this.setState(applyShellSnapshot(this.state, frame.snapshot, clearCaches));
        break;
      }
      case 'event': {
        const isDuplicateDurable = frame.envelope.seq > 0 && frame.envelope.seq <= this.state.cursor;
        const ev = frame.envelope.event;
        const prevMessages = ev.type === 'session.deleted' || ev.type === 'session.rewound'
          ? this.state.messagesBySession[ev.sessionId]
          : undefined;
        const nextState = applyEnvelope(this.state, frame.envelope);
        this.setState(nextState);
        if (!isDuplicateDurable && prevMessages && prevMessages.length > 0 && (ev.type === 'session.deleted' || ev.type === 'session.rewound')) {
          const remainingIds = new Set((nextState.messagesBySession[ev.sessionId] ?? []).map((m) => m.id));
          for (const msg of prevMessages) {
            if (!remainingIds.has(msg.id)) {
              this.deliveredDeltaLen.delete(msg.id);
              this.deliveredThinkingLen.delete(msg.id);
            }
          }
        }
        if (!isDuplicateDurable) {
          const emitEnv = this.deduplicateDeltaForSubscribers(frame.envelope);
          if (emitEnv) {
            for (const fn of this.eventListeners) fn(emitEnv);
          }
        }
        break;
      }
      case 'gap':
        this.pendingGapReset = true;
        this.deliveredDeltaLen.clear();
        this.deliveredThinkingLen.clear();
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
        this.lastPongAt = Date.now();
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
    timeoutMs?: number,
  ): Promise<TResult> {
    if (this.closed) {
      throw new Error('Client is closed');
    }
    const effectiveTimeout = timeoutMs ?? this.options.rpcTimeoutMs ?? 30_000;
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
        ...(typeof globalThis.window !== 'undefined' ? { credentials: 'include' as RequestCredentials } : {}),
        ...(effectiveTimeout > 0 ? { signal: AbortSignal.timeout(effectiveTimeout) } : {}),
        body: JSON.stringify({ method, ...(params !== undefined ? { params } : {}) }),
      });
      const rawText = await res.text();
      let body: { ok?: boolean; result?: unknown; error?: { message?: string } } | null = null;
      if (rawText.trim()) {
        try {
          body = JSON.parse(rawText) as { ok?: boolean; result?: unknown; error?: { message?: string } };
        } catch {
          body = null;
        }
      }
      if (!res.ok || body?.ok === false) {
        const errMsg = body?.error?.message ?? (rawText.trim() ? rawText.trim().slice(0, 200) : `RPC failed (${res.status})`);
        throw new Error(errMsg);
      }
      if (!body) {
        throw new Error(`Invalid non-JSON RPC response (${res.status})`);
      }
      return body.result as TResult;
    }
    const requestId = `req_${this.reqCounter++}`;
    return new Promise<TResult>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const clearTimer = (): void => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };
      if (effectiveTimeout > 0) {
        timer = setTimeout(() => {
          if (this.pendingRpc.delete(requestId)) {
            reject(new Error(`RPC "${method}" timed out after ${effectiveTimeout}ms`));
          }
        }, effectiveTimeout);
        (timer as unknown as { unref?: () => void }).unref?.();
      }
      this.pendingRpc.set(requestId, {
        resolve: (v) => {
          clearTimer();
          resolve(v as TResult);
        },
        reject: (err) => {
          clearTimer();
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
        });
      } catch (err) {
        clearTimer();
        this.pendingRpc.delete(requestId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  async loadSessionDetail(sessionId: string): Promise<SessionDetailSnapshot> {
    const startGen = this.connectGen;
    const detail = await this.call<SessionDetailSnapshot>('session.detail', { sessionId });
    if (this.closed || this.connectGen !== startGen) {
      return detail;
    }
    const nextState = applySessionDetail(this.state, detail);
    if (nextState === this.state) {
      return detail;
    }
    this.setState(nextState);
    const mergedMessages = nextState.messagesBySession[detail.session.id] ?? [];
    for (const m of mergedMessages) {
      if (m.deliveryState === 'streaming') {
        this.deliveredDeltaLen.set(m.id, Math.max(this.deliveredDeltaLen.get(m.id) ?? 0, m.content.length));
        const mergedThinking = nextState.thinkingByMessage[m.id] ?? m.thinking;
        if (mergedThinking) {
          this.deliveredThinkingLen.set(m.id, Math.max(this.deliveredThinkingLen.get(m.id) ?? 0, mergedThinking.length));
        }
      }
    }
    return detail;
  }

  private teardownTransport(reason: string): void {
    this.closed = true;
    this.cleanupActiveTransport();
    this.pendingGapReset = false;
    if (this.openReject) {
      const rej = this.openReject;
      this.openResolve = null;
      this.openReject = null;
      rej(new Error(reason));
    }
    for (const p of this.pendingRpc.values()) {
      p.reject(new Error(reason));
    }
    this.pendingRpc.clear();
    this.deliveredDeltaLen.clear();
    this.deliveredThinkingLen.clear();
  }

  async logout(): Promise<void> {
    this.teardownTransport('Client logged out');
    this.reconnectAttempt = 0;
    this.hasOpenedWsOnce = false;
    this.setState(createInitialClientState());
    const fetchFn = this.options.fetchImpl ?? globalThis.fetch;
    try {
      const base = deriveHttpBaseUrl(this.options.wsUrl, this.options.httpBaseUrl);
      const headers: Record<string, string> = {};
      if (this.options.token) headers['Authorization'] = `Bearer ${this.options.token}`;
      const res = await fetchFn(`${base}/api/logout`, {
        method: 'POST',
        headers,
        ...(typeof globalThis.window !== 'undefined' ? { credentials: 'include' as RequestCredentials } : {}),
        signal: AbortSignal.timeout(3_000),
      });
      await res.body?.cancel().catch(() => {});
    } catch {
      // Best-effort server logout after immediate local disconnect and state wipe
    }
  }

  disconnect(): void {
    this.teardownTransport('Client disconnected');
    this.setState({ ...this.state, connection: 'disconnected' });
  }
}
