/**
 * manager-lifecycle.ts, session creation, lazy runtime composition, transcript
 * replay, runtime teardown, termination, and graceful daemon shutdown for
 * HostedSessionManager.
 */

import type { GatePresetName } from '../gate/presets.js';
import { HostedHarnessPausedError, isHarnessPaused } from '../harnesses/routing.js';
import { markedInputParty, withoutInputMark } from '../security/turn-input-party.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { HostedSessionAttachments } from './attachments.js';
import { HostedSessionNotReadyError, HostedSessionUnavailableError } from './errors.js';
import { hostedLifecycleCallbacks } from './lifecycle-callbacks.js';
import { resolveHostedModelDefinition } from './model-route.js';
import {
  createHostedSessionRuntime,
  newHostedSessionId,
  type HostedSessionRuntime,
  type HostedSubmitOptions,
} from './session-runtime.js';
import type {
  CreateHostedSessionInput,
  HostedSessionRecord,
  HostedSessionTerminationReason,
} from './types.js';
import type { HostedWorkspaceFloorLease } from './workspace-floor.js';
import {
  RESTART_NOTICE,
  assertSessionCapacity,
  assertSessionUsable,
  assertUsable,
  attachmentLeaseMs,
  defaultHarness,
  defaultTitle,
  effectivePolicy,
  hasAttachedClient,
  isSessionHeld,
  requireKnown,
  requireWorkspace,
  surfaceTurnFor,
  wakeTurnWaiters,
  type HostedSessionManagerState,
  type LiveSession,
} from './manager-types.js';
import {
  persist,
  publish,
  releaseTranscript,
  saveConversation,
  saveDurably,
  savePermissionMode,
  sessionContracts,
  settleOwnerQuestions,
} from './manager-persistence.js';

/** Create a hosted session and compose its loop. */
export async function createHostedSession(
  state: HostedSessionManagerState,
  input: CreateHostedSessionInput,
  ownership: { readonly nativeConversation: true; readonly permissionMode?: GatePresetName } | undefined,
  deliverInitialPrompt: (sessionId: string, text: string, delivery: HostedSubmitOptions) => Promise<void>,
): Promise<HostedSessionRecord> {
  assertUsable(state);
  // Own the operation before a factory, registration, or saver can request
  // shutdown. Its final write must never land after shutdown's final record.
  const creation = Promise.resolve().then(() => createSession(state, input, ownership, deliverInitialPrompt));
  state.creations.add(creation);
  try {
    return await creation;
  } finally {
    state.creations.delete(creation);
  }
}

