/**
 * manager.ts, the hosted-session engine: lifecycle, policy, durability.
 *
 * ── What a hosted session is ───────────────────────────────────────────────
 *
 * The same conversation loop a terminal runs, composed inside the daemon: the
 * real Orchestrator, the real tool registry rooted at a workspace, the product's
 * own permission manager with its trust gate. session-runtime.ts builds one;
 * workspace-floor.ts shares what a workspace's sessions have in common; this
 * file and its `manager-*` siblings own their lives.
 *
 * ── Detach is a policy, and its default preserves what people expect ───────
 *
 * When the last attached client goes away, the effective policy decides: `kill`
 * (the default, and what every surface has always done) terminates the session
 * with the reason `detached`; `survive` leaves it idle and reattachable. The
 * default is the SETTING `hostedSessions.detachPolicy`, and a session may carry
 * its own override chosen at creation. The capability lands; the familiar
 * behavior stays the default.
 *
 * ── Streaming ──────────────────────────────────────────────────────────────
 *
 * Token deltas, tool calls and turn transitions do NOT need a new channel. The
 * Orchestrator already emits them on the runtime bus, stamped with this
 * session's id, and the control-plane SSE stream already forwards every runtime
 * domain a client subscribed to. A client attached to a hosted session watches
 * `turn` and `tools` exactly as it would locally, and filters on the session id
 * it was handed.
 * Native sessions retain those original envelopes in the gateway's existing
 * bounded replay ring even before the first client learns their session id.
 *
 * What was genuinely missing is LIFECYCLE: which hosted sessions exist, when
 * one was created, attached, detached or terminated, and why. That is this
 * engine's own channel (`hosted-session-update`, domain `session`).
 *
 * ── Restart ────────────────────────────────────────────────────────────────
 *
 * A daemon restart is reconciled honestly, never silently. Every restored
 * session is either resumable, restored idle, with a system line in its
 * transcript saying its turn was interrupted, or it is terminated with a named
 * reason. Nothing comes back pretending it never stopped, and nothing
 * disappears without a record.
 */

import type { HostedContractRunners } from '../contract/operator-service.js';
import type { SessionLiveTurnControls } from '../control-plane/routes/session-runtime.js';
import type { GatePresetName } from '../gate/presets.js';
import {
  isHarnessPaused,
  type HostedHarnessSelectionId,
} from '../harnesses/index.js';
import type { NativeConversationContinuation } from '../workflow/work-ledger/native-continuation-context.js';
import type { NativeSelectedDiffContext } from '../workflow/work-ledger/native-diff-context.js';
import type { NativeConversationTurnPermit } from '../workflow/work-ledger/native-intake-client.js';
import type { NativeConversationCapture } from '../workflow/work-ledger/native-intake-types.js';
import type { HostedContractWorkAdapter } from './contract-work-adapter.js';
import { hostedLifecycleCallbacks } from './lifecycle-callbacks.js';
import type { HostedSubmitOptions } from './session-runtime.js';
import { HostedSessionSpineIntake } from './spine-intake.js';
import type { HostedSessionLoadReport } from './store.js';
import type { HostedDaemonRequestPath } from './surface-turn.js';
import type {
  CreateHostedSessionInput,
  HostedSessionHistoryMessage,
  HostedSessionRecord,
  HostedSessionTerminationReason,
} from './types.js';
import { HostedWorkspaceFloors, type HostedWorkspaceFloor } from './workspace-floor.js';
import {
  defaultHarness as readDefaultHarness,
  listSessions,
  refreshEffective,
  type HostedSessionAttachment,
  type HostedSessionEventPublisher,
  type HostedSessionManagerOptions,
  type HostedSessionManagerState,
  type LiveSession,
} from './manager-types.js';
import {
  historyOfLive,
  logRestoreReport,
  readSessionHistory,
  restorePersistedSessions,
  saveHarnessSelection,
} from './manager-persistence.js';
import {
  createHostedSession,
  disposeManager,
  killSession,
} from './manager-lifecycle.js';
import {
  attachSession,
  buildContractRunners,
  detachSession,
  isSessionOwnedBy,
  ownersOfSession,
  reapAttachments as runReapAttachments,
  shareSession,
  startAttachmentSweep,
  unshareSession,
} from './manager-ownership.js';
import {
  assertNativeContinuation as runAssertNativeContinuation,
  cancelNativeTurn,
  captureNativeContinuation as runCaptureNativeContinuation,
  createNativeContinuationOwnerMap,
  deliverNativeTurn,
  deliverSession,
  observeTurnEvents,
  steerRunningSession,
  waitForNativeAvailability as runWaitForNativeAvailability,
  withNativeContinuationDiff as runWithNativeContinuationDiff,
} from './manager-turns.js';

