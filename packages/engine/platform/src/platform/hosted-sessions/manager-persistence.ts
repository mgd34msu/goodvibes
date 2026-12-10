/**
 * manager-persistence.ts, disk durability, lifecycle notice publishing, restart
 * reconciliation, transcript history conversion, and session bookkeeping for
 * HostedSessionManager.
 */

import type { GatePresetName } from '../gate/presets.js';
import { assertProviderCompatibleWithHarness, type HostedHarnessSelectionId } from '../harnesses/index.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { HostedSessionAttachments } from './attachments.js';
import { HostedSessionBusyError } from './errors.js';
import type { HostedSessionContractSink } from './session-runtime.js';
import type { HostedSessionLoadReport } from './store.js';
import type {
  HostedSessionHistoryMessage,
  HostedSessionLifecycleEvent,
  HostedSessionRecord,
  HostedSessionUpdatePayload,
} from './types.js';
import {
  HOSTED_SESSION_WIRE_EVENT,
  assertSessionUsable,
  effectivePolicy,
  refreshEffective,
  requireKnown,
  requireLive,
  type HostedSessionManagerState,
  type LiveSession,
} from './manager-types.js';

/** A session that ended cannot be opened again: what it asked the owner is settled, saying why. */
export function settleOwnerQuestions(state: HostedSessionManagerState, record: HostedSessionRecord): void {
  try {
    state.options.ownerQuestions?.settleSession(record.id, `hosted session ${record.id} was ended (${record.terminatedReason ?? 'terminated'})`);
  } catch (error) {
    logger.warn('[hosted-sessions] the owner inbox could not settle an ended session\'s questions; they read as waiting', {
      sessionId: record.id,
      error: summarizeError(error),
    });
  }
}

/**
 * Decide what a record restored from disk becomes.
 *
 * A session that was alive when the process stopped is resumable only when
 * its effective policy says it should have survived. Anything else is
 * terminated with the reason that actually applies.
 */
export function reconcileRestored(
  state: HostedSessionManagerState,
  record: HostedSessionRecord,
): {
  record: HostedSessionRecord;
  terminated: boolean;
  detail: string;
} {
  const at = state.now();
  if (record.status === 'terminated') {
    return { record: { ...record, restoredFromDisk: true }, terminated: false, detail: 'already terminated' };
  }
  const effective = effectivePolicy(state, record.detachPolicy);
  if (effective === 'kill') {
    return {
      record: {
        ...record,
        status: 'terminated',
        terminatedAt: at,
        terminatedReason: 'daemon-shutdown',
        attachedClients: [],
        effectiveDetachPolicy: effective,
        updatedAt: at,
        restoredFromDisk: true,
      },
      terminated: true,
      detail: 'the daemon restarted and this session\'s detach policy is kill',
    };
  }
  return {
    record: {
      ...record,
      status: 'idle',
      attachedClients: [],
      effectiveDetachPolicy: effective,
      updatedAt: at,
      restoredFromDisk: true,
    },
    terminated: false,
    detail: record.status === 'running' ? 'restored idle; its in-flight turn did not survive the restart' : 'restored idle',
  };
}

/**
 * Restore persisted sessions from disk, reconcile them against current policy,
 * and announce every restored or evicted record.
 */
export async function restorePersistedSessions(state: HostedSessionManagerState): Promise<HostedSessionLoadReport> {
  const report = await state.options.store.load(state.now());
  state.lastLoadReport = report;
  for (const persisted of report.restored) {
    const restored = reconcileRestored(state, persisted.record);
    state.sessions.set(restored.record.id, {
      record: restored.record,
      runtime: null,
      lease: null,
      restoredConversation: persisted.conversation,
      attached: new HostedSessionAttachments(persisted.owners ?? []),
      initialization: null, composition: null, parking: null, termination: null,
      ...(persisted.permissionModeChosen === true ? { modeChosen: true as const } : {}),
    });
    if (restored.terminated) {
      // Persist the reconciliation so the next restart does not repeat it.
      await persist(state, restored.record);
      settleOwnerQuestions(state, restored.record);
    }
    const restoredLive = state.sessions.get(restored.record.id);
    if (restoredLive && restored.record.status === 'terminated') releaseTranscript(state, restoredLive);
    publish(state, restored.terminated ? 'hosted-session-terminated' : 'hosted-session-restored', restored.record, {
      detail: restored.detail,
    });
  }
  for (const record of report.evictedLive ?? []) {
    publish(state, 'hosted-session-terminated', record, {
      detail: 'more sessions were stored than hostedSessions.maxSessions allows, and this was the least recently used',
    });
  }
  return report;
}

