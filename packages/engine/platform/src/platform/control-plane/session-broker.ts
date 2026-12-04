import type { NativeConversationTurnPermit } from '../workflow/work-ledger/native-intake-client.js';
import type { Page } from '@goodvibes/engine/errors';
import { withChannelExecutionMode, type ChannelIntake } from '../channel-profiles/install-inbound-intake.js';
import type { ChannelProfileDefaults } from '../channel-profiles/types.js';
import type { GatePresetName } from '../gate/presets.js';
import type { PersistentStore } from '../state/persistent-store.js';
import type { Durable } from '../state/operation.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import type { RouteBindingManager } from '../channels/index.js';
import type { ConversationGateConfigReader } from '../agents/conversation-gate.js';
import type { RevisionSource } from '../utils/revision.js';
import type {
  SharedSessionCompletion,
  SharedSessionContinuationRunner,
  SharedSessionInputRecord,
  SharedSessionSurfaceReplyBinder,
} from './session-intents.js';
import type {
  CreateSharedSessionInput,
  EnsureSharedSessionInput,
  FindSharedSessionOptions,
  ListSharedSessionsOptions,
  RegisterSharedSessionInput,
  SharedSessionExternalFactsProvider,
  SharedSessionMessage,
  SharedSessionRecord,
  SharedSessionRegisterResult,
  SharedSessionSubmission,
  SteerSharedSessionMessageInput,
  SubmitSharedSessionMessageInput,
} from './session-types.js';
import type {
  SharedSessionAgentStatusProvider,
  SharedSessionEventPublisher,
  SharedSessionMessageSender,
  SharedSessionStoreSnapshot,
} from './session-broker-helpers.js';
import type { SetAsideSessionEntry } from './session-broker-store.js';
import type { DelegatedSessionInputBinding, DelegatedSessionSubmission } from './session-broker-delegated.js';
import { SessionBrokerCore } from './session-broker-core.js';
import {
  bindChannelExecutionMode,
  closeSession,
  countBusySessions,
  createSessionRecord,
  deleteSession,
  detachParticipant,
  ensureSession,
  findPreferredSession,
  findSessionForAgent,
  gcSweepBroker,
  getSession,
  listSessions,
  rebindRoute,
  registerSession,
  registrantOf,
  reopenSession,
  retireBrokerAbandonedSurfaceInputs,
  setChannelExecutionMode,
  startBroker,
  stopBroker,
} from './session-broker-lifecycle.js';
import {
  appendCompanionMessage,
  appendSystemMessage,
  cancelInput,
  failInput,
  followUpMessage,
  getInputsPage,
  getInputsSince,
  markInputDelivered,
  reserveNativeTurnInput,
  settleNativeTurnInput,
  steerMessage,
  submitDelegatedMessage,
  submitMessage,
} from './session-broker-delivery.js';
import {
  beginSpawn,
  bindAgent,
  completeAgent,
  holdForCapacity,
  listOwedChannelReplies,
  markChannelReplyOwed,
  scheduleCapacityDrain,
  settleChannelReply,
  waitForCapacityIdle,
} from './session-broker-execution.js';

export { ARRIVAL_INTENT_KEY } from './session-broker-core.js';

export class SharedSessionBroker {
  private readonly core: SessionBrokerCore;
  /** The file this broker serves from, or null for an injected store. Boot folds/sweeps must NAME it, never re-derive it, see daemon/daemon-session-store-boot.ts. */
  readonly storePath: string | null;

  /** @param config idleEmptyMs (empty-session idle, default 10m), idleLongMs (default
   * 24h), deletionRetentionMs (closed-session delete age, default Infinity = retain). */
  constructor(config: {
    readonly store?: PersistentStore<SharedSessionStoreSnapshot> | undefined;
    readonly storePath?: string | undefined;
    readonly routeBindings: RouteBindingManager;
    readonly agentStatusProvider: SharedSessionAgentStatusProvider;
    readonly messageSender: SharedSessionMessageSender;
    readonly idleEmptyMs?: number | undefined;
    readonly idleLongMs?: number | undefined;
    readonly deletionRetentionMs?: number | undefined;
    /** Reads `conversationGate.*` so an inbound channel message is not handed to a running agent behind the gate's back; absent falls back to the gate's defaults, which gate every channel surface. */
    readonly conversationGateConfig?: ConversationGateConfigReader | undefined;
  }) {
    this.core = new SessionBrokerCore(config, {
      onGcSweep: () => { this.gcSweep(); },
      onScheduleCapacityDrain: () => { scheduleCapacityDrain(this.core); },
    });
    this.storePath = this.core.storePath;
  }

