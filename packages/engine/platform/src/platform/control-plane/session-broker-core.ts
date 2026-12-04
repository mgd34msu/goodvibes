import { logger } from '../utils/logger.js';
import { summarizeError } from '../utils/error-display.js';
import { sessionsActive } from '../runtime/metrics.js';
import type { ChannelIntake } from '../channel-profiles/install-inbound-intake.js';
import type { PersistentStore } from '../state/persistent-store.js';
import type { RouteBindingManager } from '../channels/index.js';
import type { AutomationRouteBinding } from '../automation/routes.js';
import type { ConversationGateConfigReader } from '../agents/conversation-gate.js';
import { FenceIssuer, type Fence } from '../utils/owner-fence.js';
import { revisionSource, type RevisionSource } from '../utils/revision.js';
import {
  isDelegatedSessionInput,
  type SharedSessionContinuationRunner,
  type SharedSessionInputRecord,
  type SharedSessionSurfaceReplyBinder,
  type SharedSessionSurfaceReplyBinding,
} from './session-intents.js';
import type {
  SharedSessionExternalFactsProvider,
  SharedSessionMessage,
  SharedSessionRecord,
  SubmitSharedSessionMessageInput,
} from './session-types.js';
import type {
  SharedSessionAgentStatusProvider,
  SharedSessionEventPublisher,
  SharedSessionMessageSender,
  SharedSessionStoreSnapshot,
} from './session-broker-helpers.js';
import {
  SessionBrokerFileStorage,
  SessionBrokerSnapshotStorage,
  withLoggedFacts,
  type SessionBrokerStateView,
  type SessionBrokerStorage,
  type SetAsideSessionEntry,
} from './session-broker-store.js';
import {
  countOwedChannelReplies,
  refreshPendingInputCount,
  touchSharedSession,
} from './session-broker-inputs.js';
import {
  buildSharedSessionContinuationTask,
  listSharedSessionMessages,
} from './session-broker-messages.js';
import { SharedSessionRuntimeBusBridge } from './session-broker-runtime-bus.js';
import { PROVIDER_MESSAGE_KEY_FIELD, type ProviderMessageClaim } from './session-broker-intent.js';

/** Closed sessions are history, so the stored transcript is never trimmed. */
export const MAX_PERSISTED_MESSAGES = Infinity;
/** How long a closed session's history stays in memory after it was last needed. */
export const CLOSED_HISTORY_IDLE_MS = 10 * 60 * 1000;
/** Most recent messages put into one continuation prompt; the stored transcript is untouched. */
export const MAX_CONTINUATION_MESSAGES = 100;
/**
 * Default retention for CLOSED sessions (HISTORY): `POSITIVE_INFINITY` = retain
 * indefinitely, so the GC sweep NEVER deletes a closed session. A finite value
 * (constructor `deletionRetentionMs`) is the opt-in deletion authority. Memory
 * is separate: a closed session's messages and inputs leave memory once it has
 * been idle (on a store that keeps one log per session) and load again when asked for.
 */
export const SESSION_DELETION_RETENTION_MS = Number.POSITIVE_INFINITY;
/** How long a started-but-unbound agent holds back a session's other messages if nothing ends the claim. */
export const SPAWN_IN_FLIGHT_MS = 30_000;
/** Input metadata marking a message that waits for a free agent; it survives a restart with the row. */
export const WAITING_FOR_CAPACITY_KEY = 'waitingForCapacitySince';
/**
 * Input metadata keeping what the message was read as on arrival (`work`,
 * `conversation` or `unsure`) while it waits for a free agent, so starting it
 * later acts on that reading instead of reading the message again.
 */
export const ARRIVAL_INTENT_KEY = 'arrivalIntent';

/** What an attach can change that a client shows: who takes part, through which routes, under which title. Seen-times are left out. */
export function attachedFacts(session: SharedSessionRecord): string {
  return JSON.stringify([
    session.title,
    session.routeIds,
    session.participants.map(({ lastSeenAt: _seen, ...participant }) => participant),
  ]);
}

/**
 * Every session, message and input change replaces a map entry (records are
 * rebuilt, buckets set back after a push), so counting set, delete and clear
 * counts every change, and the key says which session the next write covers.
 */