async function createSession(
  state: HostedSessionManagerState,
  input: CreateHostedSessionInput,
  ownership: { readonly nativeConversation: true; readonly permissionMode?: GatePresetName } | undefined,
  deliverInitialPrompt: (sessionId: string, text: string, delivery: HostedSubmitOptions) => Promise<void>,
): Promise<HostedSessionRecord> {
  assertUsable(state);
  if (isHarnessPaused(input.harness)) {
    throw new HostedHarnessPausedError('antigravity');
  }
  const workspaceRoot = requireWorkspace(state, input.workspaceRoot);
  assertSessionCapacity(state);

  const sessionId = newHostedSessionId();
  let lease: HostedWorkspaceFloorLease;
  try {
    lease = await state.floors.acquire(workspaceRoot);
  } catch (error) {
    // Shutdown keeps its own refusal; a floor that could not be built is a
    // refusal that names the workspace and what to check.
    assertUsable(state);
    // A wrapper the floor factory wrote names the step; the cause gives only
    // its name and errno-style code, since its message can carry settings values.
    const wrapped = error instanceof Error && error.cause !== undefined;
    const cause = wrapped ? (error as Error).cause : error;
    const code = cause !== null && typeof cause === 'object' && 'code' in cause && typeof cause.code === 'string' ? cause.code : undefined;
    logger.warn('[hosted-sessions] the workspace floor for a new session could not be built', {
      workspaceRoot, ...(wrapped ? { step: (error as Error).message } : {}),
      name: cause instanceof Error ? cause.name : typeof cause, ...(code === undefined ? {} : { code }),
    });
    throw new HostedSessionUnavailableError(sessionId, `provider setup failed for ${workspaceRoot}; check the provider settings for that workspace, then create the session again`);
  }
  let live: LiveSession;
  try {
    // A factory may await provider readiness while shutdown or another create
    // changes admission. The lease alone does not authorize a new session.
    assertUsable(state);
    assertSessionCapacity(state);
    const model = input.modelId
      ? resolveHostedModelDefinition(lease.floor.services.providerRegistry, input.modelId)
      : undefined;
    const at = state.now();
    // Only pass an explicit per-session harness override here so per-provider
    // routing (`provider.harnesses`) and cross-provider safety guards govern
    // default sessions (legacy `provider.harness` is consulted safely per turn).
    const resolvedHarness = input.harness;
    const runtime = createHostedSessionRuntime({
      sessionId, workspaceRoot, floor: lease.floor,
      ...(ownership?.permissionMode === undefined ? {} : { permissionMode: ownership.permissionMode }),
      systemPrompt: state.options.systemPrompt({ sessionId, workspaceRoot }),
      ...(model === undefined ? {} : { model }),
      ...(input.originSurface ? { originSurface: input.originSurface } : {}),
      ...surfaceTurnFor(state, input.originSurface),
      contracts: sessionContracts(state, sessionId),
      isSessionResumable: (token) => isSessionHeld(state, token),
      permissionModeChanged: (mode) => savePermissionMode(state, sessionId, mode),
      ...(state.options.cloudflareAuthToken ? { cloudflareAuthToken: state.options.cloudflareAuthToken } : {}),
      ...(state.options.ownerQuestions ? { ownerQuestions: state.options.ownerQuestions } : {}),
      ...(state.options.triggers ? { triggers: state.options.triggers } : {}),
      ...(state.options.workPlan ? { workPlan: state.options.workPlan } : {}),
      ...(state.options.hostedHarnesses ? { hostedHarnesses: state.options.hostedHarnesses } : {}),
      ...(resolvedHarness !== undefined ? { harness: resolvedHarness } : {}),
      attended: () => hasAttachedClient(state, sessionId),
      busyEnded: () => wakeTurnWaiters(state, sessionId),
    });
    const resolvedDetachPolicy = effectivePolicy(state, input.detachPolicy ?? null);
    const resolvedClientOrigin = input.clientOrigin
      ? (resolvedDetachPolicy === 'survive' && input.clientOrigin.detached !== true
          ? { ...input.clientOrigin, detached: true as const }
          : input.clientOrigin)
      : undefined;
    const record: HostedSessionRecord = {
      id: sessionId,
      ...(ownership?.nativeConversation ? { nativeConversation: true as const } : {}),
      workspaceRoot,
      title: input.title?.trim() || defaultTitle(input, workspaceRoot),
      status: 'idle',
      detachPolicy: input.detachPolicy ?? null,
      effectiveDetachPolicy: resolvedDetachPolicy,
      attachedClients: input.clientId ? [input.clientId] : [],
      ...(model ? { providerId: model.provider, modelId: model.registryKey } : {}),
      createdAt: at, updatedAt: at, turnCount: 0, messageCount: 0,
      restoredFromDisk: false,
      ...(input.originSurface ? { originSurface: input.originSurface } : {}),
      ...(resolvedClientOrigin ? { clientOrigin: resolvedClientOrigin } : {}),
      ...(input.madeByOwner === true ? { madeByOwner: true as const } : {}),
      contractIds: [],
      permissionMode: runtime.liveTurnControls.getPermissionMode(),
      ...(resolvedHarness !== undefined ? { harness: resolvedHarness } : {}),
    };
    live = {
      record,
      runtime,
      lease,
      restoredConversation: null,
      attached: new HostedSessionAttachments(input.principalId === undefined ? [] : [input.principalId]),
      initialization: null, composition: null, parking: null, termination: null,
      ...(ownership?.permissionMode === undefined ? {} : { modeChosen: true as const }),
    };
    if (input.clientId) live.attached.renew(input.clientId, at, attachmentLeaseMs(state), input.principalId);
    state.sessions.set(sessionId, live);
  } catch (error) {
    lease.release();
    throw error;
  }

  let nativeSaveFailed = false;
  // Own setup before binding, registration, or persistence calls product code.
  const initialization = Promise.resolve().then(() => hostedLifecycleCallbacks.run(state.owner, () =>
    hostedLifecycleCallbacks.run(live, async () => {
      assertSessionUsable(state, live);
      state.options.liveTurns?.bindSession(sessionId, live.runtime!.liveTurnControls);
      state.options.conversations?.opened(sessionId, live.runtime!.conversation, () => saveConversation(state, sessionId));
      assertSessionUsable(state, live);
      await state.spine.register(live.record);
      assertSessionUsable(state, live);
      if (ownership?.nativeConversation) {
        try {
          await saveDurably(state, live, live.runtime?.conversation.toJSON() ?? null);
        } catch (error) {
          nativeSaveFailed = true;
          throw error;
        }
      } else await persist(state, live.record);
      assertSessionUsable(state, live);
    }),
  ));
  live.initialization = initialization;
  try {
    await initialization;
  } catch (error) {
    // The failed setup has settled. Its own cleanup must not await itself.
    live.initialization = null;
    if (!state.disposed && live.record.status !== 'terminated') {
      const detail = nativeSaveFailed
        ? 'Native session initialization durability failed'
        : `Hosted session initialization failed: ${summarizeError(error)}`;
      await terminateSession(state, live, 'killed', detail).catch(() => {});
      if (state.sessions.get(sessionId) === live) state.sessions.delete(sessionId);
    }
    throw error;
  } finally {
    live.initialization = null;
  }
  assertSessionUsable(state, live);
  publish(state, 'hosted-session-created', live.record, { ...(input.clientId ? { clientId: input.clientId } : {}) });

  assertSessionUsable(state, live);
  if (input.initialPrompt && input.initialPrompt.trim().length > 0) {
    // Not awaited: create returns the record, and the turn's progress is on
    // the event stream. A failure before the loop reports its own turn error
    // (the loop could not be composed, the engine was disposed) is logged and
    // published here, so the first prompt is never lost without a trace.
    // The create call itself was authenticated at the gateway: an operator's input. It is the owner's own turn only
    // when the call that asked for it is marked as the owner's (capabilities/builtin/sessions.ts `hosted.new`, from the cause
    // the daemon recorded: their verified program or their sign-in), as a message they typed into their own attached program
    // is; anyone else's stays someone else's input. The turn itself runs with no mark, so nothing after it inherits it.
    // A session the owner made in person (`madeByOwner`, their sign-in or their verified program at the create route) is
    // theirs: its first prompt is their own turn, decided under their mode.
    const ownersOwn = markedInputParty()?.party === 'owner' || live.record.madeByOwner === true;
    void withoutInputMark(() => deliverInitialPrompt(sessionId, input.initialPrompt!, { operatorInput: true, ...(ownersOwn ? { ownerTyped: true } : {}) })).catch((error: unknown) => {
      const detail = `the first prompt was not delivered: ${summarizeError(error)}`;
      logger.warn('[hosted-sessions] the initial prompt of a new session was not delivered', { sessionId, error: summarizeError(error) });
      publish(state, 'hosted-session-turn-ended', live.record, { detail });
    });
  }
  assertSessionUsable(state, live);
  return live.record;
}