  /** Liveness for turns running outside this broker (see session-broker-gc.ts's isExternallyLive). Set post-construction: the answering subsystem takes this broker as its spine. */
  /** Sessions, their messages and inputs as a revision source. This broker is the only writer of its store. */
  get revisionSource(): RevisionSource { return this.core.revisionSource; }

  setExternalLivenessProbe(probe: ((session: SharedSessionRecord) => boolean) | null): void {
    this.core.externalLivenessProbe = probe;
  }

  /**
   * Install the owner of the title, message count and times of the sessions of
   * one kind this broker only mirrors (companion chats, hosted sessions). Every
   * read (listSessions, getSession, findPreferredSession, and the search built
   * on listSessions) shows the owner's facts; the stored record keeps the title
   * it was registered with for a reader without the owner. Null removes it.
   */
  setExternalFacts(kind: 'companion-chat' | 'hosted', provider: SharedSessionExternalFactsProvider | null): void {
    if (provider === null) this.core.externalFacts.delete(kind);
    else this.core.externalFacts.set(kind, provider);
  }

  /** Set by the subsystem that runs turns this broker cannot see, so countBusySessions includes them. */
  setExternalTurnCounter(counter: (() => number) | null): void {
    this.core.externalTurnCounter = counter;
  }

  setEventPublisher(publisher: SharedSessionEventPublisher | null): void {
    this.core.eventPublisher = publisher;
  }

  /**
   * Returns the number of sessions that currently have a pending input
   * (i.e. pendingInputCount > 0), plus turns running outside these records
   * (setExternalTurnCounter). A working-directory move waits until it is 0,
   * and memory consolidation runs only then. An owner that cannot count its
   * turns throws through: an unknown count is never read as idle.
   */
  countBusySessions(): number {
    return countBusySessions(this.core);
  }

  /**
   * Gracefully stop the broker by clearing the GC interval, tearing down bus
   * subscriptions, and persisting state. Call from DaemonServer.stop().
   */
  async stop(): Promise<void> {
    return stopBroker(this.core);
  }

  /**
   * Wire the broker to a RuntimeEventBus so agent terminal events automatically
   * reconcile session inputs and task state.
   *
   * Call once after both the broker and the bus are constructed. Returns an
   * unsubscribe function that tears down the subscriptions.
   *
   * @param bus - The active RuntimeEventBus.
   * @param sessionResolver - Maps agentId -> sessionId for the active session.
   *   Return `null` when the agent is not associated with a shared session.
   */
  attachRuntimeBus(
    bus: RuntimeEventBus,
    sessionResolver: (agentId: string) => string | null,
  ): () => void {
    return this.core.runtimeBusBridge.attach(
      bus,
      sessionResolver,
      (sessionId, agentId, body, metadata) => this.completeAgent(sessionId, agentId, body, metadata),
    );
  }

  setContinuationRunner(runner: SharedSessionContinuationRunner | null): void {
    this.core.continuationRunner = runner === null ? null
      : input => withChannelExecutionMode(this, input.sessionId, () => runner(input));
    // Messages a previous run accepted while the fleet was full start now.
    if (runner !== null) scheduleCapacityDrain(this.core);
  }

  /**
   * Keep a message that could not start because every agent slot is taken.
   * The row stays `queued` (marked, so the mark survives a restart) and is
   * started when an agent ends, in arrival order. Returns `held` the first
   * time, `already` when it was waiting, null when the row is not a queued
   * input of this session.
   */
  async holdForCapacity(sessionId: string, inputId: string, arrivalIntent?: string): Promise<'held' | 'already' | null> {
    return holdForCapacity(this.core, sessionId, inputId, arrivalIntent);
  }

  /**
   * Start the messages that wait to start: a fleet slot was freed (the agent
   * manager's onFleetSlotReleased), or a refused update handover reopened the
   * daemon's admission.
   */
  startWaitingMessages(): void {
    scheduleCapacityDrain(this.core);
  }