export type { HostedSessionSpine } from './spine-intake.js';
export {
  HostedSessionArgumentError,
  HostedSessionBusyError,
  HostedSessionClientOwnerError,
  HostedSessionLastOwnerError,
  HostedSessionLimitError,
  HostedSessionNotFoundError,
  HostedSessionNotReadyError,
  HostedSessionTerminatedError,
  HostedSessionUnavailableError,
  HostedSessionUnknownPrincipalError,
} from './errors.js';
export { HOSTED_SESSION_WIRE_EVENT } from './manager-types.js';
export type {
  HostedLiveTurnRegistry,
  HostedSessionAttachment,
  HostedSessionConversations,
  HostedSessionEventPublisher,
  HostedSessionManagerOptions,
  HostedSessionSettings,
} from './manager-types.js';

export class HostedSessionManager {
  private readonly state: HostedSessionManagerState;

  constructor(options: HostedSessionManagerOptions) {
    const sessions = new Map<string, LiveSession>();
    // A contract a hosted turn starts reads the owner's reads from the live
    // conversation, not from the saved transcript, which trails it by a turn.
    const floors = new HostedWorkspaceFloors(
      options.floorFactory,
      (sessionId) => sessions.get(sessionId)?.runtime?.conversation.readMessagesInPlace(),
    );
    const now = options.now ?? ((): number => Date.now());
    const spine = new HostedSessionSpineIntake({
      failureReading: options.failureReading,
      ...(options.spine === undefined ? {} : { spine: options.spine }),
      ...(options.intakeIntervalMs === undefined ? {} : { intervalMs: options.intakeIntervalMs }),
      liveSessions: () => this.list(),
      withLifecycle: (sessionId, callback) => {
        const live = sessions.get(sessionId);
        return hostedLifecycleCallbacks.run(this, () => live
          ? hostedLifecycleCallbacks.run(live, callback)
          : callback());
      },
      deliver: (sessionId, text, correlationId, delivery) => this.deliver(sessionId, text, correlationId, delivery),
      steerRunning: (sessionId, text, correlationId, delivery) => this.steerRunning(sessionId, text, correlationId, delivery),
      now: () => now(),
      alertOwner: (text) => this.state.alerter?.(text),
    });
    this.state = {
      owner: this,
      options,
      sessions,
      floors,
      now,
      publisher: null,
      alerter: null,
      requestPath: null,
      busUnsubscribers: [],
      turnWaiters: new Map(),
      disposed: false,
      disposal: null,
      creations: new Set(),
      lastLoadReport: null,
      spine,
      attachmentTimer: null,
      contractWorkAdapter: null,
      nativeCheckpoints: new Map(),
      nativeCheckpointWrites: new Map(),
      nativeDurable: new Map(),
      nativeContinuationOwners: createNativeContinuationOwnerMap(),
      harnessSelectionWrites: new Map(),
    };
  }

  /** Where an incident nobody is attached to see goes. Wired by the daemon. */
  setOwnerAlerter(alerter: ((text: string) => void) | null): void {
    this.state.alerter = alerter;
  }

  /** The daemon's own request path, handed to a surface turn's tools. Wired by the daemon before sessions are restored. */
  setRequestPath(path: HostedDaemonRequestPath | null): void {
    this.state.requestPath = path;
  }

  /** Where lifecycle notices go. Wired by the composition that owns the gateway. */
  setEventPublisher(publisher: HostedSessionEventPublisher | null): void {
    this.state.publisher?.setSessionOwnership?.(null);
    this.state.publisher = publisher;
    publisher?.setSessionOwnership?.((sessionId, principalId) => this.isOwnedBy(sessionId, principalId));
  }

  /**
   * Restore from disk and reconcile. Returns the load report so the caller can
   * state what happened rather than leaving it in a log line.
   */
  async init(): Promise<HostedSessionLoadReport> {
    const report = await restorePersistedSessions(this.state);
    observeTurnEvents(this.state);
    this.state.spine.start();
    startAttachmentSweep(this.state);
    logRestoreReport(report);
    return report;
  }

  /** The last load report, for status surfaces. Null before `init`. */
  loadReport(): HostedSessionLoadReport | null {
    return this.state.lastLoadReport;
  }

  /** Every hosted session, newest first. Terminated ones only when asked for. */
  list(options?: { readonly includeTerminated?: boolean | undefined }): readonly HostedSessionRecord[] {
    return listSessions(this.state, options);
  }

  /** One record, or null. */
  get(sessionId: string): HostedSessionRecord | null {
    const live = this.state.sessions.get(sessionId);
    return live ? refreshEffective(this.state, live) : null;
  }

  /** Whether this engine hosts a live (non-terminated) session with this id. */
  hosts(sessionId: string): boolean {
    const live = this.state.sessions.get(sessionId);
    return live !== undefined && live.record.status !== 'terminated';
  }

