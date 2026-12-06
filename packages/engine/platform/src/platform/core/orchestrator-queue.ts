import {
  admitNativeConversationTurn,
  failNativeConversationTurn,
  NativeConversationTurnAdmissionError,
  nativeTurnContent,
  settleNativeConversationTurn,
  validateNativeConversationTurn,
  type NativeConversationTurnAdmission,
} from './native-turn-admission.js';
import type { ConversationManager } from './conversation.js';
import type { ContentPart } from '../providers/interface.js';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import type { SessionLineageTracker } from './session-lineage.js';
import type { ConversationFollowUpItem } from './conversation-follow-ups.js';
import type { OrchestratorFollowUpRuntime } from './orchestrator-follow-up-runtime.js';
import { deleteQueuedMessage, editQueuedMessage } from './orchestrator-live-turn.js';
import type { RuntimeEventBus } from '../runtime/events/index.js';
import { emitQueuedMessagesChanged } from '../runtime/emitters/index.js';
import {
  createEmitterContext,
  getSessionLineageTracker,
  type OrchestratorCoreServices,
} from './orchestrator-runtime.js';
import { currentTurn, inputOriginIsOwnerDirect } from '../security/turn-boundary.js';
import { markedInputParty, turnInputParty, withInputParty, withoutInputMark, type TurnInputParty } from '../security/turn-input-party.js';
import {
  guestCaller,
  MAX_TURN_REQUESTS,
  QueuedInputUndeliveredError,
  sameRequestContent,
  type GuestCaller,
  type OrchestratorUserInputOptions,
  type QueuedInputSettlement,
  type QueuedOrchestratorMessage,
  type TurnRequest,
  type TurnSteerEntry,
} from './orchestrator-types.js';

export interface OrchestratorQueueHost {
  readonly conversation: ConversationManager;
  readonly runtimeBus: RuntimeEventBus | null;
  readonly messageQueue: QueuedOrchestratorMessage[];
  readonly turnSteers: TurnSteerEntry[];
  readonly turnRequests: Map<string, TurnRequest>;
  readonly ownedSessionLineageTracker: SessionLineageTracker;
  readonly followUpRuntime: OrchestratorFollowUpRuntime;
  readonly requestRender: () => void;
  readonly getSessionId: () => string;
  readonly getCoreServices: () => OrchestratorCoreServices;
  readonly isDisposed: () => boolean;
  readonly isTurnOccupied: () => boolean;
  readonly isTurnInFlight: () => boolean;
  readonly getNativeConversationProjectId: () => string | undefined;
  readonly nextQueuedMessageId: () => string;
  readonly runScopedTurn: (
    text: string,
    content: ContentPart[] | undefined,
    options: OrchestratorUserInputOptions | undefined,
    nativeTurn?: NativeConversationTurnAdmission,
    resume?: string,
    guest?: GuestCaller,
  ) => Promise<void>;
}

/** Broadcast a pending-queue mutation as a runtime.session event (wire-honest). */
export function emitOrchestratorQueueChange(
  host: Pick<OrchestratorQueueHost, 'runtimeBus' | 'getSessionId' | 'messageQueue'>,
  action: 'enqueued' | 'edited' | 'deleted' | 'delivered',
  messageId: string,
): void {
  if (!host.runtimeBus) return;
  const sessionId = host.getSessionId();
  emitQueuedMessagesChanged(host.runtimeBus, createEmitterContext(sessionId, 'queue'), {
    sessionId,
    action,
    messageId,
    pendingCount: host.messageQueue.length,
  });
}

/** Replace a still-queued message's text; false once delivered (immutable). */
export function editOrchestratorQueuedMessage(
  host: Pick<OrchestratorQueueHost, 'messageQueue' | 'runtimeBus' | 'getSessionId' | 'requestRender'>,
  id: string,
  text: string,
): boolean {
  if (host.messageQueue.some((message) => message.id === id && message.nativeTurn)) return false;
  const edited = editQueuedMessage(host.messageQueue, id, text);
  if (edited) {
    emitOrchestratorQueueChange(host, 'edited', id);
    host.requestRender();
  }
  return edited;
}

/** Remove a still-queued message before delivery; false once delivered. */
export function deleteOrchestratorQueuedMessage(
  host: Pick<OrchestratorQueueHost, 'messageQueue' | 'runtimeBus' | 'getSessionId' | 'requestRender'>,
  id: string,
): boolean {
  const queued = host.messageQueue.find((message) => message.id === id);
  const deleted = deleteQueuedMessage(host.messageQueue, id);
  if (deleted && queued?.nativeTurn) settleNativeConversationTurn(queued.nativeTurn);
  // The owner removed it on purpose: its submitter's wait is over, not failed.
  if (deleted) queued?.settlement?.resolve();
  if (deleted) {
    emitOrchestratorQueueChange(host, 'deleted', id);
    host.requestRender();
  }
  return deleted;
}

