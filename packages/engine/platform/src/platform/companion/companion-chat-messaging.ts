/**
 * companion-chat-messaging.ts
 *
 * Message ingestion, rate-limiting/waiting-count accounting, idempotency replay,
 * turn cancellation, steering, queued-message operations, attachment removal,
 * and conversation lineage (regenerate, edit-and-branch, switch-branch) for
 * CompanionChatManager.
 */

import { randomUUID } from 'node:crypto';
import { RefusalError, refusal } from '@goodvibes/engine/errors';
import { summarizeError } from '../utils/error-display.js';
import { logger } from '../utils/logger.js';
import { combinePreInputHookText, firePreInputHook, type HookDispatcherFire } from '../hooks/dispatch-helpers.js';
import type {
  BranchSwitchCompanionChatOutput,
  CancelCompanionChatTurnInput,
  CancelCompanionChatTurnOutput,
  CompanionChatMessage,
  CompanionChatMessageAttachmentInput,
  CompanionChatSession,
  CompanionChatTurnEvent,
  EditCompanionChatMessageInput,
  EditCompanionChatMessageOutput,
  RegenerateCompanionChatMessageInput,
  RegenerateCompanionChatMessageOutput,
  RemoveCompanionChatAttachmentOutput,
  SteerCompanionChatMessageOutput,
} from './companion-chat-types.js';
import {
  buildProviderUserContent,
  formatRemovedAttachmentNote,
  resolveAttachments,
} from './companion-chat-attachments.js';
import {
  applyEditBranch,
  planBranchSwitch,
  planRegenerate,
} from './companion-chat-branching.js';
import {
  CompanionChatRateLimiter,
  type CompanionChatWaiting,
} from './companion-chat-rate-limiter.js';
import {
  awaitCompanionReply,
  cancelActiveTurn,
  type ActiveCompanionTurn,
  type CompanionPostMessageOptions,
  type QueuedCompanionTurn,
} from './companion-chat-turn-control.js';
import {
  MAX_REMEMBERED_CLIENT_MESSAGE_IDS,
  assertNoTurnInFlight,
  captureTurnRoute,
  chatClosedRefusal,
  saveFailedRefusal,
  serviceStoppingRefusal,
  type CompanionChatManagerConfig,
  type CompanionChatReplyResult,
  type CompanionPostOptions,
  type InternalSession,
} from './companion-chat-manager-state.js';
import type { CompanionChatSessionStore } from './companion-chat-session-store.js';
import type { CompanionChatTurnRunner } from './companion-chat-turn-runner.js';

export interface CompanionChatMessagingDeps {
  readonly store: CompanionChatSessionStore;
  readonly turnRunner: CompanionChatTurnRunner;
  readonly hookDispatcher?: HookDispatcherFire | null | undefined;
  readonly resolveDefaultRoute?: CompanionChatManagerConfig['resolveDefaultRoute'];
  readonly rateLimiter?: CompanionChatManagerConfig['rateLimiter'];
}

export class CompanionChatMessaging {
  private readonly store: CompanionChatSessionStore;
  private readonly turnRunner: CompanionChatTurnRunner;
  private readonly hookDispatcher: HookDispatcherFire | null;
  private readonly resolveDefaultRoute: CompanionChatManagerConfig['resolveDefaultRoute'];
  private readonly rateLimiter: CompanionChatRateLimiter | null;
  /** Sends being prepared and saved, by client: counted as waiting until they join a chat's queue. */
  private readonly preparingByClient = new Map<string, number>();

  constructor(deps: CompanionChatMessagingDeps) {
    this.store = deps.store;
    this.turnRunner = deps.turnRunner;
    this.hookDispatcher = deps.hookDispatcher ?? null;
    this.resolveDefaultRoute = deps.resolveDefaultRoute;
    // How many messages may wait to be answered, per chat and per client (no clock: companion-chat-rate-limiter.ts).
    this.rateLimiter =
      deps.rateLimiter === false
        ? null
        : new CompanionChatRateLimiter(deps.rateLimiter ?? {});
  }

  getHookDispatcher(): HookDispatcherFire | null {
    return this.hookDispatcher
      ?? (this.turnRunner as unknown as { readonly hookDispatcher?: HookDispatcherFire | null | undefined }).hookDispatcher
      ?? null;
  }