  /** The agent managers of the live workspace floors: their workers, for the daemon's fleet. */
  fleetAgentManagers(): readonly HostedWorkspaceFloor['services']['agentManager'][] {
    return this.state.floors.floors().map((floor) => floor.services.agentManager);
  }

  /** The contracts operator surface's view of this engine (contract/operator-service.ts): every floor's runner, and a live session's. */
  contractRunners(): HostedContractRunners {
    return buildContractRunners(this.state);
  }

  /**
   * The external work adapter over this engine (contract-work-adapter.ts): a
   * dispatch runs its contract in a hosted session, created for it unless the
   * request names one. Null until the daemon composition attaches it.
   */
  contractWork(): HostedContractWorkAdapter | null {
    return this.state.contractWorkAdapter;
  }

  /** Wired once by the daemon composition; released when this engine stops. */
  attachContractWork(adapter: HostedContractWorkAdapter): void {
    this.state.contractWorkAdapter?.close();
    this.state.contractWorkAdapter = adapter;
  }

  /** The live-turn controls for a hosted session, when its loop is composed. */
  liveTurnControls(sessionId: string): SessionLiveTurnControls | null {
    return this.state.sessions.get(sessionId)?.runtime?.liveTurnControls ?? null;
  }

  /** Configured default session harness (`provider.harness`), falling back to `'native'`. */
  defaultHarness(): HostedHarnessSelectionId {
    return readDefaultHarness(this.state);
  }

  /** Active execution harness for a hosted session (`'native'` when unset). */
  getHarness(sessionId: string): HostedHarnessSelectionId | null {
    const live = this.state.sessions.get(sessionId);
    if (!live) return null;
    const raw = live.runtime?.getHarness() ?? live.record.harness ?? 'native';
    return isHarnessPaused(raw) ? 'native' : raw;
  }

  /** Select or clear the hosted CLI harness for a live hosted session and persist it. */
  async setHarness(sessionId: string, harness: HostedHarnessSelectionId): Promise<HostedSessionRecord> {
    return await saveHarnessSelection(this.state, sessionId, harness);
  }

  /** Create a hosted session and compose its loop. */
  async create(
    input: CreateHostedSessionInput,
    ownership?: { readonly nativeConversation: true; readonly permissionMode?: GatePresetName },
  ): Promise<HostedSessionRecord> {
    return await createHostedSession(
      this.state,
      input,
      ownership,
      (sessionId, text, delivery) => this.deliver(sessionId, text, undefined, delivery),
    );
  }

  /**
   * Attach a client. Composes the loop when the session came back from disk,
   * and hands back the history so the client can render what it missed.
   */
  async attach(
    sessionId: string,
    clientId: string,
    options?: { readonly leaseMs?: number | undefined; readonly principalId?: string | undefined },
  ): Promise<HostedSessionAttachment> {
    return await attachSession(this.state, sessionId, clientId, options);
  }

  /**
   * Detach a client and apply the policy when it was the last one.
   *
   * Returns the record as it stands afterwards, terminated when the policy
   * said kill, idle and reattachable when it said survive.
   */
  async detach(sessionId: string, clientId: string, principalId?: string): Promise<HostedSessionRecord> {
    return await detachSession(this.state, sessionId, clientId, principalId);
  }

  /**
   * One sweep. A lapsed attachment goes through `detach` rather than being
   * removed quietly: the client did leave, it just never said so, and the
   * session's own policy decides whether that ends it. Public so a test can
   * drive it without waiting on a timer.
   */
  async reapAttachments(): Promise<void> {
    await runReapAttachments(this.state);
  }

  /** End a hosted session on request. */
  async kill(sessionId: string, reason: HostedSessionTerminationReason = 'killed'): Promise<HostedSessionRecord> {
    return await killSession(this.state, sessionId, reason);
  }

  /**
   * Drive a turn on a hosted session: the path `sessions.steer` /
   * `sessions.followUp` reach, and the one `create`'s initial prompt uses.
   * `operatorInput` marks input an authenticated operator sent; it starts the
   * session's next untrusted-content turn (session-runtime.ts).
   * `answersContractQuestion` sends it as the answer to that open contract question.
   * `ownerTyped`: the owner typed it into their own program attached here (session-runtime.ts).
   */
  async deliver(sessionId: string, text: string, correlationId?: string, delivery?: HostedSubmitOptions): Promise<void> {
    await deliverSession(this.state, sessionId, text, correlationId, delivery);
  }