export class TrackedMap<V> extends Map<string, V> {
  constructor(private readonly changed: (sessionId: string | null) => void) { super(); }
  override set(key: string, value: V): this { this.changed(key); return super.set(key, value); }
  override delete(key: string): boolean { const removed = super.delete(key); if (removed) this.changed(key); return removed; }
  override clear(): void { if (this.size > 0) this.changed(null); super.clear(); }
  /** Change the entry without counting it as a change (loading or unloading history). */
  quietSet(key: string, value: V): void { Map.prototype.set.call(this, key, value); }
  quietDelete(key: string): void { Map.prototype.delete.call(this, key); }
  /** The entry if it is in memory, without loading it. */
  peek(key: string): V | undefined { return Map.prototype.get.call(this, key) as V | undefined; }
}

/** A session's messages or inputs: read through `get`/`has`, a deferred session's history loads first. */
export class SessionBucketMap<V> extends TrackedMap<V> {
  constructor(changed: (sessionId: string | null) => void, private readonly miss: (sessionId: string) => void) { super(changed); }
  override get(key: string): V | undefined { if (!super.has(key)) this.miss(key); return super.get(key); }
  override has(key: string): boolean { if (!super.has(key)) this.miss(key); return super.has(key); }
}

export interface SessionBrokerCoreConfig {
  readonly store?: PersistentStore<SharedSessionStoreSnapshot> | undefined;
  readonly storePath?: string | undefined;
  readonly routeBindings: RouteBindingManager;
  readonly agentStatusProvider: SharedSessionAgentStatusProvider;
  readonly messageSender: SharedSessionMessageSender;
  readonly idleEmptyMs?: number | undefined;
  readonly idleLongMs?: number | undefined;
  readonly deletionRetentionMs?: number | undefined;
  readonly conversationGateConfig?: ConversationGateConfigReader | undefined;
}

export interface SessionBrokerCoreCallbacks {
  readonly onGcSweep: () => void;
  readonly onScheduleCapacityDrain: () => void;
}

/**
 * Shared state, storage coordination, deferred history paging, change fanout,
 * and low-level lookup helpers owned by one `SharedSessionBroker`.
 */
export class SessionBrokerCore {
  readonly storage: SessionBrokerStorage;
  /** The file this broker serves from, or null for an injected store. Boot folds/sweeps must NAME it, never re-derive it, see daemon/daemon-session-store-boot.ts. */
  readonly storePath: string | null;
  readonly routeBindings: RouteBindingManager;
  readonly agentStatusProvider: SharedSessionAgentStatusProvider;
  readonly messageSender: SharedSessionMessageSender;
  readonly conversationGateConfig: ConversationGateConfigReader | undefined;
  /** Default idle threshold for zero-message sessions (ms). */
  readonly idleEmptyMs: number;
  /** Default idle threshold for sessions with content (ms). */
  readonly idleLongMs: number;
  /** Retention window (ms since closedAt) for CLOSED sessions; Infinity = retain forever. */
  readonly deletionRetentionMs: number;
  readonly onGcSweep: () => void;
  readonly onScheduleCapacityDrain: () => void;

