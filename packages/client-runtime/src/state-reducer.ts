import { lastChars } from '@goodvibes/contracts';
import type {
  AgentRunRecord,
  ApprovalRecord,
  AutonomyLevel,
  ChangingList,
  CheckpointRecord,
  DriverId,
  DriverStatusRecord,
  EventEnvelope,
  FailedModule,
  FleetNodeRecord,
  LimitedRights,
  MessagePart,
  MessageRecord,
  NextMessageSuggestion,
  OneUseSecretPromptRecord,
  PermissionMode,
  PluginScreen,
  PreviewTargetRecord,
  ProgramAccountSettings,
  ProgramActivity,
  ProgramServer,
  ProjectRecord,
  QueuedMessageRecord,
  SessionDetailSnapshot,
  SessionEvent,
  SessionNote,
  SessionRecord,
  ShellSnapshot,
  TurnUsage,
} from '@goodvibes/contracts';
import {
  addTextPart,
  addThinkingPart,
  putPart,
  settleParts,
  withDivision,
  withProgress,
  withToolAttachments,
} from '@goodvibes/contracts/message-parts';
import { agentRows } from '@goodvibes/contracts/fleet-rows';
import { NOTHING_SHOWN, pluginScreenAfter } from '@goodvibes/contracts/plugin-screen';
import { nameProgramWork } from '@goodvibes/contracts/programs';
import type { WaitingCall } from './answered-call.ts';
import { permissionModeToAutonomyLevel } from './runtime-helpers.ts';

export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';

export interface SessionRewindWatermark {
  readonly clearedAtCursor?: number | undefined;
  readonly upToRewinds?: readonly { readonly cursor: number; readonly upToMessageId: string }[] | undefined;
}

export interface ApplyEventOptions {
  readonly trackPtyOutputInState?: boolean | undefined;
}

export interface SessionSuspensionSummary {
  readonly suspensionId: string;
  readonly reason: string;
  readonly wakeAt?: number | undefined;
  readonly signalName?: string | undefined;
  readonly suspendedAt: number;
}

export interface SessionSignalSummary {
  readonly signalId: string;
  readonly signalName: string;
  readonly idempotencyKey?: string | undefined;
  readonly at: number;
}

/** A message as it is here. */
export interface MessageHere extends MessageRecord {
  /** It has ended, but what is here of its text is not all of it, or not as it is in the end. That is asked for, and comes by itself. */
  readonly isTextOnItsWay?: true | undefined;
}

export interface ClientRuntimeState {
  readonly connection: ConnectionState;
  readonly cursor: number;
  /** Which service this is. Those before 4.5.0 don't say it. */
  readonly serviceId?: string | undefined;
  /** What the computer it runs on is called. Those before 4.5.0 don't say it either. */
  readonly computerName?: string | undefined;
  /** This service has removed this device. Nothing of it is held here any more, and it isn't called again. */
  readonly isRemoved?: true | undefined;
  /** What this device may do; missing while it may do everything. The apps show what it can use. */
  readonly rights?: LimitedRights | undefined;
  /** False until the service has sent its state for the first time, which is a moment after the connection is there. */
  readonly isLoaded?: boolean | undefined;
  readonly permissionMode: PermissionMode;
  readonly autonomyLevel: AutonomyLevel;
  readonly defaultDriver: DriverId;
  readonly providerDrivers: Readonly<Record<string, DriverId>>;
  readonly drivers: readonly DriverStatusRecord[];
  readonly projects: readonly ProjectRecord[];
  readonly sessions: readonly SessionRecord[];
  readonly approvals: readonly ApprovalRecord[];
  readonly pendingSecretPrompts: readonly OneUseSecretPromptRecord[];
  readonly failedModules?: readonly FailedModule[] | undefined;
  /** The questions, lines and widgets of plugins. The service sends all of it anew to each connection. */
  readonly pluginScreen?: PluginScreen | undefined;
  /** This service was told to end, and still works until something is over: for what it waits, as a sentence. */
  readonly endsAfter?: string | undefined;
  readonly fleet: readonly FleetNodeRecord[];
  readonly previews: readonly PreviewTargetRecord[];
  readonly messagesBySession: Readonly<Record<string, readonly MessageHere[]>>;
  /** The sessions whose messages were loaded. Of others, `messagesBySession` may hold what came in meanwhile. */
  readonly loadedSessions?: Readonly<Record<string, true>> | undefined;
  /** The sessions that are here as they were before a gap in the events. They stay shown until they are loaded again. */
  readonly behindSessions?: Readonly<Record<string, true>> | undefined;
  /** How many messages come before the loaded ones, for sessions of which only the newest part is loaded. */
  readonly olderMessagesBySession?: Readonly<Record<string, number>> | undefined;
  readonly queuedBySession: Readonly<Record<string, readonly QueuedMessageRecord[]>>;
  readonly checkpointsBySession: Readonly<Record<string, readonly CheckpointRecord[]>>;
  readonly ptyOutputById: Readonly<Record<string, string>>;
  readonly ptyTotalLenById: Readonly<Record<string, number>>;
  readonly thinkingByMessage: Readonly<Record<string, string>>;
  readonly lastUsageBySession: Readonly<Record<string, TurnUsage>>;
  /** The agents and workflow steps each opened session's replies started, as they were when it was opened. */
  readonly agentRunsBySession?: Readonly<Record<string, readonly AgentRunRecord[]>> | undefined;
  readonly notesBySession?: Readonly<Record<string, readonly SessionNote[]>> | undefined;
  readonly suggestionBySession?: Readonly<Record<string, NextMessageSuggestion>> | undefined;
  readonly activityBySession?: Readonly<Record<string, ProgramActivity>> | undefined;
  /** How often each work contract changed since this client connected; a screen that shows it loads it again. */
  readonly contractChanges?: Readonly<Record<string, number>> | undefined;
  /** The same for the messaging channels. */
  readonly channelChanges?: number | undefined;
  /** The same for the purchases. */
  readonly purchaseChanges?: number | undefined;
  /** The same for the mails. */
  readonly mailChanges?: number | undefined;
  /** The same for the calendar, with its connected calendars and feeds. */
  readonly calendarChanges?: number | undefined;
  /** The same for the dates to remember, plans and gift ideas. */
  readonly occasionChanges?: number | undefined;
  /** The same for the board, whichever project the card is in. */
  readonly boardChanges?: number | undefined;
  /** The same for the proposed skills. */
  readonly skillProposalChanges?: number | undefined;
  /** The same for the connections to proxies and model servers. */
  readonly connectionChanges?: number | undefined;
  /** The same for the rooms, whichever one it was. */
  readonly roomChanges?: number | undefined;
  /** The same for each list of a module. */
  readonly listChanges?: Readonly<Partial<Record<ChangingList, number>>> | undefined;
  /** What came of the sign-ins that MCP servers of the programs needed. */
  readonly programServers?: readonly ProgramServer[] | undefined;
  /** The accounts of the outside programs; missing until a session or the list of them was opened. */
  readonly programAccounts?: readonly ProgramAccountSettings[] | undefined;
  readonly suspendedBySession?: Readonly<Record<string, SessionSuspensionSummary>> | undefined;
  readonly lastSignalBySession?: Readonly<Record<string, SessionSignalSummary>> | undefined;
  readonly rewindBySession?: Readonly<Record<string, SessionRewindWatermark>> | undefined;
  readonly deletedAtCursorBySession?: Readonly<Record<string, number>> | undefined;
  /** When a session last changed to another branch of its tree. What was loaded before that is not what it shows now. */
  readonly switchedAtCursorBySession?: Readonly<Record<string, number>> | undefined;
  readonly messageCursorById?: Readonly<Record<string, number>> | undefined;
  /** Up to which event a session was loaded that was newer than the last one that had come. Those still to come change it no more. */
  readonly loadedUpToBySession?: Readonly<Record<string, number>> | undefined;
  readonly needsResync?: boolean | undefined;
  readonly resyncSessionIds?: readonly string[] | undefined;
  /** Monotonic counter incremented whenever a snapshot replaces state after a gap. */
  readonly resyncEpoch?: number | undefined;
  /** Wire protocol major version advertised by the connected daemon (defaults to 1 for older v4 daemons). */
  readonly daemonProtocolVersion?: number | undefined;
  /** The calls of this client that take long, the oldest first. `GoodVibesClient.stopCall` stops one. */
  readonly waitingCalls?: readonly WaitingCall[] | undefined;
  /** Non-blocking warning emitted if the daemon advertises an incompatible future major protocol version. */
  readonly protocolWarning?: string | undefined;
  readonly lastError?: string | undefined;
}

const MAX_DELETED_SESSION_TOMBSTONES = 128;
const MAX_TRACKED_PTYS = 64;