  /**
   * Resolves once no start of waiting messages is scheduled or running: every
   * message that was waiting for a free agent (after a restart, a continuation
   * runner set, an agent's end) has been started or found still waiting.
   * Costs nothing when nothing is waiting.
   */
  async idle(): Promise<void> {
    return waitForCapacityIdle(this.core);
  }

  /**
   * Give the broker its channel intake. From then on a message from a channel
   * surface is attributed to its sender and its channel profile's permission
   * mode is written with the session it creates, in the same save, before the
   * message is stored. Null removes it.
   */
  setChannelIntake(intake: ChannelIntake | null): void {
    this.core.channelIntake = intake;
  }

  /** The channel profile that applies to an agent spawned for `session`, or null. */
  channelProfileForSession(session: Pick<SharedSessionRecord, 'id' | 'participants'>): ChannelProfileDefaults | null {
    return this.core.channelIntake?.profileForSession(session) ?? null;
  }

  /** Host composition binds a channel default once, after trusted profile resolution. */
  async bindChannelExecutionMode(sessionId: string, mode: GatePresetName): Promise<void> {
    return bindChannelExecutionMode(this.core, sessionId, mode);
  }

  /** The authenticated session-mode endpoint updates the existing host-owned binding. */
  async setChannelExecutionMode(sessionId: string, mode: GatePresetName): Promise<void> {
    return setChannelExecutionMode(this.core, sessionId, mode);
  }

  /**
   * Install the hook that routes an agent's answer back to the channel the
   * message arrived on. See SharedSessionSurfaceReplyBinder, the broker
   * announces every (agent, surface-originated input) pairing through it, so a
   * host wires the reply path once instead of per adapter.
   */
  setSurfaceReplyBinder(binder: SharedSessionSurfaceReplyBinder | null): void {
    this.core.surfaceReplyBinder = binder;
  }

  /**
   * Install the question "will this agent's answer still be sent to a
   * channel?": a completion stored while it says yes marks the channel rows
   * `owed` in the same save, so the send that follows needs no write of its own
   * before it starts (see markChannelReplyOwed).
   */
  setChannelReplyOwedProbe(probe: ((agentId: string) => boolean) | null): void {
    this.core.channelReplyOwedProbe = probe;
  }

  /**
   * Install the path for a one-line unsolicited message to a route's channel,
   * distinct from the reply binder above, which pairs an AGENT's answer with a
   * conversation. Today's only caller is the route-binding healing in
   * session-broker-intent.ts, telling a chat its conversation moved.
   */
  setSurfaceNoticeSender(sender: ((routeId: string, text: string) => void) | null): void {
    this.core.surfaceNoticeSender = sender;
  }

  /**
   * Install the rule that says whether a channel sender is someone the channel
   * admits who is not its owner. Such a message is never handed to a running
   * agent as a directive: it starts a guest's turn of its own.
   */
  setGuestSenderRule(rule: ((surfaceKind: string, userId: string | undefined) => boolean) | null): void {
    this.core.guestSender = rule;
  }

  async start(): Promise<void> {
    return startBroker(this.core);
  }

  /** The session whose active agent this is, for routing that agent's events: one pass, no sort or copy. */
  findSessionForAgent(agentId: string): string | null {
    return findSessionForAgent(this.core, agentId);
  }

  listSessions(limit = 100, options: ListSharedSessionsOptions = {}): SharedSessionRecord[] {
    return listSessions(this.core, limit, options);
  }

  getSession(sessionId: string): SharedSessionRecord | null {
    return getSession(this.core, sessionId);
  }

  /**
   * The principal that registered a session (session-broker-sessions.ts `sessionRegistrant`): the one kept when it was
   * made, this machine's programs' (the operator token's principal) for one kept before that was recorded; undefined
   * for a session this daemon does not hold.
   */
  registrantOf(sessionId: string): string | undefined {
    return registrantOf(this.core, sessionId);
  }

  async findPreferredSession(options: FindSharedSessionOptions = {}): Promise<SharedSessionRecord | null> {
    return findPreferredSession(this.core, options);
  }

  async ensureSession(input: EnsureSharedSessionInput = {}): Promise<SharedSessionRecord> {
    return ensureSession(this.core, input);
  }