/** Report rejected, unread, swept, or evicted disk records observed during restore. */
export function logRestoreReport(report: HostedSessionLoadReport): void {
  if (report.rejected.length > 0 || report.unread.length > 0 || report.swept.length > 0 || report.evicted.length > 0) {
    logger.info('[hosted-sessions] restored persisted sessions', {
      restored: report.restored.length,
      rejected: report.rejected.length,
      unread: report.unread.length,
      swept: report.swept.length,
      evicted: report.evicted.length,
      rejectedFiles: report.rejected.map((entry) => `${entry.file}: ${entry.reason}`),
      unreadFiles: report.unread.map((entry) => `${entry.file}: ${entry.reason}`),
    });
  }
}

/** What a session's loop reports about its contracts (session-contracts.ts): the record lists them, and a line said is persisted and announced. */
export function sessionContracts(state: HostedSessionManagerState, sessionId: string): HostedSessionContractSink {
  const change = (update: (record: HostedSessionRecord) => HostedSessionRecord, event: HostedSessionLifecycleEvent, detail: string): void => {
    const live = state.sessions.get(sessionId);
    if (!live || live.record.status === 'terminated') return;
    live.record = update({ ...live.record, updatedAt: state.now() });
    publish(state, event, live.record, { detail });
    void persist(state, live.record);
  };
  return {
    contractIds: () => state.sessions.get(sessionId)?.record.contractIds ?? [],
    started: (contractId) => change((record) => ({ ...record, contractIds: [...record.contractIds, contractId] }), 'hosted-session-contract-started', contractId),
    said: (line) => change((record) => ({ ...record, messageCount: state.sessions.get(sessionId)?.runtime?.conversation.getMessageCount() ?? record.messageCount }), 'hosted-session-contract-notice', line),
  };
}

export async function savePermissionMode(
  state: HostedSessionManagerState,
  sessionId: string,
  permissionMode: GatePresetName,
): Promise<void> {
  const live = requireLive(state, sessionId);
  assertSessionUsable(state, live);
  live.record = { ...live.record, permissionMode, updatedAt: state.now() };
  live.modeChosen = true;
  // An acknowledged mode change must survive restart. Unlike routine history
  // snapshots, failure is returned to the operator rather than logged away.
  await saveDurably(state, live, live.runtime?.conversation.toJSON() ?? live.restoredConversation);
  assertSessionUsable(state, live);
}

export async function saveHarnessSelection(
  state: HostedSessionManagerState,
  sessionId: string,
  harness: HostedHarnessSelectionId,
): Promise<HostedSessionRecord> {
  const previous = state.harnessSelectionWrites.get(sessionId) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(async () => {
    const live = requireLive(state, sessionId);
    assertSessionUsable(state, live);
    if (live.runtime?.isRunning() || live.record.status === 'running') {
      throw new HostedSessionBusyError(sessionId);
    }
    if (live.runtime) {
      await live.runtime.setHarness(harness);
    } else if (harness !== 'native') {
      assertProviderCompatibleWithHarness(harness, live.record.providerId, live.record.modelId);
    }
    const current = requireLive(state, sessionId);
    assertSessionUsable(state, current);
    current.record = { ...current.record, harness, updatedAt: state.now() };
    await saveDurably(state, current, current.runtime?.conversation.toJSON() ?? current.restoredConversation);
    assertSessionUsable(state, current);
    return current.record;
  });
  state.harnessSelectionWrites.set(sessionId, run);
  try {
    return await run;
  } finally {
    if (state.harnessSelectionWrites.get(sessionId) === run) {
      state.harnessSelectionWrites.delete(sessionId);
    }
  }
}