  /**
   * Cancel the in-flight turn (`companion.chat.turns.cancel`), a per-turn
   * stop that never touches the session controller. Refusal semantics and the
   * bounded finalization wait live in companion-chat-turn-control.ts.
   */
  async cancelTurn(sessionId: string, input: CancelCompanionChatTurnInput = {}): Promise<CancelCompanionChatTurnOutput> {
    this.store.assertAvailable();
    const session = this.store.sessions.get(sessionId);
    if (!session) {
      throw Object.assign(new Error(`Session not found: ${sessionId}`), { code: 'SESSION_NOT_FOUND', status: 404 });
    }
    if (!session.activeTurn && input.turnId === undefined) {
      // No turn runs yet, but one is on its way: a send still being prepared or
      // saved, or a queued message about to start. The stop cancels that turn.
      const queuedNext = session.pendingTurns?.[0]?.userMessageId;
      if ((session.acceptingSends ?? 0) > 0 || queuedNext !== undefined) {
        if ((session.acceptingSends ?? 0) > 0) session.stopsBeforeStart = (session.stopsBeforeStart ?? 0) + 1;
        if (queuedNext !== undefined) this.deleteQueuedMessage(sessionId, queuedNext);
        return {
          sessionId,
          cancelled: true,
          stoppedBeforeStart: true,
          ...(queuedNext !== undefined ? { messageIds: [queuedNext] } : {}),
          partialPersisted: false,
        };
      }
    }
    return cancelActiveTurn(sessionId, session.activeTurn ?? null, input);
  }

  /**
   * Post a user message and start an async LLM turn. Returns the messageId.
   *
   * Refused (GoodVibesError, category 'rate_limit') when the chat or the client
   * already has its bound of messages waiting to be answered; no clock.
   *
   * Throws if the session is closed or not found.
   */
  async postMessage(
    sessionId: string,
    content: string,
    clientId = '',
    options: CompanionPostMessageOptions = {},
  ): Promise<string> {
    return await this.postMessageInternal(sessionId, content, clientId, { ...options });
  }

  async postMessageAndWaitForReply(
    sessionId: string,
    content: string,
    clientId = '',
    options: {
      readonly timeoutMs?: number | undefined;
      readonly attachments?: readonly CompanionChatMessageAttachmentInput[] | undefined;
      /** In-process tap for this turn's incremental events; independent of the gateway SSE fan-out. */
      readonly onTurnEvent?: ((event: CompanionChatTurnEvent) => void) | undefined;
      /** Sender-chosen id for this send, kept with the message so the sender finds it again, also after a restart. */
      readonly clientMessageId?: string | undefined;
      /** See CompanionPostOptions.ownerParty. */
      readonly ownerParty?: boolean | undefined;
    } = {},
  ): Promise<CompanionChatReplyResult> {
    return awaitCompanionReply(
      options.timeoutMs ?? 0,
      (pendingReply) => this.postMessageInternal(sessionId, content, clientId, {
        pendingReply,
        attachments: options.attachments,
        ...(options.onTurnEvent ? { onTurnEvent: options.onTurnEvent } : {}),
        ...(options.clientMessageId !== undefined ? { clientMessageId: options.clientMessageId } : {}),
        ...(options.ownerParty === true ? { ownerParty: true } : {}),
      }),
      (messageId) => this.store.pendingReplies.delete(messageId),
    );
  }

  private async postMessageInternal(
    sessionId: string,
    content: string,
    clientId: string,
    options: CompanionPostOptions = {},
  ): Promise<string> {
    const session = this.store.requireOpenSession(sessionId);

    // A re-sent request (the first answer never arrived) is answered with the
    // first message, before it can count against the rate limit or run again.
    // The transcript holds the keys of saved messages, also after a restart.
    if (options.clientMessageId !== undefined) this.store.transcript(session);
    const alreadyAccepted = await this.replayOfClientMessage(session, options.clientMessageId, content);
    if (alreadyAccepted !== undefined) return alreadyAccepted;

    // How many of this chat's and this client's messages wait to be answered (throws GoodVibesError at the bound).
    this.rateLimiter?.check(clientId, this.waitingFor(session, clientId));
    // Counted as waiting from here: while it is prepared and saved, then by its queue entry or its running turn.
    if (clientId) this.preparingByClient.set(clientId, (this.preparingByClient.get(clientId) ?? 0) + 1);
    try {
      return await this.acceptCountedMessage(session, sessionId, content, clientId, options);
    } finally {
      if (clientId) {
        const left = (this.preparingByClient.get(clientId) ?? 1) - 1;
        if (left > 0) this.preparingByClient.set(clientId, left); else this.preparingByClient.delete(clientId);
      }
    }
  }

  /**
   * Messages waiting to be answered: in this chat (queued, running, being prepared), and from `clientId` across every
   * chat (its queued entries, the turns of its messages running, its sends being prepared). The bound's whole input:
   * no clock.
   */
  private waitingFor(session: InternalSession, clientId: string): CompanionChatWaiting {
    const inSession = (session.pendingTurns?.length ?? 0) + (session.activeTurn ? 1 : 0) + (session.preparingTurns ?? 0);
    if (!clientId) return { session: inSession, client: 0 };
    let fromClient = this.preparingByClient.get(clientId) ?? 0;
    for (const other of this.store.sessions.values()) {
      for (const entry of other.pendingTurns ?? []) if (entry.clientId === clientId) fromClient++;
      if (other.activeTurn && other.activeTurnClient === clientId) fromClient++;
    }
    return { session: inSession, client: fromClient };
  }