/** Compose a restored session's loop on first use, replaying its transcript. */
export async function ensureComposed(state: HostedSessionManagerState, live: LiveSession): Promise<void> {
  assertSessionUsable(state, live);
  if (hostedLifecycleCallbacks.active(live) && (live.initialization || live.composition)) {
    throw new HostedSessionUnavailableError(live.record.id, 'its lifecycle callback cannot await its own initialization');
  }
  await live.initialization;
  assertSessionUsable(state, live);
  if (live.runtime) return;
  const composition = live.composition ?? Promise.resolve().then(() => hostedLifecycleCallbacks.run(state.owner, () =>
    hostedLifecycleCallbacks.run(live, () => composeSession(state, live)),
  ));
  live.composition = composition;
  try {
    await composition;
  } catch (error) {
    // Composition has settled before failure cleanup joins termination. A
    // failure that may pass leaves the session restored for the next attempt.
    if (error instanceof HostedSessionNotReadyError) throw error;
    if (!state.disposed && live.record.status !== 'terminated') {
      await terminateSession(state, live, 'restart-unresumable', `its loop could not be rebuilt: ${summarizeError(error)}`);
    }
    throw error;
  } finally {
    if (live.composition === composition) live.composition = null;
  }
  assertSessionUsable(state, live);
}

