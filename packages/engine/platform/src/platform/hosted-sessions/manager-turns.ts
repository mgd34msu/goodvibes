/**
 * manager-turns.ts, turn delivery, steering, runtime bus turn observation,
 * native conversation dispatch, hardened continuation ownership/checkpoints,
 * and native availability waiting for HostedSessionManager.
 */

import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { buildProviderUserContent } from '../companion/companion-chat-attachments.js';
import { withInvocationClientOrigin } from '../control-plane/origin-liveness.js';
import type { TurnEvent } from '../runtime/events/index.js';
import {
  canonicalNativeConversationContinuation,
  captureNativeConversationContinuation,
  createNativeContinuationSnapshotOwner,
  type NativeConversationContinuation,
} from '../workflow/work-ledger/native-continuation-context.js';
import type { NativeSelectedDiffContext } from '../workflow/work-ledger/native-diff-context.js';
import { readNativeConversationTurnPermit, type NativeConversationTurnPermit } from '../workflow/work-ledger/native-intake-client.js';
import {
  isValidatedNativeConversationCapture,
  validatedNativeCaptureContinuation,
  type NativeConversationCapture,
} from '../workflow/work-ledger/native-intake-types.js';
import { HostedSessionUnavailableError } from './errors.js';
import type { HostedSubmitOptions } from './session-runtime.js';
import type { HostedSessionLifecycleEvent } from './types.js';
import {
  NATIVE_AVAILABILITY_FALLBACK_MS,
  assertSessionUsable,
  requireLive,
  wakeTurnWaiters,
  type HostedSessionManagerState,
  type LiveSession,
  type NativeCheckpointWrite,
  type NativeContinuationSnapshotOwner,
} from './manager-types.js';
import { historyOfLive, noteTurnCompleted, persist, publish, saveDurably } from './manager-persistence.js';
import { ensureComposed } from './manager-lifecycle.js';

const nativeContinuationApply = Reflect.apply;
const NativeContinuationOwnerMap = WeakMap;
const nativeContinuationGet = WeakMap.prototype.get;
const nativeContinuationSet = WeakMap.prototype.set;

/** Build the manager's prototype-hardened native continuation owner table. */
export function createNativeContinuationOwnerMap(): WeakMap<LiveSession, NativeContinuationSnapshotOwner> {
  return new NativeContinuationOwnerMap<LiveSession, NativeContinuationSnapshotOwner>();
}

/**
 * Drive a turn on a hosted session: the path `sessions.steer` /
 * `sessions.followUp` reach, and the one `create`'s initial prompt uses.
 * `operatorInput` marks input an authenticated operator sent; it starts the
 * session's next untrusted-content turn (session-runtime.ts).
 * `answersContractQuestion` sends it as the answer to that open contract question.
 * `ownerTyped`: the owner typed it into their own program attached here (session-runtime.ts).
 */
export async function deliverSession(
  state: HostedSessionManagerState,
  sessionId: string,
  text: string,
  correlationId?: string,
  delivery?: HostedSubmitOptions,
): Promise<void> {
  const live = requireLive(state, sessionId);
  await ensureComposed(state, live);
  assertSessionUsable(state, live);
  const runtime = live.runtime;
  if (!runtime) throw new HostedSessionUnavailableError(sessionId, 'its loop could not be composed');
  try {
    await withInvocationClientOrigin(live.record.clientOrigin, () => runtime.submit(text, correlationId, delivery));
  } finally {
    live.record = {
      ...live.record,
      messageCount: runtime.conversation.getMessageCount(),
      updatedAt: state.now(),
    };
    await persist(state, live.record);
  }
}

/**
 * A steer (`sessions.steer`) while this session runs a turn: the message goes into that turn before its next request
 * to the model. False when no turn runs (or the session has no loop): the caller delivers it, which starts one.
 * Propagates `PreInputHookBlockedError` when `Pre:input:submit` blocks or empties the steer.
 */