  /** The rest of {@link postMessageInternal}, once the message is counted as waiting. */
  private async acceptCountedMessage(
    session: InternalSession,
    sessionId: string,
    content: string,
    clientId: string,
    options: CompanionPostOptions,
  ): Promise<string> {
    this.store.assertEffortPublication(session.meta.reasoningEffort);
    const route = captureTurnRoute(session.meta, this.resolveDefaultRoute);
    const attachments = resolveAttachments(options.attachments ?? [], this.store.artifactStore);
    if (!content.trim() && attachments.length === 0) {
      throw Object.assign(new Error('content or attachments are required'), { code: 'INVALID_ARGUMENT', status: 400 });
    }

    const dispatcher = this.getHookDispatcher();
    let effectiveContent = content;
    if (dispatcher) {
      const delivery: 'steer' | 'follow-up' | 'turn' = options.steer === true
        ? 'steer'
        : session.activeTurn != null
          ? 'follow-up'
          : 'turn';
      const inputHook = await firePreInputHook(dispatcher, sessionId, {
        text: content,
        surface: 'daemon',
        delivery,
      });
      if (!inputHook.allowed) {
        throw Object.assign(new Error(inputHook.reason ?? 'Input blocked by Pre:input:submit hook.'), {
          code: 'HOOK_DENIED',
          status: 403,
        });
      }
      effectiveContent = combinePreInputHookText(inputHook.text, inputHook.additionalContext);
      if (!effectiveContent.trim() && attachments.length === 0) {
        throw Object.assign(new Error('Input rewritten to empty text by Pre:input:submit hook.'), {
          code: 'HOOK_DENIED',
          status: 400,
        });
      }
    }

    const messageId = randomUUID();

    // Provider-ready content is built at post time but committed to the
    // conversation only when the turn STARTS, committing now would leak a
    // queued message into the active turn's later tool rounds, which re-read
    // the conversation every round.
    session.preparingTurns = (session.preparingTurns ?? 0) + 1;
    // Until it joins the queue this send counts as accepting, so a Stop that
    // lands meanwhile stops its turn instead of answering that nothing runs.
    session.acceptingSends = (session.acceptingSends ?? 0) + 1;
    const stopsAtEntry = session.stopsBeforeStart ?? 0;
    let accepting = true;
    const doneAccepting = (): void => { if (accepting) { accepting = false; session.acceptingSends = (session.acceptingSends ?? 1) - 1; } };
    try {
      return await this.acceptPreparedMessage(session, sessionId, effectiveContent, options, attachments, route, messageId, stopsAtEntry, doneAccepting, clientId);
    } finally {
      doneAccepting();
    }
  }