  /** Idempotent register/heartbeat; a brand-new session is born ALREADY
   * surface-managed (avoids a create-then-patch race where a concurrent steer
   * sees active-but-not-yet-managed and hits the executor path). */
  async register(input: RegisterSharedSessionInput): Promise<SharedSessionRegisterResult> {
    return registerSession(this.core, input);
  }

  getMessages(sessionId: string, limit = 100, offset = 0): SharedSessionMessage[] {
    return this.core.getMessages(sessionId, limit, offset);
  }

  getInputs(sessionId: string, limit = 100): SharedSessionInputRecord[] {
    return this.core.getInputs(sessionId, limit);
  }

  async createSession(input: CreateSharedSessionInput = {}): Promise<SharedSessionRecord> {
    return createSessionRecord(this.core, input, undefined);
  }

  async closeSession(sessionId: string): Promise<SharedSessionRecord | null> {
    return closeSession(this.core, sessionId);
  }

  async reopenSession(sessionId: string): Promise<SharedSessionRecord | null> {
    return reopenSession(this.core, sessionId);
  }

  /**
   * Permanently remove a shared session record and its queued messages/inputs
   * from the home-scoped store (see CHANGELOG 1.0.0: a real hard-delete verb, distinct from
   * `closeSession`, closed sessions are HISTORY and are never touched by this
   * path unless explicitly asked). Requires the session to already be closed:
   * deleting a still-active session returns `'active'` so the caller can
   * surface an honest 409 (close it, then delete) rather than yanking a
   * record out from under a live participant/agent. An unknown OR
   * already-deleted id returns `'not-found'`, delete is not a 200-noop; a
   * second delete of the same id is an honest 404 at the route layer.
   *
   * Emits `session-deleted` on the same `session-update` wire channel as
   * close/reopen/detach so subscribers drop the row live.
   */
  async deleteSession(sessionId: string): Promise<'deleted' | 'not-found' | 'active'> {
    return deleteSession(this.core, sessionId);
  }

  /**
   * Detach a surface's participant + route binding without closing or killing the
   * session ("detach != close != kill"). Emits `session-detached`. Idempotent:
   * unknown session -> null (404); closed session or no matching participant ->
   * returned unchanged (a closed session emits no updates, so "stop receiving
   * updates" is already satisfied). See the module helper `detachSharedSessionParticipant`.
   */
  async detachParticipant(sessionId: string, surfaceId: string): Promise<SharedSessionRecord | null> {
    return detachParticipant(this.core, sessionId, surfaceId);
  }

  /**
   * Record that an agent is about to be started for this session, so a message
   * that arrives before it is bound queues behind it instead of starting a
   * second agent. Returns the release for a start that ends without an agent;
   * `bindAgent` ends the claim itself, and a claim nothing ends lapses.
   */
  beginSpawn(sessionId: string): () => void {
    return beginSpawn(this.core, sessionId);
  }

  /**
   * Make `agentId` the session's active agent and claim the input it was
   * started for: exactly `inputId` when given, else the oldest queued input. A
   * closed session is returned unchanged, it takes no new agent.
   * `foldedInputIds` are earlier queued messages the same agent answers
   * (requests folded into one agreed proposal): each is claimed for the agent
   * and settles with it, while the reply is announced once, for `inputId`.
   */
  async bindAgent(sessionId: string, agentId: string, inputId?: string, foldedInputIds: readonly string[] = []): Promise<SharedSessionRecord | null> {
    return bindAgent(this.core, sessionId, agentId, inputId, foldedInputIds);
  }

  /**
   * Resolves once the input row is on disk, also when the message was a repeat
   * of one already recorded (its provider message id) whose write is still
   * syncing: the result may acknowledge the message to its sender.
   */
  async submitMessage(input: SubmitSharedSessionMessageInput): Promise<Durable<SharedSessionSubmission>> {
    return submitMessage(this.core, input);
  }

  /** Host-private, synchronous original-source binding before message publication.
   * Supply a safe placeholder body only; original text belongs to the source owner. */
  async submitDelegatedMessage(
    input: SubmitSharedSessionMessageInput,
    onQueued: (input: SharedSessionInputRecord) => DelegatedSessionInputBinding,
  ): Promise<DelegatedSessionSubmission> {
    return submitDelegatedMessage(this.core, input, onQueued);
  }