  #revision = 0;
  readonly #revisionSource = revisionSource('shared sessions', () => this.#revision);
  /** Sessions whose record, messages or inputs changed since the last write. */
  readonly changed = new Set<string>();
  private readonly noteChange = (sessionId: string | null): void => {
    this.#revision++;
    if (sessionId !== null) this.changed.add(sessionId);
  };
  readonly sessions = new TrackedMap<SharedSessionRecord>(this.noteChange);
  readonly messages = new SessionBucketMap<SharedSessionMessage[]>(this.noteChange, (id) => this.loadDeferredHistory(id));
  readonly inputs = new SessionBucketMap<SharedSessionInputRecord[]>(this.noteChange, (id) => this.loadDeferredHistory(id));
  /**
   * Each session's close fence, made on first use. `closeSession` moves its epoch, so input admitted against the
   * open session is refused at the point it would be recorded (session-broker-intent.ts). One integer per session.
   */
  readonly closeFences = new Map<string, FenceIssuer>();
  /** Sessions whose messages and inputs are on disk only; they load on first use. */
  readonly deferred = new Set<string>();
  /** When each closed session's loaded history was last asked for. */
  readonly historyTouchedAt = new Map<string, number>();
  setAside: readonly SetAsideSessionEntry[] = [];
  /** The boot orphan sweep waits one heartbeat window, so surfaces that outlived a restart re-register first. */
  bootSweepDone = false;
  readonly runtimeBusBridge = new SharedSessionRuntimeBusBridge();
  readonly changeListeners = new Set<() => void>();
  /** provider message key -> the input that holds it; built from the persisted rows on first use. */
  providerMessageIndex: Map<string, { sessionId: string; inputId: string }> | null = null;
  eventPublisher: SharedSessionEventPublisher | null = null;
  continuationRunner: SharedSessionContinuationRunner | null = null;
  surfaceReplyBinder: SharedSessionSurfaceReplyBinder | null = null;
  /** Whether a channel send of this agent's answer is still to come; its completion then writes the rows `owed` in the same save. */
  channelReplyOwedProbe: ((agentId: string) => boolean) | null = null;
  /** Completions being stored, by agent: a channel send of the answer waits for its save. */
  readonly completionsInFlight = new Map<string, Promise<unknown>>();
  /** Sender attribution and channel profiles for channel messages; set by host composition. */
  channelIntake: ChannelIntake | null = null;
  surfaceNoticeSender: ((routeId: string, text: string) => void) | null = null;
  guestSender: ((surfaceKind: string, userId: string | undefined) => boolean) | null = null;
  loaded = false;
  /** One load at a time: a second early caller must not clear maps the first already filled. */
  loading: Promise<void> | null = null;
  /** Follow-ups a continuation run is already handling, so a second completion does not start another. */
  readonly followUpsRunning = new Set<string>();
  /** Sessions with an agent being started: session id to the time the claim lapses if nothing ends it. */
  readonly spawnsInFlight = new Map<string, number>();
  /**
   * Messages accepted while every agent slot was taken, oldest first: input id
   * to session id. Each row stays `queued` and is started, in this order, when
   * an agent ends; the transport that delivered it has already been answered.
   */
  readonly capacityWaiting = new Map<string, string>();
  capacityDrain: Promise<void> | null = null;
  capacityDrainAgain = false;
  /** Drains started whose run has not ended; `idle()` waits on them. */
  readonly capacityDrainsPending = new Set<Promise<void>>();
  /** Tail of the work queued per route or session key; see `serialized`. */
  readonly serialChains = new Map<string, Promise<void>>();
  gcInterval: ReturnType<typeof setInterval> | null = null;
  loadedAt = 0;
  externalLivenessProbe: ((session: SharedSessionRecord) => boolean) | null = null;
  /** Reads title and message facts of a companion chat or hosted session from the manager that owns it, by session kind. */
  readonly externalFacts = new Map<'companion-chat' | 'hosted', SharedSessionExternalFactsProvider>();
  /** Turns running outside this broker's records (hosted sessions), counted by their owner. */
  externalTurnCounter: (() => number) | null = null;

  constructor(config: SessionBrokerCoreConfig, callbacks: SessionBrokerCoreCallbacks) {
    if (!config.store && !config.storePath) throw new Error('SharedSessionBroker requires an explicit store or storePath.');
    this.storage = config.store
      ? new SessionBrokerSnapshotStorage(config.store)
      : new SessionBrokerFileStorage(config.storePath as string);
    this.storePath = this.storage.path; // null for an injected store: it has no file, and nothing may guess one for it
    this.routeBindings = config.routeBindings;
    this.agentStatusProvider = config.agentStatusProvider;
    this.messageSender = config.messageSender;
    this.idleEmptyMs = config.idleEmptyMs ?? 10 * 60 * 1000;  // 10 min
    this.idleLongMs = config.idleLongMs ?? 24 * 60 * 60 * 1000; // 24 h
    this.deletionRetentionMs = config.deletionRetentionMs ?? SESSION_DELETION_RETENTION_MS;
    this.conversationGateConfig = config.conversationGateConfig;
    this.onGcSweep = callbacks.onGcSweep;
    this.onScheduleCapacityDrain = callbacks.onScheduleCapacityDrain;
  }