export async function steerRunningSession(
  state: HostedSessionManagerState,
  sessionId: string,
  text: string,
  correlationId?: string,
  delivery?: Pick<HostedSubmitOptions, 'operatorInput' | 'ownerTyped' | 'preInputChecked'>,
): Promise<boolean> {
  const live = state.sessions.get(sessionId);
  if (!live?.runtime || !live.runtime.isRunning()) return false;
  return await live.runtime.steer(text, correlationId, delivery);
}

/** Dedicated native path: exact broker input, real permit, no ordinary queue/retry. */
export async function deliverNativeTurn(
  state: HostedSessionManagerState,
  sessionId: string,
  inputId: string,
  permit: NativeConversationTurnPermit,
): Promise<void> {
  const source = readNativeConversationTurnPermit(permit);
  const live = requireLive(state, sessionId);
  await ensureComposed(state, live);
  assertSessionUsable(state, live);
  const input = state.options.spine?.getInputsSince(sessionId, {}).find((value) => value.id === inputId);
  if (!input || input.state !== 'delivered' || input.body !== source.text || input.correlationId !== `session-input:${inputId}`
    || JSON.stringify(input.metadata?.['nativeConversation']) !== JSON.stringify({ projectId: source.projectId, requestId: source.requestId, sourceRef: source.sourceRef })
    || !live.runtime) throw new Error('Native hosted broker identity mismatch');
  if (source.continuation) {
    if (source.continuation.sessionId !== sessionId) throw new Error('Native continuation session mismatch');
    assertNativeContinuation(state, source.continuation, permit);
  }
  if (!state.nativeCheckpoints.has(sessionId)) checkpointNative(state, live);
  const before = state.nativeCheckpointWrites.get(sessionId);
  // Files sent with the request reach the model the way a chat message's do:
  // small text and images inline, anything else named as not read.
  const content = source.attachments
    ? await buildProviderUserContent(source.text, source.attachments, state.options.artifacts ?? null)
    : undefined;
  const runtime = live.runtime;
  const correlationId = input.correlationId;
  await withInvocationClientOrigin(
    live.record.clientOrigin,
    () => runtime.submitNative(
      permit,
      input.id,
      correlationId,
      content === undefined ? undefined : typeof content === 'string' ? [{ type: 'text', text: content }] : content,
    ),
  );
  live.record = { ...live.record, messageCount: live.runtime.conversation.getMessageCount(), updatedAt: state.now() };
  // Unlike ordinary best-effort persistence, this failure prevents a completion receipt.
  // A completed turn was already saved durably when it ended; wait for that
  // save instead of writing the same transcript a second time.
  const completed = state.nativeCheckpointWrites.get(sessionId);
  if (completed && completed !== before && completed.revision === live.runtime.conversation.revisionSource.revision()) await completed.done;
  else await saveNativeTranscript(state, live);
  if (!live.runtime.isRunning()) {
    try { checkpointNative(state, live); }
    catch { state.nativeCheckpoints.set(sessionId, null); }
  }
}

/** Native owner cancellation interrupts only its exact hosted session. True only when that turn was still running and was aborted. */
export function cancelNativeTurn(state: HostedSessionManagerState, sessionId: string, permit: NativeConversationTurnPermit): boolean {
  return state.sessions.get(sessionId)?.runtime?.cancelNative(permit) ?? false;
}

async function saveNativeTranscript(
  state: HostedSessionManagerState,
  live: LiveSession,
  context: NativeConversationContinuation | null = null,
): Promise<void> {
  const runtime = live.runtime;
  const revision = runtime?.conversation.revisionSource.revision();
  await saveDurably(state, live, runtime?.conversation.toJSON() ?? null);
  if (revision !== undefined) state.nativeDurable.set(live.record.id, { revision, context });
}

function continuationOwner(state: HostedSessionManagerState, live: LiveSession): NativeContinuationSnapshotOwner {
  let owner = nativeContinuationApply(nativeContinuationGet, state.nativeContinuationOwners, [live]) as NativeContinuationSnapshotOwner | undefined;
  if (!owner) {
    owner = createNativeContinuationSnapshotOwner();
    nativeContinuationApply(nativeContinuationSet, state.nativeContinuationOwners, [live, owner]);
  }
  return owner;
}