  /** The rest of {@link postMessageInternal}, once the send counts as accepting: prepare, save, then queue or stop its turn. */
  private async acceptPreparedMessage(
    session: InternalSession,
    sessionId: string,
    content: string,
    options: CompanionPostOptions,
    attachments: ReturnType<typeof resolveAttachments>,
    route: QueuedCompanionTurn['route'],
    messageId: string,
    stopsAtEntry: number,
    doneAccepting: () => void,
    clientId = '',
  ): Promise<string> {
    let providerContent: QueuedCompanionTurn['providerContent'];
    const preparation = buildProviderUserContent(content, attachments, this.store.artifactStore);
    this.store.activeWork.add(preparation);
    try { providerContent = await preparation; }
    finally { session.preparingTurns = (session.preparingTurns ?? 1) - 1; this.store.activeWork.delete(preparation); }
    if (this.store.disposed) throw serviceStoppingRefusal();
    if (this.store.sessions.get(sessionId) !== session || session.meta.status !== 'active') throw chatClosedRefusal('The chat was closed while this message was being prepared.');

    // A duplicate that was still being prepared when the first one landed.
    const acceptedWhilePreparing = await this.replayOfClientMessage(session, options.clientMessageId, content);
    if (acceptedWhilePreparing !== undefined) return acceptedWhilePreparing;

    // A send that lands while another turn is running QUEUES (visible in the
    // transcript immediately, marked 'queued', answered after the current
    // turn), it must never start a concurrent turn against the same
    // conversation. A steer jumps the queue instead (see steerMessage). Decided
    // here, after the preparation await, because a turn that started during it
    // is the one this message waits behind.
    const queuedBehindActiveTurn = session.activeTurn != null && options.steer !== true;
    const now = Date.now();
    const userMsg = this.store.normalizeMessage({
      id: messageId,
      sessionId,
      role: 'user',
      content,
      attachments,
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
      createdAt: now,
      ...(queuedBehindActiveTurn ? { deliveryState: 'queued' as const } : {}),
      // Echoed on the message, so the sender finds its own send by its key.
      ...(options.clientMessageId !== undefined ? { clientMessageId: options.clientMessageId } : {}),
    });
    const messages = this.store.transcript(session);
    // Saved, and synced, before it is accepted: a message whose save failed is
    // refused, and nothing else about the chat changes. One appended line (with
    // the sender's key, so a resend after a restart finds it); the wait is the
    // batch sync the append already scheduled. The summary's count and time are
    // derived from the transcript, so it is not rewritten.
    const clientKey = options.clientMessageId;
    let saving: PromiseWithResolvers<string> | undefined;
    if (clientKey !== undefined) {
      saving = Promise.withResolvers<string>();
      saving.promise.catch(() => undefined);
      (session.clientMessagesSaving ??= new Map()).set(clientKey, saving.promise);
    }
    try {
      this.store.saveForRequest(session, [userMsg], undefined, clientKey !== undefined ? new Map([[messageId, clientKey]]) : undefined);
      // A message whose turn starts at once gets its turn-start mark in the same
      // batch, so the one sync the acknowledgement waits for covers both, and the
      // turn does not write (and sync) it again a moment later.
      const startsNow = !queuedBehindActiveTurn && !session.activeTurn && !session.preparingTurns && !(session.pendingTurns?.length);
      if (startsNow) { this.store.markTurn(session, messageId, 'started'); session.turnStartMarked = messageId; }
      try { await this.store.persistence?.durable(sessionId, messageId); }
      catch (error) { throw saveFailedRefusal(error); }
      if (this.store.sessions.get(sessionId) !== session || session.meta.status !== 'active') throw chatClosedRefusal('The chat was closed while this message was being saved.');
    } catch (error) {
      // A refused message's turn never starts: its mark is closed, so a restart does not read it as a reply cut off.
      if (session.turnStartMarked === messageId) { delete session.turnStartMarked; this.store.markTurn(session, messageId, 'ended'); }
      saving?.reject(error);
      if (clientKey !== undefined && session.clientMessagesSaving?.get(clientKey) === saving?.promise) session.clientMessagesSaving?.delete(clientKey);
      throw error;
    }
    messages.push(userMsg);
    session.meta = { ...session.meta, messageCount: messages.length, updatedAt: now };
    session.countBehind = true;
    session.lastActivityAt = now;

    if (clientKey !== undefined) {
      const accepted = (session.clientMessageIds ??= new Map());
      accepted.set(clientKey, messageId);
      if (accepted.size > MAX_REMEMBERED_CLIENT_MESSAGE_IDS) {
        const oldest = accepted.keys().next().value;
        if (oldest !== undefined) accepted.delete(oldest);
      }
      session.clientMessagesSaving?.delete(clientKey);
      saving?.resolve(messageId);
    }

    if (options.pendingReply) {
      this.store.pendingReplies.set(messageId, options.pendingReply);
    }

    // A Stop landed while this send was being prepared or saved: the message is
    // kept, its turn never starts (as a queued message removed before its turn,
    // it stays `unanswered`), and its waiter is told.
    if ((session.stopsBeforeStart ?? 0) !== stopsAtEntry) {
      doneAccepting();
      if (session.turnStartMarked === messageId) { delete session.turnStartMarked; this.store.markTurn(session, messageId, 'ended'); }
      const at = messages.findIndex((message) => message.id === messageId);
      if (at >= 0) {
        const stopped = this.store.normalizeMessage({ ...messages[at]!, deliveryState: 'unanswered' });
        messages[at] = stopped;
        this.store.saveInBackground(session, [stopped], false);
      }
      this.store.resolvePendingReply(messageId, { messageId, error: 'The chat was stopped before this message\'s turn started; it was not answered.' });
      return messageId;
    }

    doneAccepting();
    const entry: QueuedCompanionTurn = {
      userMessageId: messageId,
      route,
      providerContent,
      ...(options.onTurnEvent ? { onTurnEvent: options.onTurnEvent } : {}),
      ...(options.ownerDirect === undefined ? {} : { ownerDirect: options.ownerDirect }),
      ...(options.ownerParty === true ? { ownerParty: true } : {}),
      ...(clientId ? { clientId } : {}),
    };
    const queue = (session.pendingTurns ??= []);
    if (options.steer === true) queue.unshift(entry);
    else queue.push(entry);
    options.onEnqueued?.(session.activeTurn ?? null);
    this.turnRunner.startNextTurn(session);

    return messageId;
  }