function hasOwn(record: Readonly<Record<string, unknown>> | undefined, key: string): boolean {
  return record !== undefined && Object.prototype.hasOwnProperty.call(record, key);
}

export function getOwn<V>(record: Readonly<Record<string, V>> | undefined, key: string): V | undefined {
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

export function setOwnRecordEntry<V>(
  record: Readonly<Record<string, V>> | undefined,
  key: string,
  value: V,
): Record<string, V> {
  const next = cloneRecord(record);
  defineOwnProp(next, key, value);
  return next;
}

export function deleteOwnRecordEntry<V>(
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

export function recordMessageCursors(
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

function addResyncSessionId(
  prev: readonly string[] | undefined,
  sessionId: string,
): readonly string[] {
  if (prev && prev.includes(sessionId)) return prev;
  return prev ? [...prev, sessionId] : [sessionId];
}

function removeResyncSessionId(
  state: ClientRuntimeState,
  sessionId: string,
): { readonly needsResync?: boolean | undefined; readonly resyncSessionIds?: readonly string[] | undefined } {
  const prev = state.resyncSessionIds;
  if (!prev || !prev.includes(sessionId)) {
    return {
      ...(state.needsResync ? { needsResync: state.needsResync } : {}),
      ...(prev && prev.length > 0 ? { resyncSessionIds: prev } : {}),
    };
  }
  const remaining = prev.filter((id) => id !== sessionId);
  if (remaining.length === 0) {
    return {};
  }
  return {
    needsResync: true,
    resyncSessionIds: remaining,
  };
}

function sanitizeSecretPromptRecord(prompt: OneUseSecretPromptRecord): OneUseSecretPromptRecord {
  return {
    id: prompt.id,
    sessionId: prompt.sessionId,
    ...(prompt.userSessionId !== undefined ? { userSessionId: prompt.userSessionId } : {}),
    ...(prompt.turnId !== undefined ? { turnId: prompt.turnId } : {}),
    label: prompt.label,
    ...(prompt.description !== undefined ? { description: prompt.description } : {}),
    status: prompt.status,
    expiresAt: prompt.expiresAt,
    createdAt: prompt.createdAt,
    ...(prompt.resolvedAt !== undefined ? { resolvedAt: prompt.resolvedAt } : {}),
  };
}

/** What the lists of sessions say of one whose agent waits for a secret. */
export const SECRET_WANTED = 'Waiting for a secret';

/** How a request for a secret ended that wasn't answered in this window. */
export const secretEndText = (status: Exclude<OneUseSecretPromptRecord['status'], 'pending'>): string =>
  ({ submitted: 'given somewhere else', expired: 'the time ran out', cancelled: 'no longer wanted' })[status];

/** The first secret that is asked for in a session, by its agent or by one that agent started. */
export function secretPromptIn(
  prompts: readonly OneUseSecretPromptRecord[],
  sessionId: string | undefined,
): OneUseSecretPromptRecord | undefined {
  return sessionId === undefined
    ? undefined
    : prompts.find((prompt) => prompt.sessionId === sessionId || prompt.userSessionId === sessionId);
}

export function createInitialClientState(): ClientRuntimeState {
  return {
    connection: 'disconnected',
    isLoaded: false,
    cursor: 0,
    permissionMode: 'jev-decides',
    autonomyLevel: 'medium',
    defaultDriver: 'native',
    providerDrivers: {},
    drivers: [],
    projects: [],
    sessions: [],
    approvals: [],
    pendingSecretPrompts: [],
    fleet: [],
    previews: [],
    messagesBySession: {},
    queuedBySession: {},
    checkpointsBySession: {},
    ptyOutputById: {},
    ptyTotalLenById: {},
    thinkingByMessage: {},
    lastUsageBySession: {},
    resyncEpoch: 0,
  };
}

export function applyShellSnapshot(state: ClientRuntimeState, snap: ShellSnapshot, isAfterGap = false): ClientRuntimeState {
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
  let suspendedBySession: Record<string, SessionSuspensionSummary> | undefined;
  let lastSignalBySession: Record<string, SessionSignalSummary> | undefined;
  // Without a list the service is an older one, which tells of them only as they come up.
  const pendingSecretPrompts = snap.secretPrompts?.map(sanitizeSecretPromptRecord)
    ?? (isAfterGap ? [] : state.pendingSecretPrompts.filter((p) => validSessionIds.has(p.sessionId)));
  const behindSessions: Record<string, true> | undefined = isAfterGap ? {} : undefined;
  const validMessageIds = new Set<string>();
  for (const [sid, msgs] of Object.entries(state.messagesBySession)) {
    if (validSessionIds.has(sid)) {
      defineOwnProp(messagesBySession, sid, msgs);
      if (behindSessions) defineOwnProp(behindSessions, sid, true);
      for (const msg of msgs) validMessageIds.add(msg.id);
    }
  }
  for (const [sid, q] of Object.entries(state.queuedBySession)) {
    if (validSessionIds.has(sid)) defineOwnProp(queuedBySession, sid, q);
  }
  for (const [sid, cp] of Object.entries(state.checkpointsBySession)) {
    if (validSessionIds.has(sid)) defineOwnProp(checkpointsBySession, sid, cp);
  }
  for (const [mid, thinking] of Object.entries(state.thinkingByMessage)) {
    if (validMessageIds.has(mid)) defineOwnProp(thinkingByMessage, mid, thinking);
  }
  if (isAfterGap) {
    for (const { id, lastUsage } of snap.sessions) if (lastUsage) defineOwnProp(lastUsageBySession, id, lastUsage);
  } else {
    for (const [sid, u] of Object.entries(state.lastUsageBySession)) {
      if (validSessionIds.has(sid)) defineOwnProp(lastUsageBySession, sid, u);
    }
    if (state.suspendedBySession) {
      for (const [sid, sus] of Object.entries(state.suspendedBySession)) {
        if (validSessionIds.has(sid)) {
          if (!suspendedBySession) suspendedBySession = {};
          defineOwnProp(suspendedBySession, sid, sus);
        }
      }
    }
    if (state.lastSignalBySession) {
      for (const [sid, sig] of Object.entries(state.lastSignalBySession)) {
        if (validSessionIds.has(sid)) {
          if (!lastSignalBySession) lastSignalBySession = {};
          defineOwnProp(lastSignalBySession, sid, sig);
        }
      }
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
  const nextResyncEpoch = isAfterGap ? (state.resyncEpoch ?? 0) + 1 : (state.resyncEpoch ?? 0);
  const {
    switchedAtCursorBySession: prevSwitchedAt,
    suspendedBySession: _prevSuspended,
    lastSignalBySession: _prevSignal,
    rewindBySession: _prevRewind,
    deletedAtCursorBySession: _prevDeleted,
    messageCursorById: _prevMsgCursors,
    loadedUpToBySession: prevLoadedUpTo,
    needsResync: _prevNeedsResync,
    resyncSessionIds: _prevResyncSessions,
    ...baseState
  } = state;
  return {
    ...baseState,
    ...(prevLoadedUpTo && !isAfterGap ? { loadedUpToBySession: prevLoadedUpTo } : {}),
    ...(behindSessions ? { behindSessions } : {}),
    cursor: nextCursor,
    resyncEpoch: nextResyncEpoch,
    serviceId: snap.serviceId,
    computerName: snap.computerName,
    rights: snap.rights,
    isLoaded: true,
    permissionMode: snap.permissionMode,
    autonomyLevel: snap.autonomyLevel ?? permissionModeToAutonomyLevel(snap.permissionMode),
    defaultDriver: snap.defaultDriver,
    providerDrivers: snap.providerDrivers,
    drivers: snap.drivers,
    projects: snap.projects,
    sessions: snap.sessions,
    approvals: snap.approvals,
    pendingSecretPrompts,
    failedModules: snap.failedModules,
    // With limited rights this connection no longer hears of them.
    pluginScreen: snap.rights ? undefined : state.pluginScreen,
    endsAfter: snap.endsAfter,
    fleet: agentRows(snap.fleet),
    previews: snap.previews,
    messagesBySession,
    ...(prevSwitchedAt && !isAfterGap ? { switchedAtCursorBySession: prevSwitchedAt } : {}),
    queuedBySession,
    checkpointsBySession,
    ptyOutputById: {},
    ptyTotalLenById: {},
    thinkingByMessage,
    lastUsageBySession,
    ...(suspendedBySession ? { suspendedBySession } : {}),
    ...(lastSignalBySession ? { lastSignalBySession } : {}),
    ...(rewindBySession ? { rewindBySession } : {}),
    ...(deletedAtCursorBySession ? { deletedAtCursorBySession } : {}),
    ...(messageCursorById ? { messageCursorById } : {}),
  };
}

/**
 * Puts a session here as it was loaded. With `isAnew`, nothing that is here of it is good for more than to be shown until
 * then, except older messages that lead up to the loaded ones.
 */
export function applySessionDetail(state: ClientRuntimeState, detail: SessionDetailSnapshot, isAnew = false): ClientRuntimeState {
  const sid = detail.session.id;
  const deletedAt = getOwn(state.deletedAtCursorBySession, sid);
  if (deletedAt !== undefined && detail.cursor <= deletedAt) {
    return state;
  }
  const switchedAt = getOwn(state.switchedAtCursorBySession, sid);
  if (switchedAt !== undefined && detail.cursor < switchedAt) return state;
  /** Whether the messages that came with events belong to the branch of the detail. */
  const isOfBranch = (messageId: string): boolean =>
    switchedAt === undefined || (getOwn(state.messageCursorById, messageId) ?? -1) > switchedAt;
  const isStaleSnapshot = typeof detail.cursor === 'number' && state.cursor > 0 && detail.cursor < state.cursor;
  const existingMessages = getOwn(state.messagesBySession, sid) ?? [];
  const existingById = new Map<string, MessageRecord>();
  for (const existing of isAnew ? [] : existingMessages) {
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
          if (idx !== -1 || detail.olderMessages !== undefined) {
            incomingMessages = incomingMessages.slice(0, idx + 1);
          }
        }
      }
    }
  }
  // A part of the session replaces the part loaded before. Older messages loaded meanwhile stay when they lead up to it.
  const isPart = detail.olderMessages !== undefined && incomingMessages.length > 0;
  const firstAt = isPart ? existingMessages.findIndex((m) => m.id === incomingMessages[0]!.id) : -1;
  const olderThanLoaded = getOwn(state.olderMessagesBySession, sid) ?? 0;
  const keepsOlder = firstAt > 0 && olderThanLoaded + firstAt === detail.olderMessages;
  const olderKept = keepsOlder ? existingMessages.slice(0, firstAt) : [];
  const olderIds = new Set(olderKept.map((m) => m.id));
  const olderMessages = isPart && !keepsOlder ? detail.olderMessages! : detail.olderMessages === undefined ? 0 : olderThanLoaded;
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
      const partsAhead = (existing?.parts?.length ?? 0) - (m.parts?.length ?? 0);
      const parts = partsAhead > 0 || (isStaleSnapshot && partsAhead === 0) ? existing?.parts : m.parts;
      if (keepContent !== m.content || keepThinking !== m.thinking || mergedTools !== m.tools || (isStaleSnapshot && parts !== m.parts)) {
        return {
          ...m,
          ...(parts ? { parts } : {}),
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
  if (isStaleSnapshot && !isAnew) {
    const newestAt = isPart ? incomingMessages.at(-1)!.createdAt : 0;
    for (const existing of existingMessages) {
      if (!detailIds.has(existing.id) && !olderIds.has(existing.id) && existing.createdAt >= newestAt && isOfBranch(existing.id)) {
        mergedMessages.push(existing);
      }
    }
  } else {
    for (const existing of existingMessages) {
      if (!detailIds.has(existing.id) && !olderIds.has(existing.id)) {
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
    : putSession(state.sessions, detail.session);
  const lastUsageBySession = detail.session.lastUsage && !(isStaleSnapshot && hasOwn(state.lastUsageBySession, sid))
    ? setOwnRecordEntry(state.lastUsageBySession, sid, detail.session.lastUsage)
    : state.lastUsageBySession;
  const nextMessageCursorById = messageCursorById !== undefined
    ? (Object.keys(messageCursorById).length > 0 ? messageCursorById : undefined)
    : state.messageCursorById;
  const resyncPatch = removeResyncSessionId(state, sid);
  const messages = keepsOlder ? [...olderKept, ...mergedMessages] : mergedMessages;
  const knownRuns = getOwn(state.agentRunsBySession, sid) ?? [];
  const shownIds = new Set(messages.map((m) => m.id));
  const knownNotes = (getOwn(state.notesBySession, sid) ?? [])
    .filter((note) => (switchedAt === undefined && !isAnew) || note.afterMessageId === undefined || shownIds.has(note.afterMessageId));
  const {
    messageCursorById: _prevMsgCursors,
    olderMessagesBySession: _prevOlder,
    needsResync: _prevNeedsResync,
    resyncSessionIds: _prevResyncSessions,
    messagesBySession,
    loadedSessions,
    behindSessions,
    ...baseState
  } = withRunningAgents(state, detail.agents);
  return {
    ...baseState,
    ...(behindSessions ? { behindSessions: deleteOwnRecordEntry(behindSessions, sid) } : {}),
    sessions: nextSessions,
    messagesBySession: setOwnRecordEntry(messagesBySession, sid, messages),
    loadedSessions: getOwn(loadedSessions, sid) ? loadedSessions : setOwnRecordEntry(loadedSessions, sid, true as const),
    ...withOlderCount(state, sid, olderMessages),
    agentRunsBySession: setOwnRecordEntry(
      state.agentRunsBySession ?? {}, sid, isStaleSnapshot || keepsOlder ? mergeAgentRuns(knownRuns, detail.agents ?? []) : detail.agents ?? [],
    ),
    notesBySession: setOwnRecordEntry(
      state.notesBySession ?? {}, sid, isStaleSnapshot || keepsOlder ? mergeNotes(knownNotes, detail.notes ?? [], messages) : detail.notes ?? [],
    ),
    queuedBySession: isStaleSnapshot && !isAnew && hasOwn(state.queuedBySession, sid)
      ? state.queuedBySession
      : setOwnRecordEntry(state.queuedBySession, sid, detail.queued),
    checkpointsBySession: isStaleSnapshot && !isAnew && hasOwn(state.checkpointsBySession, sid)
      ? state.checkpointsBySession
      : setOwnRecordEntry(state.checkpointsBySession, sid, detail.checkpoints),
    ...(detail.suggestion ? { suggestionBySession: setOwnRecordEntry(state.suggestionBySession ?? {}, sid, detail.suggestion) } : {}),
    ...(detail.activity ? { activityBySession: setOwnRecordEntry(state.activityBySession ?? {}, sid, detail.activity) }
      : state.activityBySession ? { activityBySession: deleteOwnRecordEntry(state.activityBySession, sid) } : {}),
    ...(detail.programServers ? { programServers: detail.programServers } : {}),
    ...(detail.programAccounts ? { programAccounts: detail.programAccounts } : {}),
    thinkingByMessage: thinkingByMessage ?? state.thinkingByMessage,
    lastUsageBySession,
    ...(nextMessageCursorById ? { messageCursorById: nextMessageCursorById } : {}),
    ...(detail.cursor > state.cursor
      ? { loadedUpToBySession: setOwnRecordEntry(state.loadedUpToBySession, sid, detail.cursor) }
      : hasOwn(state.loadedUpToBySession, sid)
        ? { loadedUpToBySession: deleteOwnRecordEntry(state.loadedUpToBySession!, sid) }
        : {}),
    ...resyncPatch,
  };
}

/** `next` with a session as it was loaded before: that is newer than the event that has led to `next`. */
function withLoadedSession(next: ClientRuntimeState, loaded: ClientRuntimeState, sessionId: string): ClientRuntimeState {
  const kept = <V>(now: Readonly<Record<string, V>> | undefined, before: Readonly<Record<string, V>> | undefined): Readonly<Record<string, V>> => {
    if (now === before) return now ?? {};
    const entry = getOwn(before, sessionId);
    return entry === undefined ? deleteOwnRecordEntry(now ?? {}, sessionId) : setOwnRecordEntry(now, sessionId, entry);
  };
  const session = loaded.sessions.find(({ id }) => id === sessionId);
  return {
    ...next,
    sessions: session ? putSession(next.sessions, session) : next.sessions,
    messagesBySession: kept(next.messagesBySession, loaded.messagesBySession),
    olderMessagesBySession: kept(next.olderMessagesBySession, loaded.olderMessagesBySession),
    queuedBySession: kept(next.queuedBySession, loaded.queuedBySession),
    checkpointsBySession: kept(next.checkpointsBySession, loaded.checkpointsBySession),
    agentRunsBySession: kept(next.agentRunsBySession, loaded.agentRunsBySession),
    notesBySession: kept(next.notesBySession, loaded.notesBySession),
    suggestionBySession: kept(next.suggestionBySession, loaded.suggestionBySession),
    activityBySession: kept(next.activityBySession, loaded.activityBySession),
    lastUsageBySession: kept(next.lastUsageBySession, loaded.lastUsageBySession),
    thinkingByMessage: loaded.thinkingByMessage,
    needsResync: loaded.needsResync,
    resyncSessionIds: loaded.resyncSessionIds,
  };
}

/** The change that keeps how many messages of a session are not loaded, 0 for none. */
function withOlderCount(state: ClientRuntimeState, sessionId: string, count: number): Pick<ClientRuntimeState, 'olderMessagesBySession'> {
  const known = state.olderMessagesBySession;
  if (count > 0) return { olderMessagesBySession: setOwnRecordEntry(known, sessionId, count) };
  return known ? { olderMessagesBySession: deleteOwnRecordEntry(known, sessionId) } : {};
}

/** Puts the part of a session that ends before the message `before` in front of the messages loaded so far. */
export function applyOlderMessages(state: ClientRuntimeState, detail: SessionDetailSnapshot, before: string): ClientRuntimeState {
  const sid = detail.session.id;
  const loaded = getOwn(state.messagesBySession, sid);
  if (!loaded || loaded[0]?.id !== before) return state;
  const ids = new Set(loaded.map((m) => m.id));
  const older = detail.messages.filter((m) => !ids.has(m.id));
  const thinkingByMessage = cloneRecord(state.thinkingByMessage);
  for (const m of older) if (m.thinking) defineOwnProp(thinkingByMessage, m.id, m.thinking);
  const runs = getOwn(state.agentRunsBySession, sid) ?? [];
  const notes = getOwn(state.notesBySession, sid) ?? [];
  const runIds = new Set(runs.map((r) => r.sessionId));
  const noteIds = new Set(notes.map((n) => n.id));
  const withAgents = withRunningAgents(state, detail.agents);
  return {
    ...withAgents,
    messagesBySession: setOwnRecordEntry(withAgents.messagesBySession, sid, [...older, ...loaded]),
    ...withOlderCount(state, sid, detail.olderMessages ?? 0),
    agentRunsBySession: setOwnRecordEntry(state.agentRunsBySession, sid, [...(detail.agents ?? []).filter((r) => !runIds.has(r.sessionId)), ...runs]),
    notesBySession: setOwnRecordEntry(state.notesBySession, sid, [...(detail.notes ?? []).filter((n) => !noteIds.has(n.id)), ...notes]),
    thinkingByMessage,
  };
}

/** Puts the part of a session that ends before the message `before` in the place of the messages that were kept over a gap. */
export function renewOlderMessages(state: ClientRuntimeState, detail: SessionDetailSnapshot, before: string): ClientRuntimeState {
  const sid = detail.session.id;
  const held = getOwn(state.messagesBySession, sid) ?? [];
  const end = held.findIndex((m) => m.id === before);
  if (end <= 0) return state;
  const from = held.findIndex((m) => m.id === detail.messages[0]?.id);
  const renewed = applyOlderMessages({ ...state, messagesBySession: setOwnRecordEntry(state.messagesBySession, sid, held.slice(end)) }, detail, before);
  // Nothing is left before the part, or it goes back further than what was kept
  if (from <= 0) return renewed;
  return {
    ...renewed,
    messagesBySession: setOwnRecordEntry(renewed.messagesBySession, sid, [...held.slice(0, from), ...renewed.messagesBySession[sid]!]),
    ...withOlderCount(renewed, sid, getOwn(state.olderMessagesBySession, sid) ?? 0),
  };
}

/** What the program expects the user to say next, while the reply it follows is the last word in the session. */
export function suggestedNextMessage(state: ClientRuntimeState, sessionId: string): NextMessageSuggestion | undefined {
  const suggestion = getOwn(state.suggestionBySession, sessionId);
  if (!suggestion?.text) return undefined;
  const last = getOwn(state.messagesBySession, sessionId)?.at(-1);
  const isOver = last?.id === suggestion.messageId && last.deliveryState === 'sent';
  return isOver && !state.sessions.find((session) => session.id === sessionId)?.activeTurnId ? suggestion : undefined;
}

/** Whether the user has stopped something in the session that has not ended yet. */
export function isStopping(state: ClientRuntimeState, sessionId: string): boolean {
  return getOwn(state.activityBySession, sessionId)?.isStopping === true;
}

/** Says between two replies what the session's program goes on with by itself; nothing when it does not. */
export function backgroundWorkLine(state: ClientRuntimeState, sessionId: string): string | undefined {
  const background = getOwn(state.activityBySession, sessionId)?.background;
  if (!background || state.sessions.find((session) => session.id === sessionId)?.activeTurnId) return undefined;
  const names = nameProgramWork(background.work);
  return `${background.program} still works in the background${names && `: ${names}`}`;
}

/** How a row of the fleet stands, in one word. One that waits, though nobody is asked anything, is paused. */
export function fleetNodeStatus(state: ClientRuntimeState, { sessionId, status, hostNodeId }: FleetNodeRecord): FleetNodeRecord['status'] | 'paused' {
  if (status !== 'waiting' || !sessionId) return status;
  if (hostNodeId) return elsewhereLine(state, sessionId) ? 'paused' : status;
  const session = state.sessions.find(({ id }) => id === sessionId);
  return session?.status === 'idle' || session?.status === 'running' ? 'paused' : status;
}

/** Whether the messages that wait in a chat go out only once it is resumed. */
export function waitsWhilePaused(state: ClientRuntimeState, sessionId: string): boolean {
  if (!getOwn(state.queuedBySession, sessionId)?.length) return false;
  // One on another machine can wait for that machine as well.
  return state.fleet.some((node) => node.sessionId === sessionId && !node.hostNodeId && fleetNodeStatus(state, node) === 'paused');
}

/** On a connection that isn't given the questions of the agent: that a chat waits for the answer to one. */
export function askedElsewhereLine(rights: LimitedRights | undefined, session: Pick<SessionRecord, 'status'> | undefined): string | undefined {
  if (rights !== 'chats' || session?.status !== 'waiting_approval') return undefined;
  return 'The agent waits for your answer on the computer GoodVibes runs on, or on a device with full rights.';
}

/** What a Stop or Pause of the session's agent has come to on the machine it works on. */
export function elsewhereLine(state: ClientRuntimeState, sessionId: string): string | undefined {
  return getOwn(state.activityBySession, sessionId)?.elsewhere;
}

/** What is known of agents comes with a session's detail alone, so an older one is still newer than the one before it. */
function mergeAgentRuns(known: readonly AgentRunRecord[], incoming: readonly AgentRunRecord[]): readonly AgentRunRecord[] {
  const runs = new Map(known.map((r) => [r.sessionId, r]));
  for (const run of incoming) {
    const had = runs.get(run.sessionId);
    if (!had || had.status === 'running' || run.status !== 'running') runs.set(run.sessionId, run);
  }
  return [...runs.values()];
}

/** Notes that came in after a detail was made stay; those of messages that went away since do not come back. */
function mergeNotes(known: readonly SessionNote[], incoming: readonly SessionNote[], messages: readonly MessageRecord[]): readonly SessionNote[] {
  const shown = new Set(messages.map((m) => m.id));
  const ids = new Set(incoming.map((n) => n.id));
  return [
    ...incoming.filter((n) => n.afterMessageId === undefined || shown.has(n.afterMessageId)),
    ...known.filter((n) => !ids.has(n.id)),
  ];
}

/** An agent that is still working goes on from its reply so far. */
function withRunningAgents(state: ClientRuntimeState, agents: readonly AgentRunRecord[] | undefined): ClientRuntimeState {
  let next = state;
  for (const { sessionId, status, message } of agents ?? []) {
    if (status !== 'running' || !message) continue;
    const isBehind = getOwn(next.behindSessions, sessionId) === true;
    const held = isBehind ? [] : getOwn(next.messagesBySession, sessionId) ?? [];
    if (held.some((m) => m.id === message.id)) continue;
    next = {
      ...next,
      messagesBySession: setOwnRecordEntry(next.messagesBySession, sessionId, [...held, message]),
      ...(isBehind ? {
        behindSessions: deleteOwnRecordEntry(next.behindSessions!, sessionId),
        loadedSessions: deleteOwnRecordEntry(next.loadedSessions ?? {}, sessionId),
      } : {}),
    };
  }
  return next;
}

/** Change the parts of a message that has them. */
function withParts(message: MessageRecord, change: (parts: readonly MessagePart[]) => readonly MessagePart[]): MessageRecord {
  if (!message.parts) return message;
  const parts = change(message.parts);
  return parts === message.parts ? message : { ...message, parts: [...parts] };
}

/** Add something a session just started, or how it goes, to the reply it belongs to: the one being written, or else its last. */
function putInReply(state: ClientRuntimeState, sessionId: string, part: MessagePart, now: number, eventSeq: number | undefined): ClientRuntimeState {
  const messages = getOwn(state.messagesBySession, sessionId);
  if (!messages) return state;
  const holds = (m: MessageRecord): boolean =>
    part.kind === 'workflow' && Boolean(m.parts?.some((p) => p.kind === 'workflow' && p.run.runId === part.run.runId));
  const holder = messages.find(holds);
  // A workflow from before the loaded messages belongs to a reply that is not loaded.
  if (!holder && part.kind === 'workflow' && getOwn(state.olderMessagesBySession, sessionId) && part.run.startedAt < messages[0]!.createdAt) return state;
  const reply = holder
    ?? messages.findLast((m) => m.role === 'assistant' && m.deliveryState === 'streaming')
    ?? messages.findLast((m) => m.role === 'assistant');
  if (!reply) return state;
  const cursors = recordMessageCursors(state.messageCursorById, [reply.id], eventSeq);
  return {
    ...state,
    messagesBySession: setOwnRecordEntry(
      state.messagesBySession,
      sessionId,
      messages.map((m) => (m === reply ? withParts(m, (parts) => putPart(parts, part, now)) : m)),
    ),
    ...(cursors ? { messageCursorById: cursors } : {}),
  };
}

function upsertById<T extends { readonly id: string }>(list: readonly T[], item: T): T[] {
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx === -1) return [item, ...list];
  const copy = [...list];
  copy[idx] = item;
  return copy;
}

/** The sessions in the order of the service: the one changed last comes first. */
const isListedBefore = (a: SessionRecord, b: SessionRecord): boolean =>
  (b.updatedAt - a.updatedAt || b.createdAt - a.createdAt || (a.id < b.id ? -1 : 1)) < 0;

function putSession(sessions: readonly SessionRecord[], session: SessionRecord): readonly SessionRecord[] {
  const others = sessions.filter(({ id }) => id !== session.id);
  const at = others.findIndex((other) => isListedBefore(session, other));
  return at === -1 ? [...others, session] : [...others.slice(0, at), session, ...others.slice(at)];
}

function changeSession(
  sessions: readonly SessionRecord[], sessionId: string, change: (session: SessionRecord) => SessionRecord,
): readonly SessionRecord[] {
  const session = sessions.find(({ id }) => id === sessionId);
  const changed = session && change(session);
  return changed && changed !== session ? putSession(sessions, changed) : sessions;
}

/** A session as the service stores it: its parent and its usage stay as they were when `told` leaves them out. */
function putToldSession(sessions: readonly SessionRecord[], told: SessionRecord): readonly SessionRecord[] {
  const before = sessions.find(({ id }) => id === told.id);
  return putSession(sessions, {
    ...(before?.parentSessionId ? { parentSessionId: before.parentSessionId } : {}),
    ...(before?.lastUsage ? { lastUsage: before.lastUsage } : {}),
    ...told,
  });
}

const isAtRest = ({ status }: SessionRecord): boolean => status === 'closed' || status === 'suspended';

const endTurn = (sessions: readonly SessionRecord[], sessionId: string, turnId: string, at: number): readonly SessionRecord[] =>
  changeSession(sessions, sessionId, (s) => (s.activeTurnId === turnId
    ? { ...s, status: isAtRest(s) ? s.status : 'idle', activeTurnId: null, updatedAt: at }
    : s));

/** A reply that is over ended when it did, whatever its calls bring after that. */
const changedAt = ({ deliveryState, updatedAt }: MessageRecord, at: number): number =>
  (deliveryState === 'streaming' ? Math.max(updatedAt, at) : updatedAt);

/** A message as the service stores it: what is left out in `item` stays as it was. */
function upsertMessage(list: readonly MessageHere[], item: MessageRecord): MessageHere[] {
  const idx = list.findIndex((x) => x.id === item.id);
  if (idx === -1) {
    // One the user wrote in the program's own app can be from before what stands at the end.
    const at = list.findLastIndex(({ createdAt }) => createdAt <= item.createdAt) + 1;
    return [...list.slice(0, at), item, ...list.slice(at)];
  }
  const copy = [...list];
  const { tools: _tools, isTextOnItsWay: _isOnItsWay, ...before } = list[idx]!;
  copy[idx] = { ...before, ...item };
  return copy;
}

/** A piece of a running reply came that goes on after something that is missing here. */
const withTextToLoad = (state: ClientRuntimeState, sessionId: string): ClientRuntimeState => ({
  ...state,
  needsResync: true,
  resyncSessionIds: addResyncSessionId(state.resyncSessionIds, sessionId),
});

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

export function applyEnvelope(
  state: ClientRuntimeState,
  env: EventEnvelope,
  options?: ApplyEventOptions,
): ClientRuntimeState {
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
    return applySessionEvent(state, env.event, true, undefined, eventTs, options);
  }
  if (seq <= state.cursor) return state;
  const next = applySessionEvent(state, env.event, false, seq, eventTs, options);
  const loadedUpTo = env.sessionId === undefined ? undefined : getOwn(state.loadedUpToBySession, env.sessionId);
  return { ...(loadedUpTo !== undefined && seq <= loadedUpTo ? withLoadedSession(next, state, env.sessionId!) : next), cursor: seq };
}

export function applySessionEvent(
  state: ClientRuntimeState,
  ev: SessionEvent,
  isEphemeral = false,
  eventSeq?: number,
  eventTs?: number,
  options?: ApplyEventOptions,
): ClientRuntimeState {
  const effectiveTs = typeof eventTs === 'number' && Number.isFinite(eventTs) ? eventTs : Date.now();
  if ('division' in ev && ev.division) {
    const { division, ...piece } = ev;
    const next = applySessionEvent(state, piece, isEphemeral, eventSeq, eventTs, options);
    const messages = getOwn(next.messagesBySession, ev.sessionId);
    if (!messages) return next;
    return {
      ...next,
      messagesBySession: setOwnRecordEntry(next.messagesBySession, ev.sessionId, messages.map((m) => (
        m.id === ev.assistantMessageId && m.deliveryState === 'streaming' ? withParts(m, (parts) => withDivision(parts, division)) : m))),
    };
  }
  switch (ev.type) {
    case 'project.upserted':
      return { ...state, projects: upsertById(state.projects, ev.project) };
    case 'project.deleted':
      return { ...state, projects: state.projects.filter((p) => p.id !== ev.projectId) };
    case 'session.created': {
      if (ev.agent && ev.session.parentSessionId) {
        const { agent: _agent, ...created } = ev;
        const part: MessagePart = { kind: 'agent', sessionId: ev.session.id };
        return putInReply(applySessionEvent(state, created, isEphemeral, eventSeq, eventTs, options), ev.session.parentSessionId, part, effectiveTs, eventSeq);
      }
      if (hasOwn(state.deletedAtCursorBySession, ev.session.id)) {
        const restDeleted = deleteOwnRecordEntry(state.deletedAtCursorBySession!, ev.session.id);
        const { deletedAtCursorBySession: _prevDel, ...baseState } = state;
        return {
          ...baseState,
          sessions: putToldSession(state.sessions, ev.session),
          ...(Object.keys(restDeleted).length > 0 ? { deletedAtCursorBySession: restDeleted } : {}),
        };
      }
      return { ...state, sessions: putToldSession(state.sessions, ev.session) };
    }
    case 'session.updated':
      return {
        ...state,
        sessions: putToldSession(state.sessions, ev.session),
        ...(ev.branchSwitched ? { switchedAtCursorBySession: setOwnRecordEntry(state.switchedAtCursorBySession, ev.session.id, eventSeq ?? state.cursor) } : {}),
      };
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
      let nextSuspendedBySession: Record<string, SessionSuspensionSummary> | undefined;
      if (state.suspendedBySession) {
        const restSuspended = deleteOwnRecordEntry(state.suspendedBySession, ev.sessionId);
        if (Object.keys(restSuspended).length > 0) nextSuspendedBySession = restSuspended;
      }
      let nextLastSignalBySession: Record<string, SessionSignalSummary> | undefined;
      if (state.lastSignalBySession) {
        const restSignals = deleteOwnRecordEntry(state.lastSignalBySession, ev.sessionId);
        if (Object.keys(restSignals).length > 0) nextLastSignalBySession = restSignals;
      }
      const nextDeletedBySession = recordDeletedSessionCursor(
        state.deletedAtCursorBySession,
        ev.sessionId,
        eventSeq ?? state.cursor,
      );
      const resyncPatch = removeResyncSessionId(state, ev.sessionId);
      const {
        suspendedBySession: _prevSus,
        lastSignalBySession: _prevSig,
        rewindBySession: _prevRw,
        deletedAtCursorBySession: _prevDel,
        messageCursorById: _prevMsgCursors,
        needsResync: _prevNeedsResync,
        resyncSessionIds: _prevResyncSessions,
        ...baseState
      } = state;
      return {
        ...baseState,
        // Its branches go on as conversations of their own.
        sessions: state.sessions.filter((s) => s.id !== ev.sessionId).map((s) => {
          if (s.parentSessionId !== ev.sessionId) return s;
          const { parentSessionId: _parent, ...branch } = s;
          return branch;
        }),
        approvals: state.approvals.filter((a) => a.sessionId !== ev.sessionId),
        pendingSecretPrompts: state.pendingSecretPrompts.filter((p) => p.sessionId !== ev.sessionId),
        fleet: state.fleet.filter((f) => f.sessionId !== ev.sessionId),
        messagesBySession: restMessages,
        ...(state.loadedSessions ? { loadedSessions: deleteOwnRecordEntry(state.loadedSessions, ev.sessionId) } : {}),
        ...(state.behindSessions ? { behindSessions: deleteOwnRecordEntry(state.behindSessions, ev.sessionId) } : {}),
        ...withOlderCount(state, ev.sessionId, 0),
        queuedBySession: restQueued,
        checkpointsBySession: restCheckpoints,
        lastUsageBySession: restUsage,
        ...(state.agentRunsBySession ? { agentRunsBySession: deleteOwnRecordEntry(state.agentRunsBySession, ev.sessionId) } : {}),
        ...(state.notesBySession ? { notesBySession: deleteOwnRecordEntry(state.notesBySession, ev.sessionId) } : {}),
        ...(state.suggestionBySession ? { suggestionBySession: deleteOwnRecordEntry(state.suggestionBySession, ev.sessionId) } : {}),
        ...(state.activityBySession ? { activityBySession: deleteOwnRecordEntry(state.activityBySession, ev.sessionId) } : {}),
        thinkingByMessage: nextThinking,
        ...(nextSuspendedBySession ? { suspendedBySession: nextSuspendedBySession } : {}),
        ...(nextLastSignalBySession ? { lastSignalBySession: nextLastSignalBySession } : {}),
        ...(nextRewindBySession ? { rewindBySession: nextRewindBySession } : {}),
        deletedAtCursorBySession: nextDeletedBySession,
        ...(nextMsgCursors ? { messageCursorById: nextMsgCursors } : {}),
        ...resyncPatch,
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

      // Rewound to a message that is not loaded, or is on another branch: what the session shows now has to be loaded.
      const olderMessages = getOwn(state.olderMessagesBySession, ev.sessionId) ?? 0;
      const isTargetLoaded = ev.clearAll || !existing || existing.some((m) => m.id === ev.upToMessageId);
      const resyncPatch = (olderMessages > 0 || ev.activeLeafId !== undefined) && !isTargetLoaded
        ? { needsResync: true, resyncSessionIds: addResyncSessionId(state.resyncSessionIds, ev.sessionId) }
        : removeResyncSessionId(state, ev.sessionId);
      const notes = getOwn(state.notesBySession, ev.sessionId);
      const keptIds = new Set(getOwn(nextMessagesBySession, ev.sessionId)?.map((m) => m.id));
      const {
        messageCursorById: _prevMsgCursors,
        needsResync: _prevNeedsResync,
        resyncSessionIds: _prevResyncSessions,
        ...baseState
      } = state;
      return {
        ...baseState,
        sessions: changeSession(state.sessions, ev.sessionId, ({ activeLeafId, ...s }) => {
          const leafId = ev.clearAll ? undefined : ev.activeLeafId ?? activeLeafId;
          return { ...s, ...(leafId ? { activeLeafId: leafId } : {}), updatedAt: effectiveTs };
        }),
        ...(notes ? {
          notesBySession: setOwnRecordEntry(
            state.notesBySession ?? {},
            ev.sessionId,
            notes.filter((n) => (n.afterMessageId ? keptIds.has(n.afterMessageId) : !ev.clearAll)),
          ),
        } : {}),
        messagesBySession: nextMessagesBySession,
        ...(ev.clearAll ? withOlderCount(state, ev.sessionId, 0) : {}),
        thinkingByMessage: nextThinking,
        rewindBySession: setOwnRecordEntry(state.rewindBySession, ev.sessionId, nextWatermark),
        ...(nextMsgCursors ? { messageCursorById: nextMsgCursors } : {}),
        ...resyncPatch,
      };
    }
    case 'workflow.updated':
      return putInReply(state, ev.sessionId, { kind: 'workflow', run: ev.run }, effectiveTs, eventSeq);
    case 'session.noted': {
      const notes = getOwn(state.notesBySession, ev.note.sessionId) ?? [];
      if (notes.some((n) => n.id === ev.note.id)) return state;
      return { ...state, notesBySession: setOwnRecordEntry(state.notesBySession ?? {}, ev.note.sessionId, [...notes, ev.note]) };
    }
    case 'session.suggested':
      return { ...state, suggestionBySession: setOwnRecordEntry(state.suggestionBySession ?? {}, ev.sessionId, ev.suggestion) };
    case 'session.activity':
      return { ...state, activityBySession: setOwnRecordEntry(state.activityBySession ?? {}, ev.sessionId, ev.activity) };
    case 'contract.updated':
      return {
        ...state,
        contractChanges: setOwnRecordEntry(state.contractChanges ?? {}, ev.contractId, (getOwn(state.contractChanges, ev.contractId) ?? 0) + 1),
      };
    case 'channels.updated':
      return { ...state, channelChanges: (state.channelChanges ?? 0) + 1 };
    case 'purchases.updated':
      return { ...state, purchaseChanges: (state.purchaseChanges ?? 0) + 1 };
    case 'mail.updated':
      return { ...state, mailChanges: (state.mailChanges ?? 0) + 1 };
    case 'calendar.updated':
      return { ...state, calendarChanges: (state.calendarChanges ?? 0) + 1 };
    case 'occasions.updated':
      return { ...state, occasionChanges: (state.occasionChanges ?? 0) + 1 };
    case 'board.updated':
      return { ...state, boardChanges: (state.boardChanges ?? 0) + 1 };
    case 'skill-proposals.updated':
      return { ...state, skillProposalChanges: (state.skillProposalChanges ?? 0) + 1 };
    case 'connections.updated':
      return { ...state, connectionChanges: (state.connectionChanges ?? 0) + 1 };
    case 'list.updated':
      return { ...state, listChanges: { ...state.listChanges, [ev.list]: (state.listChanges?.[ev.list] ?? 0) + 1 } };
    case 'room.created':
    case 'room.message':
    case 'room.participant.updated':
      return { ...state, roomChanges: (state.roomChanges ?? 0) + 1 };
    case 'message.upserted': {
      const prev = getOwn(state.messagesBySession, ev.message.sessionId) ?? [];
      // A message from before the loaded ones comes with its part when that is loaded.
      if (
        getOwn(state.olderMessagesBySession, ev.message.sessionId)
        && prev[0] !== undefined
        && ev.message.createdAt < prev[0].createdAt
        && !prev.some((m) => m.id === ev.message.id)
      ) {
        return state;
      }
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
      const edited = { content: ev.content, ...(ev.attachments ? { attachments: ev.attachments } : {}) };
      return {
        ...state,
        queuedBySession: setOwnRecordEntry(
          state.queuedBySession,
          ev.sessionId,
          prev.map((q) => (q.id === ev.itemId ? { ...q, ...edited } : q)),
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
      const session = state.sessions.find((s) => s.id === ev.sessionId);
      if (session && isAtRest(session)) return state;
      const prev = getOwn(state.messagesBySession, ev.sessionId) ?? [];
      const restarted = prev.find((m) => m.id === ev.assistantMessageId);
      const branchId = ev.branchId ?? restarted?.branchId;
      const reply: MessageRecord = {
        id: ev.assistantMessageId,
        sessionId: ev.sessionId,
        turnId: ev.turnId,
        parentId: ev.userMessageId,
        ...(branchId ? { branchId } : {}),
        role: 'assistant',
        content: '',
        driverId: ev.driverId,
        deliveryState: 'streaming',
        tools: [],
        parts: [],
        ...(session?.model ? { model: session.model } : {}),
        createdAt: restarted?.createdAt ?? effectiveTs,
        updatedAt: effectiveTs,
      };
      const nextThinking = deleteOwnRecordEntry(state.thinkingByMessage, ev.assistantMessageId);
      const nextMsgCursors = recordMessageCursors(state.messageCursorById, [ev.assistantMessageId], eventSeq);
      return {
        ...state,
        sessions: changeSession(state.sessions, ev.sessionId, (s) => ({
          ...s,
          status: 'running',
          activeTurnId: ev.turnId,
          ...(s.activeLeafId || ev.branchId ? { activeLeafId: ev.assistantMessageId } : {}),
          updatedAt: effectiveTs,
        })),
        messagesBySession: setOwnRecordEntry(
          state.messagesBySession,
          ev.sessionId,
          restarted ? prev.map((m) => (m === restarted ? reply : m)) : [...prev, reply],
        ),
        thinkingByMessage: nextThinking,
        ...(nextMsgCursors ? { messageCursorById: nextMsgCursors } : {}),
      };
    }
    case 'turn.delta': {
      const prev = getOwn(state.messagesBySession, ev.sessionId);
      const reply = prev?.find((m) => m.id === ev.assistantMessageId && m.deliveryState === 'streaming');
      if (!prev || !reply) return state;
      if (!isEphemeral && (ev.offset ?? 0) > reply.content.length) return withTextToLoad(state, ev.sessionId);
      const content = mergeDeltaText(reply.content, ev.delta, ev.offset, isEphemeral);
      const updated = prev.map((m) => (m === reply
        ? {
            ...withParts(m, (parts) => addTextPart(parts, m.content.length, content.slice(m.content.length), effectiveTs)),
            content,
            deliveryState: 'streaming' as const,
            updatedAt: Math.max(m.updatedAt, effectiveTs),
          }
        : m));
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
      const messages = getOwn(state.messagesBySession, ev.sessionId) ?? [];
      const existingMsg = messages.find((m) => m.id === ev.assistantMessageId);
      if (existingMsg && existingMsg.deliveryState !== 'streaming') {
        return state;
      }
      const prev = getOwn(state.thinkingByMessage, ev.assistantMessageId) ?? existingMsg?.thinking ?? '';
      if (existingMsg && !isEphemeral && (ev.offset ?? 0) > prev.length) return withTextToLoad(state, ev.sessionId);
      const thinking = mergeDeltaText(prev, ev.delta, ev.offset, isEphemeral);
      const nextMsg = existingMsg && withParts(existingMsg, (parts) => addThinkingPart(parts, prev.length, thinking.slice(prev.length), effectiveTs));
      const nextMsgCursors = recordMessageCursors(state.messageCursorById, [ev.assistantMessageId], eventSeq);
      return {
        ...state,
        ...(nextMsg && nextMsg !== existingMsg
          ? { messagesBySession: setOwnRecordEntry(state.messagesBySession, ev.sessionId, messages.map((m) => (m === existingMsg ? nextMsg : m))) }
          : {}),
        thinkingByMessage: setOwnRecordEntry(state.thinkingByMessage, ev.assistantMessageId, thinking),
        ...(nextMsgCursors ? { messageCursorById: nextMsgCursors } : {}),
      };
    }
    case 'turn.delta_ack': {
      if (isEphemeral) return state;
      const expectedEnd = ev.offset + ev.length;
      const prev = getOwn(state.messagesBySession, ev.sessionId);
      if (ev.deltaKind === 'text') {
        if (prev === undefined) return state;
        const msg = prev.find((m) => m.id === ev.assistantMessageId);
        if (msg && msg.deliveryState !== 'streaming') return state;
        if (!msg || msg.content.length < expectedEnd) return withTextToLoad(state, ev.sessionId);
        const nextMsgCursors = recordMessageCursors(state.messageCursorById, [ev.assistantMessageId], eventSeq);
        return nextMsgCursors
          ? { ...state, messageCursorById: nextMsgCursors }
          : state;
      }
      const existingMsg = prev?.find((m) => m.id === ev.assistantMessageId);
      if (existingMsg && existingMsg.deliveryState !== 'streaming') return state;
      const hasThinkingTracking = prev !== undefined || hasOwn(state.thinkingByMessage, ev.assistantMessageId);
      if (!hasThinkingTracking) return state;
      const currentThinking = getOwn(state.thinkingByMessage, ev.assistantMessageId) ?? existingMsg?.thinking ?? '';
      if (currentThinking.length < expectedEnd) return withTextToLoad(state, ev.sessionId);
      const nextMsgCursors = recordMessageCursors(state.messageCursorById, [ev.assistantMessageId], eventSeq);
      return nextMsgCursors
        ? { ...state, messageCursorById: nextMsgCursors }
        : state;
    }
    case 'turn.usage': {
      const sessionKnown = state.sessions.some((s) => s.id === ev.sessionId);
      const hasMessagesForSession = hasOwn(state.messagesBySession, ev.sessionId);
      if (!sessionKnown && (state.sessions.length > 0 || (state.cursor > 0 && !hasMessagesForSession))) {
        return state;
      }
      const messages = getOwn(state.messagesBySession, ev.sessionId);
      const isOfTurn = (m: MessageRecord): boolean => m.role === 'assistant' && m.turnId === ev.turnId;
      const cursors = recordMessageCursors(state.messageCursorById, messages?.filter(isOfTurn).map(({ id }) => id) ?? [], eventSeq);
      return {
        ...state,
        ...(messages ? {
          messagesBySession: setOwnRecordEntry(state.messagesBySession, ev.sessionId, messages.map((m) => (
            isOfTurn(m) ? { ...m, usage: ev.usage, ...(ev.usage.model ? { model: ev.usage.model } : {}) } : m))),
        } : {}),
        ...(cursors ? { messageCursorById: cursors } : {}),
        ...(ev.isOfEarlierTurn ? {} : {
          sessions: changeSession(state.sessions, ev.sessionId, (s) => ({ ...s, lastUsage: ev.usage, updatedAt: effectiveTs })),
          lastUsageBySession: setOwnRecordEntry(state.lastUsageBySession, ev.sessionId, ev.usage),
        }),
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
        return { ...withParts(m, (parts) => putPart(parts, { kind: 'tool', callId: ev.tool.callId }, effectiveTs)), tools, updatedAt: Math.max(m.updatedAt, effectiveTs) };
      });
      const nextMsgCursors = recordMessageCursors(state.messageCursorById, touchedIds, eventSeq);
      return {
        ...state,
        messagesBySession: setOwnRecordEntry(state.messagesBySession, ev.sessionId, updated),
        ...(nextMsgCursors ? { messageCursorById: nextMsgCursors } : {}),
      };
    }
    case 'turn.tool_progress': {
      const prev = getOwn(state.messagesBySession, ev.sessionId);
      if (!prev) return state;
      const touchedIds: string[] = [];
      const updated = prev.map((m) => {
        if (m.turnId !== ev.turnId || m.role !== 'assistant' || !m.tools) return m;
        touchedIds.push(m.id);
        const tools = m.tools.map((t) => (t.callId === ev.callId && t.status === 'running' ? withProgress(t, ev.progress, ev.since) : t));
        return { ...m, tools, updatedAt: changedAt(m, effectiveTs) };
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
        const tools = (m.tools ?? []).map((t) => {
          if (t.callId !== ev.callId) return t;
          return {
            ...withProgress(t),
            status: ev.status,
            ...(ev.detail !== undefined ? { detail: ev.detail } : {}),
            ...(ev.error !== undefined ? { error: ev.error } : {}),
            ...(ev.output !== undefined ? { output: ev.output } : {}),
            finishedAt: ev.finishedAt,
          };
        });
        return {
          ...m,
          tools,
          ...(ev.attachments ? { attachments: withToolAttachments(m.attachments, ev.attachments) } : {}),
          updatedAt: changedAt(m, Math.max(ev.finishedAt, effectiveTs)),
        };
      });
      const nextMsgCursors = recordMessageCursors(state.messageCursorById, touchedIds, eventSeq);
      return {
        ...state,
        messagesBySession: setOwnRecordEntry(state.messagesBySession, ev.sessionId, updated),
        ...(nextMsgCursors ? { messageCursorById: nextMsgCursors } : {}),
      };
    }
    case 'turn.files': {
      const prev = getOwn(state.messagesBySession, ev.sessionId);
      if (!prev) return state;
      const isReply = (m: MessageRecord): boolean => m.turnId === ev.turnId && m.role === 'assistant';
      const nextMsgCursors = recordMessageCursors(state.messageCursorById, prev.filter(isReply).map(({ id }) => id), eventSeq);
      return {
        ...state,
        messagesBySession: setOwnRecordEntry(state.messagesBySession, ev.sessionId, prev.map((m) => (
          isReply(m) ? { ...m, attachments: withToolAttachments(m.attachments, ev.attachments), updatedAt: changedAt(m, effectiveTs) } : m))),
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
                ? { ...withParts(m, (parts) => settleParts(parts, m.content, ev.content, effectiveTs)), content: ev.content, deliveryState: 'sent' as const, updatedAt: Math.max(m.updatedAt, effectiveTs) }
                : m,
            ),
          )
        : state.messagesBySession;
      const nextMsgCursors = recordMessageCursors(state.messageCursorById, [ev.assistantMessageId], eventSeq);
      const resyncPatch = removeResyncSessionId(state, ev.sessionId);
      let nextSuspended: Record<string, SessionSuspensionSummary> | undefined;
      if (state.suspendedBySession) {
        const rest = deleteOwnRecordEntry(state.suspendedBySession, ev.sessionId);
        if (Object.keys(rest).length > 0) nextSuspended = rest;
      }
      const { suspendedBySession: _prevSus, needsResync: _prevNeedsResync, resyncSessionIds: _prevResyncSessions, ...baseState } = state;
      return {
        ...baseState,
        sessions: endTurn(state.sessions, ev.sessionId, ev.turnId, effectiveTs),
        messagesBySession: nextMessagesBySession,
        ...(nextSuspended ? { suspendedBySession: nextSuspended } : {}),
        ...(nextMsgCursors ? { messageCursorById: nextMsgCursors } : {}),
        ...resyncPatch,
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
                ? { ...withParts(m, (parts) => settleParts(parts, m.content, ev.partialContent, effectiveTs)), content: ev.partialContent, deliveryState: 'cancelled' as const, ...(ev.isSteered ? { isSteered: true } : {}), updatedAt: Math.max(m.updatedAt, effectiveTs) }
                : m,
            ),
          )
        : state.messagesBySession;
      const nextMsgCursors = recordMessageCursors(state.messageCursorById, [ev.assistantMessageId], eventSeq);
      const resyncPatch = removeResyncSessionId(state, ev.sessionId);
      let nextSuspended: Record<string, SessionSuspensionSummary> | undefined;
      if (state.suspendedBySession) {
        const rest = deleteOwnRecordEntry(state.suspendedBySession, ev.sessionId);
        if (Object.keys(rest).length > 0) nextSuspended = rest;
      }
      const { suspendedBySession: _prevSus, needsResync: _prevNeedsResync, resyncSessionIds: _prevResyncSessions, ...baseState } = state;
      return {
        ...baseState,
        sessions: endTurn(state.sessions, ev.sessionId, ev.turnId, effectiveTs),
        messagesBySession: nextMessagesBySession,
        ...(nextSuspended ? { suspendedBySession: nextSuspended } : {}),
        ...(nextMsgCursors ? { messageCursorById: nextMsgCursors } : {}),
        ...resyncPatch,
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
                    ...withParts(m, (parts) => settleParts(parts, m.content, undefined, effectiveTs)),
                    error: ev.error,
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
      const resyncPatch = removeResyncSessionId(state, ev.sessionId);
      let nextSuspended: Record<string, SessionSuspensionSummary> | undefined;
      if (state.suspendedBySession) {
        const rest = deleteOwnRecordEntry(state.suspendedBySession, ev.sessionId);
        if (Object.keys(rest).length > 0) nextSuspended = rest;
      }
      const { suspendedBySession: _prevSus, needsResync: _prevNeedsResync, resyncSessionIds: _prevResyncSessions, ...baseState } = state;
      return {
        ...baseState,
        sessions: endTurn(state.sessions, ev.sessionId, ev.turnId, effectiveTs),
        messagesBySession: nextMessagesBySession,
        ...(nextSuspended ? { suspendedBySession: nextSuspended } : {}),
        ...(nextMsgCursors ? { messageCursorById: nextMsgCursors } : {}),
        ...resyncPatch,
      };
    }
    case 'turn.suspended': {
      const suspendedAt = typeof ev.at === 'number' && Number.isFinite(ev.at) ? ev.at : effectiveTs;
      const summary: SessionSuspensionSummary = {
        suspensionId: ev.suspensionId,
        reason: ev.reason,
        ...(ev.wakeAt !== undefined ? { wakeAt: ev.wakeAt } : {}),
        ...(ev.signalName !== undefined ? { signalName: ev.signalName } : {}),
        suspendedAt,
      };
      return {
        ...state,
        sessions: changeSession(state.sessions, ev.sessionId, (s) => (s.status === 'closed' ? s
          : { ...s, status: 'suspended', activeTurnId: null, updatedAt: effectiveTs })),
        suspendedBySession: setOwnRecordEntry(state.suspendedBySession, ev.sessionId, summary),
      };
    }
    case 'turn.resumed': {
      let nextSuspended: Record<string, SessionSuspensionSummary> | undefined;
      if (state.suspendedBySession) {
        const rest = deleteOwnRecordEntry(state.suspendedBySession, ev.sessionId);
        if (Object.keys(rest).length > 0) nextSuspended = rest;
      }
      const { suspendedBySession: _prevSus, ...baseState } = state;
      return {
        ...baseState,
        // The turn that goes on starts by itself after this.
        sessions: changeSession(state.sessions, ev.sessionId, (s) => ({
          ...s,
          status: s.status === 'closed' ? s.status : s.activeTurnId ? 'running' : 'idle',
          updatedAt: effectiveTs,
        })),
        ...(nextSuspended ? { suspendedBySession: nextSuspended } : {}),
      };
    }
    case 'signal.delivered': {
      const deliveredAt = typeof ev.at === 'number' && Number.isFinite(ev.at) ? ev.at : effectiveTs;
      const summary: SessionSignalSummary = {
        signalId: ev.signalId,
        signalName: ev.signalName,
        ...(ev.idempotencyKey !== undefined ? { idempotencyKey: ev.idempotencyKey } : {}),
        at: deliveredAt,
      };
      return {
        ...state,
        lastSignalBySession: setOwnRecordEntry(state.lastSignalBySession, ev.sessionId, summary),
      };
    }
    case 'secret_prompt.requested': {
      const cleanPrompt = sanitizeSecretPromptRecord(ev.prompt);
      if (cleanPrompt.status !== 'pending') {
        return {
          ...state,
          pendingSecretPrompts: state.pendingSecretPrompts.filter((p) => p.id !== cleanPrompt.id),
        };
      }
      return {
        ...state,
        pendingSecretPrompts: upsertById(state.pendingSecretPrompts, cleanPrompt),
      };
    }
    case 'secret_prompt.resolved': {
      const nextPrompts = state.pendingSecretPrompts.filter((p) => p.id !== ev.promptId);
      if (nextPrompts.length === state.pendingSecretPrompts.length) return state;
      return {
        ...state,
        pendingSecretPrompts: nextPrompts,
      };
    }
    case 'approval.requested':
      return {
        ...state,
        approvals: upsertById(state.approvals, ev.approval),
        // Only a card of the running turn holds the session, as the daemon keeps it.
        sessions: changeSession(state.sessions, ev.approval.sessionId, (s) => (s.activeTurnId !== ev.approval.turnId || isAtRest(s) ? s
          : { ...s, status: 'waiting_approval', updatedAt: effectiveTs })),
      };
    case 'approval.resolved': {
      const remaining = state.approvals.filter((a) => a.id !== ev.approval.id);
      return {
        ...state,
        approvals: remaining,
        sessions: changeSession(state.sessions, ev.approval.sessionId, (s) => (
          s.status !== 'waiting_approval' || remaining.some((a) => a.sessionId === s.id && a.turnId === s.activeTurnId) ? s
            : { ...s, status: s.activeTurnId ? 'running' : 'idle', updatedAt: effectiveTs })),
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
      return { ...state, fleet: agentRows(upsertById(state.fleet, ev.node)) };
    case 'fleet.removed':
      return { ...state, fleet: state.fleet.filter((n) => n.id !== ev.nodeId) };
    case 'preview.updated':
      return { ...state, previews: ev.targets };
    case 'pty.output': {
      if (!options?.trackPtyOutputInState) {
        return state;
      }
      const prev = getOwn(state.ptyOutputById, ev.ptyId) ?? '';
      const next = lastChars(prev + ev.chunk, 64 * 1024);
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
      if (!options?.trackPtyOutputInState && !hasOwn(state.ptyOutputById, ev.ptyId) && !hasOwn(state.ptyTotalLenById, ev.ptyId)) {
        return state;
      }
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
    case 'settings.program_servers':
      return { ...state, programServers: ev.programServers };
    case 'settings.program_accounts':
      return { ...state, programAccounts: ev.programAccounts };
    case 'settings.driver_statuses':
      return { ...state, drivers: ev.drivers };
    case 'settings.failed_modules':
      return { ...state, failedModules: ev.failedModules };
    case 'service.ending':
      return { ...state, endsAfter: ev.waitsFor };
    default: {
      // Of the events that are only told, and of those of later versions, just what plugins show is kept.
      const before = state.pluginScreen ?? NOTHING_SHOWN;
      const pluginScreen = pluginScreenAfter(before, ev);
      return pluginScreen === before ? state : { ...state, pluginScreen };
    }
  }
}
