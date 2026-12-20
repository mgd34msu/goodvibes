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
import {
  DEFAULT_RESUME_REPLACEMENT_AFTER_MS,
  DEFAULT_ROUTE_ENVIRONMENT,
  MultiRouteSelector,
  computeRouteEndpointIdentityKeys,
  createDefaultResumeRaceTimer,
  deriveHttpBaseUrl,
  getRouteEndpointIdentityKey,
  getRouteKey,
  inferRouteKindFromUrl,
  normalizeEndpointUrlForMatch,
  type CandidateDialer,
  type ClientRoute,
  type ResumeProbeResult,
  type ResumeRaceTimer,
} from './routes.ts';
import {
  DefaultRelayTunnelDialer,
  relayBase64UrlEncode,
  validateClientRelayUrl,
  type ClientRelayDialOptions,
  type ClientRelayOptions,
  type RelayTunnelConnection,
} from './relay-client.ts';
import {
  DEFAULT_STREAM_BUDGET_WINDOW_MS,
  StreamBudgetTracker,
  expandWireIdsWithStats,
  measureUtf8Bytes,
  type StreamBudgetOptions,
  type StreamBudgetSnapshot,
} from './wire-compact.ts';

export * from './routes.ts';
export * from './relay-client.ts';
export * from './wire-compact.ts';
export * from './pool.ts';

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
  readonly messageCursorById?: Readonly<Record<string, number>> | undefined;
  readonly lastError?: string | undefined;
}

const MAX_DELETED_SESSION_TOMBSTONES = 128;
const MAX_TRACKED_PTYS = 64;

function hasOwn(record: Readonly<Record<string, unknown>> | undefined, key: string): boolean {
  return record !== undefined && Object.prototype.hasOwnProperty.call(record, key);
}

function getOwn<V>(record: Readonly<Record<string, V>> | undefined, key: string): V | undefined {
  if (!record || !Object.prototype.hasOwnProperty.call(record, key)) return undefined;
  return record[key];
}

function defineOwnProp<V>(target: Record<string, V>, key: string, value: V): void {
  if (key === '__proto__') {
    Object.defineProperty(target, key, {
      value,
      writable: true,
      enumerable: true,
      configurable: true,
    });
  } else {
    target[key] = value;
  }
}

function cloneRecord<V>(record: Readonly<Record<string, V>> | undefined): Record<string, V> {
  const next: Record<string, V> = {};
  if (!record) return next;
  for (const k of Object.keys(record)) {
    defineOwnProp(next, k, record[k]!);
  }
  return next;
}

function setOwnRecordEntry<V>(
  record: Readonly<Record<string, V>> | undefined,
  key: string,
  value: V,
): Record<string, V> {
  const next = cloneRecord(record);
  defineOwnProp(next, key, value);
  return next;
}

function deleteOwnRecordEntry<V>(
  record: Readonly<Record<string, V>>,
  key: string,
): Record<string, V> {
  const next: Record<string, V> = {};
  for (const k of Object.keys(record)) {
    if (k === key) continue;
    defineOwnProp(next, k, record[k]!);
  }
  return next;
}

function recordDeletedSessionCursor(
  prev: Readonly<Record<string, number>> | undefined,
  sessionId: string,
  cursor: number,
): Record<string, number> {
  const next = prev ? deleteOwnRecordEntry(prev, sessionId) : {};
  defineOwnProp(next, sessionId, cursor);
  const keys = Object.keys(next);
  if (keys.length > MAX_DELETED_SESSION_TOMBSTONES) {
    const overflow = keys.length - MAX_DELETED_SESSION_TOMBSTONES;
    for (let i = 0; i < overflow; i += 1) {
      delete next[keys[i]!];
    }
  }
  return next;
}