  /**
   * The message a client key already names, for a resend: its id once saved,
   * or the first send's answer when it is still being saved (its failure
   * too). A key reused for a different message is refused, so a second
   * message is never mistaken for a repeat of the first.
   */
  private async replayOfClientMessage(session: InternalSession, clientMessageId: string | undefined, content: string): Promise<string | undefined> {
    if (clientMessageId === undefined) return undefined;
    const saving = session.clientMessagesSaving?.get(clientMessageId);
    const firstId = session.clientMessageIds?.get(clientMessageId) ?? (saving ? await saving : undefined);
    if (firstId === undefined) return undefined;
    const first = session.messages?.find((message) => message.id === firstId);
    if (first && first.content !== content) {
      throw new RefusalError(refusal({
        code: 'IDEMPOTENCY_KEY_REUSED',
        status: 409,
        state: 'nothing was sent; the earlier message with this key stands',
        reason: `The message key ${clientMessageId} was already used for a different message in this chat.`,
        next: ['Send this message with a new key', 'To repeat the earlier message, send its exact text with the same key'],
        retryable: false,
      }));
    }
    return firstId;
  }

  /**
   * Steer: send a message that runs IMMEDIATELY, cancelling the in-flight
   * turn if one is running (`companion.chat.messages.steer`). The message
   * jumps to the FRONT of the pending queue, then the active turn is
   * cancelled through the same finalization path as an explicit stop (honest
   * partial persisted, terminal `turn.cancelled` to every subscriber), and
   * the drain starts the steer's turn. With no turn running this is an
   * ordinary send. Queued messages keep their places behind the steer.
   */
  async steerMessage(
    sessionId: string,
    content: string,
    clientId = '',
    options: CompanionPostMessageOptions = {},
  ): Promise<SteerCompanionChatMessageOutput> {
    // The turn to stop is the one running when the message joined the queue,
    // not the one running before the message was prepared: a turn that started
    // during preparation is what this message would otherwise wait behind.
    let activeAtEnqueue: ActiveCompanionTurn | null = null;
    const messageId = await this.postMessageInternal(sessionId, content, clientId, {
      ...options,
      steer: true,
      onEnqueued: (turn) => { activeAtEnqueue = turn; },
    });
    let cancelledTurnId: string | undefined;
    const running = activeAtEnqueue as ActiveCompanionTurn | null;
    // A resent steer (its key named the first) did not join the queue: it answers with what the first cancelled.
    if (!running) cancelledTurnId = this.store.sessions.get(sessionId)?.steerCancelled?.get(messageId);
    if (running) {
      try {
        // Guarded by the running turn's id, so the answer is about that turn.
        await this.cancelTurn(sessionId, { turnId: running.turnId });
        cancelledTurnId = running.turnId;
        const live = this.store.sessions.get(sessionId);
        if (live) {
          const cancelled = (live.steerCancelled ??= new Map());
          cancelled.set(messageId, running.turnId);
          if (cancelled.size > MAX_REMEMBERED_CLIENT_MESSAGE_IDS) cancelled.delete(cancelled.keys().next().value!);
        }
      } catch (err: unknown) {
        // Benign races: the turn finished naturally (NO_ACTIVE_TURN), or the
        // slot already belongs to a newer turn, possibly this very steer
        // (TURN_MISMATCH). The turnId guard is what makes this safe: a steer
        // must never cancel its own turn or an unrelated newer one. A turn
        // still stopping (TURN_STOPPING) is not reported as cancelled; the
        // steer starts when it has stopped.
        const code = (err as { code?: string }).code;
        if (code !== 'NO_ACTIVE_TURN' && code !== 'TURN_MISMATCH' && code !== 'TURN_STOPPING') {
          // The message is already queued, so failing here would invite a
          // retry that sends it twice. Report what happened instead.
          logger.warn('[companion-chat] a steer could not stop the running reply', { sessionId, error: summarizeError(err) });
        }
      }
    }
    const session = this.store.sessions.get(sessionId);
    if (session) this.turnRunner.startNextTurn(session);
    // The steer sits at the front of the queue, so it has started exactly when
    // it has left the queue; otherwise it is waiting for a reply that is still
    // finishing.
    const turnStarted = session !== undefined && session.meta.status === 'active'
      && !(session.pendingTurns?.some((entry) => entry.userMessageId === messageId) ?? false);
    return {
      sessionId,
      messageId,
      steered: true,
      ...(cancelledTurnId !== undefined ? { cancelledTurnId } : {}),
      turnStarted,
    };
  }