function snapshotNative(state: HostedSessionManagerState, live: LiveSession): NativeConversationContinuation {
  // Continuation evidence is the transcript text: role and content only.
  const messages = historyOfLive(live).map(({ role, content }) => ({ role, content }));
  const context = continuationOwner(state, live).capture(live.record.id, messages);
  return context;
}

function checkpointNative(state: HostedSessionManagerState, live: LiveSession): NativeConversationContinuation {
  const context = snapshotNative(state, live);
  state.nativeCheckpoints.set(live.record.id, context);
  state.nativeCheckpointWrites.delete(live.record.id);
  return context;
}

/**
 * The terminal event precedes the next queued user append. Snapshot there and
 * save the transcript durably: this is the one save of a completed native
 * turn. True when that save was started, so the caller does not save again.
 */
function captureCompletedNativeCheckpoint(state: HostedSessionManagerState, live: LiveSession): boolean {
  if (!live.runtime || (!live.record.nativeConversation && !state.nativeCheckpoints.has(live.record.id))) return false;
  let context: NativeConversationContinuation;
  try { context = snapshotNative(state, live); }
  catch {
    state.nativeCheckpointWrites.delete(live.record.id);
    state.nativeCheckpoints.set(live.record.id, null);
    return false;
  }
  const sessionId = live.record.id;
  const revision = live.runtime.conversation.revisionSource.revision();
  // toJSON copies the messages, so a later append cannot change what is queued.
  const transcript: unknown = live.runtime.conversation.toJSON();
  let checkpoint!: NativeCheckpointWrite;
  const write = saveDurably(state, live, transcript).then(() => {
    state.nativeDurable.set(sessionId, { revision, context });
    if (state.nativeCheckpointWrites.get(sessionId) === checkpoint) state.nativeCheckpoints.set(sessionId, context);
  }, (error) => {
    if (state.nativeCheckpointWrites.get(sessionId) === checkpoint) state.nativeCheckpoints.set(sessionId, null);
    throw error;
  });
  checkpoint = { context, done: write, revision };
  state.nativeCheckpointWrites.set(sessionId, checkpoint);
  void write.catch(() => {});
  return true;
}

export async function captureNativeContinuation(
  state: HostedSessionManagerState,
  sessionId: string,
): Promise<NativeConversationContinuation> {
  const live = requireLive(state, sessionId);
  await ensureComposed(state, live);
  assertSessionUsable(state, live);
  if (live.runtime?.isRunning()) {
    const pending = state.nativeCheckpointWrites.get(sessionId);
    const previous = pending?.context ?? state.nativeCheckpoints.get(sessionId);
    if (!previous) throw new Error('Native continuation completed checkpoint unavailable');
    await pending?.done;
    assertNativeContinuation(state, previous);
    return captureNativeConversationContinuation(previous);
  }
  // The transcript the last turn saved durably is the continuation while no
  // message has been added since: hand back that snapshot without saving again.
  const revision = live.runtime?.conversation.revisionSource.revision();
  const pending = state.nativeCheckpointWrites.get(sessionId);
  if (pending && pending.revision === revision) { await pending.done; return pending.context; }
  const saved = state.nativeDurable.get(sessionId);
  if (saved?.context && saved.revision === revision) return saved.context;
  // Ordinary completed inputs may have appended since the preceding native
  // checkpoint. Freeze and durably publish the complete idle transcript now;
  // an appended new turn does not rewrite this submission-time snapshot.
  const context = snapshotNative(state, live);
  const completionAtCapture = state.nativeCheckpointWrites.get(sessionId);
  await saveNativeTranscript(state, live, context);
  assertNativeContinuation(state, context);
  if (state.nativeCheckpointWrites.get(sessionId) === completionAtCapture) state.nativeCheckpoints.set(sessionId, context);
  return context;
}