function recordMessageCursors(
  prev: Readonly<Record<string, number>> | undefined,
  messageIds: readonly string[],
  eventSeq: number | undefined,
): Record<string, number> | undefined {
  if (eventSeq === undefined || !Number.isSafeInteger(eventSeq) || eventSeq <= 0 || messageIds.length === 0) {
    return prev ? cloneRecord(prev) : undefined;
  }
  const next = cloneRecord(prev);
  for (const id of messageIds) {
    const existing = getOwn(next, id);
    if (existing === undefined || eventSeq > existing) {
      defineOwnProp(next, id, eventSeq);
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
  const nextCursor = typeof snap.cursor === 'number' && Number.isSafeInteger(snap.cursor) && snap.cursor >= 0
    ? snap.cursor
    : state.cursor;
  const validSessionIds = new Set(snap.sessions.map((s) => s.id));
  const messagesBySession: Record<string, readonly MessageRecord[]> = {};
  const queuedBySession: Record<string, readonly QueuedMessageRecord[]> = {};
  const checkpointsBySession: Record<string, readonly CheckpointRecord[]> = {};
  const lastUsageBySession: Record<string, NonNullable<SessionRecord['lastUsage']>> = {};
  const thinkingByMessage: Record<string, string> = {};
  let rewindBySession: Record<string, SessionRewindWatermark> | undefined;
  let messageCursorById: Record<string, number> | undefined;
  if (!clearDetailCaches) {
    const validMessageIds = new Set<string>();
    for (const [sid, msgs] of Object.entries(state.messagesBySession)) {
      if (validSessionIds.has(sid)) {
        defineOwnProp(messagesBySession, sid, msgs);
        for (const msg of msgs) validMessageIds.add(msg.id);
      }
    }
    for (const [sid, q] of Object.entries(state.queuedBySession)) {
      if (validSessionIds.has(sid)) defineOwnProp(queuedBySession, sid, q);
    }
    for (const [sid, cp] of Object.entries(state.checkpointsBySession)) {
      if (validSessionIds.has(sid)) defineOwnProp(checkpointsBySession, sid, cp);
    }
    for (const [sid, u] of Object.entries(state.lastUsageBySession)) {
      if (validSessionIds.has(sid)) defineOwnProp(lastUsageBySession, sid, u);
    }
    for (const [mid, thinking] of Object.entries(state.thinkingByMessage)) {
      if (validMessageIds.has(mid)) defineOwnProp(thinkingByMessage, mid, thinking);
    }
    if (state.rewindBySession) {
      for (const [sid, rw] of Object.entries(state.rewindBySession)) {
        if (validSessionIds.has(sid)) {
          if (!rewindBySession) rewindBySession = {};
          defineOwnProp(rewindBySession, sid, rw);
        }
      }
    }
    if (state.messageCursorById) {
      for (const [mid, seq] of Object.entries(state.messageCursorById)) {
        if (validMessageIds.has(mid)) {
          if (!messageCursorById) messageCursorById = {};
          defineOwnProp(messageCursorById, mid, seq);
        }
      }
    }
  }
  let deletedAtCursorBySession: Record<string, number> | undefined = state.deletedAtCursorBySession
    ? cloneRecord(state.deletedAtCursorBySession)
    : undefined;
  if (deletedAtCursorBySession) {
    for (const sid of validSessionIds) {
      if (hasOwn(deletedAtCursorBySession, sid)) {
        deletedAtCursorBySession = deleteOwnRecordEntry(deletedAtCursorBySession, sid);
      }
    }
  }
  for (const prevSession of state.sessions) {
    if (!validSessionIds.has(prevSession.id)) {
      deletedAtCursorBySession = recordDeletedSessionCursor(
        deletedAtCursorBySession,
        prevSession.id,
        nextCursor,
      );
    }
  }
  if (deletedAtCursorBySession && Object.keys(deletedAtCursorBySession).length === 0) {
    deletedAtCursorBySession = undefined;
  }
  const {
    rewindBySession: _prevRewind,
    deletedAtCursorBySession: _prevDeleted,
    messageCursorById: _prevMsgCursors,
    ...baseState
  } = state;
  return {
    ...baseState,
    cursor: nextCursor,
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
    ptyOutputById: {},
    ptyTotalLenById: {},
    thinkingByMessage,
    lastUsageBySession,
    ...(rewindBySession ? { rewindBySession } : {}),
    ...(deletedAtCursorBySession ? { deletedAtCursorBySession } : {}),
    ...(messageCursorById ? { messageCursorById } : {}),
  };
}

export function applySessionDetail(state: ClientRuntimeState, detail: SessionDetailSnapshot): ClientRuntimeState {
  const sid = detail.session.id;
  const deletedAt = getOwn(state.deletedAtCursorBySession, sid);
  if (deletedAt !== undefined && detail.cursor <= deletedAt) {
    return state;
  }
  const isStaleSnapshot = typeof detail.cursor === 'number' && state.cursor > 0 && detail.cursor < state.cursor;
  const existingMessages = getOwn(state.messagesBySession, sid) ?? [];
  const existingById = new Map<string, MessageRecord>();
  for (const existing of existingMessages) {
    existingById.set(existing.id, existing);
  }
  let incomingMessages: readonly MessageRecord[] = detail.messages;
  const rewind = getOwn(state.rewindBySession, sid);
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
  let messageCursorById: Record<string, number> | undefined;
  const mergedMessages = incomingMessages.map((m) => {
    if (m.deliveryState === 'streaming') {
      const existing = existingById.get(m.id);
      if (isStaleSnapshot && existing && existing.turnId === m.turnId && existing.deliveryState !== 'streaming') {
        if (existing.thinking && !hasOwn(thinkingByMessage ?? state.thinkingByMessage, existing.id)) {
          if (!thinkingByMessage) thinkingByMessage = cloneRecord(state.thinkingByMessage);
          defineOwnProp(thinkingByMessage, existing.id, existing.thinking);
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
      const existingThinking = getOwn(state.thinkingByMessage, m.id);
      const incomingThinking = m.thinking ?? '';
      const keepThinking = existingThinking
        && existing?.deliveryState === 'streaming'
        && existing.turnId === m.turnId
        && existingThinking.length > incomingThinking.length
        && existingThinking.startsWith(incomingThinking)
        ? existingThinking
        : m.thinking;
      if (keepThinking) {
        if (!thinkingByMessage) thinkingByMessage = cloneRecord(state.thinkingByMessage);
        defineOwnProp(thinkingByMessage, m.id, keepThinking);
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
      const existingEventSeq = getOwn(state.messageCursorById, m.id);
      const existingIsNewer = existingEventSeq !== undefined
        ? existingEventSeq >= detail.cursor
        : (existing !== undefined && existing.updatedAt >= m.updatedAt);
      if (existing && existingIsNewer) {
        if (existing.thinking && !hasOwn(thinkingByMessage ?? state.thinkingByMessage, existing.id)) {
          if (!thinkingByMessage) thinkingByMessage = cloneRecord(state.thinkingByMessage);
          defineOwnProp(thinkingByMessage, existing.id, existing.thinking);
        }
        return existing;
      }
    }
    if (m.thinking) {
      if (!thinkingByMessage) thinkingByMessage = cloneRecord(state.thinkingByMessage);
      defineOwnProp(thinkingByMessage, m.id, m.thinking);
    } else if (hasOwn(state.thinkingByMessage, m.id)) {
      if (!thinkingByMessage) thinkingByMessage = cloneRecord(state.thinkingByMessage);
      thinkingByMessage = deleteOwnRecordEntry(thinkingByMessage, m.id);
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
      if (!detailIds.has(existing.id)) {
        if (hasOwn(thinkingByMessage ?? state.thinkingByMessage, existing.id)) {
          if (!thinkingByMessage) thinkingByMessage = cloneRecord(state.thinkingByMessage);
          thinkingByMessage = deleteOwnRecordEntry(thinkingByMessage, existing.id);
        }
        if (hasOwn(messageCursorById ?? state.messageCursorById, existing.id)) {
          if (!messageCursorById) messageCursorById = cloneRecord(state.messageCursorById);
          messageCursorById = deleteOwnRecordEntry(messageCursorById, existing.id);
        }
      }
    }
  }
  const existingSession = state.sessions.find((s) => s.id === sid);
  const nextSessions = isStaleSnapshot && existingSession
    ? state.sessions
    : upsertById(state.sessions, detail.session);
  const lastUsageBySession = detail.session.lastUsage && !(isStaleSnapshot && hasOwn(state.lastUsageBySession, sid))
    ? setOwnRecordEntry(state.lastUsageBySession, sid, detail.session.lastUsage)
    : state.lastUsageBySession;
  const nextMessageCursorById = messageCursorById !== undefined
    ? (Object.keys(messageCursorById).length > 0 ? messageCursorById : undefined)
    : state.messageCursorById;
  const { messageCursorById: _prevMsgCursors, ...baseState } = state;
  return {
    ...baseState,
    sessions: nextSessions,
    messagesBySession: setOwnRecordEntry(state.messagesBySession, sid, mergedMessages),
    queuedBySession: isStaleSnapshot && hasOwn(state.queuedBySession, sid)
      ? state.queuedBySession
      : setOwnRecordEntry(state.queuedBySession, sid, detail.queued),
    checkpointsBySession: isStaleSnapshot && hasOwn(state.checkpointsBySession, sid)
      ? state.checkpointsBySession
      : setOwnRecordEntry(state.checkpointsBySession, sid, detail.checkpoints),
    thinkingByMessage: thinkingByMessage ?? state.thinkingByMessage,
    lastUsageBySession,
    ...(nextMessageCursorById ? { messageCursorById: nextMessageCursorById } : {}),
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
  if (offset === undefined || typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0) {
    return existing + delta;
  }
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
  if (!env || !env.event || typeof (env.event as { type?: unknown }).type !== 'string') {
    return state;
  }
  const seq = env.seq;
  if (typeof seq !== 'number' || !Number.isSafeInteger(seq) || seq < 0) {
    return state;
  }
  const eventTs = typeof env.ts === 'number' && Number.isFinite(env.ts) ? env.ts : undefined;
  if (seq === 0) {
    // Ephemeral live streaming delta or custom broadcast event (does not advance durable cursor)
    return applySessionEvent(state, env.event, true, undefined, eventTs);
  }
  if (seq <= state.cursor) return state;
  const next = applySessionEvent(state, env.event, false, seq, eventTs);
  return { ...next, cursor: seq };
}

export function applySessionEvent(
  state: ClientRuntimeState,
  ev: SessionEvent,
  isEphemeral = false,
  eventSeq?: number,
  eventTs?: number,
): ClientRuntimeState {
  const effectiveTs = typeof eventTs === 'number' && Number.isFinite(eventTs) ? eventTs : Date.now();
  switch (ev.type) {
    case 'project.upserted':
      return { ...state, projects: upsertById(state.projects, ev.project) };
    case 'project.deleted':
      return { ...state, projects: state.projects.filter((p) => p.id !== ev.projectId) };
    case 'session.created': {
      if (hasOwn(state.deletedAtCursorBySession, ev.session.id)) {
        const restDeleted = deleteOwnRecordEntry(state.deletedAtCursorBySession!, ev.session.id);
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
      const deletedMessages = getOwn(state.messagesBySession, ev.sessionId) ?? [];
      const restMessages = deleteOwnRecordEntry(state.messagesBySession, ev.sessionId);
      const restQueued = deleteOwnRecordEntry(state.queuedBySession, ev.sessionId);
      const restCheckpoints = deleteOwnRecordEntry(state.checkpointsBySession, ev.sessionId);
      const restUsage = deleteOwnRecordEntry(state.lastUsageBySession, ev.sessionId);
      let nextThinking = state.thinkingByMessage;
      let nextMsgCursors = state.messageCursorById;
      if (deletedMessages.length > 0) {
        let thinkingCopy = cloneRecord(state.thinkingByMessage);
        let cursorCopy = state.messageCursorById ? cloneRecord(state.messageCursorById) : undefined;
        for (const msg of deletedMessages) {
          if (hasOwn(thinkingCopy, msg.id)) {
            thinkingCopy = deleteOwnRecordEntry(thinkingCopy, msg.id);
          }
          if (cursorCopy && hasOwn(cursorCopy, msg.id)) {
            cursorCopy = deleteOwnRecordEntry(cursorCopy, msg.id);
          }
        }
        nextThinking = thinkingCopy;
        nextMsgCursors = cursorCopy && Object.keys(cursorCopy).length > 0 ? cursorCopy : undefined;
      }
      let nextRewindBySession: Record<string, SessionRewindWatermark> | undefined;
      if (state.rewindBySession) {
        const restRewind = deleteOwnRecordEntry(state.rewindBySession, ev.sessionId);
        if (Object.keys(restRewind).length > 0) {
          nextRewindBySession = restRewind;
        }
      }
      const nextDeletedBySession = recordDeletedSessionCursor(
        state.deletedAtCursorBySession,
        ev.sessionId,
        eventSeq ?? state.cursor,
      );
      const {
        rewindBySession: _prevRw,
        deletedAtCursorBySession: _prevDel,
        messageCursorById: _prevMsgCursors,
        ...baseState
      } = state;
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
        ...(nextMsgCursors ? { messageCursorById: nextMsgCursors } : {}),
      };
    }
    case 'session.rewound': {
      const existing = getOwn(state.messagesBySession, ev.sessionId);
      const cursorAtRewind = eventSeq ?? state.cursor;
      const prevWatermark = getOwn(state.rewindBySession, ev.sessionId);
      let nextMessagesBySession = state.messagesBySession;
      let nextThinking = state.thinkingByMessage;
      let nextMsgCursors = state.messageCursorById;
      let nextWatermark: SessionRewindWatermark | undefined;

      if (ev.clearAll) {
        const removed = existing ?? [];
        if (removed.length > 0) {
          let copiedThinking: Record<string, string> | undefined;
          let copiedCursors: Record<string, number> | undefined;
          for (const msg of removed) {
            if (hasOwn(copiedThinking ?? state.thinkingByMessage, msg.id)) {
              if (!copiedThinking) copiedThinking = cloneRecord(state.thinkingByMessage);
              copiedThinking = deleteOwnRecordEntry(copiedThinking, msg.id);
            }
            if (hasOwn(copiedCursors ?? state.messageCursorById, msg.id)) {
              if (!copiedCursors) copiedCursors = cloneRecord(state.messageCursorById);
              copiedCursors = deleteOwnRecordEntry(copiedCursors, msg.id);
            }
          }
          if (copiedThinking) nextThinking = copiedThinking;
          if (copiedCursors) nextMsgCursors = Object.keys(copiedCursors).length > 0 ? copiedCursors : undefined;
        }
        nextMessagesBySession = setOwnRecordEntry(state.messagesBySession, ev.sessionId, []);
        nextWatermark = { clearedAtCursor: cursorAtRewind };
      } else if (ev.upToMessageId !== undefined) {
        const msgs = existing ?? [];
        const idx = msgs.findIndex((m) => m.id === ev.upToMessageId);
        if (idx !== -1) {
          const kept = msgs.slice(0, idx + 1);
          const removed = msgs.slice(idx + 1);
          if (removed.length > 0) {
            let copiedThinking: Record<string, string> | undefined;
            let copiedCursors: Record<string, number> | undefined;
            for (const msg of removed) {
              if (hasOwn(copiedThinking ?? state.thinkingByMessage, msg.id)) {
                if (!copiedThinking) copiedThinking = cloneRecord(state.thinkingByMessage);
                copiedThinking = deleteOwnRecordEntry(copiedThinking, msg.id);
              }
              if (hasOwn(copiedCursors ?? state.messageCursorById, msg.id)) {
                if (!copiedCursors) copiedCursors = cloneRecord(state.messageCursorById);
                copiedCursors = deleteOwnRecordEntry(copiedCursors, msg.id);
              }
            }
            if (copiedThinking) nextThinking = copiedThinking;
            if (copiedCursors) nextMsgCursors = Object.keys(copiedCursors).length > 0 ? copiedCursors : undefined;
          }
          nextMessagesBySession = setOwnRecordEntry(state.messagesBySession, ev.sessionId, kept);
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

      const { messageCursorById: _prevMsgCursors, ...baseState } = state;
      return {
        ...baseState,
        messagesBySession: nextMessagesBySession,
        thinkingByMessage: nextThinking,
        rewindBySession: setOwnRecordEntry(state.rewindBySession, ev.sessionId, nextWatermark),
        ...(nextMsgCursors ? { messageCursorById: nextMsgCursors } : {}),
      };
    }
    case 'message.upserted': {
      const prev = getOwn(state.messagesBySession, ev.message.sessionId) ?? [];
      const nextThinking = ev.message.thinking !== undefined
        ? setOwnRecordEntry(state.thinkingByMessage, ev.message.id, ev.message.thinking)
        : state.thinkingByMessage;
      const nextMsgCursors = recordMessageCursors(state.messageCursorById, [ev.message.id], eventSeq);
      return {
        ...state,
        messagesBySession: setOwnRecordEntry(state.messagesBySession, ev.message.sessionId, upsertMessage(prev, ev.message)),
        thinkingByMessage: nextThinking,
        ...(nextMsgCursors ? { messageCursorById: nextMsgCursors } : {}),
      };
    }
    case 'queue.enqueued': {
      const prev = (getOwn(state.queuedBySession, ev.item.sessionId) ?? []).filter((q) => q.id !== ev.item.id);
      const shifted = ev.item.position === 0
        ? prev.map((q) => ({ ...q, position: q.position + 1 }))
        : prev;
      const next = [...shifted, ev.item].sort((a, b) => a.position - b.position || a.createdAt - b.createdAt);
      return { ...state, queuedBySession: setOwnRecordEntry(state.queuedBySession, ev.item.sessionId, next) };
    }
    case 'queue.edited': {
      const prev = getOwn(state.queuedBySession, ev.sessionId) ?? [];
      return {
        ...state,
        queuedBySession: setOwnRecordEntry(
          state.queuedBySession,
          ev.sessionId,
          prev.map((q) => (q.id === ev.itemId ? { ...q, content: ev.content } : q)),
        ),
      };
    }
    case 'queue.deleted':
    case 'queue.dequeued': {
      const prev = getOwn(state.queuedBySession, ev.sessionId) ?? [];
      return {
        ...state,
        queuedBySession: setOwnRecordEntry(
          state.queuedBySession,
          ev.sessionId,
          prev.filter((q) => q.id !== ev.itemId),
        ),
      };
    }
    case 'turn.started': {
      const prev = getOwn(state.messagesBySession, ev.sessionId) ?? [];
      const placeholder: MessageRecord = {
        id: ev.assistantMessageId,
        sessionId: ev.sessionId,
        turnId: ev.turnId,
        role: 'assistant',
        content: '',
        driverId: ev.driverId,
        deliveryState: 'streaming',
        tools: [],
        createdAt: effectiveTs,
        updatedAt: effectiveTs,
      };
      const nextThinking = deleteOwnRecordEntry(state.thinkingByMessage, ev.assistantMessageId);
      const nextMsgCursors = recordMessageCursors(state.messageCursorById, [ev.assistantMessageId], eventSeq);
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === ev.sessionId ? { ...s, status: 'running', activeTurnId: ev.turnId, updatedAt: Math.max(s.updatedAt, effectiveTs) } : s,
        ),
        messagesBySession: setOwnRecordEntry(state.messagesBySession, ev.sessionId, upsertMessage(prev, placeholder)),
        thinkingByMessage: nextThinking,
        ...(nextMsgCursors ? { messageCursorById: nextMsgCursors } : {}),
      };
    }
    case 'turn.delta': {
      const prev = getOwn(state.messagesBySession, ev.sessionId);
      if (!prev) return state;
      let changed = false;
      const updated = prev.map((m) => {
        if (m.id === ev.assistantMessageId && m.deliveryState === 'streaming') {
          changed = true;
          return {
            ...m,
            content: mergeDeltaText(m.content, ev.delta, ev.offset, isEphemeral),
            deliveryState: 'streaming' as const,
            updatedAt: Math.max(m.updatedAt, effectiveTs),
          };
        }
        return m;
      });
      if (!changed) return state;
      const nextMsgCursors = recordMessageCursors(state.messageCursorById, [ev.assistantMessageId], eventSeq);
      return {
        ...state,
        messagesBySession: setOwnRecordEntry(state.messagesBySession, ev.sessionId, updated),
        ...(nextMsgCursors ? { messageCursorById: nextMsgCursors } : {}),
      };
    }
    case 'turn.thinking_delta': {
      const sessionKnown = state.sessions.some((s) => s.id === ev.sessionId);
      const hasMessagesForSession = hasOwn(state.messagesBySession, ev.sessionId);
      if (!sessionKnown && (state.sessions.length > 0 || (state.cursor > 0 && !hasMessagesForSession))) {
        return state;
      }
      const existingMsg = (getOwn(state.messagesBySession, ev.sessionId) ?? []).find((m) => m.id === ev.assistantMessageId);
      if (existingMsg && existingMsg.deliveryState !== 'streaming') {
        return state;
      }
      const prev = getOwn(state.thinkingByMessage, ev.assistantMessageId) ?? '';
      const nextMsgCursors = recordMessageCursors(state.messageCursorById, [ev.assistantMessageId], eventSeq);
      return {
        ...state,
        thinkingByMessage: setOwnRecordEntry(
          state.thinkingByMessage,
          ev.assistantMessageId,
          mergeDeltaText(prev, ev.delta, ev.offset, isEphemeral),
        ),
        ...(nextMsgCursors ? { messageCursorById: nextMsgCursors } : {}),
      };
    }
    case 'turn.usage': {
      const sessionKnown = state.sessions.some((s) => s.id === ev.sessionId);
      const hasMessagesForSession = hasOwn(state.messagesBySession, ev.sessionId);
      if (!sessionKnown && (state.sessions.length > 0 || (state.cursor > 0 && !hasMessagesForSession))) {
        return state;
      }
      return {
        ...state,
        lastUsageBySession: setOwnRecordEntry(state.lastUsageBySession, ev.sessionId, ev.usage),
      };
    }
    case 'turn.tool_call': {
      const prev = getOwn(state.messagesBySession, ev.sessionId);
      if (!prev) return state;
      const touchedIds: string[] = [];
      const updated = prev.map((m) => {
        if (m.turnId !== ev.turnId || m.role !== 'assistant') return m;
        touchedIds.push(m.id);
        const tools = [...(m.tools ?? []).filter((t) => t.callId !== ev.tool.callId), ev.tool];
        return { ...m, tools, updatedAt: Math.max(m.updatedAt, effectiveTs) };
      });
      const nextMsgCursors = recordMessageCursors(state.messageCursorById, touchedIds, eventSeq);
      return {
        ...state,
        messagesBySession: setOwnRecordEntry(state.messagesBySession, ev.sessionId, updated),
        ...(nextMsgCursors ? { messageCursorById: nextMsgCursors } : {}),
      };
    }
    case 'turn.tool_result': {
      const prev = getOwn(state.messagesBySession, ev.sessionId);
      if (!prev) return state;
      const touchedIds: string[] = [];
      const updated = prev.map((m) => {
        if (m.turnId !== ev.turnId || m.role !== 'assistant') return m;
        touchedIds.push(m.id);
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
        return { ...m, tools, updatedAt: Math.max(m.updatedAt, ev.finishedAt, effectiveTs) };
      });
      const nextMsgCursors = recordMessageCursors(state.messageCursorById, touchedIds, eventSeq);
      return {
        ...state,
        messagesBySession: setOwnRecordEntry(state.messagesBySession, ev.sessionId, updated),
        ...(nextMsgCursors ? { messageCursorById: nextMsgCursors } : {}),
      };
    }
    case 'turn.completed': {
      const prev = getOwn(state.messagesBySession, ev.sessionId);
      const nextMessagesBySession = prev
        ? setOwnRecordEntry(
            state.messagesBySession,
            ev.sessionId,
            prev.map((m) =>
              m.id === ev.assistantMessageId
                ? { ...m, content: ev.content, deliveryState: 'sent' as const, updatedAt: Math.max(m.updatedAt, effectiveTs) }
                : m,
            ),
          )
        : state.messagesBySession;
      const nextMsgCursors = recordMessageCursors(state.messageCursorById, [ev.assistantMessageId], eventSeq);
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === ev.sessionId && s.activeTurnId === ev.turnId
            ? { ...s, status: 'idle', activeTurnId: null, updatedAt: Math.max(s.updatedAt, effectiveTs) }
            : s,
        ),
        messagesBySession: nextMessagesBySession,
        ...(nextMsgCursors ? { messageCursorById: nextMsgCursors } : {}),
      };
    }
    case 'turn.cancelled': {
      const prev = getOwn(state.messagesBySession, ev.sessionId);
      const nextMessagesBySession = prev
        ? setOwnRecordEntry(
            state.messagesBySession,
            ev.sessionId,
            prev.map((m) =>
              m.id === ev.assistantMessageId
                ? { ...m, content: ev.partialContent, deliveryState: 'cancelled' as const, updatedAt: Math.max(m.updatedAt, effectiveTs) }
                : m,
            ),
          )
        : state.messagesBySession;
      const nextMsgCursors = recordMessageCursors(state.messageCursorById, [ev.assistantMessageId], eventSeq);
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === ev.sessionId && s.activeTurnId === ev.turnId
            ? { ...s, status: 'idle', activeTurnId: null, updatedAt: Math.max(s.updatedAt, effectiveTs) }
            : s,
        ),
        messagesBySession: nextMessagesBySession,
        ...(nextMsgCursors ? { messageCursorById: nextMsgCursors } : {}),
      };
    }
    case 'turn.failed': {
      const prev = getOwn(state.messagesBySession, ev.sessionId);
      const nextMessagesBySession = prev
        ? setOwnRecordEntry(
            state.messagesBySession,
            ev.sessionId,
            prev.map((m) =>
              m.id === ev.assistantMessageId
                ? {
                    ...m,
                    content: m.content
                      ? (m.content.includes(ev.error) ? m.content : `${m.content}\n\n> **Error:** ${ev.error}`)
                      : `Error: ${ev.error}`,
                    deliveryState: 'failed' as const,
                    updatedAt: Math.max(m.updatedAt, effectiveTs),
                  }
                : m,
            ),
          )
        : state.messagesBySession;
      const nextMsgCursors = recordMessageCursors(state.messageCursorById, [ev.assistantMessageId], eventSeq);
      return {
        ...state,
        sessions: state.sessions.map((s) =>
          s.id === ev.sessionId && s.activeTurnId === ev.turnId
            ? { ...s, status: 'idle', activeTurnId: null, updatedAt: Math.max(s.updatedAt, effectiveTs) }
            : s,
        ),
        messagesBySession: nextMessagesBySession,
        ...(nextMsgCursors ? { messageCursorById: nextMsgCursors } : {}),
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
      const prev = getOwn(state.checkpointsBySession, ev.checkpoint.sessionId) ?? [];
      return {
        ...state,
        checkpointsBySession: setOwnRecordEntry(
          state.checkpointsBySession,
          ev.checkpoint.sessionId,
          [ev.checkpoint, ...prev.filter((c) => c.id !== ev.checkpoint.id)],
        ),
      };
    }
    case 'fleet.upserted':
      return { ...state, fleet: upsertById(state.fleet, ev.node) };
    case 'fleet.removed':
      return { ...state, fleet: state.fleet.filter((n) => n.id !== ev.nodeId) };
    case 'preview.updated':
      return { ...state, previews: ev.targets };
    case 'pty.output': {
      const prev = getOwn(state.ptyOutputById, ev.ptyId) ?? '';
      const next = (prev + ev.chunk).slice(-64 * 1024);
      const prevTotal = getOwn(state.ptyTotalLenById, ev.ptyId) ?? 0;
      const nextOut = deleteOwnRecordEntry(state.ptyOutputById, ev.ptyId);
      const nextLen = deleteOwnRecordEntry(state.ptyTotalLenById, ev.ptyId);
      defineOwnProp(nextOut, ev.ptyId, next);
      defineOwnProp(nextLen, ev.ptyId, prevTotal + ev.chunk.length);
      const ptyKeys = Object.keys(nextOut);
      if (ptyKeys.length > MAX_TRACKED_PTYS) {
        const overflow = ptyKeys.length - MAX_TRACKED_PTYS;
        for (let i = 0; i < overflow; i += 1) {
          const evicted = ptyKeys[i]!;
          delete nextOut[evicted];
          delete nextLen[evicted];
        }
      }
      return {
        ...state,
        ptyOutputById: nextOut,
        ptyTotalLenById: nextLen,
      };
    }
    case 'pty.exited': {
      return {
        ...state,
        ptyOutputById: deleteOwnRecordEntry(state.ptyOutputById, ev.ptyId),
        ptyTotalLenById: deleteOwnRecordEntry(state.ptyTotalLenById, ev.ptyId),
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
    default:
      // Custom broadcast events (e.g. phone.command, plugin.notify, plugin.prompt, plugin.event)
      // or unknown future event variants leave core ClientRuntimeState intact.
      return state;
  }
}

export interface GoodVibesRpcErrorFields {
  readonly code?: string | undefined;
  readonly status?: number | undefined;
  readonly retryable?: boolean | undefined;
  readonly refusalCode?: string | undefined;
  readonly nextAction?: string | undefined;
  readonly next?: unknown;
  readonly challengeId?: string | undefined;
  readonly rpId?: string | undefined;
  readonly allowCredentialIds?: readonly string[] | undefined;
  readonly details?: unknown;
}

export class GoodVibesRpcError extends Error {
  readonly code?: string | undefined;
  readonly status?: number | undefined;
  readonly retryable?: boolean | undefined;
  readonly refusalCode?: string | undefined;
  readonly nextAction?: string | undefined;
  readonly next?: unknown;
  readonly challengeId?: string | undefined;
  readonly rpId?: string | undefined;
  readonly allowCredentialIds?: readonly string[] | undefined;
  readonly details?: unknown;

  constructor(message: string, fields: GoodVibesRpcErrorFields = {}) {
    super(message);
    this.name = 'GoodVibesRpcError';
    if (fields.code !== undefined) this.code = fields.code;
    if (fields.status !== undefined) this.status = fields.status;
    if (fields.retryable !== undefined) this.retryable = fields.retryable;
    if (fields.refusalCode !== undefined) this.refusalCode = fields.refusalCode;
    if (fields.nextAction !== undefined) this.nextAction = fields.nextAction;
    if (fields.next !== undefined) this.next = fields.next;
    if (fields.challengeId !== undefined) this.challengeId = fields.challengeId;
    if (fields.rpId !== undefined) this.rpId = fields.rpId;
    if (fields.allowCredentialIds !== undefined) this.allowCredentialIds = fields.allowCredentialIds;
    if (fields.details !== undefined) this.details = fields.details;
  }
}

export interface GoodVibesRpcCallOptions {
  readonly idempotencyKey?: string | undefined;
  readonly timeoutMs?: number | undefined;
  readonly stepUpAssertion?: unknown;
  readonly signal?: AbortSignal | undefined;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function readNonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function readStringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return items.length > 0 ? items : undefined;
}

export function parseStructuredRpcError(
  payload: unknown,
  fallbackStatus?: number,
  rawText?: string,
): GoodVibesRpcError {
  const top = asRecord(payload);
  const nestedErrorObj = asRecord(top?.['error']);
  const nestedErrorString = readNonEmptyString(top?.['error']);

  const pick = (key: string): unknown => {
    if (nestedErrorObj && nestedErrorObj[key] !== undefined) return nestedErrorObj[key];
    if (top && top[key] !== undefined) return top[key];
    return undefined;
  };

  const code = readNonEmptyString(pick('code'));
  const rawStatus = pick('status');
  const status = typeof rawStatus === 'number' && Number.isFinite(rawStatus)
    ? rawStatus
    : fallbackStatus;
  const rawRetryable = pick('retryable');
  const retryable = typeof rawRetryable === 'boolean' ? rawRetryable : undefined;
  const refusalCode = readNonEmptyString(pick('refusalCode'));
  const nextAction = readNonEmptyString(pick('nextAction'));
  const next = pick('next');
  const challengeId = readNonEmptyString(pick('challengeId'));
  const rpId = readNonEmptyString(pick('rpId'));
  const allowCredentialIds = readStringArray(pick('allowCredentialIds'));
  const details = pick('details');

  const message =
    readNonEmptyString(nestedErrorObj?.['message'])
    ?? nestedErrorString
    ?? readNonEmptyString(top?.['message'])
    ?? code
    ?? (rawText && rawText.trim().length > 0 ? rawText.trim().slice(0, 200) : undefined)
    ?? (status !== undefined ? `RPC failed (${status})` : 'RPC error');

  return new GoodVibesRpcError(message, {
    ...(code !== undefined ? { code } : {}),
    ...(status !== undefined ? { status } : {}),
    ...(retryable !== undefined ? { retryable } : {}),
    ...(refusalCode !== undefined ? { refusalCode } : {}),
    ...(nextAction !== undefined ? { nextAction } : {}),
    ...(next !== undefined ? { next } : {}),
    ...(challengeId !== undefined ? { challengeId } : {}),
    ...(rpId !== undefined ? { rpId } : {}),
    ...(allowCredentialIds !== undefined ? { allowCredentialIds } : {}),
    ...(details !== undefined ? { details } : {}),
  });
}

function serializeStepUpAssertion(assertion: unknown): string | undefined {
  if (assertion === undefined || assertion === null) return undefined;
  if (typeof assertion === 'string') {
    const trimmed = assertion.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  return relayBase64UrlEncode(new TextEncoder().encode(JSON.stringify(assertion)));
}

function arePubKeysEqual(a: Uint8Array | string | undefined, b: Uint8Array | string | undefined): boolean {
  if (a === b) return true;
  if (a === undefined || b === undefined) return false;
  if (typeof a === 'string' && typeof b === 'string') return a === b;
  if (a instanceof Uint8Array && b instanceof Uint8Array) {
    if (a.byteLength !== b.byteLength) return false;
    for (let i = 0; i < a.byteLength; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }
  return false;
}

function areRoutesEquivalent(a: ClientRoute | null, b: ClientRoute | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.kind !== b.kind || a.url !== b.url || a.httpBaseUrl !== b.httpBaseUrl) return false;
  const ar = a.relay;
  const br = b.relay;
  if (ar === br) return true;
  if (!ar || !br) return false;
  return ar.rendezvousId === br.rendezvousId
    && ar.relayCode === br.relayCode
    && ar.cipherSuite === br.cipherSuite
    && ar.keyAgreement === br.keyAgreement
    && arePubKeysEqual(ar.daemonStaticPub, br.daemonStaticPub)
    && ar.handshakeTimeoutMs === br.handshakeTimeoutMs;
}

export type ClientTransportMode = 'ws' | 'sse' | 'auto';
export type ActiveClientTransport = 'ws' | 'sse' | 'relay';

export interface GoodVibesClientOptions {
  readonly wsUrl?: string | undefined;
  readonly httpBaseUrl?: string | undefined;
  readonly routes?: readonly ClientRoute[] | undefined;
  readonly routeSelector?: MultiRouteSelector | undefined;
  readonly environmentId?: string | undefined;
  readonly relay?: ClientRelayOptions | undefined;
  readonly streamBudget?: StreamBudgetOptions | undefined;
  readonly resumeReplacementAfterMs?: number | undefined;
  readonly directHeadStartMs?: number | undefined;
  readonly routeRaceTimer?: ResumeRaceTimer | undefined;
  readonly onStreamOverflow?: ((snapshot: StreamBudgetSnapshot) => void) | undefined;
  readonly onEvent?: ((envelope: EventEnvelope) => void) | undefined;
  readonly token?: string | undefined;
  readonly transport?: ClientTransportMode | undefined;
  readonly compact?: boolean | undefined;
  readonly sessionId?: string | undefined;
  readonly domains?: readonly EventDomain[] | undefined;
  readonly reconnect?: boolean | undefined;
  readonly maxReconnectDelayMs?: number | undefined;
  readonly rpcTimeoutMs?: number | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
  readonly fetchImpl?: typeof fetch | undefined;
  readonly webSocketImpl?: typeof WebSocket | undefined;
}

export interface GoodVibesResumeOptions {
  readonly resumeReplacementAfterMs?: number | undefined;
  readonly existingProbeTimeoutMs?: number | undefined;
  readonly timer?: ResumeRaceTimer | undefined;
  readonly signal?: AbortSignal | undefined;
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
  private readonly pendingPongWaiters = new Set<(alive: boolean) => void>();
  private readonly chunkState: PendingChunkStream = { id: undefined, parts: [], chars: 0 };
  private routeSelector: MultiRouteSelector;
  private readonly environmentId: string;
  private readonly streamBudget: StreamBudgetTracker;
  private authToken: string | undefined;
  private relayOptions: ClientRelayOptions | undefined;
  private boundEndpointKeys: ReadonlySet<string> | null = null;
  private disposed = false;
  private activeRoute: ClientRoute | null = null;
  private ws: WebSocket | null = null;
  private relayTunnel: RelayTunnelConnection | null = null;
  private relayCloseUnsub: (() => void) | null = null;
  private sseAbort: AbortController | null = null;
  private activeRaceAbort: ((reason?: string) => void) | null = null;
  private activeTransport: ActiveClientTransport = 'ws';
  private reqCounter = 1;
  private connectGen = 0;
  private closed = false;
  private hasOpenedWsOnce = false;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastPongAt = 0;
  private pendingGapReset = false;
  private snapshotResyncInFlight = false;
  private readonly deliveredDeltaLen = new Map<string, number>();
  private readonly deliveredThinkingLen = new Map<string, number>();
  private openResolve: (() => void) | null = null;
  private openReject: ((err: Error) => void) | null = null;

  constructor(private readonly options: GoodVibesClientOptions) {
    this.environmentId = options.environmentId ?? DEFAULT_ROUTE_ENVIRONMENT;
    this.authToken = options.token;
    this.relayOptions = options.relay;
    this.streamBudget = new StreamBudgetTracker({
      ...options.streamBudget,
      windowMs: options.streamBudget?.manualAck
        ? 0
        : (options.streamBudget?.windowMs ?? DEFAULT_STREAM_BUDGET_WINDOW_MS),
    });
    this.routeSelector = options.routeSelector ?? new MultiRouteSelector();
    if (options.routes && options.routes.length > 0) {
      this.routeSelector.setRoutes(options.routes, this.environmentId);
    } else if (this.routeSelector.getRoutes(this.environmentId).length === 0) {
      if (options.wsUrl) {
        this.routeSelector.setRoutes(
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
        this.routeSelector.setRoutes(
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
    const initialRoutes = this.routeSelector.getRoutes(this.environmentId);
    if (initialRoutes.length > 0) {
      this.boundEndpointKeys = new Set(computeRouteEndpointIdentityKeys(initialRoutes, this.relayOptions));
    } else if (options.httpBaseUrl) {
      const normHttp = normalizeEndpointUrlForMatch(deriveHttpBaseUrl('', options.httpBaseUrl));
      this.boundEndpointKeys = normHttp ? new Set([`direct:\0${normHttp}`]) : new Set();
    }
    this.activeRoute = this.routeSelector.selectBestRoute({
      environmentId: this.environmentId,
      allowCooldownFallback: true,
    });
    this.activeTransport = this.activeRoute?.kind === 'relay'
      ? 'relay'
      : (options.transport === 'sse' ? 'sse' : 'ws');
  }

  getState(): ClientRuntimeState {
    return this.state;
  }

  get isClosed(): boolean {
    return this.closed;
  }

  get isDisposed(): boolean {
    return this.disposed;
  }

  getActiveTransport(): ActiveClientTransport {
    return this.activeTransport;
  }

  getActiveRoute(): ClientRoute | null {
    return this.activeRoute;
  }

  getRouteSelector(): MultiRouteSelector {
    return this.routeSelector;
  }

  getRelayTunnel(): RelayTunnelConnection | null {
    return this.relayTunnel;
  }

  /** Return the active in-memory bearer token configured on this client, if allowed for the active route. */
  getAuthToken(): string | undefined {
    const token = this.getTokenForRoute(this.activeRoute)?.trim();
    return token ? token : undefined;
  }

  private isRouteAllowedForCredentials(route: ClientRoute | null): boolean {
    if (this.disposed) return false;
    if (this.boundEndpointKeys === null) return true;
    if (route !== null) {
      const key = getRouteEndpointIdentityKey(route, this.relayOptions);
      return key !== null && this.boundEndpointKeys.has(key);
    }
    const base = this.resolveCurrentHttpBaseUrl();
    const normHttp = normalizeEndpointUrlForMatch(base);
    return normHttp.length > 0 && this.boundEndpointKeys.has(`direct:\0${normHttp}`);
  }

  private getTokenForRoute(route: ClientRoute | null): string | undefined {
    if (!this.authToken || this.disposed) return undefined;
    return this.isRouteAllowedForCredentials(route) ? this.authToken : undefined;
  }

  private decodeIncomingWirePayload<T>(
    rawPayload: T,
    rawByteLength: number,
  ): { readonly payload: T; readonly effectiveBytes: number } {
    if (this.options.compact === false) {
      return { payload: rawPayload, effectiveBytes: rawByteLength };
    }
    if (rawPayload && typeof rawPayload === 'object' && Object.prototype.hasOwnProperty.call(rawPayload, '$ids')) {
      const res = expandWireIdsWithStats(rawPayload);
      return {
        payload: res.value,
        effectiveBytes: rawByteLength + res.addedBytes,
      };
    }
    return { payload: rawPayload, effectiveBytes: rawByteLength };
  }

  getStreamBudgetSnapshot(): StreamBudgetSnapshot {
    return this.streamBudget.snapshot();
  }

  ackStreamEvents(count = 1): { readonly items: number; readonly bytes: number } {
    return this.streamBudget.ack(count);
  }

  setRoutes(routes: readonly ClientRoute[], opts?: { readonly reconnect?: boolean | undefined }): void {
    if (this.disposed) {
      throw new Error('GoodVibesClient is disposed');
    }
    if (routes.length > 0 && (this.authToken !== undefined || this.relayOptions !== undefined)) {
      const nextKeys = computeRouteEndpointIdentityKeys(routes, this.relayOptions);
      if (this.boundEndpointKeys === null) {
        if (nextKeys.length === routes.length) {
          this.boundEndpointKeys = new Set(nextKeys);
        } else {
          this.authToken = undefined;
          this.relayOptions = undefined;
          this.boundEndpointKeys = null;
        }
      } else if (nextKeys.length !== routes.length || nextKeys.some((k) => !this.boundEndpointKeys!.has(k))) {
        // Fail closed against cross-host bearer token / relay credential exfiltration:
        // switching to any unbound endpoint immediately clears credentials and tears down active transports.
        this.authToken = undefined;
        this.relayOptions = undefined;
        this.boundEndpointKeys = null;
        this.cleanupActiveTransport('Credentials cleared due to endpoint change');
        this.setState({ ...this.state, connection: 'disconnected' });
      }
    }
    this.routeSelector.setRoutes(routes, this.environmentId);
    const currentRoutes = this.routeSelector.getRoutes(this.environmentId);
    const prevActive = this.activeRoute;
    const matchingUpdated = prevActive
      ? currentRoutes.find(
          (r) =>
            getRouteKey(r) === getRouteKey(prevActive)
            && r.url === prevActive.url
            && r.kind === prevActive.kind,
        )
      : undefined;

    if (this.state.connection === 'disconnected' || !matchingUpdated) {
      this.activeRoute = this.routeSelector.selectBestRoute({
        environmentId: this.environmentId,
        allowCooldownFallback: true,
      });
    } else {
      this.activeRoute = matchingUpdated;
    }

    const hasLiveTransport =
      (this.ws !== null && this.ws.readyState === WebSocket.OPEN)
      || (this.relayTunnel !== null && this.relayTunnel.isConnected)
      || this.sseAbort !== null;
    if (this.state.connection === 'disconnected' || !hasLiveTransport) {
      this.activeTransport = this.activeRoute?.kind === 'relay'
        ? 'relay'
        : (this.options.transport === 'sse' ? 'sse' : 'ws');
    }

    if (
      opts?.reconnect
      && !areRoutesEquivalent(prevActive, this.activeRoute)
      && this.state.connection !== 'disconnected'
      && !this.closed
    ) {
      const reconnectAttempt = this.connect();
      const attemptGen = this.connectGen;
      void reconnectAttempt.catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.scheduleReconnectAfterFailure(attemptGen, msg);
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

  private setState(next: ClientRuntimeState): void {
    this.state = next;
    for (const fn of this.listeners) fn(next);
  }

  private resolveCurrentWsUrl(): string {
    return this.activeRoute?.url ?? this.options.wsUrl ?? '';
  }

  private resolveCurrentHttpBaseUrl(): string {
    // Fail closed: NEVER derive a direct HTTP base URL from an untrusted relay server's WebSocket URL
    // or fall back to single-route `options.httpBaseUrl` when on a relay route or an alternate route.
    if (this.activeRoute?.kind === 'relay' || this.activeTransport === 'relay') {
      return '';
    }
    if (this.activeRoute) {
      return deriveHttpBaseUrl(this.activeRoute.url, this.activeRoute.httpBaseUrl);
    }
    const wsUrl = this.options.wsUrl ?? '';
    const override = this.options.httpBaseUrl;
    if (!wsUrl && override) return deriveHttpBaseUrl('', override);
    return deriveHttpBaseUrl(wsUrl, override);
  }

  private hasMultiRouteOrRelay(): boolean {
    const routes = this.routeSelector.getRoutes(this.environmentId);
    if (routes.length > 1) return true;
    return routes[0]?.kind === 'relay';
  }

  async connect(): Promise<void> {
    if (this.disposed) {
      throw new Error('GoodVibesClient is disposed');
    }
    this.cleanupActiveTransport('Superseded by a new connect() call', 'WebSocket reconnecting');
    this.closed = false;

    if (this.hasMultiRouteOrRelay()) {
      return this.connectOrderedRoutes();
    }

    const bestSingleRoute = this.routeSelector.selectBestRoute({
      environmentId: this.environmentId,
      allowCooldownFallback: true,
    });
    if (bestSingleRoute) {
      this.activeRoute = bestSingleRoute;
    }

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

  private async dialWsRoute(route: ClientRoute, signal: AbortSignal): Promise<WebSocket> {
    if (signal.aborted) {
      throw new Error('WebSocket dial aborted');
    }
    const routeToken = this.getTokenForRoute(route);
    let protocols: string[] | undefined;
    if (typeof globalThis.window !== 'undefined' && routeToken) {
      const preAuthTimeoutMs = this.options.rpcTimeoutMs ?? 15_000;
      const preAuthSignal = preAuthTimeoutMs > 0
        ? AbortSignal.any([signal, AbortSignal.timeout(preAuthTimeoutMs)])
        : signal;
      protocols = await this.prepareBrowserWsProtocols(route, preAuthSignal).catch(() => undefined);
    }
    if (signal.aborted) {
      throw new Error('WebSocket dial aborted');
    }
    const WsCtor = this.options.webSocketImpl ?? WebSocket;
    const targetUrl = this.applyCompactParam(route.url);
    return new Promise<WebSocket>((resolve, reject) => {
      let settled = false;
      let ws: WebSocket;
      try {
        ws = routeToken && typeof globalThis.window === 'undefined'
          ? new (WsCtor as unknown as new (url: string, opts?: { readonly headers?: Record<string, string> }) => WebSocket)(
              targetUrl,
              { headers: { Authorization: `Bearer ${routeToken}` } },
            )
          : protocols && protocols.length > 0
            ? new WsCtor(targetUrl, protocols)
            : new WsCtor(targetUrl);
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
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
        cleanup();
        reject(new Error(`WebSocket failed to open (${route.url})`));
      }, { once: true });
      ws.addEventListener('close', () => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error(`WebSocket closed before open (${route.url})`));
      }, { once: true });
    });
  }

  private adoptConnectedWebSocket(ws: WebSocket, route: ClientRoute): void {
    if (ws.readyState !== WebSocket.OPEN) {
      try { ws.close(); } catch { /* ignore */ }
      throw new Error(`WebSocket closed before adoption (${route.url})`);
    }
    this.detachRelayTunnel('replaced-by-ws');
    if (this.sseAbort) {
      const prevSse = this.sseAbort;
      this.sseAbort = null;
      try { prevSse.abort(); } catch { /* ignore */ }
    }
    this.activeRoute = route;
    this.activeTransport = 'ws';
    this.ws = ws;
    ws.addEventListener('message', (ev) => {
      if (this.ws !== ws) return;
      const raw = typeof ev.data === 'string' ? ev.data : '';
      if (!raw) return;
      const assembled = this.reassembleIncomingWsMessage(raw);
      if (!assembled || !assembled.frame || typeof assembled.frame !== 'object') return;
      try {
        const decoded = this.decodeIncomingWirePayload(assembled.frame, assembled.byteLength);
        this.handleFrame(decoded.payload as WsServerFrame, decoded.effectiveBytes);
      } catch {
        // Ignore malformed, decompression-bomb, or excessively nested server frame
      }
    });
    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.snapshotResyncInFlight = false;
      this.stopHeartbeat();
      this.resolvePendingPongWaiters(false);
      this.resetChunkState();
      for (const p of this.pendingRpc.values()) {
        p.reject(new Error('WebSocket disconnected'));
      }
      this.pendingRpc.clear();
      if (this.closed || this.options.reconnect === false) {
        this.setState({ ...this.state, connection: 'disconnected' });
        return;
      }
      this.routeSelector.markFailed(getRouteKey(route), {
        reason: 'WebSocket disconnected',
        environmentId: this.environmentId,
      });
      this.scheduleMultiRouteReconnect();
    });
    ws.addEventListener('error', () => {
      if (this.ws !== ws) return;
      this.setState({ ...this.state, lastError: 'WebSocket connection error' });
    });
    try {
      this.sendFrame({
        kind: 'subscribe',
        ...(this.options.sessionId ? { sessionId: this.options.sessionId } : {}),
        ...(this.options.domains && this.options.domains.length > 0 ? { domains: [...this.options.domains] } : {}),
        sinceSeq: this.state.cursor,
      });
    } catch (err) {
      if (this.ws === ws) {
        this.ws = null;
        this.snapshotResyncInFlight = false;
        this.stopHeartbeat();
      }
      try { ws.close(); } catch { /* ignore */ }
      const msg = err instanceof Error ? err.message : String(err);
      if (!this.disposed) {
        this.setState({ ...this.state, connection: 'disconnected', lastError: msg });
      }
      throw err;
    }
    if (this.ws !== ws || this.closed || this.disposed) return;
    this.hasOpenedWsOnce = true;
    this.reconnectAttempt = 0;
    this.routeSelector.markHealthy(getRouteKey(route), this.environmentId);
    this.startHeartbeat(ws);
    this.setState({ ...this.state, connection: 'connected', lastError: undefined });
  }

  private async connectOrderedRoutes(): Promise<void> {
    const startGen = this.connectGen;
    let candidates = this.routeSelector.listOrderedCandidates({
      environmentId: this.environmentId,
      includeInCooldown: false,
    });
    if (candidates.length === 0) {
      candidates = this.routeSelector.listOrderedCandidates({
        environmentId: this.environmentId,
        includeInCooldown: true,
      });
    }
    if (candidates.length === 0) {
      throw new Error('No routes configured for GoodVibesClient');
    }

    // Single candidate or explicit SSE mode -> direct sequential dial
    if (candidates.length === 1 || (this.options.transport === 'sse' && candidates.every((c) => c.kind !== 'relay'))) {
      const errors: string[] = [];
      for (const candidate of candidates) {
        if (this.closed || this.connectGen !== startGen) {
          throw new Error('Superseded by disconnect or new connect() call');
        }
        try {
          await this.connectSpecificRoute(candidate, startGen);
          this.routeSelector.markHealthy(getRouteKey(candidate), this.environmentId);
          return;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          errors.push(`${candidate.kind}(${candidate.url}): ${msg}`);
          this.routeSelector.markFailed(getRouteKey(candidate), {
            reason: msg,
            environmentId: this.environmentId,
          });
        }
      }
      const combined = new Error(`All configured routes failed: ${errors.join('; ')}`);
      if (!this.closed && this.connectGen === startGen) {
        this.setState({ ...this.state, connection: 'disconnected', lastError: combined.message });
      }
      throw combined;
    }

    // Happy Eyeballs tiered race: direct routes get a head start in MultiRouteSelector tier order
    // before relay routes launch (or immediately if all direct routes fail early).
    this.setState({
      ...this.state,
      connection: this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
    });

    const directCandidates = candidates.filter((c) => c.kind !== 'relay');
    const relayCandidates = candidates.filter((c) => c.kind === 'relay');
    const headStartMs = this.options.directHeadStartMs ?? DEFAULT_RESUME_REPLACEMENT_AFTER_MS;
    const raceTimer = this.options.routeRaceTimer ?? createDefaultResumeRaceTimer();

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
        const dialOpts = this.resolveRelayDialOptions(route);
        const dialer = this.relayOptions?.dialer ?? new DefaultRelayTunnelDialer();
        const tunnel = await dialer.dial(dialOpts, signal);
        return { kind: 'relay', tunnel, route };
      }
      if (this.options.transport === 'sse') {
        const sse = await this.dialSseRoute(route, signal);
        return { kind: 'sse', response: sse.response, abort: sse.abort, route };
      }
      if (this.options.transport === 'auto') {
        try {
          const ws = await this.dialWsRoute(route, signal);
          return { kind: 'ws', ws, route };
        } catch (wsErr) {
          if (signal.aborted) throw wsErr;
          const sse = await this.dialSseRoute(route, signal);
          return { kind: 'sse', response: sse.response, abort: sse.abort, route };
        }
      }
      const ws = await this.dialWsRoute(route, signal);
      return { kind: 'ws', ws, route };
    };

    const winner = await new Promise<RaceWin>((resolve, reject) => {
      let settled = false;
      let relayStarted = false;
      let remainingDirect = directCandidates.length;
      let remainingTotal = candidates.length;
      let cancelHeadStartTimer: (() => void) | null = null;
      const controllers = new Map<ClientRoute, AbortController>();
      const errors: string[] = [];

      const clearHeadStart = (): void => {
        if (cancelHeadStartTimer) {
          const fn = cancelHeadStartTimer;
          cancelHeadStartTimer = null;
          fn();
        }
      };

      const clearRaceRegistration = (): void => {
        if (this.activeRaceAbort === abortThisRace) {
          this.activeRaceAbort = null;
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
      this.activeRaceAbort = abortThisRace;

      const checkExhausted = (): void => {
        if (settled) return;
        if (this.closed || this.connectGen !== startGen) {
          abortThisRace();
          return;
        }
        if (remainingTotal === 0) {
          settled = true;
          clearRaceRegistration();
          clearHeadStart();
          reject(new Error(`All configured routes failed: ${errors.join('; ')}`));
        }
      };

      const launchBatch = (batch: readonly ClientRoute[], isDirect: boolean): void => {
        for (const route of batch) {
          if (settled || this.closed || this.connectGen !== startGen) break;
          const ctrl = new AbortController();
          controllers.set(route, ctrl);
          void dialCandidate(route, ctrl.signal).then(
            (win) => {
              if (settled || ctrl.signal.aborted || this.closed || this.connectGen !== startGen) {
                disposeWin(win);
                if (!settled && (this.closed || this.connectGen !== startGen)) {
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
              const msg = err instanceof Error ? err.message : String(err);
              remainingTotal -= 1;
              if (isDirect) remainingDirect -= 1;
              if (!settled && !ctrl.signal.aborted && !this.closed && this.connectGen === startGen) {
                errors.push(`${route.kind}(${route.url}): ${msg}`);
                this.routeSelector.markFailed(getRouteKey(route), {
                  reason: msg,
                  environmentId: this.environmentId,
                });
              }
              if (!settled && !this.closed && this.connectGen === startGen && isDirect && remainingDirect === 0 && !relayStarted && relayCandidates.length > 0) {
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
        if (this.closed || this.connectGen !== startGen) {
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
      const errorObj = err instanceof Error ? err : new Error(String(err));
      if (!this.closed && this.connectGen === startGen) {
        this.setState({ ...this.state, connection: 'disconnected', lastError: errorObj.message });
      }
      throw errorObj;
    });

    if (this.closed || this.connectGen !== startGen) {
      disposeWin(winner);
      throw new Error('Superseded by disconnect or new connect() call');
    }

    if (winner.kind === 'ws') {
      try {
        this.adoptConnectedWebSocket(winner.ws, winner.route);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.routeSelector.markFailed(getRouteKey(winner.route), {
          reason: msg,
          environmentId: this.environmentId,
        });
        if (!this.closed && this.connectGen === startGen) {
          this.setState({ ...this.state, connection: 'disconnected', lastError: msg });
        }
        throw err;
      }
      return;
    }
    if (winner.kind === 'sse') {
      try {
        this.adoptConnectedSse(winner.response, winner.abort, winner.route);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.routeSelector.markFailed(getRouteKey(winner.route), {
          reason: msg,
          environmentId: this.environmentId,
        });
        if (!this.closed && this.connectGen === startGen) {
          this.setState({ ...this.state, connection: 'disconnected', lastError: msg });
        }
        throw err;
      }
      return;
    }

    this.attachRelayTunnel(winner.tunnel, winner.route);
    try {
      await this.connectSse({
        fetchFn: (input, init) => winner.tunnel.fetch(input, init),
        transportLabel: 'relay',
        sseUrl: this.buildRelativeSsePath(),
      });
      if (this.closed || this.connectGen !== startGen) {
        throw new Error('Superseded by disconnect or new connect() call');
      }
      this.routeSelector.markHealthy(getRouteKey(winner.route), this.environmentId);
    } catch (err) {
      if (this.relayTunnel === winner.tunnel) {
        this.detachRelayTunnel('sse-open-failed');
      }
      if (!this.closed && this.connectGen === startGen) {
        const msg = err instanceof Error ? err.message : String(err);
        this.routeSelector.markFailed(getRouteKey(winner.route), {
          reason: msg,
          environmentId: this.environmentId,
        });
      }
      throw err;
    }
  }

  private resolveRelayDialOptions(route: ClientRoute): ClientRelayDialOptions {
    const routeRelay = route.relay;
    const baseRelay = this.isRouteAllowedForCredentials(route) ? this.relayOptions : undefined;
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
      ...(this.options.webSocketImpl ? { webSocketImpl: this.options.webSocketImpl } : {}),
      ...(baseRelay?.socketFactory ? { socketFactory: baseRelay.socketFactory } : {}),
    };
  }

  private async connectSpecificRoute(route: ClientRoute, expectedGen: number): Promise<void> {
    if (this.closed || this.connectGen !== expectedGen) {
      throw new Error('Connection superseded');
    }
    this.activeRoute = route;
    if (route.kind === 'relay') {
      const dialOpts = this.resolveRelayDialOptions(route);
      const dialer = this.relayOptions?.dialer ?? new DefaultRelayTunnelDialer();
      this.setState({
        ...this.state,
        connection: this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
      });
      const dialAbort = new AbortController();
      const abortThisDial = (): void => {
        dialAbort.abort(new Error('Connection superseded'));
      };
      const prevRaceAbort = this.activeRaceAbort;
      this.activeRaceAbort = abortThisDial;
      let tunnel: RelayTunnelConnection;
      try {
        tunnel = await dialer.dial(dialOpts, dialAbort.signal);
      } finally {
        if (this.activeRaceAbort === abortThisDial) {
          this.activeRaceAbort = prevRaceAbort;
        }
      }
      if (this.closed || this.connectGen !== expectedGen) {
        tunnel.close('superseded');
        throw new Error('Connection superseded');
      }
      this.attachRelayTunnel(tunnel, route);
      try {
        await this.connectSse({
          fetchFn: (input, init) => tunnel.fetch(input, init),
          transportLabel: 'relay',
          sseUrl: this.buildRelativeSsePath(),
        });
        if (this.closed || this.connectGen !== expectedGen) {
          throw new Error('Connection superseded');
        }
      } catch (err) {
        if (this.relayTunnel === tunnel) {
          this.detachRelayTunnel('sse-open-failed');
        }
        throw err;
      }
      return;
    }

    const mode = this.options.transport ?? 'ws';
    if (mode === 'sse') {
      this.activeTransport = 'sse';
      await this.connectSse();
      return;
    }

    this.activeTransport = 'ws';
    try {
      await new Promise<void>((resolve, reject) => {
        this.openResolve = resolve;
        this.openReject = reject;
        this.openSocket(true);
      });
    } catch (wsErr) {
      if (mode === 'auto' && !this.closed && this.connectGen === expectedGen) {
        this.activeTransport = 'sse';
        await this.connectSse();
        return;
      }
      throw wsErr;
    }
  }

  private attachRelayTunnel(tunnel: RelayTunnelConnection, route: ClientRoute): void {
    this.detachRelayTunnel('replaced');
    this.relayTunnel = tunnel;
    this.activeRoute = route;
    this.activeTransport = 'relay';
    this.relayCloseUnsub = tunnel.onClose((err) => {
      if (this.relayTunnel !== tunnel) return;
      this.relayTunnel = null;
      this.relayCloseUnsub = null;
      const hadActiveSse = this.sseAbort !== null;
      if (this.sseAbort) {
        // Keep this.sseAbort assigned until startSseStreamLoop() / connectSse() observes
        // wasCurrent === true and drives the disconnect / reconnect transition cleanly.
        try { this.sseAbort.abort(); } catch { /* ignore */ }
      }
      if (!this.closed) {
        this.routeSelector.markFailed(getRouteKey(route), {
          reason: err?.message ?? 'relay-closed',
          environmentId: this.environmentId,
        });
        if (!hadActiveSse && this.state.connection === 'connected') {
          if (this.options.reconnect === false) {
            this.setState({
              ...this.state,
              connection: 'disconnected',
              ...(err?.message ? { lastError: err.message } : {}),
            });
          } else {
            this.scheduleMultiRouteReconnect();
          }
        }
      }
    });
  }

  private detachRelayTunnel(reason: string): void {
    if (this.relayCloseUnsub) {
      this.relayCloseUnsub();
      this.relayCloseUnsub = null;
    }
    if (this.relayTunnel) {
      const prev = this.relayTunnel;
      this.relayTunnel = null;
      try { prev.close(reason); } catch { /* ignore */ }
    }
  }

  private cleanupActiveTransport(
    openReason = 'Transport replaced',
    rpcReason = openReason,
  ): void {
    this.connectGen += 1;
    this.snapshotResyncInFlight = false;
    if (this.activeRaceAbort) {
      const abortRace = this.activeRaceAbort;
      this.activeRaceAbort = null;
      abortRace(openReason);
    }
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
    this.detachRelayTunnel('cleanup');
    this.resolvePendingPongWaiters(false);
    this.resetChunkState();
    if (this.openReject) {
      const rej = this.openReject;
      this.openResolve = null;
      this.openReject = null;
      rej(new Error(openReason));
    }
    if (this.pendingRpc.size > 0) {
      const pending = [...this.pendingRpc.values()];
      this.pendingRpc.clear();
      for (const p of pending) {
        p.reject(new Error(rpcReason));
      }
    }
  }

  private resolvePendingPongWaiters(alive: boolean): void {
    if (this.pendingPongWaiters.size === 0) return;
    const waiters = [...this.pendingPongWaiters];
    this.pendingPongWaiters.clear();
    for (const notify of waiters) {
      try {
        notify(alive);
      } catch {
        // isolate waiter errors
      }
    }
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
      if (this.ws !== ws) {
        this.stopHeartbeat();
        return;
      }
      if (ws.readyState !== WebSocket.OPEN) {
        this.stopHeartbeat();
        this.ws = null;
        this.snapshotResyncInFlight = false;
        this.resolvePendingPongWaiters(false);
        this.resetChunkState();
        for (const p of this.pendingRpc.values()) {
          p.reject(new Error('WebSocket disconnected'));
        }
        this.pendingRpc.clear();
        if (this.closed || this.options.reconnect === false) {
          this.setState({ ...this.state, connection: 'disconnected' });
          return;
        }
        if (this.activeRoute) {
          this.routeSelector.markFailed(getRouteKey(this.activeRoute), {
            reason: 'WebSocket disconnected',
            environmentId: this.environmentId,
          });
        }
        if (this.hasMultiRouteOrRelay()) {
          this.scheduleMultiRouteReconnect();
        } else {
          this.setState({ ...this.state, connection: 'reconnecting' });
          const delay = this.computeReconnectDelayMs();
          this.reconnectAttempt += 1;
          const expectedGen = this.connectGen;
          this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            if (this.closed || this.connectGen !== expectedGen) return;
            this.openSocket();
          }, delay);
          (this.reconnectTimer as unknown as { unref?: () => void }).unref?.();
        }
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

  private applyCompactParam(rawUrl: string): string {
    if (!this.options.compact) return rawUrl;
    try {
      const parsed = new URL(rawUrl);
      if (!parsed.searchParams.has('compact')) {
        parsed.searchParams.set('compact', '1');
      }
      return parsed.toString();
    } catch {
      if (/(?:^|[?&])compact=/.test(rawUrl)) return rawUrl;
      return `${rawUrl}${rawUrl.includes('?') ? '&' : '?'}compact=1`;
    }
  }

  private buildUrl(): string {
    // Never embed bearer tokens in URL query strings (prevents leakage into logs/history/diagnostics)
    return this.applyCompactParam(this.resolveCurrentWsUrl());
  }

  private buildRelativeSsePath(): string {
    const params = new URLSearchParams();
    if (this.options.sessionId) params.set('sessionId', this.options.sessionId);
    if (this.options.domains && this.options.domains.length > 0) {
      params.set('domains', this.options.domains.join(','));
    }
    if (this.state.cursor > 0) {
      params.set('sinceSeq', String(this.state.cursor));
    }
    if (this.options.compact) {
      params.set('compact', '1');
    }
    const qs = params.toString();
    return `/api/events${qs ? `?${qs}` : ''}`;
  }

  private buildSseUrl(): string {
    const base = this.resolveCurrentHttpBaseUrl();
    return `${base}${this.buildRelativeSsePath()}`;
  }

  private resetChunkState(): void {
    this.chunkState.id = undefined;
    this.chunkState.parts = [];
    this.chunkState.chars = 0;
  }

  private reassembleIncomingWsMessage(raw: string): { readonly frame: unknown; readonly byteLength: number } | undefined {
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
      return { frame: parsedJson, byteLength: measureUtf8Bytes(raw) };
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
      return { frame: JSON.parse(joined) as unknown, byteLength: measureUtf8Bytes(joined) };
    } catch {
      return undefined;
    }
  }

  private async prepareBrowserWsProtocols(
    route?: ClientRoute,
    signal?: AbortSignal,
  ): Promise<string[] | undefined> {
    const effectiveRoute = route ?? this.activeRoute;
    const routeToken = this.getTokenForRoute(effectiveRoute);
    if (typeof globalThis.window === 'undefined' || !routeToken) return undefined;
    if (signal?.aborted) return undefined;
    if (effectiveRoute?.kind === 'relay') return undefined;
    const fetchFn = this.options.fetchImpl ?? globalThis.fetch;
    let base: string;
    try {
      base = route
        ? deriveHttpBaseUrl(route.url, route.httpBaseUrl)
        : this.resolveCurrentHttpBaseUrl();
    } catch {
      return undefined;
    }
    if (!base) return undefined;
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
      Authorization: `Bearer ${routeToken}`,
    };
    if (isSameOrigin) {
      try {
        const res = await fetchFn(`${base}/api/browser-session`, {
          method: 'POST',
          headers: authHeaders,
          credentials: 'include',
          ...(signal ? { signal } : {}),
        });
        await res.body?.cancel().catch(() => {});
        if (res.ok) return undefined;
      } catch {
        if (signal?.aborted) return undefined;
        // Fall through to single-use WS ticket if browser-session exchange failed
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

  private openSocket(singleAttempt = false): void {
    if (this.closed || this.disposed) return;
    const gen = singleAttempt ? this.connectGen : ++this.connectGen;
    this.setState({
      ...this.state,
      connection: this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
    });
    const routeToken = this.getTokenForRoute(this.activeRoute);
    if (typeof globalThis.window !== 'undefined' && routeToken) {
      const preAuthAbort = new AbortController();
      const pendingOpenReject = this.openReject;
      const settleAbortedOpen = (reason: string): void => {
        if (pendingOpenReject && this.openReject === pendingOpenReject) {
          this.openResolve = null;
          this.openReject = null;
          pendingOpenReject(new Error(reason));
        }
      };
      const abortPreAuth = (reason?: string): void => {
        const msg = reason ?? 'Pre-auth aborted';
        preAuthAbort.abort(new Error(msg));
        settleAbortedOpen(msg);
      };
      const prevRaceAbort = this.activeRaceAbort;
      this.activeRaceAbort = abortPreAuth;
      const preAuthTimeoutMs = this.options.rpcTimeoutMs ?? 15_000;
      const preAuthSignal = preAuthTimeoutMs > 0
        ? AbortSignal.any([preAuthAbort.signal, AbortSignal.timeout(preAuthTimeoutMs)])
        : preAuthAbort.signal;
      void this.prepareBrowserWsProtocols(this.activeRoute ?? undefined, preAuthSignal)
        .catch(() => undefined)
        .then((protocols) => {
          if (this.activeRaceAbort === abortPreAuth) {
            this.activeRaceAbort = prevRaceAbort;
          }
          if (this.closed || this.disposed || this.connectGen !== gen || preAuthAbort.signal.aborted) {
            settleAbortedOpen(
              this.disposed
                ? 'GoodVibesClient is disposed'
                : this.closed
                  ? 'Client is closed'
                  : 'Superseded by resume() or disconnect',
            );
            return;
          }
          this.attachSocket(protocols, singleAttempt);
        });
      return;
    }
    this.attachSocket(undefined, singleAttempt);
  }

  private attachSocket(protocols: string[] | undefined, singleAttempt = false): void {
    if (this.closed || this.disposed) return;
    const WsCtor = this.options.webSocketImpl ?? WebSocket;
    const routeToken = this.getTokenForRoute(this.activeRoute);
    let ws: WebSocket;
    try {
      ws = routeToken && typeof globalThis.window === 'undefined'
        ? new (WsCtor as unknown as new (url: string, opts?: { readonly headers?: Record<string, string> }) => WebSocket)(
            this.buildUrl(),
            { headers: { Authorization: `Bearer ${routeToken}` } },
          )
        : protocols && protocols.length > 0
          ? new WsCtor(this.buildUrl(), protocols)
          : new WsCtor(this.buildUrl());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const transportPref = this.options.transport ?? 'ws';
      if (!singleAttempt && !this.closed && transportPref === 'auto' && (!this.hasOpenedWsOnce || this.reconnectAttempt >= 2)) {
        this.activeTransport = 'sse';
        const resolvePending = this.openResolve;
        const rejectPending = this.openReject;
        this.openResolve = null;
        this.openReject = null;
        const expectedGen = this.connectGen;
        void this.connectSse().then(
          () => {
            resolvePending?.();
          },
          (sseErr) => {
            const sseMsg = sseErr instanceof Error ? sseErr.message : String(sseErr);
            if (rejectPending) {
              if (!this.closed && this.connectGen === expectedGen) {
                this.setState({ ...this.state, connection: 'disconnected', lastError: `${msg}; SSE fallback failed: ${sseMsg}` });
              }
              rejectPending(sseErr instanceof Error ? sseErr : new Error(sseMsg));
              return;
            }
            if (this.closed || this.connectGen !== expectedGen) return;
            this.setState({ ...this.state, connection: 'disconnected', lastError: `${msg}; SSE fallback failed: ${sseMsg}` });
            this.scheduleSseReconnect();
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
        const expectedGen = this.connectGen;
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          if (this.closed || this.connectGen !== expectedGen) return;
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
      if (this.ws !== ws || this.closed || this.disposed) return;
      try {
        this.sendFrame({
          kind: 'subscribe',
          ...(this.options.sessionId ? { sessionId: this.options.sessionId } : {}),
          ...(this.options.domains && this.options.domains.length > 0 ? { domains: [...this.options.domains] } : {}),
          sinceSeq: this.state.cursor,
        });
      } catch (err) {
        const errorObj = err instanceof Error ? err : new Error(String(err));
        if (this.ws === ws) {
          this.ws = null;
          this.snapshotResyncInFlight = false;
          this.stopHeartbeat();
          this.resolvePendingPongWaiters(false);
          this.resetChunkState();
        }
        try { ws.close(); } catch { /* ignore */ }
        if (this.openReject) {
          const rej = this.openReject;
          this.openResolve = null;
          this.openReject = null;
          if (!this.closed && !this.disposed) {
            this.setState({ ...this.state, connection: 'disconnected', lastError: errorObj.message });
          }
          rej(errorObj);
          return;
        }
        if (this.closed || this.disposed || this.options.reconnect === false) {
          if (!this.disposed) {
            this.setState({ ...this.state, connection: 'disconnected', lastError: errorObj.message });
          }
          return;
        }
        if (this.activeRoute) {
          this.routeSelector.markFailed(getRouteKey(this.activeRoute), {
            reason: errorObj.message,
            environmentId: this.environmentId,
          });
        }
        this.setState({ ...this.state, connection: 'reconnecting', lastError: errorObj.message });
        const delay = this.computeReconnectDelayMs();
        this.reconnectAttempt += 1;
        const scheduledGen = this.connectGen;
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          if (this.closed || this.connectGen !== scheduledGen) return;
          const expectedGen = this.connectGen;
          if (this.hasMultiRouteOrRelay()) {
            void this.connectOrderedRoutes().catch(() => {
              if (this.closed || this.connectGen !== expectedGen) return;
              if (this.options.reconnect !== false) {
                this.scheduleMultiRouteReconnect();
              }
            });
          } else {
            this.openSocket();
          }
        }, delay);
        (this.reconnectTimer as unknown as { unref?: () => void }).unref?.();
        return;
      }
      if (this.ws !== ws || this.closed || this.disposed) return;
      this.hasOpenedWsOnce = true;
      this.activeTransport = 'ws';
      this.reconnectAttempt = 0;
      if (this.activeRoute) {
        this.routeSelector.markHealthy(getRouteKey(this.activeRoute), this.environmentId);
      }
      this.startHeartbeat(ws);
      this.setState({ ...this.state, connection: 'connected', lastError: undefined });
      if (this.ws !== ws || this.closed || this.disposed) return;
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
      if (!assembled || !assembled.frame || typeof assembled.frame !== 'object') return;
      try {
        const decoded = this.decodeIncomingWirePayload(assembled.frame, assembled.byteLength);
        this.handleFrame(decoded.payload as WsServerFrame, decoded.effectiveBytes);
      } catch {
        // Ignore malformed, decompression-bomb, or excessively nested server frame so WS message listener never throws uncaught
      }
    });

    ws.addEventListener('close', () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.snapshotResyncInFlight = false;
      this.stopHeartbeat();
      this.resolvePendingPongWaiters(false);
      this.resetChunkState();
      for (const p of this.pendingRpc.values()) {
        p.reject(new Error('WebSocket disconnected'));
      }
      this.pendingRpc.clear();
      if (singleAttempt && this.openReject) {
        const rej = this.openReject;
        this.openResolve = null;
        this.openReject = null;
        rej(new Error('WebSocket failed to connect'));
        return;
      }
      if (!this.closed && this.options.transport === 'auto' && (!this.hasOpenedWsOnce || this.reconnectAttempt >= 2)) {
        this.activeTransport = 'sse';
        const resolvePending = this.openResolve;
        const rejectPending = this.openReject;
        this.openResolve = null;
        this.openReject = null;
        const expectedGen = this.connectGen;
        this.connectSse().then(
          () => resolvePending?.(),
          (err) => {
            const errorObj = err instanceof Error ? err : new Error(String(err));
            if (rejectPending) {
              if (!this.closed && this.connectGen === expectedGen) {
                this.setState({ ...this.state, connection: 'disconnected', lastError: errorObj.message });
              }
              rejectPending(errorObj);
              return;
            }
            if (this.closed || this.connectGen !== expectedGen) return;
            this.setState({ ...this.state, connection: 'disconnected', lastError: errorObj.message });
            this.scheduleSseReconnect();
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
      if (this.activeRoute) {
        this.routeSelector.markFailed(getRouteKey(this.activeRoute), {
          reason: 'WebSocket disconnected',
          environmentId: this.environmentId,
        });
      }
      this.setState({ ...this.state, connection: 'reconnecting' });
      const delay = this.computeReconnectDelayMs();
      this.reconnectAttempt += 1;
      const scheduledGen = this.connectGen;
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = null;
        if (this.closed || this.connectGen !== scheduledGen) return;
        const expectedGen = this.connectGen;
        if (this.hasMultiRouteOrRelay()) {
          void this.connectOrderedRoutes().catch(() => {
            if (this.closed || this.connectGen !== expectedGen) return;
            if (this.options.reconnect !== false) {
              this.scheduleMultiRouteReconnect();
            }
          });
        } else {
          this.openSocket();
        }
      }, delay);
      (this.reconnectTimer as unknown as { unref?: () => void }).unref?.();
    });

    ws.addEventListener('error', () => {
      if (this.ws !== ws) return;
      this.setState({ ...this.state, lastError: 'WebSocket connection error' });
    });
  }

  private hasLiveTransportForReconnectGuard(): boolean {
    if (this.ws !== null && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return true;
    }
    if (this.relayTunnel !== null && this.relayTunnel.isConnected && this.sseAbort !== null && !this.sseAbort.signal.aborted) {
      return true;
    }
    if (this.activeTransport === 'sse' && this.sseAbort !== null && !this.sseAbort.signal.aborted) {
      return true;
    }
    return false;
  }

  private scheduleSingleWsReconnect(lastError?: string): void {
    if (this.closed || this.disposed || this.options.reconnect === false) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.setState({
      ...this.state,
      connection: 'reconnecting',
      ...(lastError !== undefined ? { lastError } : {}),
    });
    const delay = this.computeReconnectDelayMs();
    this.reconnectAttempt += 1;
    const scheduledGen = this.connectGen;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed || this.disposed || this.connectGen !== scheduledGen) return;
      const expectedGen = this.connectGen;
      if (this.hasMultiRouteOrRelay()) {
        void this.connectOrderedRoutes().catch(() => {
          if (this.closed || this.disposed || this.connectGen !== expectedGen) return;
          if (this.options.reconnect !== false) {
            this.scheduleMultiRouteReconnect();
          }
        });
      } else {
        this.openSocket();
      }
    }, delay);
    (this.reconnectTimer as unknown as { unref?: () => void }).unref?.();
  }

  private scheduleReconnectAfterFailure(expectedGen: number, lastError?: string): void {
    if (
      this.closed
      || this.disposed
      || this.options.reconnect === false
      || this.connectGen !== expectedGen
      || this.reconnectTimer !== null
      || this.hasLiveTransportForReconnectGuard()
    ) {
      return;
    }
    if (lastError !== undefined) {
      this.setState({ ...this.state, lastError });
    }
    if (this.hasMultiRouteOrRelay() || this.activeTransport === 'relay') {
      this.scheduleMultiRouteReconnect();
    } else if (this.options.transport === 'sse' || this.activeTransport === 'sse') {
      this.scheduleSseReconnect();
    } else {
      this.scheduleSingleWsReconnect(lastError);
    }
  }

  private scheduleMultiRouteReconnect(): void {
    if (this.closed || this.options.reconnect === false) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.setState({ ...this.state, connection: 'reconnecting' });
    const delay = this.computeReconnectDelayMs();
    this.reconnectAttempt += 1;
    const scheduledGen = this.connectGen;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed || this.connectGen !== scheduledGen) return;
      const expectedGen = this.connectGen;
      void this.connectOrderedRoutes().catch((err) => {
        if (this.closed || this.connectGen !== expectedGen) return;
        this.setState({
          ...this.state,
          connection: 'disconnected',
          lastError: err instanceof Error ? err.message : String(err),
        });
        this.scheduleMultiRouteReconnect();
      });
    }, delay);
    (this.reconnectTimer as unknown as { unref?: () => void }).unref?.();
  }

  private async dialSseRoute(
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
    const sseTargetUrl = `${base}${this.buildRelativeSsePath()}`;
    const fetchFn = this.options.fetchImpl ?? globalThis.fetch;
    const abort = new AbortController();
    const onOuterAbort = (): void => {
      abort.abort(signal.reason ?? new Error('Aborted'));
    };
    signal.addEventListener('abort', onOuterAbort, { once: true });
    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
    };
    const routeToken = this.getTokenForRoute(route);
    if (routeToken) {
      headers['Authorization'] = `Bearer ${routeToken}`;
    }
    if (this.state.cursor > 0) {
      headers['Last-Event-ID'] = String(this.state.cursor);
    }
    try {
      const res = await fetchFn(sseTargetUrl, {
        method: 'GET',
        headers,
        ...(typeof globalThis.window !== 'undefined' ? { credentials: 'include' as RequestCredentials } : {}),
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

  private adoptConnectedSse(
    res: Response,
    abort: AbortController,
    route: ClientRoute,
  ): void {
    if (abort.signal.aborted || !res.body) {
      try { abort.abort(); } catch { /* ignore */ }
      void res.body?.cancel().catch(() => {});
      throw new Error(`SSE stream closed before adoption (${route.url})`);
    }
    this.detachRelayTunnel('replaced-by-sse');
    this.activeRoute = route;
    this.sseAbort = abort;
    this.startSseStreamLoop(res, abort, 'sse', route);
  }

  private async connectSse(override?: {
    readonly fetchFn?: ((input: string | URL, init?: RequestInit) => Promise<Response>) | undefined;
    readonly transportLabel?: ActiveClientTransport | undefined;
    readonly sseUrl?: string | undefined;
  }): Promise<void> {
    if (this.disposed) {
      throw new Error('GoodVibesClient is disposed');
    }
    if (this.closed) {
      throw new Error('Client is closed');
    }
    const startGen = this.connectGen;
    const streamRoute = this.activeRoute;
    this.setState({
      ...this.state,
      connection: this.reconnectAttempt > 0 ? 'reconnecting' : 'connecting',
    });
    const fetchFn = override?.fetchFn ?? this.options.fetchImpl ?? globalThis.fetch;
    const sseTargetUrl = override?.sseUrl ?? this.buildSseUrl();
    const transportLabel = override?.transportLabel ?? 'sse';
    const abort = new AbortController();
    this.sseAbort = abort;
    const headers: Record<string, string> = {
      Accept: 'text/event-stream',
    };
    const routeToken = this.getTokenForRoute(streamRoute);
    if (routeToken) {
      headers['Authorization'] = `Bearer ${routeToken}`;
    }
    if (this.state.cursor > 0) {
      headers['Last-Event-ID'] = String(this.state.cursor);
    }

    let res: Response;
    try {
      res = await fetchFn(sseTargetUrl, {
        method: 'GET',
        headers,
        ...(typeof globalThis.window !== 'undefined' && transportLabel !== 'relay' ? { credentials: 'include' as RequestCredentials } : {}),
        signal: abort.signal,
      });
      if (this.closed || this.disposed || this.connectGen !== startGen || this.sseAbort !== abort) {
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
      const wasCurrent = this.sseAbort === abort;
      if (wasCurrent) {
        this.sseAbort = null;
      }
      if (wasCurrent && !this.closed && !this.disposed && this.connectGen === startGen) {
        this.setState({
          ...this.state,
          connection: 'disconnected',
          lastError: err instanceof Error ? err.message : String(err),
        });
      }
      throw err;
    }

    this.startSseStreamLoop(res, abort, transportLabel, streamRoute);
  }

  private startSseStreamLoop(
    res: Response,
    abort: AbortController,
    transportLabel: ActiveClientTransport,
    streamRoute: ClientRoute | null = this.activeRoute,
  ): void {
    this.activeTransport = transportLabel;
    this.setState({ ...this.state, connection: 'connected', lastError: undefined });

    // Consume SSE stream in the background; resolve connect() as soon as the stream headers open.
    const reader = res.body!.getReader();
    const decoder = new TextDecoder();
    const openedAt = Date.now();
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
        this.reconnectAttempt = 0;
        if (streamRoute) {
          this.routeSelector.markHealthy(getRouteKey(streamRoute), this.environmentId);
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
        if (this.closed || this.sseAbort !== abort) {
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
          const decoded = this.decodeIncomingWirePayload(rawParsed, measureUtf8Bytes(payload));
          const parsed = decoded.payload;
          if (eventType === 'snapshot') {
            markStreamHealthy();
            this.handleFrame({ kind: 'snapshot', snapshot: parsed as ShellSnapshot });
          } else if (eventType === 'gap') {
            markStreamHealthy();
            const g = parsed as {
              expectedSeq: number;
              currentSeq: number;
              droppedChunks?: number;
              requiresResync?: boolean;
            };
            this.handleFrame({ kind: 'gap', expectedSeq: g.expectedSeq, currentSeq: g.currentSeq });
            if (g.requiresResync === true || (typeof g.droppedChunks === 'number' && g.droppedChunks > 0)) {
              this.triggerSnapshotResync();
            }
          } else if (eventType === 'event' || eventType === 'message') {
            markStreamHealthy();
            this.handleFrame({ kind: 'event', envelope: parsed as EventEnvelope }, decoded.effectiveBytes);
          }
        } catch {
          // Ignore malformed, decompression-bomb, or excessively nested SSE payloads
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
            if (!this.closed && this.sseAbort === abort) {
              flushBlock();
            }
            break;
          }
          buffer += decoder.decode(chunk.value, { stream: true });
          let nl = buffer.indexOf('\n');
          while (nl !== -1 && !this.closed && this.sseAbort === abort) {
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
            limitTripped = true;
            throw new Error('SSE line buffer exceeded 4 MiB limit');
          }
        }
      } catch (err) {
        streamErrorReason = err instanceof Error ? err.message : String(err);
      } finally {
        if (!abort.signal.aborted) {
          try { abort.abort(); } catch { /* ignore */ }
        }
        try { await reader.cancel(); } catch { /* ignore */ }
        try { reader.releaseLock(); } catch { /* ignore */ }
        const wasCurrent = this.sseAbort === abort;
        if (wasCurrent) {
          this.sseAbort = null;
          this.snapshotResyncInFlight = false;
        }
        if (wasCurrent && !this.closed) {
          const failureReason = streamErrorReason ?? 'SSE stream ended';
          // Preserve exponential backoff on limit errors or immediate EOF with no valid frames;
          // reset only if a clean long-lived stream stayed healthy without hitting a limit error.
          if (!limitTripped && (receivedValidFrame || Date.now() - openedAt >= 2_000)) {
            this.reconnectAttempt = 0;
          } else if (limitTripped && this.reconnectAttempt === 0) {
            this.reconnectAttempt = 1;
          }
          const shouldMarkRouteFailed = streamRoute !== null
            && (transportLabel !== 'relay' || this.relayTunnel !== null);
          if (shouldMarkRouteFailed) {
            this.routeSelector.markFailed(getRouteKey(streamRoute), {
              reason: failureReason,
              environmentId: this.environmentId,
            });
          }
          if (transportLabel === 'relay') {
            this.detachRelayTunnel('sse-ended');
          }
          if (this.options.reconnect === false) {
            this.setState({
              ...this.state,
              connection: 'disconnected',
              ...(streamErrorReason ? { lastError: streamErrorReason } : {}),
            });
          } else {
            if (streamErrorReason) {
              this.setState({ ...this.state, lastError: streamErrorReason });
            }
            if (transportLabel === 'relay' || this.hasMultiRouteOrRelay()) {
              this.scheduleMultiRouteReconnect();
            } else {
              this.scheduleSseReconnect();
            }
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
    const scheduledGen = this.connectGen;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed || this.connectGen !== scheduledGen) return;
      const expectedGen = this.connectGen;
      void this.connectSse().catch((err) => {
        if (this.closed || this.connectGen !== expectedGen) return;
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
    this.pendingGapReset = true;
    this.deliveredDeltaLen.clear();
    this.deliveredThinkingLen.clear();
    if (this.state.cursor !== 0) {
      this.setState({ ...this.state, cursor: 0 });
    }
    if (this.snapshotResyncInFlight) {
      return;
    }
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.snapshotResyncInFlight = true;
      try {
        this.sendFrame({
          kind: 'subscribe',
          ...(this.options.sessionId ? { sessionId: this.options.sessionId } : {}),
          ...(this.options.domains && this.options.domains.length > 0 ? { domains: [...this.options.domains] } : {}),
          sinceSeq: 0,
        });
      } catch {
        this.snapshotResyncInFlight = false;
        // Socket close handler will drive reconnect
      }
      return;
    }
    if (this.sseAbort) {
      this.snapshotResyncInFlight = true;
      const prev = this.sseAbort;
      this.sseAbort = null;
      try { prev.abort(); } catch { /* ignore */ }
      if (this.closed) {
        this.snapshotResyncInFlight = false;
        return;
      }
      if (this.options.reconnect === false) {
        this.snapshotResyncInFlight = false;
        if (this.activeTransport === 'relay') {
          this.detachRelayTunnel('sse-resync-aborted');
        }
        this.setState({ ...this.state, connection: 'disconnected' });
        return;
      }
      if (this.activeTransport === 'relay' && this.relayTunnel?.isConnected) {
        const tunnel = this.relayTunnel;
        const expectedGen = this.connectGen;
        void this.connectSse({
          fetchFn: (input, init) => tunnel.fetch(input, init),
          transportLabel: 'relay',
          sseUrl: this.buildRelativeSsePath(),
        }).catch(() => {
          if (this.closed || this.connectGen !== expectedGen) return;
          this.snapshotResyncInFlight = false;
          if (this.relayTunnel === tunnel) {
            this.detachRelayTunnel('sse-resync-failed');
          }
          this.scheduleMultiRouteReconnect();
        });
      } else if (this.activeTransport === 'relay' || this.hasMultiRouteOrRelay()) {
        this.snapshotResyncInFlight = false;
        this.detachRelayTunnel('sse-resync-reconnect');
        this.scheduleMultiRouteReconnect();
      } else {
        this.snapshotResyncInFlight = false;
        this.scheduleSseReconnect();
      }
    }
  }

  private triggerStreamBudgetResync(snapshot: StreamBudgetSnapshot): void {
    this.pendingGapReset = true;
    this.deliveredDeltaLen.clear();
    this.deliveredThinkingLen.clear();
    this.setState({ ...this.state, cursor: 0 });
    try {
      this.options.onStreamOverflow?.(snapshot);
    } catch {
      // Ignore observer errors
    }
    this.triggerSnapshotResync();
  }

  private handleFrame(frame: WsServerFrame, rawByteLength?: number): void {
    switch (frame.kind) {
      case 'snapshot': {
        const clearCaches = this.pendingGapReset;
        this.pendingGapReset = false;
        this.snapshotResyncInFlight = false;
        this.streamBudget.reset();
        this.deliveredDeltaLen.clear();
        this.deliveredThinkingLen.clear();
        this.setState(applyShellSnapshot(this.state, frame.snapshot, clearCaches));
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
        const budgetRes = this.streamBudget.push(frame.envelope, rawByteLength);
        if (!budgetRes.accepted) {
          if (budgetRes.trippedNow) {
            this.triggerStreamBudgetResync(this.streamBudget.snapshot());
          }
          break;
        }
        const isDuplicateDurable = frame.envelope.seq > 0 && frame.envelope.seq <= this.state.cursor;
        const ev = frame.envelope.event;
        const prevMessages = ev.type === 'session.deleted' || ev.type === 'session.rewound'
          ? getOwn(this.state.messagesBySession, ev.sessionId)
          : undefined;
        const nextState = applyEnvelope(this.state, frame.envelope);
        if (nextState !== this.state) {
          this.setState(nextState);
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
          const emitEnv = this.deduplicateDeltaForSubscribers(frame.envelope);
          if (emitEnv) {
            if (this.options.onEvent) {
              try { this.options.onEvent(emitEnv); } catch { /* isolate observer errors */ }
            }
            for (const fn of [...this.eventListeners]) {
              try { fn(emitEnv); } catch { /* isolate observer errors */ }
            }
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
          else p.reject(parseStructuredRpcError(frame.error ? { error: frame.error } : undefined));
        }
        break;
      }
      case 'pong': {
        this.lastPongAt = Date.now();
        this.resolvePendingPongWaiters(true);
        break;
      }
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
    idempotencyKeyOrOptions?: string | GoodVibesRpcCallOptions,
    timeoutMs?: number,
  ): Promise<TResult> {
    if (this.disposed) {
      throw new Error('GoodVibesClient is disposed');
    }
    if (this.closed) {
      throw new Error('Client is closed');
    }
    const callOptions: GoodVibesRpcCallOptions = typeof idempotencyKeyOrOptions === 'object' && idempotencyKeyOrOptions !== null
      ? idempotencyKeyOrOptions
      : {
          ...(typeof idempotencyKeyOrOptions === 'string' ? { idempotencyKey: idempotencyKeyOrOptions } : {}),
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        };
    const idempotencyKey = callOptions.idempotencyKey;
    const effectiveTimeout = callOptions.timeoutMs ?? timeoutMs ?? this.options.rpcTimeoutMs ?? 30_000;
    const serializedStepUpAssertion = serializeStepUpAssertion(callOptions.stepUpAssertion);
    const callerSignal = callOptions.signal;

    if (callerSignal?.aborted) {
      throw callerSignal.reason instanceof Error ? callerSignal.reason : new Error(`RPC "${method}" aborted`);
    }

    const hasLiveDirectWs = this.activeTransport === 'ws' && this.ws !== null && this.ws.readyState === WebSocket.OPEN;
    const useRelayTransport = !hasLiveDirectWs && (
      this.activeTransport === 'relay'
      || (this.activeTransport !== 'sse' && this.activeRoute?.kind === 'relay' && this.ws === null)
    );
    if (this.activeTransport === 'sse' || useRelayTransport) {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
      };
      const routeToken = this.getTokenForRoute(this.activeRoute);
      if (routeToken) headers['Authorization'] = `Bearer ${routeToken}`;
      if (idempotencyKey) headers['X-Idempotency-Key'] = idempotencyKey;
      if (serializedStepUpAssertion) headers['x-goodvibes-stepup-assertion'] = serializedStepUpAssertion;
      const timeoutSig = effectiveTimeout > 0 ? AbortSignal.timeout(effectiveTimeout) : undefined;
      const combinedSignal = callerSignal && timeoutSig
        ? AbortSignal.any([callerSignal, timeoutSig])
        : (callerSignal ?? timeoutSig);
      const serializedBody = JSON.stringify({
        method,
        ...(params !== undefined ? { params } : {}),
        ...(serializedStepUpAssertion !== undefined ? { stepUpAssertion: serializedStepUpAssertion } : {}),
      });
      let res: Response;
      if (useRelayTransport) {
        const tunnel = this.relayTunnel;
        if (!tunnel || !tunnel.isConnected) {
          throw new Error('GoodVibes relay tunnel is not connected');
        }
        res = await tunnel.fetch('/api/rpc', {
          method: 'POST',
          headers,
          ...(combinedSignal ? { signal: combinedSignal } : {}),
          body: serializedBody,
        });
      } else {
        const fetchFn = this.options.fetchImpl ?? globalThis.fetch;
        const base = this.resolveCurrentHttpBaseUrl();
        if (!base) {
          throw new Error('GoodVibes HTTP base URL is not configured');
        }
        res = await fetchFn(`${base}/api/rpc`, {
          method: 'POST',
          headers,
          ...(typeof globalThis.window !== 'undefined' ? { credentials: 'include' as RequestCredentials } : {}),
          ...(combinedSignal ? { signal: combinedSignal } : {}),
          body: serializedBody,
        });
      }
      const rawText = await res.text();
      let body: Record<string, unknown> | null = null;
      if (rawText.trim()) {
        try {
          const parsed = JSON.parse(rawText) as unknown;
          body = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : null;
        } catch {
          body = null;
        }
      }
      if (!res.ok || body?.['ok'] === false) {
        throw parseStructuredRpcError(body, res.status, rawText);
      }
      if (!body) {
        throw new GoodVibesRpcError(`Invalid non-JSON RPC response (${res.status})`, { status: res.status });
      }
      return body['result'] as TResult;
    }
    const requestId = `req_${this.reqCounter++}`;
    return new Promise<TResult>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const cleanup = (): void => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        callerSignal?.removeEventListener('abort', onAbort);
      };
      const onAbort = (): void => {
        if (this.pendingRpc.delete(requestId)) {
          cleanup();
          reject(callerSignal?.reason instanceof Error ? callerSignal.reason : new Error(`RPC "${method}" aborted`));
        }
      };
      callerSignal?.addEventListener('abort', onAbort, { once: true });
      if (effectiveTimeout > 0) {
        timer = setTimeout(() => {
          if (this.pendingRpc.delete(requestId)) {
            cleanup();
            reject(new Error(`RPC "${method}" timed out after ${effectiveTimeout}ms`));
          }
        }, effectiveTimeout);
        (timer as unknown as { unref?: () => void }).unref?.();
      }
      this.pendingRpc.set(requestId, {
        resolve: (v) => {
          cleanup();
          resolve(v as TResult);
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
          ...(serializedStepUpAssertion !== undefined ? { stepUpAssertion: serializedStepUpAssertion } : {}),
        });
      } catch (err) {
        cleanup();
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
    return detail;
  }

  /**
   * Wake/resume handler: probes the existing socket/tunnel and if it does not answer
   * within `resumeReplacementAfterMs` (default 150ms), races healthy replacement routes
   * in tier order and cancels losing attempts as soon as the first route wins.
   */
  async resume(opts?: GoodVibesResumeOptions): Promise<ClientRoute | null> {
    if (this.disposed) {
      throw new Error('GoodVibesClient is disposed');
    }
    if (this.closed) {
      throw new Error('Client is closed');
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    // Increment connectGen BEFORE aborting any prior in-flight connectOrderedRoutes() race so
    // stale reconnect `.catch()` handlers see `connectGen !== expectedGen` and never clobber state
    // or schedule duplicate reconnect timers.
    this.connectGen += 1;
    const resumeGen = this.connectGen;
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
      if (signal.aborted || this.closed || this.disposed || this.connectGen !== resumeGen) {
        return Promise.resolve({ ok: false });
      }
      if (this.activeTransport === 'relay' && this.relayTunnel?.isConnected && this.sseAbort !== null) {
        const tunnel = this.relayTunnel;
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
              finish(signal.aborted || this.closed || this.disposed || this.connectGen !== resumeGen
                ? { ok: false }
                : { ok: true, connection: { kind: 'existing' } });
            },
            () => {
              finish({ ok: false });
            },
          );
        });
      }
      if (this.ws && this.ws.readyState === WebSocket.OPEN) {
        return new Promise<ResumeProbeResult<LiveResumeHandle>>((resolve) => {
          const onPong = (alive: boolean): void => {
            signal.removeEventListener('abort', onAbort);
            resolve(!alive || signal.aborted || this.closed || this.connectGen !== resumeGen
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
      if (this.activeTransport === 'sse' && this.sseAbort !== null && !this.sseAbort.signal.aborted) {
        const base = this.resolveCurrentHttpBaseUrl();
        if (!base) return Promise.resolve({ ok: false });
        const fetchFn = this.options.fetchImpl ?? globalThis.fetch;
        const activeSseAbort = this.sseAbort;
        return fetchFn(`${base}/health`, {
          method: 'GET',
          ...(typeof globalThis.window !== 'undefined' ? { credentials: 'include' as RequestCredentials } : {}),
          signal,
        }).then(
          async (res) => {
            await res.body?.cancel().catch(() => {});
            if (
              signal.aborted
              || this.closed
              || this.disposed
              || this.connectGen !== resumeGen
              || this.sseAbort !== activeSseAbort
              || activeSseAbort.signal.aborted
            ) {
              return { ok: false };
            }
            return res.ok ? { ok: true, connection: { kind: 'existing' as const } } : { ok: false };
          },
          () => ({ ok: false }),
        );
      }
      return Promise.resolve({ ok: false });
    };

    let candidates = this.routeSelector.listOrderedCandidates({
      environmentId: this.environmentId,
      includeInCooldown: false,
    });
    if (candidates.length === 0) {
      candidates = this.routeSelector.listOrderedCandidates({
        environmentId: this.environmentId,
        includeInCooldown: true,
      });
    }

    const dialers: CandidateDialer<LiveResumeHandle>[] = candidates.map((route) => ({
      route,
      dial: async (signal: AbortSignal): Promise<LiveResumeHandle> => {
        if (signal.aborted) throw new Error('Aborted');
        if (route.kind === 'relay') {
          const dialOpts = this.resolveRelayDialOptions(route);
          const dialer = this.relayOptions?.dialer ?? new DefaultRelayTunnelDialer();
          const tunnel = await dialer.dial(dialOpts, signal);
          return { kind: 'relay', tunnel, route };
        }
        if (this.options.transport === 'sse') {
          const sse = await this.dialSseRoute(route, signal);
          return { kind: 'sse', response: sse.response, abort: sse.abort, route };
        }
        if (this.options.transport === 'auto') {
          try {
            const ws = await this.dialWsRoute(route, signal);
            return { kind: 'ws', ws, route };
          } catch (wsErr) {
            if (signal.aborted) throw wsErr;
            const sse = await this.dialSseRoute(route, signal);
            return { kind: 'sse', response: sse.response, abort: sse.abort, route };
          }
        }
        const ws = await this.dialWsRoute(route, signal);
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
    if (this.activeRaceAbort) {
      const prevAbort = this.activeRaceAbort;
      this.activeRaceAbort = null;
      prevAbort('Superseded by resume()');
    }
    this.activeRaceAbort = abortThisResume;

    let won: Awaited<ReturnType<typeof this.routeSelector.raceResumeConnection<LiveResumeHandle>>>;
    try {
      won = await this.routeSelector.raceResumeConnection(existingProbe, dialers, {
        environmentId: this.environmentId,
        resumeReplacementAfterMs: opts?.resumeReplacementAfterMs ?? this.options.resumeReplacementAfterMs ?? DEFAULT_RESUME_REPLACEMENT_AFTER_MS,
        ...(opts?.existingProbeTimeoutMs !== undefined ? { existingProbeTimeoutMs: opts.existingProbeTimeoutMs } : {}),
        timer: opts?.timer,
        signal: resumeAbort.signal,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.activeRaceAbort === abortThisResume) {
        this.activeRaceAbort = null;
      }
      if (!resumeAbort.signal.aborted && !this.closed && !this.disposed && this.connectGen === resumeGen) {
        let reconnectGen = resumeGen;
        if (this.hasLiveTransportForReconnectGuard()) {
          // Existing half-open transport failed its wake probe and all replacement routes failed:
          // tear down the confirmed-dead transport so reconnect is not suppressed and state cannot stick in 'connected'.
          this.cleanupActiveTransport(msg);
          reconnectGen = this.connectGen;
          this.setState({ ...this.state, connection: 'disconnected', lastError: msg });
        }
        this.scheduleReconnectAfterFailure(reconnectGen, msg);
      } else {
        this.scheduleReconnectAfterFailure(resumeGen, msg);
      }
      throw err;
    } finally {
      externalSignal?.removeEventListener('abort', onExternalAbort);
      if (this.activeRaceAbort === abortThisResume) {
        this.activeRaceAbort = null;
      }
    }

    if (this.closed || this.disposed || this.connectGen !== resumeGen) {
      if (won.source === 'replacement') {
        disposeHandle(won.connection, this.closed ? 'client-closed' : 'resume-superseded');
      }
      throw new Error(
        this.disposed
          ? 'GoodVibesClient is disposed'
          : this.closed
            ? 'Client is closed'
            : 'Superseded by disconnect or new connect() call',
      );
    }

    if (won.source === 'existing') {
      if (this.activeRoute) {
        this.routeSelector.markHealthy(getRouteKey(this.activeRoute), this.environmentId);
      }
      return this.activeRoute;
    }

    const conn = won.connection;
    if (conn.kind === 'relay') {
      this.cleanupActiveTransport('Connection replaced by resume()');
      const adoptGen = this.connectGen;
      this.attachRelayTunnel(conn.tunnel, conn.route);
      try {
        await this.connectSse({
          fetchFn: (input, init) => conn.tunnel.fetch(input, init),
          transportLabel: 'relay',
          sseUrl: this.buildRelativeSsePath(),
        });
        if (this.closed || this.disposed || this.connectGen !== adoptGen) {
          throw new Error('Connection superseded');
        }
        this.routeSelector.markHealthy(getRouteKey(conn.route), this.environmentId);
      } catch (err) {
        if (this.relayTunnel === conn.tunnel) {
          this.detachRelayTunnel('sse-open-failed');
        }
        if (!this.closed && !this.disposed && this.connectGen === adoptGen) {
          const msg = err instanceof Error ? err.message : String(err);
          this.routeSelector.markFailed(getRouteKey(conn.route), {
            reason: msg,
            environmentId: this.environmentId,
          });
          this.scheduleReconnectAfterFailure(adoptGen, msg);
        }
        throw err;
      }
      return conn.route;
    }
    if (conn.kind === 'ws') {
      this.cleanupActiveTransport('Connection replaced by resume()');
      const adoptGen = this.connectGen;
      try {
        this.adoptConnectedWebSocket(conn.ws, conn.route);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.routeSelector.markFailed(getRouteKey(conn.route), {
          reason: msg,
          environmentId: this.environmentId,
        });
        if (!this.closed && !this.disposed && this.connectGen === adoptGen) {
          this.setState({ ...this.state, connection: 'disconnected', lastError: msg });
          this.scheduleReconnectAfterFailure(adoptGen, msg);
        }
        throw err;
      }
      return conn.route;
    }
    if (conn.kind === 'sse') {
      this.cleanupActiveTransport('Connection replaced by resume()');
      const adoptGen = this.connectGen;
      try {
        this.adoptConnectedSse(conn.response, conn.abort, conn.route);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        this.routeSelector.markFailed(getRouteKey(conn.route), {
          reason: msg,
          environmentId: this.environmentId,
        });
        if (!this.closed && !this.disposed && this.connectGen === adoptGen) {
          this.setState({ ...this.state, connection: 'disconnected', lastError: msg });
          this.scheduleReconnectAfterFailure(adoptGen, msg);
        }
        throw err;
      }
      return conn.route;
    }
    return this.activeRoute;
  }

  private teardownTransport(reason: string): void {
    this.closed = true;
    this.cleanupActiveTransport(reason);
    this.pendingGapReset = false;
    this.snapshotResyncInFlight = false;
    this.streamBudget.reset();
    this.deliveredDeltaLen.clear();
    this.deliveredThinkingLen.clear();
  }

  async logout(): Promise<void> {
    const wasRelay = this.activeTransport === 'relay'
      || (this.ws === null && this.sseAbort === null && this.activeRoute?.kind === 'relay');
    const logoutBase = wasRelay ? '' : this.resolveCurrentHttpBaseUrl();
    const logoutToken = wasRelay ? undefined : this.getTokenForRoute(this.activeRoute);
    this.authToken = undefined;
    this.relayOptions = undefined;
    this.boundEndpointKeys = new Set();
    this.teardownTransport('Client logged out');
    this.reconnectAttempt = 0;
    this.hasOpenedWsOnce = false;
    this.setState(createInitialClientState());
    if (wasRelay || !logoutBase || this.disposed) {
      return;
    }
    const fetchFn = this.options.fetchImpl ?? globalThis.fetch;
    try {
      const headers: Record<string, string> = {};
      if (logoutToken) headers['Authorization'] = `Bearer ${logoutToken}`;
      const res = await fetchFn(`${logoutBase}/api/logout`, {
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

  /**
   * Permanently seal and detach this client from any shared `MultiRouteSelector`, wiping
   * in-memory bearer/relay credentials so subsequent `connect()` / `resume()` / `call()`
   * invocations fail closed and can never exfiltrate credentials to reassigned hosts.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.authToken = undefined;
    this.relayOptions = undefined;
    this.boundEndpointKeys = new Set();
    this.routeSelector = new MultiRouteSelector();
    this.activeRoute = null;
    this.teardownTransport('Client disposed');
    this.setState({ ...this.state, connection: 'disconnected' });
    this.listeners.clear();
    this.eventListeners.clear();
  }
}