  /**
   * The messages waiting behind the running reply, in the order they will run
   * (`companion.chat.queuedMessages.list`): each id, when it was sent and its text.
   */
  listQueuedMessages(sessionId: string): Array<{ readonly id: string; readonly queuedAt: number; readonly text: string }> {
    const session = this.store.sessions.get(sessionId);
    if (!session) throw Object.assign(new Error(`Session not found: ${sessionId}`), { code: 'SESSION_NOT_FOUND', status: 404 });
    const messages = this.store.transcript(session);
    return (session.pendingTurns ?? []).flatMap((entry) => {
      const message = messages.find((candidate) => candidate.id === entry.userMessageId);
      return message ? [{ id: message.id, queuedAt: message.createdAt, text: message.content }] : [];
    });
  }

  /**
   * Replace the text of a message still waiting for its turn; its attachments
   * stay. False once it has left the queue (its turn started, or it was removed).
   */
  async editQueuedMessage(sessionId: string, messageId: string, text: string): Promise<boolean> {
    const session = this.store.sessions.get(sessionId);
    const queue = session?.pendingTurns;
    const index = queue?.findIndex((entry) => entry.userMessageId === messageId) ?? -1;
    if (!session || !queue || index < 0) return false;
    const messages = this.store.transcript(session);
    const at = messages.findIndex((message) => message.id === messageId);
    if (at < 0) return false;
    const applyEdit = (finalText: string): boolean => {
      const liveSession = this.store.sessions.get(sessionId);
      const liveQueue = liveSession?.pendingTurns;
      const liveIndex = liveQueue?.findIndex((entry) => entry.userMessageId === messageId) ?? -1;
      if (!liveSession || !liveQueue || liveIndex < 0) return false;
      const liveMessages = this.store.transcript(liveSession);
      const liveAt = liveMessages.findIndex((message) => message.id === messageId);
      if (liveAt < 0) return false;
      const entry = liveQueue[liveIndex]!;
      const content = entry.providerContent;
      const providerContent = typeof content === 'string' ? finalText
        : [{ type: 'text' as const, text: finalText }, ...content.filter((part) => part.type !== 'text')];
      liveQueue[liveIndex] = { ...entry, providerContent };
      const edited = this.store.normalizeMessage({ ...liveMessages[liveAt]!, content: finalText });
      liveMessages[liveAt] = edited;
      this.store.saveInBackground(liveSession, [edited], false);
      return true;
    };
    const dispatcher = this.getHookDispatcher();
    if (!dispatcher) return applyEdit(text);
    const inputHook = await firePreInputHook(dispatcher, sessionId, {
      text,
      surface: 'daemon',
      delivery: 'follow-up',
    });
    if (!inputHook.allowed) return false;
    const finalText = combinePreInputHookText(inputHook.text, inputHook.additionalContext);
    if (!finalText.trim()) return false;
    return applyEdit(finalText);
  }

  /**
   * Take a message out of the queue before its turn starts, so it is never
   * answered. The transcript keeps it as `unanswered` (the state the model's
   * history and branching already leave out) and its waiter is told. False once
   * it has left the queue.
   */
  deleteQueuedMessage(sessionId: string, messageId: string): boolean {
    const session = this.store.sessions.get(sessionId);
    const queue = session?.pendingTurns;
    const index = queue?.findIndex((entry) => entry.userMessageId === messageId) ?? -1;
    if (!session || !queue || index < 0) return false;
    queue.splice(index, 1);
    this.store.resolvePendingReply(messageId, { messageId, error: 'This queued message was removed before it was answered.' });
    const messages = this.store.transcript(session);
    const at = messages.findIndex((message) => message.id === messageId);
    if (at >= 0) {
      const removed = this.store.normalizeMessage({ ...messages[at]!, deliveryState: 'unanswered' });
      messages[at] = removed;
      this.store.saveInBackground(session, [removed], false);
    }
    return true;
  }