  /**
   * A steer (`sessions.steer`) while this session runs a turn: the message goes into that turn before its next request
   * to the model. False when no turn runs (or the session has no loop): the caller delivers it, which starts one.
   * Propagates `PreInputHookBlockedError` when `Pre:input:submit` blocks or empties the steer.
   */
  async steerRunning(
    sessionId: string,
    text: string,
    correlationId?: string,
    delivery?: Pick<HostedSubmitOptions, 'operatorInput' | 'ownerTyped' | 'preInputChecked'>,
  ): Promise<boolean> {
    return await steerRunningSession(this.state, sessionId, text, correlationId, delivery);
  }

  /** Dedicated native path: exact broker input, real permit, no ordinary queue/retry. */
  async deliverNative(sessionId: string, inputId: string, permit: NativeConversationTurnPermit): Promise<void> {
    await deliverNativeTurn(this.state, sessionId, inputId, permit);
  }

  /** Native owner cancellation interrupts only its exact hosted session. True only when that turn was still running and was aborted. */
  cancelNative(sessionId: string, permit: NativeConversationTurnPermit): boolean {
    return cancelNativeTurn(this.state, sessionId, permit);
  }

  async captureNativeContinuation(sessionId: string): Promise<NativeConversationContinuation> {
    return await runCaptureNativeContinuation(this.state, sessionId);
  }

  assertNativeContinuation(value: NativeConversationContinuation, origin?: NativeConversationCapture | NativeConversationTurnPermit): void {
    runAssertNativeContinuation(this.state, value, origin);
  }

  /** Actual selected-diff derivation keeps the original native transcript
   * owner; arbitrary data/copies cannot become this live session's snapshot. */
  withNativeContinuationDiff(value: NativeConversationContinuation, selectedDiff: NativeSelectedDiffContext): NativeConversationContinuation {
    return runWithNativeContinuationDiff(this.state, value, selectedDiff);
  }

  /** Host FIFO waits for actual runtime ownership, never ordinary queue acceptance. */
  async waitForNativeAvailability(sessionId: string, signal: AbortSignal): Promise<void> {
    await runWaitForNativeAvailability(this.state, sessionId, signal);
  }

  /** Read a hosted session's history without attaching. */
  historyOf(sessionId: string): readonly HostedSessionHistoryMessage[] {
    const live = this.state.sessions.get(sessionId);
    return live ? historyOfLive(live) : [];
  }

  /**
   * Whether `principalId` started this session or an owner shared it with it
   * (its identified owners, which are saved with it and outlive its end and a
   * restart).
   */
  isOwnedBy(sessionId: string, principalId: string | undefined): boolean {
    return isSessionOwnedBy(this.state, sessionId, principalId);
  }

  /** The session's owners (its creator and whoever it was shared with); throws SESSION_NOT_FOUND for an unknown id. */
  ownersOf(sessionId: string): readonly string[] {
    return ownersOfSession(this.state, sessionId);
  }

  /**
   * Add `principalId` to the session's owners: it may then attach, read the
   * transcript and watch the session's turns live. Who may share is decided by
   * the caller's route (`session.share`, subject the current owners). The new
   * owner is saved with the session, so it survives a restart. One write, only
   * when the principal was not an owner already.
   */
  async share(sessionId: string, principalId: string): Promise<{ readonly session: HostedSessionRecord; readonly owners: readonly string[]; readonly added: boolean }> {
    return await shareSession(this.state, sessionId, principalId);
  }

  /**
   * Remove `principalId` from the session's owners and end its attachments, so
   * it can no longer attach, read the transcript or watch the session. Who may
   * remove is decided by the caller's route (`session.share`, subject the
   * current owners). The last owner is never removed (HostedSessionLastOwnerError).
   * Its clients leave through the ordinary detach, so the session's detach
   * policy applies when they were the last attached. One write, only when the
   * principal was an owner.
   */
  async unshare(sessionId: string, principalId: string): Promise<{ readonly session: HostedSessionRecord; readonly owners: readonly string[]; readonly removed: boolean }> {
    return await unshareSession(this.state, sessionId, principalId);
  }

  /**
   * A session's record and transcript, live or ended. An ended session's
   * transcript is read from the file the store keeps until
   * `hostedSessions.terminatedRetentionMs` retires it, so its reply stays
   * readable after its last client left, its lease lapsed or the daemon
   * restarted. One file read, only for an ended session.
   */
  async readHistory(sessionId: string): Promise<{ readonly session: HostedSessionRecord; readonly history: readonly HostedSessionHistoryMessage[] }> {
    return await readSessionHistory(this.state, sessionId);
  }

  /** The folders a hosted session may be started in; empty when this composition sets no restriction. */
  workspaceRoots(): readonly string[] {
    return this.state.options.allowedWorkspaceRoots?.() ?? [];
  }

  /**
   * Stop hosting. Every live session is terminated with `daemon-shutdown` and
   * persisted, so the next start reconciles from a record that says what
   * happened rather than from one that claims it is still running.
   */
  dispose(): Promise<void> {
    return disposeManager(this.state);
  }
}