async function composeSession(state: HostedSessionManagerState, live: LiveSession): Promise<void> {
  assertSessionUsable(state, live);
  const workspaceRoot = live.record.workspaceRoot;
  let lease: HostedWorkspaceFloorLease;
  try {
    lease = await state.floors.acquire(workspaceRoot);
  } catch (error) {
    throw new HostedSessionNotReadyError(live.record.id, error, `its workspace floor could not be acquired (${summarizeError(error)})`);
  }
  try {
    assertSessionUsable(state, live);
    // Another restored caller may have finished while this lease was pending.
    // Keep its runtime and return this caller's extra reference.
    if (live.runtime) {
      lease.release();
      return;
    }
    let model: ReturnType<typeof resolveHostedModelDefinition> | undefined;
    try {
      model = live.record.modelId
        ? resolveHostedModelDefinition(lease.floor.services.providerRegistry, live.record.modelId)
        : undefined;
    } catch (error) {
      // The provider registry may simply not be ready yet.
      throw new HostedSessionNotReadyError(live.record.id, error, `its model could not be resolved yet (${summarizeError(error)})`);
    }
    const runtime = createHostedSessionRuntime({
      sessionId: live.record.id, workspaceRoot, floor: lease.floor,
      systemPrompt: state.options.systemPrompt({ sessionId: live.record.id, workspaceRoot }),
      ...(model === undefined ? {} : { model }),
      // Rebuilding as the host would move client-owned settings mid-life.
      ...(live.record.originSurface ? { originSurface: live.record.originSurface } : {}),
      ...surfaceTurnFor(state, live.record.originSurface),
      contracts: sessionContracts(state, live.record.id),
      ...(live.record.permissionMode ? { permissionMode: live.record.permissionMode, permissionModeChosen: live.modeChosen === true } : {}),
      isSessionResumable: (token) => isSessionHeld(state, token),
      permissionModeChanged: (mode) => savePermissionMode(state, live.record.id, mode),
      ...(state.options.cloudflareAuthToken ? { cloudflareAuthToken: state.options.cloudflareAuthToken } : {}),
      ...(state.options.ownerQuestions ? { ownerQuestions: state.options.ownerQuestions } : {}),
      ...(state.options.triggers ? { triggers: state.options.triggers } : {}),
      ...(state.options.workPlan ? { workPlan: state.options.workPlan } : {}),
      ...(state.options.hostedHarnesses ? { hostedHarnesses: state.options.hostedHarnesses } : {}),
      ...(live.record.harness !== undefined ? { harness: live.record.harness } : {}),
      attended: () => hasAttachedClient(state, live.record.id),
      busyEnded: () => wakeTurnWaiters(state, live.record.id),
    });
    live.runtime = runtime;
    live.lease = lease;
    assertSessionUsable(state, live);
    replayConversation(live, runtime);
    state.options.liveTurns?.bindSession(live.record.id, runtime.liveTurnControls);
    state.options.conversations?.opened(live.record.id, runtime.conversation, () => saveConversation(state, live.record.id));
    assertSessionUsable(state, live);
    live.record = {
      ...live.record,
      restoredFromDisk: false,
      permissionMode: runtime.liveTurnControls.getPermissionMode(),
      messageCount: runtime.conversation.getMessageCount(),
      updatedAt: state.now(),
    };
  } catch (error) {
    // Once installed, the session's termination/shutdown owns runtime + lease.
    if (live.lease !== lease) lease.release();
    throw error;
  }
}

function replayConversation(live: LiveSession, runtime: HostedSessionRuntime): void {
  const payload = live.restoredConversation;
  if (!payload || typeof payload !== 'object') return;
  try {
    runtime.conversation.fromJSON(payload as Parameters<typeof runtime.conversation.fromJSON>[0]);
    if (live.record.status !== 'terminated') {
      runtime.conversation.addNotice(RESTART_NOTICE, { level: 'warning', kind: 'operational' });
    }
  } catch (error) {
    logger.warn('[hosted-sessions] a restored transcript could not be replayed; the session resumes empty', {
      sessionId: live.record.id,
      error: summarizeError(error),
    });
  } finally {
    live.restoredConversation = null;
  }
}