export function assertNativeContinuation(
  state: HostedSessionManagerState,
  value: NativeConversationContinuation,
  origin?: NativeConversationCapture | NativeConversationTurnPermit,
): void {
  const context = captureNativeConversationContinuation(value);
  const live = requireLive(state, context.sessionId);
  let proven = continuationOwner(state, live).owns(context);
  if (!proven && origin) {
    if (isValidatedNativeConversationCapture(origin)) proven = validatedNativeCaptureContinuation(origin, context);
    else { try { proven = isDeepStrictEqual(readNativeConversationTurnPermit(origin).continuation, context); } catch { /* A copied/foreign permit cannot provide the source. */ } }
  }
  // Legacy bare contexts retain their original wire-content verification.
  // V2 needs actual native issuance or validated saved source/turn ownership;
  // a public version flag and matching transcript alone cannot mint it.
  if (!live.runtime || (context.version === 2 ? !proven : !proven && createHash('sha256').update(canonicalNativeConversationContinuation(context.sessionId, context.messages, context.selectedDiff)).digest('hex') !== context.revision)) {
    throw new Error('Native continuation context changed or its original source is unavailable');
  }
  const current = historyOfLive(live);
  if (current.length < context.messages.length || context.messages.some((message, index) =>
    message.role !== current[index]?.role || message.content !== current[index]?.content)) throw new Error('Native continuation prefix changed');
}

/** Actual selected-diff derivation keeps the original native transcript
 * owner; arbitrary data/copies cannot become this live session's snapshot. */
export function withNativeContinuationDiff(
  state: HostedSessionManagerState,
  value: NativeConversationContinuation,
  selectedDiff: NativeSelectedDiffContext,
): NativeConversationContinuation {
  const context = captureNativeConversationContinuation(value);
  const live = requireLive(state, context.sessionId);
  assertNativeContinuation(state, context);
  return continuationOwner(state, live).withSelectedDiff(context, selectedDiff);
}

/** Host FIFO waits for actual runtime ownership, never ordinary queue acceptance. */
export async function waitForNativeAvailability(
  state: HostedSessionManagerState,
  sessionId: string,
  signal: AbortSignal,
): Promise<void> {
  for (;;) {
    signal.throwIfAborted();
    const live = requireLive(state, sessionId);
    await ensureComposed(state, live);
    assertSessionUsable(state, live);
    signal.throwIfAborted();
    if (live.runtime && !live.runtime.isRunning() && !live.runtime.orchestrator.isThinking
      && live.runtime.liveTurnControls.listQueuedMessages().length === 0) return;
    // Woken by a turn's start or end event and by the runtime letting go of
    // the session (a submitted turn settled, a queued message deleted); one
    // long fallback covers a missed wake.
    await nextTurnChange(state, sessionId, signal, NATIVE_AVAILABILITY_FALLBACK_MS);
  }
}

/** Resolves at the session's next turn start or end, or after `ms`; rejects on abort. */
function nextTurnChange(state: HostedSessionManagerState, sessionId: string, signal: AbortSignal, ms: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let waiters = state.turnWaiters.get(sessionId);
    if (!waiters) { waiters = new Set(); state.turnWaiters.set(sessionId, waiters); }
    const own = waiters;
    const finish = (): void => {
      clearTimeout(timer);
      signal.removeEventListener('abort', abort);
      own.delete(wake);
      if (own.size === 0 && state.turnWaiters.get(sessionId) === own) state.turnWaiters.delete(sessionId);
    };
    const wake = (): void => { finish(); resolve(); };
    const abort = (): void => { finish(); reject(signal.reason); };
    const timer = setTimeout(wake, ms);
    timer.unref?.();
    own.add(wake);
    signal.addEventListener('abort', abort, { once: true });
  });
}

/**
 * Turn transitions, observed on the shared bus and attributed by session id.
 *
 * The engine does not wrap the orchestrator to learn this: the events it
 * already emits are the truth, and reading them keeps one source rather than
 * two that can disagree.
 */
