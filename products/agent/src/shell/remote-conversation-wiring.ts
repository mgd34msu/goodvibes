import { bindActiveExecutionMode } from '../permissions/execution-mode.ts';
/**
 * remote-conversation-wiring.ts, the composer's one decision about WHERE a
 * turn runs.
 *
 * The router itself (runtime/client/remote-conversation.ts) knows how to
 * observe a hosted turn that native intake delivered and how to render it.
 * This is the surface half: what the composer does with the answer, mirror the
 * user's message when the host took the turn, and say one honest line when it
 * did not.
 *
 * It lives beside main.ts rather than inside it so the composer keeps one call
 * where it used to have one call.
 */

import type { NativeConversationInput } from '@goodvibes/engine/terminal-shell/native';
import { nativeIntakeUnreachable } from '@goodvibes/engine/terminal-shell/native-ingress';
import { nativeConversationIntakeAccepted, nativeConversationIntakeLines, type NativeConversationIntakeActions, type NativeConversationIntakeState } from '../runtime/native-conversation-intake.ts';
import { createRemoteConversationRouter, sameNativeRemoteConnection, type ConnectedHostResolution } from '../runtime/client/remote-conversation.ts';
import { mirrorHostedSessionToStore, recoverUnmirroredHostedSessions, type HostedAttachReply } from '../runtime/client/hosted-session-mirror.ts';
import { persistConversation, readLastSessionPointer, saveSession } from '@/runtime/index.ts';
import { logger } from '@goodvibes/engine/platform/platform/utils';
import type { BootstrapContext } from '../runtime/bootstrap.ts';
import type { HostedSessionFrame, HostedTurnCompletion } from '../runtime/client/hosted-frame-render.ts';
import { bridgeHostedFrameOntoRuntimeBus } from '../runtime/client/hosted-turn-bus-bridge.ts';
import { createHostedTurnActivity, type HostedTurnActivity } from './hosted-turn-activity.ts';

export interface RemoteConversationWiringOptions {
  readonly render: () => void;
  /** Passed through to the router, see its `onFrame`. */
  readonly onFrame?: ((frame: HostedSessionFrame) => void) | undefined;
  /**
   * How a one-line notice reaches the person. The same channel the surface
   * already uses for the lines it must not bury.
   */
  readonly notify: (message: string) => void;
  /**
   * Where the bookkeeping of an accepted message goes (its identifiers and recorded decision):
   * the activity feed. Without it those lines go to `notify`.
   */
  readonly record?: ((message: string) => void) | undefined;
  /** When true (e.g. `--ssh` remote tool shim mode), keep turns local so the local SSH-overridden ToolRegistry executes them. */
  readonly disableHostedRouting?: boolean | undefined;
}

export interface RemoteConversationWiring {
  /** True when hosted conversation turn routing is enabled, active, and the connected host is available. */
  isHostedRoutingActive(): boolean;
  /** Request cancellation while retaining observation until terminal settlement. */
  cancelHostedTurn(): boolean;
  /** Steer an active daemon-hosted turn mid-flight via `sessions.steer`; false when no hosted turn is running. */
  steerHostedTurn(text: string, onFailed?: () => void, onAccepted?: () => void): boolean;
  /**
   * The tool a hosted turn is running right now, for the shell's tool preview
   * and Activity modal, both of which otherwise read a local snapshot that
   * a daemon-hosted turn never fills in.
   */
  hostedToolPreview(): string | undefined;
  /**
   * Leave the hosted session this surface is attached to, so the daemon applies
   * its detach policy when the last client goes. Bounded; never throws.
   * Resolves 'none' when nothing was attached.
   */
  detachHostedSession(): Promise<'none' | 'detached' | 'failed'>;
  /** The local conversation was cleared or replaced: the next message opens a new hosted session. */
  resetHostedSession(): void;
  dispose(): void;
  /**
   * True for a turn the connected host ran (its frames carried this turn id).
   * The host's transcript is that conversation's record, so the local autosave
   * and crash snapshot skip it.
   */
  isHostedTurn?(turnId: string): boolean;
}

export interface NativeRemoteConversationWiring extends RemoteConversationWiring {
  /**
   * Decide where this turn runs and act on it. Native admission always
   * precedes delivery. Returns a HANDLE when the connected host has the turn:
   * an interactive caller discards it, because the turn renders itself from
   * the hosted session's event stream; a caller that must wait for one answer
   * awaits `completion`. Returns `null` when local routing was chosen, and a
   * {@link NativeLocalFallback} when the host cannot take the message and nothing
   * was sent for it: the caller runs the turn in this process and shows the reason.
   * `onNotSent` runs when the host route refused the message and nothing was sent for it; the
   * returned handle is then inert. The caller alone decides where the message goes back (the
   * composer for typed text, the held queue for a phone or plan message) and gives back what
   * it took for it, so a refusal never reads as taken. */
  /**
   * `onNotSent`: nothing was sent for it (the caller gives the text back).
   * `onUncertain`: it was handed to the intake and no answer came, so it may
   * have been recorded; the caller keeps it and does not count it as taken.
   */
  routeNativeOrExplain(source: NativeConversationInput, intake: NativeConversationIntakeActions | undefined, onNotSent?: () => void, onUncertain?: () => void): Promise<RoutedTurnHandle | NativeLocalFallback | null>;
  /** Explicit recovery observes the exact saved original without submitting it again. */
  observeNative(state: NativeConversationIntakeState, intake: NativeConversationIntakeActions): Promise<RoutedTurnHandle>;
  /** The same intake, reporting explicit recovery results (/work intake-*) back to this owner. */
  observeIntake(intake: NativeConversationIntakeActions): NativeConversationIntakeActions;
}