  async steerMessage(input: SteerSharedSessionMessageInput): Promise<Durable<SharedSessionSubmission>> {
    return steerMessage(this.core, input);
  }

  async followUpMessage(input: SubmitSharedSessionMessageInput): Promise<Durable<SharedSessionSubmission>> {
    return followUpMessage(this.core, input);
  }

  async appendSystemMessage(sessionId: string, body: string, metadata: Record<string, unknown> = {}): Promise<SharedSessionMessage | null> {
    return appendSystemMessage(this.core, sessionId, body, metadata);
  }

  /**
   * Persist a companion follow-up message to the shared session message log
   * without spawning an agent. Called by the companion main-chat send path
   * (kind='message') so that GET /api/sessions/:id/messages surfaces the message
   * and TUI subscribers can render it.
   */
  async appendCompanionMessage(
    sessionId: string,
    input: {
      readonly messageId: string;
      readonly body: string;
      readonly timestamp: number;
      readonly source: string;
      readonly metadata?: Readonly<Record<string, unknown>> | undefined;
    },
  ): Promise<Durable<SharedSessionMessage> | null> {
    return appendCompanionMessage(this.core, sessionId, input);
  }

  /**
   * Store an agent's answer and settle the inputs it answered. With
   * `channelReplyOwed`, the caller sends the answer to the channel next: the
   * settled channel rows say the answer is owed until `settleChannelReply`.
   */
  async completeAgent(
    sessionId: string,
    agentId: string,
    body: string,
    metadata: Record<string, unknown> = {},
    options: { readonly channelReplyOwed?: boolean } = {},
  ): Promise<SharedSessionCompletion | null> {
    return completeAgent(this.core, sessionId, agentId, body, metadata, options);
  }

  /**
   * The answer an agent owed a channel was handed to it (accepted or not): its
   * channel rows say so on disk, so a report of the same answer repeated after
   * a restart does not send it again. Writes only when a row changed.
   */
  async settleChannelReply(sessionId: string, agentId: string, routeId?: string): Promise<void> {
    return settleChannelReply(this.core, sessionId, agentId, routeId);
  }

  /**
   * Before an agent's answer is sent to its channel: the channel rows say
   * `owed` on disk, so a daemon that dies while the send is in flight sends it
   * again after its restart (listOwedChannelReplies). Waits for a completion
   * of the same agent being stored now; writes only when a row was not
   * already marked (a completion stored with the probe saying yes marked it).
   */
  async markChannelReplyOwed(sessionId: string, agentId: string): Promise<void> {
    return markChannelReplyOwed(this.core, sessionId, agentId);
  }

  /**
   * Channel answers stored and owed but never marked sent: the daemon stopped
   * while their send was in flight, or before it began. Read once at start-up
   * from the sessions already in memory (every active session and every one
   * with work or a channel send owed, which start loads and memory pressure
   * never releases); no session history is loaded for it. Each entry carries
   * the stored answer, the newest message of that agent.
   */
  listOwedChannelReplies(only?: { readonly sessionId: string; readonly agentId: string }): Array<{ readonly sessionId: string; readonly agentId: string; readonly routeId: string; readonly task: string; readonly body: string }> {
    return listOwedChannelReplies(this.core, only);
  }

  /**
   * Cancel a queued input. Any other row is returned unchanged and no event is
   * published, so subscribers never see a cancel that did not happen; the
   * route answers that case with 409 and the row's actual state.
   */
  async cancelInput(sessionId: string, inputId: string): Promise<SharedSessionInputRecord | null> {
    return cancelInput(this.core, sessionId, inputId);
  }

  async rebindRoute(bindingId: string, sessionId: string): Promise<SharedSessionRecord | null> {
    return rebindRoute(this.core, bindingId, sessionId);
  }

  /** Stored entries this build could not read at the last start, by id and why; they stay on disk untouched. */
  unreadableEntries(): readonly SetAsideSessionEntry[] {
    return this.core.unreadableEntries();
  }

  /**
   * Be told after sessions, messages or inputs change (every published update
   * and every persisted write), so a read model can refresh instead of polling.
   * The listener carries no payload: read the sessions again. Returns the unsubscribe.
   */
  subscribe(listener: () => void): () => void {
    return this.core.subscribe(listener);
  }