/**
 * Take a session's loop apart, keeping its transcript.
 *
 * The capture is the load-bearing half: `persist` reads the conversation off
 * the live runtime, so disposing first and persisting after would write an
 * empty transcript over a real one, a session that came back from a restart
 * with nothing in it, which is the silent loss this engine exists to avoid.
 */
async function teardownRuntime(state: HostedSessionManagerState, live: LiveSession): Promise<unknown> {
  // Every step runs even when an earlier one throws, so the floor lease is
  // always released and the record can still be persisted. The first
  // failure is returned for the caller to report.
  let firstError: unknown;
  const step = (action: () => void): void => {
    try { action(); } catch (error) { firstError ??= error; }
  };
  const runtime = live.runtime;
  if (runtime) {
    step(() => { live.restoredConversation = runtime.conversation.toJSON(); });
    step(() => runtime.cancel());
    step(() => state.options.liveTurns?.unbindSession(live.record.id, runtime.liveTurnControls));
    step(() => state.options.conversations?.closed(live.record.id, live.record.status === 'terminated'));
    try {
      await runtime.dispose();
    } catch (error) {
      firstError ??= error;
    }
    live.runtime = null;
  }
  step(() => live.lease?.release());
  live.lease = null;
  return firstError;
}

export function terminateSession(
  state: HostedSessionManagerState,
  live: LiveSession,
  reason: HostedSessionTerminationReason,
  detail: string,
): Promise<HostedSessionRecord> {
  // Awaiting this drain from an owned callback would await that callback.
  // Refuse honestly; only callers outside that invocation can join completion.
  if (hostedLifecycleCallbacks.active(live)) {
    return Promise.reject(new HostedSessionUnavailableError(live.record.id, 'its lifecycle callback cannot await its own termination'));
  }
  if (live.termination) return live.termination;
  if (live.record.status === 'terminated') return Promise.resolve(live.record);
  const at = state.now();
  // Fence synchronously, before yielding or entering any product callback.
  live.record = {
    ...live.record,
    status: 'terminated',
    attachedClients: [],
    terminatedAt: at,
    terminatedReason: reason,
    updatedAt: at,
  };
  state.spine.fence(live.record.id);
  const termination = Promise.resolve().then(() => hostedLifecycleCallbacks.run(state.owner, () =>
    hostedLifecycleCallbacks.run(live, async () => {
      await Promise.allSettled([live.initialization, live.composition, live.parking]);
      await state.spine.drainRegistrations(live.record.id);
      const teardownError = await teardownRuntime(state, live);
      if (teardownError !== undefined) {
        logger.warn('[hosted-sessions] taking a session apart reported an error; it is terminated regardless', {
          sessionId: live.record.id,
          error: summarizeError(teardownError),
        });
      }
      live.attached.clear();
      await persist(state, live.record);
      releaseTranscript(state, live);
      await state.spine.close(live.record.id);
      settleOwnerQuestions(state, live.record);
      publish(state, 'hosted-session-terminated', live.record, {
        detail: teardownError === undefined ? detail : `${detail}; its loop reported an error while stopping: ${summarizeError(teardownError)}`,
      });
      return live.record;
    }),
  ));
  live.termination = termination;
  void termination.catch(() => {});
  return termination;
}

/** End a hosted session on request. */
export async function killSession(
  state: HostedSessionManagerState,
  sessionId: string,
  reason: HostedSessionTerminationReason = 'killed',
): Promise<HostedSessionRecord> {
  const live = requireKnown(state, sessionId);
  return await terminateSession(state, live, reason, 'terminated on request');
}

/**
 * Stop hosting. Every live session is terminated with `daemon-shutdown` and
 * persisted, so the next start reconciles from a record that says what
 * happened rather than from one that claims it is still running.
 */