/** Why a mode change is refused while a native input's hosted owner is still unconfirmed. */
const UNCONFIRMED_NATIVE_OWNER_MODE_REASON = 'The daemon has not yet confirmed the message you sent from here, so the permission '
  + 'mode was not changed, here or on the daemon. Check the message in Work, under Unanswered; once it is answered, or '
  + 'dropped there, change the mode again.';

/** The host could not take this message and nothing was sent: run it here, and say why in one line. */
export interface NativeLocalFallback {
  readonly local: true;
  readonly reason: string;
}

/** A turn the daemon accepted, and the way to wait for how it ended. */
export interface RoutedTurnHandle {
  readonly hostedSessionId: string | null;
  readonly completion: Promise<HostedTurnCompletion>;
}

/** A daemon that accepts the connection and never answers must not hold a socket per completed turn. */
const NATIVE_MIRROR_ATTACH_TIMEOUT_MS = 15_000;

/**
 * The native mirror's attach call. The caller owns the deadline through
 * `signal`, which also covers reading the reply body.
 */
export async function postNativeMirrorAttach(
  connection: { readonly baseUrl: string; readonly token: string },
  body: { readonly sessionId: string; readonly clientId: string },
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<{ readonly ok: false } | { readonly ok: true; readonly reply: unknown }> {
  const response = await fetchImpl(`${connection.baseUrl}/api/control-plane/methods/sessions.hosted.attach/invoke`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${connection.token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ body }),
    redirect: 'error',
    signal,
  });
  if (!response.ok) return { ok: false };
  return { ok: true, reply: await response.json() };
}

