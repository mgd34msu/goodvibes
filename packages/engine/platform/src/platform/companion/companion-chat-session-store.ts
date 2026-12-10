/**
 * companion-chat-session-store.ts
 *
 * In-memory session map, message ownership (`#ownedMessages`), lazy transcript
 * loading/settlement, disk saving/flushing, GC sweeping, hard removal, and
 * pending-reply bookkeeping for CompanionChatManager.
 */

import { randomUUID } from 'node:crypto';
import type { NativeDataWriteOwner } from '../runtime/native-reader-compatibility.js';
import type { ConversationManager } from '../core/conversation.js';
import { readTurnFailure } from '../core/turn-failure.js';
import { clearExposure } from '../security/conversation-exposure.js';
import { forgetFileWriter } from '../state/file-cache.js';
import { forgetAutonomousInvocationSession } from '../core/orchestrator-tool-runtime.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import type {
  CompanionChatMessage,
  CompanionChatSession,
  CompanionChatTranscriptChangedEvent,
} from './companion-chat-types.js';
import type { CompanionChatArtifactStore } from './companion-chat-attachments.js';
import {
  CompanionChatPersistence,
  defaultSessionsDir,
} from './companion-chat-persistence.js';
import {
  DAEMON_STOPPED_REASON,
  rebuildConversation,
} from './companion-chat-history.js';
import { chatFileWriter } from './companion-chat-turn-execution.js';
import { planCompanionSweep } from './companion-chat-gc.js';
import {
  DEFAULT_CLOSED_MEMORY_GRACE_MS,
  DEFAULT_IDLE_ACTIVE_MS,
  DEFAULT_IDLE_EMPTY_MS,
  assertEffortPublication as assertSessionEffortPublication,
  chatClosedRefusal,
  companionChatContentScope,
  saveFailedRefusal,
  serviceStoppingRefusal,
  type CompanionChatEventPublisher,
  type CompanionChatManagerConfig,
  type CompanionChatReplyResult,
  type InternalSession,
  type PendingReply,
} from './companion-chat-manager-state.js';

export class CompanionChatSessionStore {
  readonly #ownedMessages = new WeakSet<CompanionChatMessage>();
  readonly sessions = new Map<string, InternalSession>();
  readonly pendingReplies = new Map<string, PendingReply>();
  readonly activeWork = new Set<Promise<unknown>>();
  /** True once dispose() ran, lets a cancelled turn report stoppedBy 'shutdown' honestly. */
  disposed = false;

  readonly persistence: CompanionChatPersistence | null;
  readonly eventPublisher: CompanionChatEventPublisher;
  readonly artifactStore: CompanionChatArtifactStore | null;
  readonly nativeDataWriter: NativeDataWriteOwner | undefined;
  readonly idleActiveMs: number;
  readonly idleEmptyMs: number;
  readonly closedMemoryGraceMs: number;
  readonly closedRetention: () => number | undefined;

  constructor(config: CompanionChatManagerConfig) {
    this.eventPublisher = config.eventPublisher;
    this.artifactStore = config.artifactStore ?? null;
    this.nativeDataWriter = config.nativeDataWriter;
    this.idleActiveMs = config.idleActiveMs ?? DEFAULT_IDLE_ACTIVE_MS;
    this.idleEmptyMs = config.idleEmptyMs ?? DEFAULT_IDLE_EMPTY_MS;
    this.closedMemoryGraceMs = config.closedSessionMemoryGraceMs ?? DEFAULT_CLOSED_MEMORY_GRACE_MS;
    const retention = config.closedSessionRetentionMs;
    this.closedRetention = typeof retention === 'function' ? retention : () => retention;

    // Persistence
    // Default is false, most callers (tests, downstream consumers) get the
    // safe no-write default. The daemon opts into persistence explicitly via
    // persist: true in facade-composition. When sessionsDir is omitted, derive
    // the root from the INJECTED home so an isolated-home daemon stays inside it.
    const persist = config.persist === true;
    this.persistence = persist
      ? new CompanionChatPersistence(config.sessionsDir ?? defaultSessionsDir(config.homeDirectory))
      : null;
  }