/** Settle and clear every queued message when the orchestrator is disposed. */
export function disposeOrchestratorMessageQueue(messageQueue: QueuedOrchestratorMessage[]): void {
  // Settle each queued entry once: a second dispose finds an empty queue, and a
  // disposed orchestrator no longer reports itself busy.
  for (const queued of messageQueue.splice(0)) {
    if (queued.nativeTurn) failNativeConversationTurn(queued.nativeTurn, false);
    queued.settlement?.reject(new QueuedInputUndeliveredError());
  }
}

/** Record a turn's original request in the bounded history used by background-work recovery. */
export function recordOrchestratorTurnRequest(
  turnRequests: Map<string, TurnRequest>,
  turnId: string,
  request: TurnRequest,
): void {
  turnRequests.set(turnId, Object.freeze(request));
  while (turnRequests.size > MAX_TURN_REQUESTS) {
    turnRequests.delete(turnRequests.keys().next().value!);
  }
}

/** Guest provenance captured when a steer is submitted (kept off the public TurnSteerEntry shape). */
const steerGuestProvenance = new WeakMap<TurnSteerEntry, GuestCaller>();
/** Turn input party captured when a steer is submitted (kept off the public TurnSteerEntry shape). */
const steerPartyProvenance = new WeakMap<TurnSteerEntry, TurnInputParty>();
/** Turn input party captured when a message is queued (kept off the public QueuedOrchestratorMessage shape). */
const queuedPartyProvenance = new WeakMap<QueuedOrchestratorMessage, TurnInputParty>();

function readSteerGuest(steer: TurnSteerEntry): GuestCaller | undefined {
  return steerGuestProvenance.get(steer) ?? (steer as { readonly guest?: GuestCaller | undefined }).guest;
}

function sameTurnParty(a: TurnInputParty, b: TurnInputParty): boolean {
  if (a.party === 'owner') return b.party === 'owner';
  return b.party === 'other' && a.who === b.who && a.madeFor === b.madeFor;
}

function partyOfSteerSubmission(options: OrchestratorUserInputOptions | undefined): TurnInputParty {
  const marked = markedInputParty();
  if (marked !== undefined) return marked;
  if (options?.origin !== undefined) {
    return inputOriginIsOwnerDirect(options.origin)
      ? { party: 'owner' }
      : {
          party: 'other',
          who: options.origin.surface === 'service'
            ? 'input an outside caller sent'
            : `a message on ${options.origin.surface ?? 'unknown'}`,
        };
  }
  return turnInputParty();
}

/**
 * Put a message into the turn running now: it is added to the conversation before the turn's next request to the
 * model (after the tool calls running finish or are stopped). False when no turn runs, and the caller starts one
 * with it instead (`handleUserInput`). A turn that makes no further request leaves it to run as the next turn.
 */
export function steerOrchestratorRunningTurn(
  host: Pick<OrchestratorQueueHost, 'isDisposed' | 'isTurnInFlight' | 'turnSteers' | 'requestRender'>,
  text: string,
  options?: OrchestratorUserInputOptions | undefined,
): boolean {
  if (host.isDisposed() || !text.trim() || !host.isTurnInFlight()) return false;
  const guest = guestCaller();
  const party = partyOfSteerSubmission(options);
  const entry: TurnSteerEntry & { readonly guest?: GuestCaller | undefined } = {
    text,
    ...(options ? { options } : {}),
    ...(guest ? { guest } : {}),
  };
  if (guest) steerGuestProvenance.set(entry, guest);
  steerPartyProvenance.set(entry, party);
  host.turnSteers.push(entry);
  host.requestRender();
  return true;
}

/**
 * The messages sent into the running turn since its last request, for the turn loop to add before its next one.
 * A guest or mismatched-authority steer (e.g. non-owner `sessions.steer` against an owner-direct turn, or vice
 * versa) is never folded into the running turn: it stays in `turnSteers` so `requeueUntakenOrchestratorSteers`
 * runs it as its own appropriately-scoped turn once the running turn ends.
 */
export function takeOrchestratorTurnSteers(turnSteers: TurnSteerEntry[]): readonly string[] {
  const activeGuest = guestCaller();
  const activeOwnerDirect = inputOriginIsOwnerDirect(currentTurn()?.origin);
  const activeParty = turnInputParty();
  const taken: string[] = [];
  const remaining: TurnSteerEntry[] = [];
  for (const steer of turnSteers.splice(0)) {
    const steerGuest = readSteerGuest(steer);
    let samePrincipal: boolean;
    if (steerGuest !== undefined || activeGuest !== undefined) {
      samePrincipal = steerGuest !== undefined
        && activeGuest !== undefined
        && steerGuest.actor.id === activeGuest.actor.id
        && steerGuest.surface === activeGuest.surface;
    } else {
      const steerOwnerDirect = inputOriginIsOwnerDirect(steer.options?.origin);
      const steerParty = steerPartyProvenance.get(steer) ?? partyOfSteerSubmission(steer.options);
      samePrincipal = steerOwnerDirect === activeOwnerDirect && sameTurnParty(steerParty, activeParty);
    }
    if (samePrincipal) {
      taken.push(steer.text);
    } else {
      remaining.push(steer);
    }
  }
  if (remaining.length > 0) turnSteers.push(...remaining);
  return taken;
}