  /** Sessions, their messages and inputs as a revision source. This broker is the only writer of its store. */
  get revisionSource(): RevisionSource { return this.#revisionSource; }

  sessionFence(sessionId: string): Fence {
    let issuer = this.closeFences.get(sessionId);
    if (issuer === undefined) { issuer = new FenceIssuer(`session ${sessionId}`); this.closeFences.set(sessionId, issuer); }
    return issuer.peek();
  }

  /** Run `work` after everything already queued under `key`; a different key never waits. */
  async serialized<T>(key: string | null, work: () => Promise<T>): Promise<T> {
    if (key === null) return work();
    const previous = this.serialChains.get(key) ?? Promise.resolve();
    const current = previous.then(work);
    const tail = current.then(() => undefined, () => undefined);
    this.serialChains.set(key, tail);
    try {
      return await current;
    } finally {
      if (this.serialChains.get(key) === tail) this.serialChains.delete(key);
    }
  }

  updateActiveSessionsGauge(): void {
    let active = 0;
    for (const session of this.sessions.values()) if (session.status === 'active') active += 1;
    sessionsActive.set(active);
  }

  withExternalFacts(session: SharedSessionRecord): SharedSessionRecord {
    if (session.kind !== 'companion-chat' && session.kind !== 'hosted') return session;
    const facts = this.externalFacts.get(session.kind)?.(session) ?? null;
    if (facts === null) return session;
    return {
      ...session,
      title: facts.title.length > 0 ? facts.title : session.title,
      messageCount: facts.messageCount,
      lastMessageAt: facts.lastMessageAt ?? session.lastMessageAt,
      updatedAt: Math.max(session.updatedAt, facts.updatedAt),
    };
  }

  getMessages(sessionId: string, limit = 100, offset = 0): SharedSessionMessage[] {
    return listSharedSessionMessages(this.messageStore(), sessionId, limit, offset);
  }

  getInputs(sessionId: string, limit = 100): SharedSessionInputRecord[] {
    const bucket = this.inputs.get(sessionId) ?? [];
    return bucket.slice(-Math.max(1, limit));
  }

  hasSpawnInFlight(sessionId: string): boolean {
    const claim = this.spawnsInFlight.get(sessionId);
    if (claim === undefined) return false;
    if (claim > Date.now()) return true;
    this.spawnsInFlight.delete(sessionId);
    return false;
  }

  resolveActiveAgentId(session: SharedSessionRecord): string | undefined {
    if (!session.activeAgentId) return undefined;
    const agent = this.agentStatusProvider.getStatus(session.activeAgentId);
    if (!agent) return undefined;
    return agent.status === 'pending' || agent.status === 'running' ? agent.id : undefined;
  }

  async resolveBinding(input: SubmitSharedSessionMessageInput): Promise<AutomationRouteBinding | null> {
    if (input.routeId) {
      return this.routeBindings.getBinding(input.routeId) ?? null;
    }
    if (!input.externalId) return null;
    return this.routeBindings.resolve(input.surfaceKind, input.externalId, input.threadId) ?? null;
  }

  providerMessageIndexed(): Map<string, { sessionId: string; inputId: string }> {
    if (this.providerMessageIndex) return this.providerMessageIndex;
    const index = new Map<string, { sessionId: string; inputId: string }>();
    for (const [sessionId, rows] of this.inputs) {
      for (const row of rows) {
        const key = row.metadata[PROVIDER_MESSAGE_KEY_FIELD];
        if (typeof key === 'string') index.set(key, { sessionId, inputId: row.id });
      }
    }
    this.providerMessageIndex = index;
    return index;
  }

  /**
   * What an earlier delivery of this provider message already did, rebuilt
   * from the stored rows so it holds across a restart. The broker owns the
   * claim from the first submit: a row in any state but `failed` is that
   * message, answered or on its way (`held`). A failed row, or a spawn row
   * left queued past the start window (its start never came), is retried with
   * the user message already stored, so the transcript never holds it twice.
   */
  findProviderMessage(key: string): ProviderMessageClaim | null {
    const index = this.providerMessageIndexed();
    const held = index.get(key);
    if (!held) return null;
    const session = this.sessions.get(held.sessionId);
    const row = this.inputs.get(held.sessionId)?.find((entry) => entry.id === held.inputId);
    if (!session || !row) { index.delete(key); return null; }
    const stored = this.messages.get(held.sessionId)?.find((entry) => entry.id === row.causationId);
    // A message waiting for a free agent is held, not stalled: a redelivery must not start it twice.
    const stalled = row.state === 'queued' && row.intent === 'submit' && !isDelegatedSessionInput(row)
      && Date.now() - row.updatedAt >= SPAWN_IN_FLIGHT_MS && !this.hasSpawnInFlight(held.sessionId)
      && !this.capacityWaiting.has(row.id);
    if ((row.state === 'failed' || stalled) && stored && session.status === 'active') {
      return { kind: 'retry', sessionId: held.sessionId, userMessage: stored, ...(stalled ? { input: row } : {}) };
    }
    if (row.state === 'failed') return null;
    const userMessage: SharedSessionMessage = stored ?? {
      id: row.causationId ?? row.id,
      sessionId: held.sessionId,
      role: 'user',
      body: row.body,
      createdAt: row.createdAt,
      metadata: {},
    };
    return {
      kind: 'held',
      submission: {
        session,
        userMessage,
        ...(row.routeId ? { routeBinding: this.routeBindings.getBinding(row.routeId) } : {}),
        input: row,
        intent: row.intent,
        mode: 'continued-live',
        state: row.state,
        ...(row.activeAgentId ? { activeAgentId: row.activeAgentId } : {}),
        created: false,
        duplicate: true,
      },
    };
  }

  buildContinuationTask(sessionId: string): string {
    return buildSharedSessionContinuationTask({
      session: this.sessions.get(sessionId) ?? null,
      messages: this.getMessages(sessionId, MAX_CONTINUATION_MESSAGES),
      fallbackSessionId: sessionId,
    });
  }

  /**
   * Write what changed since the last write: on the daemon's store an appended
   * line per message or input change and an index rewrite only when a listed
   * field moved; a heartbeat writes nothing. Resolves once it is on disk.
   */
  async persist(durable = false): Promise<void> {
    await this.storage.write(this.stateView(), this.changed, durable);
    this.notifyChanged();
  }

  stateView(): SessionBrokerStateView {
    return {
      sessions: this.sessions,
      peekMessages: (sessionId) => this.messages.peek(sessionId),
      peekInputs: (sessionId) => this.inputs.peek(sessionId),
      messages: this.messages,
      inputs: this.inputs,
    };
  }

  /** Bring a deferred session's messages and inputs into memory (first use after start or after it left memory). */
  loadDeferredHistory(sessionId: string): void {
    if (!this.deferred.delete(sessionId)) return;
    const record = this.sessions.peek(sessionId);
    if (!record) return;
    const history = this.storage.loadSession(sessionId);
    if (history.messages.length > 0) this.messages.quietSet(sessionId, history.messages);
    if (history.inputs.length > 0) this.inputs.quietSet(sessionId, history.inputs);
    this.sessions.quietSet(sessionId, withLoggedFacts(record, history.messages, history.inputs));
    this.historyTouchedAt.set(sessionId, Date.now());
    if (this.providerMessageIndex) {
      for (const row of history.inputs) {
        const key = row.metadata[PROVIDER_MESSAGE_KEY_FIELD];
        if (typeof key === 'string') this.providerMessageIndex.set(key, { sessionId, inputId: row.id });
      }
    }
  }

  /**
   * Let closed sessions' history leave memory once nothing has asked for it
   * for a while (or at once under memory pressure). It stays on disk and
   * loads again on the next read. Only on a store with one log per session.
   */
  releaseClosedHistory(idleMs: number): number {
    if (!this.storage.defersSessions) return 0;
    const now = Date.now();
    let released = 0;
    for (const [sessionId, session] of this.sessions) {
      if (session.status !== 'closed' || session.pendingInputCount > 0 || this.changed.has(sessionId)) continue;
      if (this.deferred.has(sessionId)) continue;
      // A channel answer still owed its send keeps the history in memory, where the resend reads it.
      if (countOwedChannelReplies(this.inputs.peek(sessionId) ?? []) > 0) continue;
      if (now - (this.historyTouchedAt.get(sessionId) ?? session.updatedAt) < idleMs) continue;
      this.messages.quietDelete(sessionId);
      this.inputs.quietDelete(sessionId);
      this.storage.unload(sessionId);
      this.deferred.add(sessionId);
      this.historyTouchedAt.delete(sessionId);
      released += 1;
    }
    return released;
  }

  /** Stored entries this build could not read at the last start, by id and why; they stay on disk untouched. */
  unreadableEntries(): readonly SetAsideSessionEntry[] {
    return this.setAside;
  }

  subscribe(listener: () => void): () => void {
    this.changeListeners.add(listener);
    return () => { this.changeListeners.delete(listener); };
  }

  notifyChanged(): void {
    for (const listener of [...this.changeListeners]) {
      try { listener(); } catch (error) {
        logger.warn('[session-broker] change listener failed', { error: error instanceof Error ? error.message : String(error) });
      }
    }
  }

  publishUpdate(event: string, payload: unknown): void {
    this.eventPublisher?.('session-update', { event, payload, createdAt: Date.now() });
    this.notifyChanged();
  }

  publishInputLifecycleEvent(event: string, input: SharedSessionInputRecord, extra: Record<string, unknown> = {}): void {
    this.publishUpdate(event, {
      sessionId: input.sessionId,
      inputId: input.id,
      intent: input.intent,
      state: input.state,
      correlationId: input.correlationId,
      causationId: input.causationId ?? null,
      ...(input.error ? { error: input.error } : {}),
      ...(input.activeAgentId ? { activeAgentId: input.activeAgentId } : {}),
      ...extra,
    });
  }

  announceSurfaceReply(binding: SharedSessionSurfaceReplyBinding): void {
    if (!this.surfaceReplyBinder) return;
    // A local surface (a terminal the operator is sitting at) has no route
    // binding and needs no delivery; only announce something a channel could
    // actually carry.
    if (!binding.routeId && !binding.surfaceKind) return;
    try {
      this.surfaceReplyBinder(binding);
    } catch (error) {
      logger.error('Surface reply binding failed, an answer may not reach its conversation', {
        sessionId: binding.sessionId,
        agentId: binding.agentId,
        bindingId: binding.routeId ?? null,
        surface: binding.surfaceKind ?? null,
        reason: binding.reason,
        error: summarizeError(error),
      });
    }
  }

  sessionInputStore(): {
    sessions: Map<string, SharedSessionRecord>;
    inputs: Map<string, SharedSessionInputRecord[]>;
  } {
    return { sessions: this.sessions, inputs: this.inputs };
  }

  messageStore(): {
    sessions: Map<string, SharedSessionRecord>;
    messages: Map<string, SharedSessionMessage[]>;
  } {
    return { sessions: this.sessions, messages: this.messages };
  }

  touch(sessionId: string): void {
    touchSharedSession(this.sessionInputStore(), sessionId);
  }

  refreshPendingInputCount(sessionId: string): void {
    refreshPendingInputCount(this.sessionInputStore(), sessionId);
  }

  /** Retained in-memory record count (sessions + message/input bucket entries), for MemoryGovernor visibility. */
  retainedRecordCount(): number {
    let total = this.sessions.size;
    for (const bucket of this.messages.values()) total += bucket.length;
    for (const bucket of this.inputs.values()) total += bucket.length;
    return total;
  }

  /**
   * Under memory pressure: closed sessions' history leaves memory (it stays
   * on disk and loads again when asked for). `floor` releases what has been
   * idle for the usual window, `flush` all of it. Nothing durable is deleted.
   */
  trimRetained(level: 'floor' | 'flush'): void {
    this.releaseClosedHistory(level === 'flush' ? 0 : CLOSED_HISTORY_IDLE_MS);
  }
}