  /**
   * Remove a file from a sent message for good (`companion.chat.attachments.remove`).
   * Every message of the chat that carried it keeps a line in its place
   * (`removedAttachments`), saved before the file is deleted from the artifact
   * store; the model-facing history is dropped, so the next turn is rebuilt from
   * the transcript without the file (the model is told its name and that it is
   * gone). A closed chat may remove a file too. Refused while a reply, a message
   * being prepared or queued sends are in flight (they carry the file already).
   * Removing a file already removed answers the same way, with `alreadyRemoved`.
   */
  removeAttachment(sessionId: string, messageId: string, artifactId: string): RemoveCompanionChatAttachmentOutput {
    this.store.assertAvailable();
    const session = this.store.sessions.get(sessionId);
    if (!session) throw Object.assign(new Error(`Session not found: ${sessionId}`), { code: 'SESSION_NOT_FOUND', status: 404 });
    const messages = this.store.transcript(session);
    const target = messages.find((message) => message.id === messageId);
    if (!target) throw Object.assign(new Error(`Message not found: ${messageId}`), { code: 'MESSAGE_NOT_FOUND', status: 404 });
    const attachment = target.attachments.find((entry) => entry.artifactId === artifactId);
    if (!attachment) {
      const earlier = target.removedAttachments?.find((entry) => entry.artifactId === artifactId);
      if (earlier) return { sessionId, messageId, artifactId, name: earlier.name, removed: true, alreadyRemoved: true, messageIds: [messageId] };
      throw Object.assign(new Error(`Message ${messageId} has no attached file ${artifactId}.`), { code: 'ATTACHMENT_NOT_FOUND', status: 404 });
    }
    assertNoTurnInFlight(session, 'remove a file');
    const store = this.store.artifactStore;
    if (!store?.delete) {
      throw Object.assign(new Error('This daemon has no file store to remove the file from.'), { code: 'ATTACHMENTS_UNAVAILABLE', status: 501 });
    }
    const name = attachment.label ?? attachment.filename ?? artifactId;
    const removedAt = Date.now();
    const changed: Array<{ readonly index: number; readonly message: CompanionChatMessage }> = [];
    for (const [index, message] of messages.entries()) {
      if (!message.attachments.some((entry) => entry.artifactId === artifactId)) continue;
      changed.push({
        index,
        message: this.store.normalizeMessage({
          ...message,
          attachments: message.attachments.filter((entry) => entry.artifactId !== artifactId),
          removedAttachments: [...(message.removedAttachments ?? []), { artifactId, name, removedAt }],
        }),
      });
    }
    // Saved first: a save that fails refuses the request with the file still in place.
    this.store.saveForRequest(session, changed.map((entry) => entry.message), undefined);
    for (const { index, message } of changed) messages[index] = message;
    store.delete(artifactId);
    session.conversation = null;
    const messageIds = changed.map((entry) => entry.message.id);
    this.store.publishTranscriptChanged(sessionId, 'attachment-removed', messageIds);
    return { sessionId, messageId, artifactId, name, removed: true, messageIds };
  }

  // ---------------------------------------------------------------------------
  // Regenerate + edit-and-branch (honest lineage, see companion-chat-branching.ts)
  // ---------------------------------------------------------------------------

  /**
   * Regenerate: answer a user message again. Without an id the latest user
   * message is answered again and whatever followed it is superseded (so a
   * regenerate whose turn failed is retried by pressing it again); with an
   * assistant id, that reply and everything after it are superseded. Nothing
   * is deleted. Refuses a closed (409 SESSION_CLOSED) or unknown (404
   * SESSION_NOT_FOUND) session; honest code when there is nothing to answer.
   */
  regenerateMessage(
    sessionId: string,
    input: RegenerateCompanionChatMessageInput = {},
    options: { readonly ownerDirect?: boolean | undefined; readonly clientId?: string | undefined } = {},
  ): RegenerateCompanionChatMessageOutput {
    const session = this.store.requireOpenSession(sessionId);
    assertNoTurnInFlight(session, 'regenerate a reply');
    this.rateLimiter?.check(options.clientId ?? '', this.waitingFor(session, options.clientId ?? ''));
    const route = captureTurnRoute(session.meta, this.resolveDefaultRoute);
    const now = Date.now();
    const branch = { messages: [...this.store.transcript(session)], lastActivityAt: session.lastActivityAt };
    const plan = planRegenerate(branch, input.messageId, now);
    this.commitBranchAndRun(session, branch, plan.anchorUserMessageId, now, route, options.ownerDirect === true);
    const { regeneratedFrom, supersededMessageIds, anchorUserMessageId } = plan;
    return {
      sessionId,
      regeneratedFrom: regeneratedFrom ?? anchorUserMessageId,
      supersededMessageIds,
      turnStarted: true,
    };
  }