/** A message sent into a turn that ended before its next request runs as the next turn, ahead of the queue. */
export function requeueUntakenOrchestratorSteers(
  host: Pick<OrchestratorQueueHost, 'isDisposed' | 'isTurnInFlight' | 'turnSteers' | 'nextQueuedMessageId' | 'messageQueue' | 'runtimeBus' | 'getSessionId'>,
): void {
  if (host.isDisposed() || host.isTurnInFlight()) return;
  for (const steer of host.turnSteers.splice(0).reverse()) {
    const id = host.nextQueuedMessageId();
    const guest = readSteerGuest(steer);
    const party = steerPartyProvenance.get(steer);
    const queued: QueuedOrchestratorMessage = {
      id,
      queuedAt: Date.now(),
      text: steer.text,
      options: steer.options,
      ...(guest ? { guest } : {}),
    };
    if (party !== undefined) queuedPartyProvenance.set(queued, party);
    host.messageQueue.unshift(queued);
    emitOrchestratorQueueChange(host, 'enqueued', id);
  }
}

/**
 * Drain queued user messages sequentially while nothing occupies a turn.
 * Compaction only ever runs inside a turn, so the turn that owns it drains
 * the queue when it ends.
 */
export async function drainOrchestratorMessageQueue(host: OrchestratorQueueHost): Promise<void> {
  let failure: unknown;
  requeueUntakenOrchestratorSteers(host);
  while (!host.isDisposed() && host.messageQueue.length > 0 && !host.isTurnOccupied()) {
    const next = host.messageQueue.shift()!;
    const nextParty = queuedPartyProvenance.get(next);
    emitOrchestratorQueueChange(host, 'delivered', next.id);
    try {
      const runQueued = (): Promise<void> =>
        host.runScopedTurn(next.text, next.content, next.options, next.nativeTurn, undefined, next.guest);
      await (nextParty !== undefined ? withInputParty(nextParty, runQueued) : withoutInputMark(runQueued));
      next.settlement?.resolve();
    } catch (error) {
      next.settlement?.reject(error);
      failure ??= error;
    }
    requeueUntakenOrchestratorSteers(host);
  }
  host.followUpRuntime.scheduleFlush();
  if (failure !== undefined) throw failure;
}

/**
 * Entry point for a user-submitted message.
 * Queues if already occupied, otherwise kicks off the LLM turn and drains queued inputs.
 */
export async function handleOrchestratorUserInput(
  host: OrchestratorQueueHost,
  text: string,
  content?: ContentPart[],
  options?: OrchestratorUserInputOptions | undefined,
): Promise<void> {
  // Read now: a queued message runs later, inside whatever turn drains the queue.
  const callerGuest = guestCaller();
  const callerParty = markedInputParty();
  const nativeProjectId = host.getNativeConversationProjectId();
  // Authenticate and detach before any queue, transcript, or event mutation.
  if (options?.nativeConversationTurnPermit) {
    if (!nativeProjectId) throw new NativeConversationTurnAdmissionError('identity_mismatch');
    validateNativeConversationTurn(options.nativeConversationTurnPermit, text, content, nativeProjectId);
    if (options.requireImmediateNativeTurn && (host.isDisposed() || host.isTurnOccupied())) {
      throw new NativeConversationTurnAdmissionError('recovery_required');
    }
  }
  if (host.isDisposed()) return;
  if (!text.trim() && !content?.length) return;
  const nativeTurn = options?.nativeConversationTurnPermit
    ? admitNativeConversationTurn(options.nativeConversationTurnPermit, text, content, nativeProjectId)
    : undefined;
  if (nativeTurn === null) return;
  options = options
    ? Object.freeze({ ...options, ...(options.origin ? { origin: Object.freeze({ ...options.origin }) } : {}) })
    : undefined;
  if (nativeTurn && content && options?.nativeConversationTurnPermit) {
    content = nativeTurnContent(options.nativeConversationTurnPermit, text, content);
  }

  if (host.isTurnOccupied()) {
    const id = host.nextQueuedMessageId();
    let settled: Promise<void> | undefined;
    let settlement: QueuedInputSettlement | undefined;
    if (options?.awaitQueuedTurn) {
      settled = new Promise<void>((resolve, reject) => {
        settlement = { resolve, reject };
      });
    }
    const queued: QueuedOrchestratorMessage = {
      id,
      queuedAt: Date.now(),
      text,
      content,
      options,
      nativeTurn,
      settlement,
      ...(callerGuest ? { guest: callerGuest } : {}),
    };
    if (callerParty !== undefined) queuedPartyProvenance.set(queued, callerParty);
    host.messageQueue.push(queued);
    emitOrchestratorQueueChange(host, 'enqueued', id);
    host.requestRender();
    return settled;
  }

  // Set the original task on the first user message (idempotent, subsequent calls are no-ops)
  getSessionLineageTracker(host.getCoreServices(), host.ownedSessionLineageTracker).setOriginalTask(text);

  // Run this turn, then any messages queued while it was occupied.
  try {
    await host.runScopedTurn(text, content, options, nativeTurn, undefined, callerGuest);
  } finally {
    if (options?.requireImmediateNativeTurn && nativeTurn) {
      // The native owner joins only this input. Other queued turns have their
      // own lifetime and must not become this dispatch's completion/cancel target.
      void drainOrchestratorMessageQueue(host).catch((error) =>
        logger.warn('Queued turn failed after native delivery', { error: summarizeError(error) }),
      );
    } else {
      await drainOrchestratorMessageQueue(host);
    }
  }
}