  /** Host-private native reservation. Never queues into the legacy retry/spawn path. */
  async reserveNativeTurnInput(sessionId: string, permit: NativeConversationTurnPermit): Promise<SharedSessionInputRecord> {
    return reserveNativeTurnInput(this.core, sessionId, permit);
  }

  /** Settle only the exact native reservation after its actual owned lifetime drains. */
  async settleNativeTurnInput(
    sessionId: string,
    inputId: string,
    permit: NativeConversationTurnPermit,
    state: 'completed' | 'cancelled' | 'failed',
  ): Promise<SharedSessionInputRecord> {
    return settleNativeTurnInput(this.core, sessionId, inputId, permit, state);
  }

  /**
   * The inputs matching `state`/`since`, oldest first: every match without
   * `limit`, the oldest `limit` with it. A reader that pages (a live surface on
   * the wire) uses {@link SharedSessionBroker.getInputsPage}, which also says whether more remain.
   */
  getInputsSince(
    sessionId: string,
    options: { readonly state?: SharedSessionInputRecord['state'] | undefined; readonly since?: number | undefined; readonly limit?: number | undefined } = {},
  ): SharedSessionInputRecord[] {
    return getInputsSince(this.core, sessionId, options);
  }

  /** One page of a live surface's collection read (see the module helper `filterSessionInputsSince`). */
  getInputsPage(
    sessionId: string,
    options: { readonly state?: SharedSessionInputRecord['state'] | undefined; readonly since?: number | undefined; readonly limit?: number | undefined } = {},
  ): Page<SharedSessionInputRecord> {
    return getInputsPage(this.core, sessionId, options);
  }

  /** A live surface reports a collected input delivered (`consumed:false`) or
   * consumed/completed (`consumed:true`), optionally naming the agent answering it.
   * Lifecycle, the agent pairing and the events live in `applySurfaceInputDelivery`. */
  async markInputDelivered(
    sessionId: string,
    inputId: string,
    options: {
      readonly consumed?: boolean | undefined;
      readonly agentId?: string | undefined;
      readonly claim?: boolean | undefined;
      readonly surfaceInstance?: string | undefined;
      /**
       * The claim token of a surface reporting over the wire (null: it sent none). With `claim`, a number renews
       * the caller's claim; with any other report it must be the input's current claim epoch. Undefined for the
       * daemon's own in-process reports, which no surface claim fences.
       */
      readonly claimEpoch?: number | null | undefined;
      readonly beforeApply?: (() => void) | undefined;
    } = {},
  ): Promise<SharedSessionInputRecord | null> {
    return markInputDelivered(this.core, sessionId, inputId, options);
  }

  /**
   * A surface reports a collected input it could not act on.
   *
   * The counterpart to `markInputDelivered(consumed: true)`, and the reason
   * that call is not the only terminal one: a surface that collected an input
   * and then failed to hand it to its loop used to mark it completed anyway,
   * which is a record saying the owner's message was answered when nothing
   * received it. This moves it to `failed` with the reason attached, so the
   * lifecycle event says what happened and the record can be read afterwards.
   */
  async failInput(sessionId: string, inputId: string, error: string): Promise<SharedSessionInputRecord | null> {
    return failInput(this.core, sessionId, inputId, error);
  }

  /** Retained in-memory record count (sessions + message/input bucket entries), for MemoryGovernor visibility. */
  retainedRecordCount(): number {
    return this.core.retainedRecordCount();
  }

  /**
   * Under memory pressure: closed sessions' history leaves memory (it stays
   * on disk and loads again when asked for). `floor` releases what has been
   * idle for the usual window, `flush` all of it. Nothing durable is deleted.
   */
  trimRetained(level: 'floor' | 'flush'): void {
    this.core.trimRetained(level);
  }

  /**
   * Fail inputs queued for a surface once no surface is left heartbeating the
   * session. Surfaces re-register after a daemon restart, so nothing is judged
   * until one freshness window has passed since this broker loaded.
   */
  async retireAbandonedSurfaceInputs(now: number = Date.now()): Promise<SharedSessionInputRecord[]> {
    return retireBrokerAbandonedSurfaceInputs(this.core, now);
  }

  /** Periodic sweep: idle-close active sessions and (only under a finite retention
   * window) delete closed ones. Full policy lives in the module helper `sweepSharedSessions`. */
  private gcSweep(): void {
    gcSweepBroker(this.core);
  }
}