  /**
   * Edit a user message and branch from it: supersede the target user message and
   * everything after it (retained history), append a new user message carrying
   * `revisionOf` back to the original, and run a fresh turn. Same closed/unknown
   * refusals as {@link regenerateMessage}.
   */
  async editMessage(
    sessionId: string,
    input: EditCompanionChatMessageInput,
    options: { readonly ownerDirect?: boolean | undefined; readonly clientId?: string | undefined } = {},
  ): Promise<EditCompanionChatMessageOutput> {
    const session = this.store.requireOpenSession(sessionId);
    assertNoTurnInFlight(session, 'edit a message');
    this.rateLimiter?.check(options.clientId ?? '', this.waitingFor(session, options.clientId ?? ''));
    const dispatcher = this.getHookDispatcher();
    let effectiveInput = input;
    if (dispatcher) {
      const resolvedAttachments = resolveAttachments(input.attachments ?? [], this.store.artifactStore);
      if (!input.content.trim() && resolvedAttachments.length === 0) {
        throw Object.assign(new Error('content or attachments are required'), { code: 'INVALID_ARGUMENT', status: 400 });
      }
      const inputHook = await firePreInputHook(dispatcher, sessionId, {
        text: input.content,
        surface: 'daemon',
        delivery: 'turn',
      });
      if (!inputHook.allowed) {
        throw Object.assign(new Error(inputHook.reason ?? 'Input blocked by Pre:input:submit hook.'), {
          code: 'HOOK_DENIED',
          status: 403,
        });
      }
      const effectiveContent = combinePreInputHookText(inputHook.text, inputHook.additionalContext);
      if (!effectiveContent.trim() && resolvedAttachments.length === 0) {
        throw Object.assign(new Error('Input rewritten to empty text by Pre:input:submit hook.'), {
          code: 'HOOK_DENIED',
          status: 400,
        });
      }
      if (effectiveContent !== input.content) {
        effectiveInput = { ...input, content: effectiveContent };
      }
      this.store.requireOpenSession(sessionId);
      assertNoTurnInFlight(session, 'edit a message');
    }
    const route = captureTurnRoute(session.meta, this.resolveDefaultRoute);
    const now = Date.now();
    const branch = { messages: [...this.store.transcript(session)], lastActivityAt: session.lastActivityAt };
    const plan = applyEditBranch(branch, sessionId, effectiveInput, this.store.artifactStore, now);
    this.commitBranchAndRun(session, branch, plan.newMessageId, now, route, options.ownerDirect === true);
    const { editedFrom, newMessageId, supersededMessageIds } = plan;
    return { sessionId, editedFrom, messageId: newMessageId, supersededMessageIds, turnStarted: true };
  }

  /**
   * Put another version of a turn on the conversation (`companion.chat.branches.switch`):
   * an edited message's other version, or a regenerated reply's. The version left
   * is kept as retained history and the chosen one is active again, saved before
   * it takes effect; the model-facing history is dropped so the next turn is
   * rebuilt from the version now on the conversation. No turn starts. A closed
   * chat may switch too; refused while a reply, a message being prepared or
   * queued sends are in flight.
   */
  switchBranch(sessionId: string, messageId: string): BranchSwitchCompanionChatOutput {
    this.store.assertAvailable();
    const session = this.store.sessions.get(sessionId);
    if (!session) throw Object.assign(new Error(`Session not found: ${sessionId}`), { code: 'SESSION_NOT_FOUND', status: 404 });
    assertNoTurnInFlight(session, 'switch to another version');
    const now = Date.now();
    const branch = { messages: [...this.store.transcript(session)], lastActivityAt: session.lastActivityAt };
    const plan = planBranchSwitch(branch, messageId, now);
    if (plan.switched) {
      const before = new Set(this.store.transcript(session));
      const messages = branch.messages.map((message) => this.store.normalizeMessage(message));
      this.store.saveForRequest(session, messages.filter((message) => !before.has(message)), undefined);
      session.messages = messages;
      session.lastActivityAt = branch.lastActivityAt;
      session.conversation = null;
      this.store.publishTranscriptChanged(sessionId, 'branch-switched', [...plan.supersededMessageIds, ...plan.restoredMessageIds]);
    }
    return { sessionId, ...plan };
  }

  /**
   * Shared tail of regenerate/edit: save the branch (superseded marks and any
   * new message) before it takes effect, drop the model-facing history so the
   * turn rebuilds it from the active chain, and fire the new turn.
   */
  private commitBranchAndRun(
    session: InternalSession,
    branch: { messages: CompanionChatMessage[]; lastActivityAt: number },
    anchorUserMessageId: string,
    now: number,
    route: QueuedCompanionTurn['route'],
    ownerDirect: boolean,
  ): void {
    const before = new Set(this.store.transcript(session));
    const messages = branch.messages.map((message) => this.store.normalizeMessage(message));
    const changed = messages.filter((message) => !before.has(message));
    const meta: CompanionChatSession = { ...session.meta, messageCount: messages.length, updatedAt: now };
    this.store.saveForRequest(session, changed, undefined);
    session.messages = messages;
    session.meta = meta;
    session.countBehind = true;
    session.lastActivityAt = branch.lastActivityAt;
    session.conversation = null;
    const anchor = messages.find((message) => message.id === anchorUserMessageId);
    // The message the turn answers goes to the model the way a fresh send
    // does, with its files read in. An owner-driven edit restarts the
    // untrusted-content window; a caller that cannot attest ownership does not.
    this.turnRunner.launchTurn(session, ownerDirect, () => this.turnRunner.runTurnForSession(session, anchorUserMessageId, undefined, route, async () => {
      const conversation = await this.store.ensureConversation(session, anchorUserMessageId);
      if (anchor) conversation.addUserMessage(await buildProviderUserContent(anchor.content + formatRemovedAttachmentNote(anchor), anchor.attachments ?? [], this.store.artifactStore));
      return conversation;
    }));
  }
}