export function disposeManager(state: HostedSessionManagerState): Promise<void> {
  if (!state.disposal) {
    state.disposed = true;
    // Publish before invoking callbacks. A factory/disposer can request this
    // shutdown, but the actual drain must not inherit its reentry shortcut.
    state.disposal = state.spine.outsideCallbacks(() => hostedLifecycleCallbacks.outsideMany(
      [state.floors, ...state.sessions.values()],
      () => Promise.resolve().then(() => hostedLifecycleCallbacks.run(state.owner, () => shutdownManager(state))),
    ));
    // A recursive caller only requests the fence, so it cannot observe a
    // later failure. Keep the original drain rejected for external callers,
    // while owning its rejection even when the callback was the sole requester.
    void state.disposal.catch(() => {});
  }
  return hostedLifecycleCallbacks.active(state.owner) || hostedLifecycleCallbacks.active(state.floors)
    ? Promise.resolve()
    : state.disposal;
}

async function shutdownManager(state: HostedSessionManagerState): Promise<void> {
  state.spine.stop();
  try {
    await state.options.closeNativeTurns?.();
  } finally {
    // Native close failure remains the caller's error, but cannot abandon
    // workspace factories, runtimes, or floor cleanup already owned here.
    await shutdownSessions(state);
  }
}

async function shutdownSessions(state: HostedSessionManagerState): Promise<void> {
  if (state.attachmentTimer) {
    clearInterval(state.attachmentTimer);
    state.attachmentTimer = null;
  }
  state.contractWorkAdapter?.close();
  state.contractWorkAdapter = null;
  for (const unsubscribe of state.busUnsubscribers.splice(0)) {
    try {
      unsubscribe();
    } catch {
      // A listener that will not detach must not block shutdown.
    }
  }
  try {
    // Admission was fenced synchronously by dispose(). A create already
    // admitted may still be registering or saving its initial idle record;
    // drain it before policy teardown writes the final shutdown record.
    await Promise.allSettled([...state.creations]);
    for (const live of [...state.sessions.values()]) {
      const existingTermination = live.termination;
      if (existingTermination) {
        await existingTermination.catch(() => undefined);
        continue;
      }
      if (live.record.status === 'terminated') continue;
      await Promise.allSettled([live.composition]);
      await state.spine.drainRegistrations(live.record.id);
      const terminationAfterDrain = live.termination;
      if (terminationAfterDrain) {
        await terminationAfterDrain.catch(() => undefined);
        continue;
      }
      // A survive-policy session is not ended by the daemon stopping. That is
      // the whole claim `survive` makes: outliving the client is the small half,
      // outliving a restart (an update swapping the binary, a reboot) is the
      // half that makes it worth having. Its loop comes down, its transcript is
      // written, and the next start restores it idle with an honest line about
      // the turn that did not finish. A kill-policy session ends here, with the
      // reason that actually applies.
      if (effectivePolicy(state, live.record.detachPolicy) === 'survive') {
        await parkForShutdown(state, live).catch(() => undefined);
        if (live.termination) await live.termination.catch(() => undefined);
        continue;
      }
      await terminateSession(state, live, 'daemon-shutdown', 'the daemon is stopping').catch(() => undefined);
    }
  } finally {
    await state.floors.dispose();
  }
}

/**
 * Park a surviving session across a shutdown: loop down, record kept idle,
 * transcript written.
 */
function parkForShutdown(state: HostedSessionManagerState, live: LiveSession): Promise<void> {
  if (live.parking) return live.parking;
  // An explicit kill may arrive while this idle save is pending. It fences
  // immediately, then waits for this admitted write before its final record.
  const parking = Promise.resolve().then(() => hostedLifecycleCallbacks.run(live, async () => {
    if (live.termination) return;
    const teardownError = await teardownRuntime(state, live);
    if (teardownError !== undefined) {
      logger.warn('[hosted-sessions] taking a session apart for shutdown reported an error', { sessionId: live.record.id, error: summarizeError(teardownError) });
    }
    live.attached.clear();
    live.record = {
      ...live.record,
      status: 'idle',
      attachedClients: [],
      updatedAt: state.now(),
    };
    await persist(state, live.record);
    if (live.termination) return;
    publish(state, 'hosted-session-detached', live.record, {
      detail: 'the daemon is stopping; this session survives and is reattachable after the restart',
    });
  }));
  live.parking = parking;
  return parking;
}