export function observeTurnEvents(state: HostedSessionManagerState): void {
  const bus = state.options.runtimeBus;
  // A native start can submit its turn before the caller learns the session
  // id and opens SSE. Keep the original envelopes in the gateway's bounded
  // replay ring; never re-emit them or invent a render/correlation identity.
  for (const domain of ['turn', 'tools'] as const) {
    state.busUnsubscribers.push(bus.onDomain(domain, (envelope) => {
      if (state.disposed || !envelope.sessionId) return;
      const live = state.sessions.get(envelope.sessionId);
      if (!live?.record.nativeConversation || live.record.status === 'terminated') return;
      state.publisher?.retainRuntimeEvent?.(domain, envelope);
    }));
  }
  // Turn ids each session has submitted and not yet ended. A turn whose only
  // terminal event is PREFLIGHT_FAIL ends the session's run only when that
  // id was submitted; a rejected duplicate submission reports its own fresh
  // id while the real turn keeps running.
  const openTurns = new Map<string, Set<string>>();
  const opened = (sessionId: string): Set<string> => {
    let turns = openTurns.get(sessionId);
    if (!turns) { turns = new Set(); openTurns.set(sessionId, turns); }
    return turns;
  };
  const mark = (sessionId: string | undefined, status: 'running' | 'idle', event: HostedSessionLifecycleEvent, detail: string, turnId?: string): void => {
    if (!sessionId) return;
    // A queued native turn rechecks availability now (waitForNativeAvailability), after the record below is updated.
    queueMicrotask(() => wakeTurnWaiters(state, sessionId));
    const live = state.sessions.get(sessionId);
    if (!live || live.record.status === 'terminated') { openTurns.delete(sessionId); return; }
    if (status === 'running' && turnId !== undefined) opened(sessionId).add(turnId);
    else if (status === 'idle' && turnId !== undefined) {
      const turns = opened(sessionId);
      turns.delete(turnId);
      if (turns.size > 0) return;
      openTurns.delete(sessionId);
    } else if (status === 'idle') openTurns.delete(sessionId);
    // A turn ends only once: an end event for a session that is not running
    // (a second end event for one turn, a stray cancel) counts nothing and
    // publishes nothing. A start on a running session is a re-assertion.
    if (status === 'idle' && live.record.status !== 'running') return;
    live.record = {
      ...live.record,
      status,
      updatedAt: state.now(),
      ...(status === 'idle'
        ? { turnCount: live.record.turnCount + 1, lastTurnAt: state.now(), messageCount: live.runtime?.conversation.getMessageCount() ?? live.record.messageCount }
        : {}),
    };
    const savedDurably = status === 'idle' && detail === 'completed' && captureCompletedNativeCheckpoint(state, live);
    publish(state, event, live.record, { detail });
    if (status === 'idle' && !savedDurably) void persist(state, live.record).catch(() => undefined);
  };
  state.busUnsubscribers.push(
    bus.on<Extract<TurnEvent, { type: 'TURN_SUBMITTED' }>>('TURN_SUBMITTED', (envelope) => mark(envelope.sessionId, 'running', 'hosted-session-turn-started', 'a turn was submitted', envelope.payload.turnId)),
    bus.on<Extract<TurnEvent, { type: 'TURN_COMPLETED' }>>('TURN_COMPLETED', (envelope) => {
      noteTurnCompleted(state, envelope.sessionId, envelope.payload.turnId);
      mark(envelope.sessionId, 'idle', 'hosted-session-turn-ended', 'completed');
    }),
    bus.on('TURN_ERROR', (envelope) => mark(envelope.sessionId, 'idle', 'hosted-session-turn-ended', 'errored')),
    bus.on('TURN_CANCEL', (envelope) => mark(envelope.sessionId, 'idle', 'hosted-session-turn-ended', 'cancelled')),
    bus.on<Extract<TurnEvent, { type: 'PREFLIGHT_FAIL' }>>('PREFLIGHT_FAIL', (envelope) => {
      if (!envelope.sessionId || !openTurns.get(envelope.sessionId)?.has(envelope.payload.turnId)) return;
      mark(envelope.sessionId, 'idle', 'hosted-session-turn-ended', 'preflight failed', envelope.payload.turnId);
    }),
  );
}