  assertAvailable(): void {
    if (this.disposed) throw serviceStoppingRefusal();
  }

  /** Look up an active (open) session or throw the closed/not-found machine codes. */
  requireOpenSession(sessionId: string): InternalSession {
    this.assertAvailable();
    const session = this.sessions.get(sessionId);
    if (!session) {
      throw Object.assign(new Error(`Session not found: ${sessionId}`), { code: 'SESSION_NOT_FOUND', status: 404 });
    }
    if (session.meta.status === 'closed') throw chatClosedRefusal('This chat is closed.');
    return session;
  }

  assertEffortPublication(effort: string | null | undefined): void {
    assertSessionEffortPublication(effort, this.persistence !== null, this.nativeDataWriter);
  }

  normalizeMessage(message: CompanionChatMessage): CompanionChatMessage {
    if (this.#ownedMessages.has(message)) return message;
    const owned = Object.freeze({
      ...message,
      attachments: message.attachments ?? [],
      // Disk/caller revisions are not proof of this owner's current source.
      contentRevision: randomUUID(),
    });
    this.#ownedMessages.add(owned);
    return owned;
  }

  /**
   * The chat's transcript, read from disk when it is not in memory. Reading it
   * also settles what a previous daemon run left unfinished: a queued send
   * (the queue lived in memory) is marked unanswered, and a reply the daemon
   * stopped in is recorded as a failed reply.
   */
  transcript(session: InternalSession): CompanionChatMessage[] {
    if (session.messages) return session.messages;
    if (!this.persistence) return (session.messages = []);
    const loaded = this.persistence.loadTranscript(session.meta.id);
    // A message saved with its sender's key carries that key (it is echoed on every read).
    const keyOf = new Map([...loaded.clientMessageIds].map(([key, id]) => [id, key] as const));
    const messages = loaded.messages.map((message) => {
      const key = message.clientMessageId === undefined ? keyOf.get(message.id) : undefined;
      return this.normalizeMessage(key === undefined ? message : { ...message, clientMessageId: key });
    });
    session.messages = messages;
    // The keys senders gave their messages, read back from the lines that saved them.
    if (loaded.clientMessageIds.size > 0) {
      const accepted = (session.clientMessageIds ??= new Map());
      for (const [key, id] of loaded.clientMessageIds) if (!accepted.has(key)) accepted.set(key, id);
    }
    const changed: CompanionChatMessage[] = [];
    for (const [index, message] of messages.entries()) {
      if (message.role !== 'user' || message.deliveryState !== 'queued') continue;
      const unanswered = this.normalizeMessage({ ...message, deliveryState: 'unanswered' });
      messages[index] = unanswered;
      changed.push(unanswered);
    }
    const stoppedIn = this.unfinishedReplyAfterLoad(session, messages, loaded.lastTurn);
    if (stoppedIn) {
      const failed = this.normalizeMessage({
        id: randomUUID(),
        sessionId: session.meta.id,
        role: 'assistant',
        content: '',
        attachments: [],
        createdAt: Date.now(),
        inReplyTo: stoppedIn,
        deliveryState: 'failed',
        failureReason: readTurnFailure({ turnId: '', error: DAEMON_STOPPED_REASON, stopReason: 'unexpected_error' }),
      });
      messages.push(failed);
      changed.push(failed);
    }
    // The count and the last activity are the transcript's: a summary behind it is corrected in memory and written when it is next saved.
    const lastAt = messages.reduce((latest, message) => Math.max(latest, message.createdAt), session.meta.updatedAt);
    if (messages.length !== session.meta.messageCount || lastAt !== session.meta.updatedAt) {
      session.meta = { ...session.meta, messageCount: messages.length, updatedAt: lastAt };
      session.countBehind = true;
    }
    if (changed.length > 0) this.saveInBackground(session, changed, false);
    return messages;
  }

  /** The user message whose reply a previous daemon run was writing when it stopped, if any. */
  private unfinishedReplyAfterLoad(
    session: InternalSession,
    messages: readonly CompanionChatMessage[],
    lastTurn: { readonly userMessageId: string; readonly phase: 'started' | 'ended' } | undefined,
  ): string | undefined {
    const answered = (id: string): boolean => messages.some((m) => m.role === 'assistant' && m.inReplyTo === id);
    if (lastTurn) {
      return lastTurn.phase === 'started' && !answered(lastTurn.userMessageId) && messages.some((m) => m.id === lastTurn.userMessageId)
        ? lastTurn.userMessageId
        : undefined;
    }
    // Chats saved before turns were marked: an active chat that ends in a
    // delivered question with no reply was cut off.
    if (session.meta.status !== 'active') return undefined;
    const last = [...messages].reverse().find((m) => m.supersededAt === undefined);
    return last?.role === 'user' && last.deliveryState === undefined && !answered(last.id) ? last.id : undefined;
  }

  /** The chat's model-facing history, rebuilt from the transcript when it is not in memory. */
  async ensureConversation(session: InternalSession, answering: string): Promise<ConversationManager> {
    if (session.conversation) return session.conversation;
    const rebuilt = await rebuildConversation(this.transcript(session), answering, this.artifactStore);
    session.conversation ??= rebuilt;
    return session.conversation;
  }

  /**
   * Whether this chat's files may be written: a chat that was deleted writes
   * nothing, so a turn or send still finishing for it never creates its
   * transcript again as a file no chat lists.
   */
  persists(session: InternalSession): boolean {
    return this.persistence !== null && this.sessions.get(session.meta.id) === session;
  }

  markTurn(session: InternalSession, userMessageId: string, phase: 'started' | 'ended'): void {
    if (!this.persistence || !this.persists(session)) return;
    try {
      this.persistence.markTurn(session.meta.id, { userMessageId, phase, at: Date.now() });
    } catch (error) {
      logger.warn('[companion-chat] recording a turn boundary failed', { sessionId: session.meta.id, error: summarizeError(error) });
    }
  }

  /** Whether the reply to this question is still owed to storage. */
  replyUnsaved(session: InternalSession, userMessageId: string): boolean {
    const unsaved = session.unsaved;
    if (!unsaved?.size) return false;
    return this.transcript(session).some((message) => message.inReplyTo === userMessageId && unsaved.has(message.id));
  }

  /**
   * Add a reply the turn produced to the transcript and save it. One terminal
   * record per reply id: a second end for a reply already recorded (a publish
   * that threw after the completed reply was stored, then the error path) is
   * refused and changes nothing. Returns whether the reply was written to the
   * store (false when it was refused, or kept in memory because the write failed).
   */
  recordReply(session: InternalSession, message: CompanionChatMessage): boolean {
    const transcript = this.transcript(session);
    if (transcript.some((existing) => existing.id === message.id)) {
      logger.warn('[companion-chat] a reply already recorded was not recorded a second time', { sessionId: session.meta.id, messageId: message.id, deliveryState: message.deliveryState ?? 'complete' });
      return false;
    }
    const owned = this.normalizeMessage(message);
    transcript.push(owned);
    session.lastActivityAt = owned.createdAt;
    session.meta = { ...session.meta, messageCount: transcript.length, updatedAt: owned.createdAt };
    session.countBehind = true;
    return this.saveInBackground(session, [owned], false);
  }

  /**
   * Tell every reader of the chat's event stream that its transcript changed
   * outside a turn (`companion-chat.transcript.changed`), so another open
   * client reads it again by itself. Same audience as the turn frames.
   */
  publishTranscriptChanged(sessionId: string, change: CompanionChatTranscriptChangedEvent['change'], messageIds: readonly string[]): void {
    const event: CompanionChatTranscriptChangedEvent = { type: 'transcript.changed', sessionId, change, messageIds };
    this.eventPublisher.publishEvent(`companion-chat.${event.type}`, event, { clientIdPrefix: `companion-chat:${sessionId}:` });
  }

  /**
   * Periodic GC sweep. Deletion authority is SPLIT (charter: closed sessions are
   * HISTORY): evict-memory drops an idle or long-closed chat's transcript and
   * history from memory (summary and files kept; both come back on demand);
   * delete-persistent removes the files ONLY under an explicit finite retention
   * window (default retains indefinitely, see {@link planCompanionSweep}).
   */
  gcSweep(): void {
    const now = Date.now();
    const closedRetentionMs = this.closedRetention();
    for (const [id, session] of this.sessions) {
      const action = planCompanionSweep(
        {
          status: session.meta.status,
          closedAt: session.meta.closedAt,
          lastActivityAt: session.lastActivityAt,
          hasReplayInMemory: session.conversation !== null || (this.persistence !== null && session.messages !== null),
          isEmpty: session.meta.messageCount === 0,
        },
        {
          now,
          idleActiveMs: this.idleActiveMs,
          idleEmptyMs: this.idleEmptyMs,
          closedMemoryGraceMs: this.closedMemoryGraceMs,
          closedRetentionMs,
        },
      );

      switch (action.kind) {
        case 'evict-memory':
          // A long reply, a send still being prepared or saved, queued work or a change not yet saved keeps the chat in memory.
          if (session.activeTurn || session.preparingTurns || session.acceptingSends || session.pendingTurns?.length || session.unsaved?.size || session.metaUnsaved) break;
          // The summary catches up with the transcript once, as the chat leaves memory; a failed write keeps it in memory.
          if (session.countBehind) {
            this.saveInBackground(session, [], true);
            if (session.metaUnsaved) break;
          }
          session.conversation = null;
          if (this.persistence) {
            session.messages = null;
            this.persistence.release(id);
          }
          break;
        case 'delete-persistent':
          void this.hardRemove(id).catch((error: unknown) => {
            logger.warn('[companion-chat] session delete failed', {
              sessionId: id,
              error: summarizeError(error),
            });
          });
          break;
        case 'retain':
          break;
      }
    }
  }

  /**
   * Hard-remove a session's persisted files and in-memory record. The ONE
   * removal code path, shared by deleteSession and the GC 'delete-persistent'
   * action. Never fork this.
   */
  async hardRemove(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    this.sessions.delete(sessionId);
    try {
      await this.persistence?.delete(sessionId);
    } catch (error) {
      // The file is still on disk, so the chat must stay known: otherwise it is
      // gone from the API, back after a restart, and the delete cannot be retried.
      if (session && !this.sessions.has(sessionId)) this.sessions.set(sessionId, session);
      throw error;
    }
    // What the chat had read from outside goes with its record (security/conversation-exposure.ts), deleted or swept.
    clearExposure(companionChatContentScope(sessionId));
    // Who last wrote each file is told only of a writer that exists: the deleted chat's entries go with it.
    forgetFileWriter(chatFileWriter(sessionId));
    // And the identities of its tool calls (core/orchestrator-tool-runtime.ts): two Maps per chat otherwise kept for ever.
    forgetAutonomousInvocationSession(sessionId);
    if (session?.harnessSession) {
      const harness = session.harnessSession;
      session.harnessSession = null;
      session.harnessSessionId = null;
      session.harnessSessionModel = undefined;
      await harness.stop().catch(() => {});
    }
  }

  /**
   * Resolves once everything this chat saved is on disk. A change still owed
   * from an earlier failed save is written first; when that fails again the
   * call rejects with the refusal that says so.
   */
  async flushSession(sessionId: string): Promise<void> {
    const session = this.sessions.get(sessionId);
    if (session && (session.unsaved?.size || session.metaUnsaved)) {
      this.saveInBackground(session, [], false);
      if (session.unsaved?.size || session.metaUnsaved) throw saveFailedRefusal(session.saveError);
    }
    await this.persistence?.flush();
  }

  // ---------------------------------------------------------------------------
  // Saving. A change a request makes is saved before it takes effect, and a
  // failed save refuses that request only. A change a turn makes (a reply, a
  // delivery state) is already in memory when it is saved; if that save fails
  // the change is kept and written by the chat's next save. Each save is one
  // appended line per message plus, when the summary changed, one small
  // document: its cost does not grow with the chat.
  // ---------------------------------------------------------------------------

  /** Write the chat's changes now, or refuse the request that made them. */
  saveForRequest(
    session: InternalSession,
    changed: readonly CompanionChatMessage[],
    meta: CompanionChatSession | undefined,
    clientKeys?: ReadonlyMap<string, string>,
  ): void {
    if (!this.persistence) return;
    try {
      this.write(session, changed, meta, clientKeys);
    } catch (error) {
      logger.warn('[companion-chat] saving a chat change failed; the request was refused', { sessionId: session.meta.id, error: summarizeError(error) });
      throw saveFailedRefusal(error);
    }
  }

  /** Write changes already in memory; a failure is kept for the chat's next save. Returns whether the write was made. */
  saveInBackground(session: InternalSession, changed: readonly CompanionChatMessage[], metaChanged: boolean): boolean {
    if (!this.persists(session)) return false;
    try {
      this.write(session, changed, metaChanged || session.metaUnsaved ? session.meta : undefined);
      return true;
    } catch (error) {
      logger.warn('[companion-chat] saving a chat change failed; the next change of this chat writes it', { sessionId: session.meta.id, error: summarizeError(error) });
      const unsaved = (session.unsaved ??= new Set());
      for (const message of changed) unsaved.add(message.id);
      if (metaChanged) session.metaUnsaved = true;
      session.saveError = error;
      return false;
    }
  }

  /** `clientKeys` (message id -> the sender's key) puts each key on the line of its message. */
  private write(
    session: InternalSession,
    changed: readonly CompanionChatMessage[],
    meta: CompanionChatSession | undefined,
    clientKeys?: ReadonlyMap<string, string>,
  ): void {
    const persistence = this.persistence;
    if (!persistence) return;
    const owed = session.unsaved?.size && session.messages
      ? session.messages.filter((message) => session.unsaved!.has(message.id) && !changed.includes(message))
      : [];
    const summary = meta ?? (session.metaUnsaved ? session.meta : undefined);
    if (summary) {
      this.assertEffortPublication(summary.reasoningEffort);
      persistence.writeMeta(summary);
    }
    persistence.appendMessages(summary?.id ?? session.meta.id, [...owed, ...changed], clientKeys);
    delete session.unsaved;
    delete session.saveError;
    session.metaUnsaved = false;
    // A summary written from memory carries the current count and time.
    if (summary) delete session.countBehind;
  }

  /**
   * Queued sends whose turn can no longer start (the chat closed, or the
   * service is going away): answer every waiter with an error instead of
   * leaving it pending forever, and move each from `queued` to the terminal
   * `unanswered` in the transcript so nothing keeps showing a message as
   * waiting for a turn that will never run.
   */
  abandonQueuedTurns(session: InternalSession, reason: string): void {
    for (const entry of session.pendingTurns?.splice(0) ?? []) {
      this.resolvePendingReply(entry.userMessageId, { messageId: entry.userMessageId, error: reason });
    }
    const messages = session.messages;
    if (!messages) return;
    const changed: CompanionChatMessage[] = [];
    for (const [index, message] of messages.entries()) {
      if (message.role !== 'user' || message.deliveryState !== 'queued') continue;
      const unanswered = this.normalizeMessage({ ...message, deliveryState: 'unanswered' });
      messages[index] = unanswered;
      changed.push(unanswered);
    }
    if (changed.length > 0) this.saveInBackground(session, changed, false);
  }

  resolvePendingReply(messageId: string, result: CompanionChatReplyResult): void {
    const pending = this.pendingReplies.get(messageId);
    if (!pending) return;
    this.pendingReplies.delete(messageId);
    clearTimeout(pending.timeout);
    pending.resolve(result);
  }
}