/** A terminated session's transcript is on disk; stop holding it, and stop anything rewriting the file. */
export function releaseTranscript(state: HostedSessionManagerState, live: LiveSession): void {
  live.restoredConversation = null;
  live.released = true;
  state.nativeCheckpoints.delete(live.record.id);
  state.nativeCheckpointWrites.delete(live.record.id);
  state.nativeDurable.delete(live.record.id);
  state.harnessSelectionWrites.delete(live.record.id);
}

export function publish(
  state: HostedSessionManagerState,
  event: HostedSessionLifecycleEvent,
  session: HostedSessionRecord,
  extra?: { readonly clientId?: string | undefined; readonly detail?: string | undefined },
): void {
  const payload: HostedSessionUpdatePayload = {
    event,
    session,
    createdAt: state.now(),
    ...(extra?.clientId === undefined ? {} : { clientId: extra.clientId }),
    ...(extra?.detail === undefined ? {} : { detail: extra.detail }),
  };
  try {
    state.publisher?.publishEvent(HOSTED_SESSION_WIRE_EVENT, payload);
  } catch (error) {
    // Warn, not debug: this channel is the only account of what happened to a
    // session, so a notice that did not go out is a transition nobody saw.
    logger.warn('[hosted-sessions] publishing a lifecycle notice failed', {
      sessionId: session.id,
      error: summarizeError(error),
    });
  }
}

export async function persist(state: HostedSessionManagerState, record: HostedSessionRecord): Promise<void> {
  const live = state.sessions.get(record.id);
  if (live?.released) return;
  const conversation = live?.runtime ? live.runtime.conversation.toJSON() : live?.restoredConversation ?? null;
  try {
    await state.options.store.save(record, conversation, { owners: live?.attached.identifiedOwners(), permissionModeChosen: live?.modeChosen === true });
  } catch (error) {
    const reason = summarizeError(error);
    logger.warn('[hosted-sessions] persisting a session failed; it will not survive a restart', {
      sessionId: record.id,
      error: reason,
    });
    noteSaveOutcome(state, record.id, reason);
    return;
  }
  noteSaveOutcome(state, record.id);
}

/** Save a session's transcript after a change made outside a turn (a rewind, or its undo). */
export async function saveConversation(state: HostedSessionManagerState, sessionId: string): Promise<void> {
  const live = state.sessions.get(sessionId);
  if (!live?.runtime || live.record.status === 'terminated') return;
  live.record = { ...live.record, messageCount: live.runtime.conversation.getMessageCount(), updatedAt: state.now() };
  await persist(state, live.record);
}

/** Tell the host a hosted session's turn completed, before the turn's end is recorded. A host failure never reaches the bus. */
export function noteTurnCompleted(state: HostedSessionManagerState, sessionId: string | undefined, turnId: string): void {
  if (!sessionId || !state.options.conversations || !state.sessions.get(sessionId)?.runtime) return;
  try {
    state.options.conversations.turnCompleted(sessionId, turnId);
  } catch (error) {
    logger.warn('[hosted-sessions] recording a completed turn for rewind failed', { sessionId, turnId, error: summarizeError(error) });
  }
}

/** A save whose failure the caller must see: it is thrown, and kept on the record like any other. */
export async function saveDurably(state: HostedSessionManagerState, live: LiveSession, conversation: unknown): Promise<void> {
  try {
    await state.options.store.save(live.record, conversation, { durable: true, owners: live.attached.identifiedOwners(), permissionModeChosen: live.modeChosen === true });
  } catch (error) {
    noteSaveOutcome(state, live.record.id, summarizeError(error));
    throw error;
  }
  noteSaveOutcome(state, live.record.id);
}