/**
 * Reconcile completed background work outcomes against the original request
 * that started them, or post a notice when that request is no longer present.
 */
export async function resumeOrchestratorBackgroundWork(
  host: OrchestratorQueueHost,
  items: readonly ConversationFollowUpItem[],
  signal: AbortSignal,
): Promise<void> {
  signal.throwIfAborted();
  if (host.isDisposed()) return;
  // Work is recovered against the request of the turn that started it, never
  // against whatever user message happens to be the latest. That request must
  // still be in the conversation (not rewound or compacted away); work no turn
  // of this conversation started is reported and not rerun.
  // A batch holds the work of one turn (orchestrator-follow-up-runtime.ts takeBatch).
  const turnId = items[0]?.turnId;
  const request = turnId === undefined ? undefined : host.turnRequests.get(turnId);
  // The model reads the outcomes with the recovery turn below, whose answer reports them to the
  // person; when nothing is continued, the person is told what the work was in its own summaries.
  const outcomes = '[Background work evidence] ' + JSON.stringify(items.map(({ turnId: _turn, ...item }) => item));
  const what = items.map((item) => item.summary.replace(/[.\s]+$/, '')).join('; ');
  const present = request !== undefined && host.conversation.getMessageSnapshot().some(
    (message) => message.role === 'user' && !message.cancelled && sameRequestContent(message.content, request),
  );
  if (!present) {
    host.conversation.addNotice(
      turnId === undefined
        ? `[Background work] ${what}. This work was not started by a request in this conversation, so nothing was run again for it.`
        : `[Background work] ${what}. The request that started this work is no longer in the conversation (it was rewound, compacted or never here), so nothing was run again for it. Ask again if the work is still wanted.`,
      { level: 'info', kind: 'operational' },
    );
    host.requestRender();
    return;
  }
  // Native execution still requires its owning host's live permit; a background
  // notice can never manufacture a fresh native grant.
  if (host.getNativeConversationProjectId()) {
    host.conversation.addNotice(
      `[Background work] ${what}. This work was not continued automatically: this conversation's turns run only on its host's permit. Send the request again from the host to continue it.`,
      { level: 'info', kind: 'operational' },
    );
    host.requestRender();
    return;
  }
  const evidence = outcomes
    + '\nReconcile these outcomes with the original request. Recover unfinished authorized work using tools and deliver all requested output. An internal failure does not cancel the request.';
  // The recovery turn continues that request, under that request's own input surface and authority.
  try {
    const runRecovery = (): Promise<void> => host.runScopedTurn(
      request.text,
      request.content,
      request.origin
        ? { origin: request.origin, ...(request.ownerRequest ? { ownerRequest: true } : {}) }
        : (request.ownerRequest ? { ownerRequest: true } : undefined),
      undefined,
      evidence,
      request.guest,
    );
    await (request.party !== undefined ? withInputParty(request.party, runRecovery) : withoutInputMark(runRecovery));
  } finally {
    // Retire the background batch before the queued user's startThinking()
    // cancels pending background work; otherwise it requeues this finished batch.
    if (host.messageQueue.length > 0 || host.turnSteers.length > 0) {
      setImmediate(() => {
        withoutInputMark(() => {
          void drainOrchestratorMessageQueue(host).catch((error) =>
            logger.warn('Queued turn failed after background recovery', { error: summarizeError(error) }),
          );
        });
      });
    }
  }
}