export function installRemoteConversationRouting(
  ctx: BootstrapContext,
  options: RemoteConversationWiringOptions,
): NativeRemoteConversationWiring {
  const conversation = ctx.conversation;
  let routeSequence = 0;
  let observeSequence = 0;
  let sessionResetEpoch = 0;
  let disposed = false;
  type PendingNativeAdmission = { readonly intake: NativeConversationIntakeActions; readonly sequence: number; request?: { readonly requestId: string; readonly inputId: string } };
  let nativePending: PendingNativeAdmission | undefined;
  let pendingObserveSeq: number | undefined;
  let pendingCancellation: { readonly sequence: number; readonly intake: NativeConversationIntakeActions } | undefined;
  let nativeOwnerUnconfirmed = false;
  // The observed native turn's claim on the shared indicator. Stop can hand that
  // claim forward to its own sequence when it leaves the observation running.
  let observedIndicator: { sequence: number; readonly hostedSessionId: string; readonly completion: Promise<HostedTurnCompletion> } | undefined;
  const attachedCompletions = new WeakSet<Promise<HostedTurnCompletion>>();
  const mirroredCleanupCompletions = new WeakSet<Promise<HostedTurnCompletion>>();
  const settledCompletions = new WeakSet<Promise<HostedTurnCompletion>>();
  // Inputs whose user message is already in the transcript, so a recovery that
  // observes the same input again does not repeat it. Keyed by request and
  // input id only; an entry ends when its turn settles.
  const nativeMirrored = new Set<string>();
  // The waiting state a hosted turn shows is the orchestrator's own, driven on
  // the orchestrator's own cadence, see hosted-turn-activity.ts. Nothing in
  // the render loop has to know that hosted turns exist.
  const activity: HostedTurnActivity = createHostedTurnActivity({
    turnState: ctx.orchestrator,
    requestRender: options.render,
  });
  const syncActivity = (): void => {
    if (disposed) return;
    const shouldBeActive =
      nativePending !== undefined
      || pendingObserveSeq !== undefined
      || pendingCancellation !== undefined
      || observedIndicator !== undefined;
    if (shouldBeActive) {
      if (!activity.isActive()) activity.begin();
    } else if (activity.isActive()) {
      activity.end();
    }
  };
  const clientId = `goodvibes-agent:${ctx.runtime.sessionId}`;
  // Turn ids the host ran, newest kept; read synchronously by the autosave
  // when the bridged TURN_COMPLETED fires.
  const hostedTurnIds = new Set<string>();
  const noteHostedTurn = (frame: HostedSessionFrame): void => {
    const turnId = frame.payload?.['turnId'];
    if (typeof turnId !== 'string' || hostedTurnIds.has(turnId)) return;
    hostedTurnIds.add(turnId);
    if (hostedTurnIds.size > 64) hostedTurnIds.delete(hostedTurnIds.values().next().value as string);
  };
  /**
   * Put the daemon's authoritative transcript into this agent's session store
   * and move last-session.json onto it, so the conversation is resumable from
   * the surface that started it. Failures are reported, never thrown: a turn
   * that answered the person correctly must not look failed because the mirror
   * could not be written.
   */
  const mirrorHostedSession = async (
    hostedSessionId: string, current: () => boolean,
    connection: Extract<ConnectedHostResolution, { readonly baseUrl: string }>,
  ): Promise<void> => {
    if (!current()) return;
    const outcome = await mirrorHostedSessionToStore(hostedSessionId, {
      // A native completion never re-resolves a different host or token while
      // its asynchronous attachment is in flight.
      verbs: { async invoke<T>(method: string): Promise<T> {
        if (!current() || method !== 'sessions.hosted.attach') throw new Error('Native mirror selection changed');
        const attached = await postNativeMirrorAttach(connection, { sessionId: hostedSessionId, clientId }, AbortSignal.timeout(NATIVE_MIRROR_ATTACH_TIMEOUT_MS));
        if (!current() || !attached.ok) throw new Error('Native mirror attachment was not confirmed');
        const reply = attached.reply as HostedAttachReply;
        if (!current() || reply.session.id !== hostedSessionId) throw new Error('Native mirror identity changed');
        return reply as T;
      } },
      clientId,
      persist: (sessionId, snapshot, model, provider, title) => {
        if (!current()) throw new Error('Hosted mirror selection changed');
        persistConversation(sessionId, snapshot, model, provider, title, { surface: ctx.services.surface }, 'auto');
      },
      fallbackModel: ctx.runtime.model,
      fallbackProvider: ctx.runtime.provider,
    });
    if (!outcome.mirrored && current()) logger.warn('[remote-conversation] a hosted conversation was not mirrored into the session store', {
      hostedSessionId, reason: outcome.reason,
    });
  };

  // The crash path, run once at install: a surface that died mid-turn was never
  // handed a completion, so nothing mirrored at turn end. The daemon still has
  // those transcripts. Fire-and-forget, a daemon that is slow or absent at
  // boot must not delay the shell coming up.
  void recoverUnmirroredHostedSessions({
    verbs: ctx.services.daemonVerbs,
    clientId,
    persist: (sessionId, snapshot, model, provider, title, movePointer) => {
      if (movePointer === false) saveSession(sessionId, snapshot, model, provider, title, { surface: ctx.services.surface }, 'auto');
      else persistConversation(sessionId, snapshot, model, provider, title, { surface: ctx.services.surface }, 'auto');
    },
    pointerTargetTimestamp: () => {
      try {
        const target = readLastSessionPointer({ surface: ctx.services.surface });
        return target ? ctx.services.sessionManager.getMeta(target)?.timestamp ?? null : null;
      } catch {
        return null;
      }
    },
    fallbackModel: ctx.runtime.model,
    fallbackProvider: ctx.runtime.provider,
    workspaceRoot: ctx.services.workingDirectory,
    knownSessions: () => {
      try {
        return new Map(ctx.services.sessionManager.list().map((info) => [info.name, info.mirroredFrom] as const));
      } catch {
        // An unreadable store means "nothing known", which is the safe answer:
        // it can only cause a re-mirror, never a lost conversation.
        return new Map();
      }
    },
  }).catch(() => undefined);

  const MAX_SETTLED_STEERS = 64;
  const MAX_STEER_RECONCILE_ATTEMPTS = 12;
  const STEER_RECONCILE_RETRY_MS = 500;
  let steerSessionEpoch = 0;
  const pendingHostedSteers = new Map<string, { readonly sessionId: string; attempts: number; readonly onAccepted?: (() => void) | undefined; readonly onFailed?: (() => void) | undefined }>();
  const settledHostedSteers = new Map<string, { readonly ok: boolean; readonly error?: string | undefined }>();
  const steerReconcileTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const steerReconcileInFlight = new Set<string>();
  const steerReconcileQueued = new Set<string>();
  const clearHostedSteerState = (): void => {
    steerSessionEpoch += 1;
    observeSequence += 1;
    for (const timer of steerReconcileTimers.values()) clearTimeout(timer);
    steerReconcileTimers.clear();
    steerReconcileInFlight.clear();
    steerReconcileQueued.clear();
    pendingHostedSteers.clear();
    settledHostedSteers.clear();
  };
  const recordSettledSteer = (inputId: string, outcome: { readonly ok: boolean; readonly error?: string | undefined }): void => {
    settledHostedSteers.delete(inputId);
    settledHostedSteers.set(inputId, outcome);
    if (settledHostedSteers.size > MAX_SETTLED_STEERS) {
      const oldest = settledHostedSteers.keys().next();
      if (!oldest.done) settledHostedSteers.delete(oldest.value);
    }
  };
  const applyHostedSteerOutcome = (
    outcome: { readonly ok: boolean; readonly error?: string | undefined },
    callbacks: { readonly onAccepted?: (() => void) | undefined; readonly onFailed?: (() => void) | undefined },
  ): void => {
    try {
      if (outcome.ok) {
        callbacks.onAccepted?.();
        return;
      }
      if (outcome.error) {
        options.notify(`Could not steer hosted turn: ${outcome.error}; prompt restored to composer.`);
      }
      callbacks.onFailed?.();
      options.render();
    } catch (error) {
      logger.debug('[remote-conversation] steer outcome callback threw', { error: String(error) });
    }
  };
  const cancelSteerReconcileTimer = (hostedSessionId: string): void => {
    const armedTimer = steerReconcileTimers.get(hostedSessionId);
    if (armedTimer !== undefined) {
      clearTimeout(armedTimer);
      steerReconcileTimers.delete(hostedSessionId);
    }
  };
  const scheduleSteerReconcileRetry = (hostedSessionId: string, epoch: number): void => {
    if (disposed || epoch !== steerSessionEpoch) return;
    if (observedIndicator?.hostedSessionId === hostedSessionId) return;
    if (steerReconcileTimers.has(hostedSessionId)) return;
    const timer = setTimeout(() => {
      steerReconcileTimers.delete(hostedSessionId);
      settlePendingHostedSteers(hostedSessionId, epoch);
    }, STEER_RECONCILE_RETRY_MS);
    (timer as { unref?: () => void }).unref?.();
    steerReconcileTimers.set(hostedSessionId, timer);
  };
  const settlePendingHostedSteers = (hostedSessionId: string, epoch = steerSessionEpoch): void => {
    if (disposed || epoch !== steerSessionEpoch || pendingHostedSteers.size === 0) return;
    if (observedIndicator?.hostedSessionId === hostedSessionId) return;
    const targetIds = [...pendingHostedSteers.entries()]
      .filter(([, entry]) => entry.sessionId === hostedSessionId)
      .map(([id]) => id);
    if (targetIds.length === 0) return;
    if (steerReconcileInFlight.has(hostedSessionId)) {
      steerReconcileQueued.add(hostedSessionId);
      return;
    }
    cancelSteerReconcileTimer(hostedSessionId);
    steerReconcileInFlight.add(hostedSessionId);
    const finishPoll = (stillPending: boolean): void => {
      // Only clear in-flight state for our own epoch; a newer epoch already called
      // clearHostedSteerState() and may have its own poll active for the same session id.
      if (disposed || epoch !== steerSessionEpoch) return;
      steerReconcileInFlight.delete(hostedSessionId);
      if (observedIndicator?.hostedSessionId === hostedSessionId) {
        steerReconcileQueued.delete(hostedSessionId);
        return;
      }
      const hadQueued = steerReconcileQueued.delete(hostedSessionId);
      const hasRemaining = [...pendingHostedSteers.values()].some((entry) => entry.sessionId === hostedSessionId);
      if (!hasRemaining) return;
      if (stillPending || hadQueued) {
        scheduleSteerReconcileRetry(hostedSessionId, epoch);
      }
    };
    // Once the SSE watch stream closes (turn end/abandon) or a steer reply arrives after
    // stream closure, reconcile any remaining pending steers against `sessions.inputs.list`
    // with coalesced per-entry bounded retries while inputs settle or the daemon reconnects.
    void ctx.services.daemonVerbs.invoke<unknown>('sessions.inputs.list', { sessionId: hostedSessionId }).then((raw) => {
      if (disposed || epoch !== steerSessionEpoch) return;
      let stillPending = false;
      try {
        const record = raw && typeof raw === 'object'
          ? (raw as { readonly inputs?: ReadonlyArray<{ readonly id?: unknown; readonly state?: unknown; readonly error?: unknown }> | undefined })
          : undefined;
        const inputs = Array.isArray(record?.inputs) ? record.inputs : [];
        for (const inputId of targetIds) {
          const pending = pendingHostedSteers.get(inputId);
          if (!pending) continue;
          const matched = inputs.find((item) => item && typeof item === 'object' && item.id === inputId);
          const state = typeof matched?.state === 'string' ? matched.state : undefined;
          const error = typeof matched?.error === 'string' && matched.error.trim().length > 0 ? matched.error.trim() : undefined;
          if (state === 'completed') {
            pendingHostedSteers.delete(inputId);
            applyHostedSteerOutcome({ ok: true }, pending);
          } else if (state === 'failed' || state === 'rejected' || state === 'cancelled') {
            pendingHostedSteers.delete(inputId);
            applyHostedSteerOutcome({ ok: false, ...(error ? { error } : {}) }, pending);
          } else {
            pending.attempts += 1;
            if (pending.attempts <= MAX_STEER_RECONCILE_ATTEMPTS) {
              stillPending = true;
            } else {
              // Bounded reconciliation exhausted for this entry; stop waiting without triggering unverified pins.
              pendingHostedSteers.delete(inputId);
            }
          }
        }
      } finally {
        finishPoll(stillPending);
      }
    }, () => {
      if (disposed || epoch !== steerSessionEpoch) return;
      let stillPending = false;
      try {
        for (const inputId of targetIds) {
          const pending = pendingHostedSteers.get(inputId);
          if (!pending) continue;
          pending.attempts += 1;
          if (pending.attempts <= MAX_STEER_RECONCILE_ATTEMPTS) {
            stillPending = true;
          } else {
            pendingHostedSteers.delete(inputId);
          }
        }
      } finally {
        finishPoll(stillPending);
      }
    });
  };

  const router = createRemoteConversationRouter({
    verbs: ctx.services.daemonVerbs,
    // The SAME resolution the verb caller uses, so this surface never calls one
    // daemon and streams from another.
    resolveConnection: () => ctx.services.resolveConnectedHost(),
    conversation,
    requestRender: options.render,
    clientId,
    onCancellationNotice: (message) => { options.notify(message); options.render(); },
    onSessionUpdate: ({ event, payload }) => {
      if (disposed) return;
      const inputId = typeof payload['inputId'] === 'string' ? payload['inputId'] : undefined;
      if (!inputId) return;
      let outcome: { readonly ok: boolean; readonly error?: string | undefined } | undefined;
      if (event === 'session-input-completed') {
        outcome = { ok: true };
      } else if (event === 'session-input-failed' || event === 'session-input-rejected' || event === 'session-input-cancelled') {
        const error = typeof payload['error'] === 'string' && payload['error'].trim().length > 0
          ? payload['error'].trim()
          : undefined;
        outcome = { ok: false, ...(error ? { error } : {}) };
      }
      if (!outcome) return;
      const pending = pendingHostedSteers.get(inputId);
      if (pending) {
        pendingHostedSteers.delete(inputId);
        applyHostedSteerOutcome(outcome, pending);
      } else {
        recordSettledSteer(inputId, outcome);
      }
    },
    onFrame: (frame: HostedSessionFrame) => {
      // Real counts only, and only once the daemon has sent any.
      if (frame.type === 'LLM_RESPONSE_RECEIVED') {
        const input = frame.payload?.['inputTokens'];
        const output = frame.payload?.['outputTokens'];
        activity.noteUsage(
          typeof input === 'number' ? input : 0,
          typeof output === 'number' ? output : 0,
        );
      }
      if (frame.type === 'TOOL_RECEIVED' || frame.type === 'TOOL_EXECUTING') {
        const tool = frame.payload?.['tool'];
        if (typeof tool === 'string') activity.noteTool(tool);
      } else if (frame.type === 'TOOL_SUCCEEDED' || frame.type === 'TOOL_FAILED' || frame.type === 'TOOL_CANCELLED') {
        activity.noteTool(null);
      }
      noteHostedTurn(frame);
      // Republish onto this process's own runtime bus, see
      // hosted-turn-bus-bridge.ts. Without this, a daemon-hosted turn never
      // fires TURN_SUBMITTED/STREAM_DELTA/TURN_COMPLETED locally, so anything
      // that only watches events.turns (spoken output today) stays silent for
      // it.
      bridgeHostedFrameOntoRuntimeBus(frame, {
        runtimeBus: ctx.runtimeBus,
        sessionId: ctx.runtime.sessionId,
        source: 'goodvibes-agent',
      });
      options.onFrame?.(frame);
    },
  });

  const unbindExecutionMode = bindActiveExecutionMode(ctx.services.configManager, {
    hostedSessionId: () => router.hostedSessionId(),
    hasHostedOwner: () => options.disableHostedRouting !== true
      && ctx.services.configManager.get('hostedSessions.routeConversationTurns') !== false
      && (nativePending !== undefined || nativeOwnerUnconfirmed || router.hostedSessionId() !== null),
    executionMode: () => router.executionMode(),
    executionModeDifference: () => router.executionModeDifference?.(),
    refreshExecutionMode: () => router.refreshExecutionMode(),
    setExecutionMode: mode => (router.hostedSessionId() === null && (nativePending !== undefined || nativeOwnerUnconfirmed)
      ? Promise.reject(new Error(UNCONFIRMED_NATIVE_OWNER_MODE_REASON))
      : router.setExecutionMode(mode)),
  });

  const detachedHandle = (): RoutedTurnHandle => ({
    hostedSessionId: router.hostedSessionId(),
    completion: Promise.resolve({ status: 'abandoned', response: '',
      error: 'This surface stopped observing the submission; its remote outcome is unconfirmed.', stopReason: 'observer_detached' }),
  });

  /** Clear the unconfirmed-owner latch only on a result that proves no hosted turn of this input can still run. */
  const settleOwnerLatch = (state: NativeConversationIntakeState | undefined): void => {
    if (!state) return;
    const hosted = state.hostedTurn && !('kind' in state.hostedTurn) ? state.hostedTurn : undefined;
    if ((state.result && state.result.kind !== 'turn')
      || ((state.status === 'invalid' || state.status === 'unavailable') && !state.request)
      || (state.status === 'unavailable' && !state.notSent && !state.nextStep && !state.result)
      || hosted?.state === 'completed' || hosted?.state === 'cancelled') nativeOwnerUnconfirmed = false;
  };
  const report = (state: NativeConversationIntakeState | undefined): void => {
    settleOwnerLatch(state);
    // An accepted turn needs nothing from the person; its identifiers stay in the activity feed and /work intake.
    const quiet = options.record !== undefined && nativeConversationIntakeAccepted(state);
    for (const line of nativeConversationIntakeLines(state)) (quiet ? options.record! : options.notify)(line);
    options.render();
  };
  const observeNative = async (state: NativeConversationIntakeState, intake: NativeConversationIntakeActions): Promise<RoutedTurnHandle> => {
    const snapshot = state.hostedTurn;
    if (disposed || !state.hostedCurrent?.() || !snapshot || 'kind' in snapshot || !snapshot.sessionId
      || !snapshot.correlationId || !snapshot.brokerInputId || snapshot.state === 'preparing' || snapshot.state === 'recovery-required'
      || state.result?.kind !== 'turn' || !state.request) { syncActivity(); return detachedHandle(); }
    const connection = ctx.services.resolveConnectedHost();
    if ('reason' in connection) { syncActivity(); return detachedHandle(); }
    const current = () => !disposed && state.hostedCurrent?.() === true
      && sameNativeRemoteConnection(connection, ctx.services.resolveConnectedHost());
    const sequence = ++routeSequence;
    const request = { ...state.request };
    const key = `${request.requestId}:${request.inputId}`;
    // Render the original before opening catch-up. A complete fast reply can
    // arrive synchronously while the stream opens; it must follow its user.
    if (!nativeMirrored.has(key)) {
      nativeMirrored.add(key);
      conversation.addUserMessage(state.result.text);
    }
    const previousHostedSessionId = router.hostedSessionId();
    if (previousHostedSessionId && previousHostedSessionId !== snapshot.sessionId) {
      clearHostedSteerState();
    }
    const obsSeq = ++observeSequence;
    const resetEpoch = sessionResetEpoch;
    pendingObserveSeq = obsSeq;
    syncActivity();
    if (
      disposed
      || sequence !== routeSequence
      || obsSeq !== observeSequence
      || pendingObserveSeq !== obsSeq
      || resetEpoch !== sessionResetEpoch
      || !current()
    ) {
      if (pendingObserveSeq === obsSeq) pendingObserveSeq = undefined;
      syncActivity();
      return detachedHandle();
    }
    const outcome = await router.observeNative(snapshot, async () => {
      if (!current()) throw new Error('Native selection changed');
      const result = await intake.cancel(request);
      if (!current() || !result || result.status === 'unknown' || result.status === 'unavailable'
        || !result.hostedTurn || 'kind' in result.hostedTurn) throw new Error('Native cancellation is unconfirmed');
      report(result);
    }, current);
    if (pendingObserveSeq === obsSeq) pendingObserveSeq = undefined;
    if (disposed) return detachedHandle();
    if (!outcome.routed) {
      if (obsSeq === observeSequence) {
        syncActivity();
        options.notify(outcome.reason); options.render();
      } else {
        syncActivity();
      }
      return detachedHandle();
    }
    if (obsSeq !== observeSequence || resetEpoch !== sessionResetEpoch || !current()) {
      // A newer observation, detach, reset, or selection change superseded this call;
      // leave the newer indicator/activity untouched and record settlement if it completes.
      syncActivity();
      if (!mirroredCleanupCompletions.has(outcome.completion)) {
        mirroredCleanupCompletions.add(outcome.completion);
        void outcome.completion.then(() => {
          settledCompletions.add(outcome.completion);
        }, () => {
          settledCompletions.add(outcome.completion);
        });
      }
      return detachedHandle();
    }
    nativeOwnerUnconfirmed = false;
    const indicator = { sequence, hostedSessionId: outcome.hostedSessionId, completion: outcome.completion };
    if (!settledCompletions.has(outcome.completion)) {
      observedIndicator = indicator;
      syncActivity();
      // Pause any armed post-turn reconciliation timer while the live SSE stream is active.
      cancelSteerReconcileTimer(outcome.hostedSessionId);
      const clearIndicator = (): void => {
        if (observedIndicator === indicator) {
          observedIndicator = undefined;
          syncActivity();
        }
      };
      void outcome.completion.then(clearIndicator, clearIndicator);
    } else {
      syncActivity();
    }
    if (!attachedCompletions.has(outcome.completion)) {
      attachedCompletions.add(outcome.completion);
      const finish = (): void => {
        settledCompletions.add(outcome.completion);
        if (observedIndicator?.completion === outcome.completion) observedIndicator = undefined;
        syncActivity();
        settlePendingHostedSteers(outcome.hostedSessionId);
        if (resetEpoch === sessionResetEpoch && current() && router.hostedSessionId() === outcome.hostedSessionId) {
          void mirrorHostedSession(
            outcome.hostedSessionId,
            () => resetEpoch === sessionResetEpoch && current() && router.hostedSessionId() === outcome.hostedSessionId,
            connection,
          );
        }
      };
      void outcome.completion.then(() => finish(), () => finish());
    }
    return { hostedSessionId: outcome.hostedSessionId, completion: outcome.completion };
  };

  return {
    isHostedRoutingActive: () =>
      !disposed
      && options.disableHostedRouting !== true
      && ctx.services.configManager.get('hostedSessions.routeConversationTurns') !== false
      && ctx.services.daemonVerbs.probe().available,
    isHostedTurn: (turnId: string) => hostedTurnIds.has(turnId),
    observeNative,
    routeNativeOrExplain: async (source, intake, onNotSent, onUncertain) => {
      if (disposed) return detachedHandle();
      if (options.disableHostedRouting === true) return null;
      if (ctx.services.configManager.get('hostedSessions.routeConversationTurns') === false) return null;
      if (nativePending) {
        options.notify('A native input is already pending, so this message was not sent and no second submission was created.');
        onNotSent?.();
        return detachedHandle();
      }
      if (!intake) return { local: true, reason: 'No connected host is set up for this terminal, so messages run in this process.' };
      const sequence = ++routeSequence;
      const pending: PendingNativeAdmission = { intake, sequence };
      nativePending = pending;
      nativeOwnerUnconfirmed = true;
      const releasePending = (): void => {
        if (nativePending === pending) {
          nativePending = undefined;
          syncActivity();
        }
      };
      try {
        // Own the operation before rendering: render callbacks may reenter
        // submission, Stop, or disposal synchronously.
        syncActivity();
        if (disposed || sequence !== routeSequence || nativePending !== pending) return detachedHandle();
        // Source is the complete text the user sent (pastes spliced in, model
        // directives removed); anything it cannot carry was refused in the
        // composer. The host alone captures a continuation's actual history.
        // The conversation goes on in the hosted session it is in (a Stop, a failed turn or a daemon restart does not end
        // it); only a cleared or replaced conversation (`reset`) starts a new one.
        const continuing = router.hostedSessionId();
        let state = await intake.submit(source, { delivery: 'hosted', ...(continuing ? { continuationSessionId: continuing } : {}) });
        if (disposed || sequence !== routeSequence) return detachedHandle();
        // The daemon refused to go on in that session before recording anything (it was ended there): the message opens
        // a new one instead of every later message being refused the same way.
        if (continuing && state?.status === 'unavailable' && state.request && !state.notSent && !state.result) {
          sessionResetEpoch += 1;
          pendingObserveSeq = undefined;
          observedIndicator = undefined;
          clearHostedSteerState();
          router.reset();
          if (disposed || sequence !== routeSequence || nativePending !== pending) return detachedHandle();
          state = await intake.submit(source, { delivery: 'hosted' });
          if (disposed || sequence !== routeSequence) return detachedHandle();
        }
        if (nativeIntakeUnreachable(state)) {
          settleOwnerLatch(state);
          releasePending();
          if (continuing && (!observedIndicator || observedIndicator.hostedSessionId !== continuing)) {
            settlePendingHostedSteers(continuing);
          }
          return { local: true, reason: `${state!.message} Until the host can take them, messages run in this process.` };
        }
        if (state?.request && !state.notSent) pending.request = { ...state.request };
        report(state);
        if (disposed || sequence !== routeSequence) return detachedHandle();
        // Refused before anything was saved for it (an earlier message is unresolved): the text goes back.
        if (state?.notSent) onNotSent?.();
        if (state?.hostedTurn) {
          // Hand off ownership to `observeNative` without flickering the spinner:
          // `observeNative` synchronously calls `syncActivity()` on every path.
          if (nativePending === pending) nativePending = undefined;
          return await observeNative(state, intake);
        }
        // A refusal by the intake itself created no request, so the message was
        // not sent: the caller gives back the text and what was taken for it.
        // 'unknown' may have been delivered and stays with the intake status.
        if (!state || (!state.notSent && (state.status === 'pending' || state.status === 'unavailable' || state.status === 'invalid'))) {
          onNotSent?.();
        } else if (!state.notSent && state.status === 'unknown') onUncertain?.();
        releasePending();
        const activeSessionId = router.hostedSessionId();
        if (activeSessionId && (!observedIndicator || observedIndicator.hostedSessionId !== activeSessionId)) {
          settlePendingHostedSteers(activeSessionId);
        }
        return detachedHandle();
      } catch {
        releasePending();
        if (!disposed && sequence === routeSequence) {
          options.notify('Whether the daemon took your message is not known; nothing was run here. Check it in Work, under Unanswered.'); options.render();
          const activeSessionId = router.hostedSessionId();
          if (activeSessionId && (!observedIndicator || observedIndicator.hostedSessionId !== activeSessionId)) {
            settlePendingHostedSteers(activeSessionId);
          }
        }
        // Handed to the host and not answered: it may have been recorded.
        onUncertain?.();
        return detachedHandle();
      } finally {
        if (nativePending === pending) nativePending = undefined;
        syncActivity();
      }
    },
    // Never abort the local runtime merely because the hosted observer has
    // already reached its terminal.
    cancelHostedTurn: () => {
      const pending = nativePending;
      if (pending) {
        const { intake } = pending;
        const sequence = ++routeSequence;
        nativePending = undefined;
        const observed = observedIndicator;
        const deferCancelObserved = !pending.request && observed !== undefined && intake.stop !== undefined;
        const stoppedBeforeSave = !pending.request;
        pendingCancellation = { sequence, intake };
        // Detach pending intake BEFORE calling syncActivity() so a synchronous render
        // callback cannot start a new submit that gets aborted or leave a zombie cancel.
        const cancellation = pending.request
          ? intake.cancel(pending.request)
          : (intake.stop ? intake.stop() : (intake.close(), Promise.resolve(undefined)));
        syncActivity();
        void cancellation.then(async state => {
          if (pendingCancellation?.sequence === sequence) pendingCancellation = undefined;
          if (disposed || sequence !== routeSequence) { syncActivity(); return; }
          if (!state && stoppedBeforeSave) {
            if (deferCancelObserved && observedIndicator === observed && router.cancelTurn()) {
              observed.sequence = sequence;
              syncActivity();
              return;
            }
            syncActivity();
            options.notify('[Stop] Sending this message was stopped, and nothing answers it. Work, under Unanswered, shows whether it was kept.');
            options.render();
            return;
          }
          report(state);
          if (disposed || sequence !== routeSequence) { syncActivity(); return; }
          if (state?.hostedTurn) await observeNative(state, intake);
          else syncActivity();
        }, () => {
          if (pendingCancellation?.sequence === sequence) pendingCancellation = undefined;
          if (disposed || sequence !== routeSequence) { syncActivity(); return; }
          syncActivity();
          options.notify('Whether the daemon stopped answering your message is not known. Check it in Work, under Unanswered.');
          options.render();
        });
        return true;
      }
      if (pendingCancellation !== undefined) {
        if (observedIndicator !== undefined || pendingObserveSeq !== undefined) return true;
      } else if (router.cancelTurn()) {
        return true;
      }
      // The indicator outlived any turn the router can still cancel (its
      // observation ended or was detached): Stop clears it instead of doing nothing.
      if (activity.isActive()) {
        const clearedSessionId = observedIndicator?.hostedSessionId;
        const cancelling = pendingCancellation;
        routeSequence += 1;
        if (pendingObserveSeq !== undefined) observeSequence += 1;
        pendingObserveSeq = undefined;
        pendingCancellation = undefined;
        observedIndicator = undefined;
        cancelling?.intake.close();
        activity.end();
        options.render();
        if (clearedSessionId) settlePendingHostedSteers(clearedSessionId);
        return true;
      }
      return false;
    },
    steerHostedTurn: (text: string, onFailed?: () => void, onAccepted?: () => void) => {
      const hostedSessionId = router.hostedSessionId();
      if (!hostedSessionId || !activity.isActive()) return false;
      const epoch = steerSessionEpoch;
      void ctx.services.daemonVerbs.invoke<unknown>('sessions.steer', {
        sessionId: hostedSessionId,
        body: text,
        surfaceKind: 'agent',
      }).then((result) => {
        if (disposed || epoch !== steerSessionEpoch) return;
        const record = result && typeof result === 'object'
          ? (result as {
              readonly accepted?: unknown;
              readonly steered?: unknown;
              readonly input?: { readonly id?: unknown; readonly state?: unknown; readonly error?: unknown } | undefined;
            })
          : undefined;
        if (record?.accepted === false || record?.steered === false) {
          applyHostedSteerOutcome({ ok: false }, { onAccepted, onFailed });
          return;
        }
        const inputRecord = record?.input && typeof record.input === 'object' ? record.input : undefined;
        const inputId = typeof inputRecord?.id === 'string' && inputRecord.id.length > 0 ? inputRecord.id : undefined;
        const inputState = typeof inputRecord?.state === 'string' ? inputRecord.state : undefined;
        const inputError = typeof inputRecord?.error === 'string' && inputRecord.error.trim().length > 0
          ? inputRecord.error.trim()
          : undefined;
        if (inputState === 'failed' || inputState === 'rejected' || inputState === 'cancelled') {
          applyHostedSteerOutcome({ ok: false, ...(inputError ? { error: inputError } : {}) }, { onAccepted, onFailed });
          return;
        }
        if (inputState === 'completed') {
          applyHostedSteerOutcome({ ok: true }, { onAccepted, onFailed });
          return;
        }
        if (inputId) {
          const alreadySettled = settledHostedSteers.get(inputId);
          if (alreadySettled) {
            settledHostedSteers.delete(inputId);
            applyHostedSteerOutcome(alreadySettled, { onAccepted, onFailed });
            return;
          }
          // Wait for `session-input-completed` / `session-input-failed` from HostedSessionSpineIntake
          // so Pre:input:submit denials restore the draft and never leak `!#` memory pins.
          pendingHostedSteers.set(inputId, { sessionId: hostedSessionId, attempts: 0, onAccepted, onFailed });
          if (!observedIndicator || observedIndicator.hostedSessionId !== hostedSessionId) {
            settlePendingHostedSteers(hostedSessionId, epoch);
          }
          return;
        }
        applyHostedSteerOutcome({ ok: true }, { onAccepted, onFailed });
      }, (error: unknown) => {
        if (disposed || epoch !== steerSessionEpoch) return;
        logger.debug('[remote-conversation] steering hosted turn failed', { hostedSessionId, error: String(error) });
        applyHostedSteerOutcome(
          { ok: false, error: error instanceof Error ? error.message : String(error) },
          { onAccepted, onFailed },
        );
      });
      return true;
    },
    hostedToolPreview: () => activity.toolPreview(),
    detachHostedSession: () => {
      sessionResetEpoch += 1;
      pendingObserveSeq = undefined;
      observedIndicator = undefined;
      clearHostedSteerState();
      syncActivity();
      return router.detach();
    },
    resetHostedSession: () => {
      routeSequence += 1;
      sessionResetEpoch += 1;
      pendingObserveSeq = undefined;
      const cancelling = pendingCancellation;
      pendingCancellation = undefined;
      observedIndicator = undefined;
      const pending = nativePending;
      nativePending = undefined;
      cancelling?.intake.close();
      pending?.intake.close();
      nativeMirrored.clear();
      clearHostedSteerState();
      router.reset();
      syncActivity();
    },
    observeIntake: (intake) => {
      const settle = (state: NativeConversationIntakeState | undefined): NativeConversationIntakeState | undefined => { settleOwnerLatch(state); return state; };
      return {
        submit: (source, submitOptions) => intake.submit(source, submitOptions),
        status: () => intake.status().then(settle),
        retry: () => intake.retry().then(settle),
        resume: () => intake.resume().then(settle),
        cancel: (expected) => intake.cancel(expected).then(settle),
        ...(intake.stop ? { stop: () => intake.stop!().then(settle) } : {}),
        close: () => intake.close(),
      };
    },
    dispose: () => {
      disposed = true;
      routeSequence += 1;
      sessionResetEpoch += 1;
      pendingObserveSeq = undefined;
      const cancelling = pendingCancellation;
      pendingCancellation = undefined;
      observedIndicator = undefined;
      nativeMirrored.clear();
      clearHostedSteerState();
      cancelling?.intake.close();
      nativePending?.intake.close(); nativePending = undefined;
      activity.dispose();
      unbindExecutionMode();
      router.dispose();
    },
  };
}

/** Stop belongs to the hosted owner while it is admitting or observing a turn. */
export function cancelConversationGeneration(
  local: { readonly isThinking: boolean; readonly isTurnInFlight?: boolean | undefined; abort(): void },
  remote: Pick<RemoteConversationWiring, 'cancelHostedTurn'>,
): void {
  if (remote.cancelHostedTurn()) return;
  // A local turn occupies the orchestrator from admission to finalization,
  // including the stretch before it starts thinking.
  if (local.isThinking || local.isTurnInFlight === true) local.abort();
}