/**
 * Keeps why the latest save failed on the session's record, where its status
 * and every listing show it, and removes it once a save succeeds. The store
 * writes one session's saves in order, so the latest outcome is the true one.
 */
export function noteSaveOutcome(state: HostedSessionManagerState, sessionId: string, failure?: string): void {
  const live = state.sessions.get(sessionId);
  if (!live || live.record.saveError === failure) return;
  if (failure !== undefined) {
    live.record = { ...live.record, saveError: failure };
    return;
  }
  const cleared: { -readonly [K in keyof HostedSessionRecord]: HostedSessionRecord[K] } = { ...live.record };
  delete cleared.saveError;
  live.record = cleared;
}

export function historyOfLive(live: LiveSession): readonly HostedSessionHistoryMessage[] {
  const conversation = live.runtime?.conversation;
  if (conversation) return historyFromMessages(conversation.getMessageSnapshot());
  // Restored from disk and not composed yet: its transcript is the payload it came back with.
  return historyFromConversation(live.restoredConversation);
}

/**
 * A session's record and transcript, live or ended. An ended session's
 * transcript is read from the file the store keeps until
 * `hostedSessions.terminatedRetentionMs` retires it, so its reply stays
 * readable after its last client left, its lease lapsed or the daemon
 * restarted. One file read, only for an ended session.
 */
export async function readSessionHistory(
  state: HostedSessionManagerState,
  sessionId: string,
): Promise<{ readonly session: HostedSessionRecord; readonly history: readonly HostedSessionHistoryMessage[] }> {
  const live = requireKnown(state, sessionId);
  const session = refreshEffective(state, live);
  if (live.runtime || live.restoredConversation) return { session, history: historyOfLive(live) };
  return { session, history: historyFromConversation(await state.options.store.readConversation(sessionId)) };
}

/** One message of a stored or live conversation as a client renders it; anything unreadable is left out. */
export function historyFromMessages(messages: readonly unknown[]): HostedSessionHistoryMessage[] {
  const history: HostedSessionHistoryMessage[] = [];
  for (const entry of messages) {
    if (typeof entry !== 'object' || entry === null) continue;
    const message = entry as { readonly role?: unknown; readonly content?: unknown; readonly toolCalls?: unknown; readonly callId?: unknown; readonly correlationId?: unknown };
    const role = message.role;
    if (role !== 'user' && role !== 'assistant' && role !== 'system' && role !== 'tool') continue;
    const content = typeof message.content === 'string' ? message.content : JSON.stringify(message.content ?? '');
    // The request a user or assistant row belongs to, when its turn was submitted with one.
    const correlation = (role === 'user' || role === 'assistant') && typeof message.correlationId === 'string' && message.correlationId
      ? { correlationId: message.correlationId } : {};
    // A mirror or resumed copy keeps the model's tool history: which calls an
    // assistant turn made and which call each tool result answers.
    if (role === 'assistant' && Array.isArray(message.toolCalls) && message.toolCalls.length > 0) {
      const toolCalls = message.toolCalls.flatMap((call: unknown) => {
        if (typeof call !== 'object' || call === null) return [];
        const { id, name, arguments: args } = call as { readonly id?: unknown; readonly name?: unknown; readonly arguments?: unknown };
        if (typeof id !== 'string' || typeof name !== 'string') return [];
        return [{ id, name, arguments: typeof args === 'object' && args !== null ? args as Readonly<Record<string, unknown>> : {} }];
      });
      history.push({ role, content, toolCalls, ...correlation });
      continue;
    }
    if (role === 'tool' && typeof message.callId === 'string') {
      history.push({ role, content, callId: message.callId });
      continue;
    }
    history.push({ role, content, ...correlation });
  }
  return history;
}

/** The history held in a `ConversationManager.toJSON()` payload; an unknown shape has none. */
export function historyFromConversation(conversation: unknown): HostedSessionHistoryMessage[] {
  if (typeof conversation !== 'object' || conversation === null) return [];
  const messages = (conversation as { readonly messages?: unknown }).messages;
  return Array.isArray(messages) ? historyFromMessages(messages) : [];
}
