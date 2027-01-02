import { randomUUID } from 'node:crypto';
import { CHAT_IS_CLOSED, firstChars, goingOn, MAY_ONLY, noSuchChat, unrefTimer, type AttachmentRecord, type DriverId, type Happened, type MessageRecord, type ProjectRecord, type SessionRecord, type TurnSuspensionRecord } from '@goodvibes/contracts';
import { SteerNotSentError } from '@goodvibes/driver-core';
import type { AskedAnswer, ReplyWishes } from '@goodvibes/driver-native';
import type { ExternalProtocolRunNext, ExternalProtocolRunRecord } from '@goodvibes/kernel';
import {
  a2aCallOf, addressOf, answerToMessage, openingEvent, replyEvent, statusEvent, statusOfState, textOf, writtenTask,
  type A2aForm, type TaskMessage, type TaskView,
} from './a2a-forms.ts';
import { RELAY_CODE_HEADER, STEP_UP_ASSERTION_HEADER } from './opt-in-ports.ts';
import { redactExportText, TextCleaner, type ExportRedactionContext } from '@goodvibes/redaction';
import { readJsonBytes } from '@goodvibes/sandbox';
import {
  authorizePrincipalSessionScope,
  buildDefaultExportRedactionContext,
  createSessionScopeLookup,
  isGuestPrincipal,
  isRelayedHttpRequest,
  isRemoteAccess,
  isRestrictedDevicePrincipal,
  isUserPrincipal,
  linkSessionLimit,
  relayStepUpVerifiedStorage,
  requestPrincipalStorage,
  toPrincipalKey,
  whyNot,
  whyNotThat,
  withKeyedLock,
  type ActiveSseClient,
  type AuthPrincipal,
  type DeviceAuthKind,
  type ResolvedRequestAuth,
} from './auth-principals.ts';
import { getPrincipalRedactionContext } from './principal-isolation.ts';
import type { DaemonContext } from './daemon-context.ts';
import { lineOfSignal, promptOfSignal } from './execution-runtime.ts';
import { projectsToPickFrom } from './folder-project-lookup.ts';
import type { HttpRequestContext } from './http/loopback-uid.ts';
import { BodyTooLargeError, readRequestPieces, type HttpRequestHelpers } from './http/shared.ts';
import { UnreadReply } from './http/reply-backpressure.ts';
import { AnswerPortions } from './http/response-backpressure.ts';
import { OwnReply, type OwnReplyListeners, type ReplyTokens } from './native-reply-options.ts';
import {
  a2aMessage, attachFiles, fieldsOf, NotTakenError, openAiMessages, openAiWishes, readyMessage, removeFiles, type ReadyMessage,
  type SentMessage,
} from './program-messages.ts';
import { resolveTurnDriver } from './turn-driver.ts';

// ---------------------------------------------------------------------------
// External Protocol Surfaces:
// - OpenAI-compatible `POST /v1/chat/completions` (JSON + SSE `stream: true`)
// - Durable Async Runs `POST /v1/runs` & `GET /v1/runs/:id`
// - A2A, from its first draft to 1.0: `GET /.well-known/agent-card.json` (at first `agent.json`) & `POST /a2a` (see `a2a-forms.ts`)
// ---------------------------------------------------------------------------

/** How many runs that have ended stay in memory. The others are read again when somebody asks for them. */
const MAX_TRACKED_RUNS = 500;
/** How long somebody can ask what became of a run. */
const RUN_RETENTION_DAYS = 7;
const RUN_RETENTION_MS = RUN_RETENTION_DAYS * 24 * 60 * 60 * 1000;
/** For whoever asks for a run that is not there. */
const HOW_LONG_KEPT = `GoodVibes keeps what became of one for ${RUN_RETENTION_DAYS} days after its end.`;
/** How A2A numbers a task that isn't there, and one that has ended and can't be cancelled any more. */
const TASK_NOT_FOUND = -32001;
const TASK_HAS_ENDED = -32002;
const NO_PUSH = -32003;
/** Something that isn't possible with this task. */
const NOT_SUPPORTED = -32004;
/** What A2A has no number for. */
const NOT_ALLOWED = -32000;
const INVALID_PARAMS = -32602;
const UNKNOWN_METHOD = -32601;
/** An id as programs make one up for a new chat, with or without dashes. */
const SESSION_ID = /^[\da-f]{8}(-?[\da-f]{4}){3}-?[\da-f]{12}$/i;
const KEEP_ALIVE_MS = 15_000;
/** What an A2A program is told it can send. Other files are taken too. */
const A2A_INPUT_MODES = ['text', 'text/plain', 'image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/pdf'];

interface TrackedExternalRun {
  readonly id: string;
  readonly kind: 'run' | 'a2a';
  readonly sessionId: string;
  readonly principalKey: string;
  readonly model?: string | undefined;
  readonly createdAt: number;
  turnId?: string | undefined;
  status: 'queued' | 'running' | 'suspended' | 'completed' | 'failed' | 'canceled';
  output?: string | undefined;
  error?: string | undefined;
  /** The run's message and the reply to it, once it has been sent. */
  reply?: OwnReply | undefined;
  /** What the run waits for before its message is sent. */
  wait?: RunWait | undefined;
  /** Over once it is known whether the reply that a restart cut off goes on. */
  afterRestart?: Promise<void> | undefined;
  /** The programs that wait for its end, or read along. */
  readonly followers: Set<RunFollower>;
  /** A program may come back for it later, so it goes on when nobody follows it. */
  goesOnAlone?: boolean | undefined;
  unsub?: (() => void) | undefined;
  updatedAt: number;
}

interface RunFollower extends Pick<OwnReplyListeners, 'onDelta' | 'onAnew'> {
  readonly onChange?: (() => void) | undefined;
}

/** What a task took of a message: nothing when it was cancelled meanwhile or its sender has gone, or it was over before. */
type TaskTook = 'message' | 'nothing' | 'over';

interface TaskRefusal {
  readonly refusal: string;
  readonly code: number;
  readonly httpStatus: number;
}

type TaskFound = { readonly task: TrackedExternalRun } | TaskRefusal;

const hasEnded = ({ status }: TrackedExternalRun): boolean => status === 'completed' || status === 'failed' || status === 'canceled';

type WaitAsked = NonNullable<ExternalProtocolRunNext['wait']>;

interface RunWait extends WaitAsked {
  /** Set once the session itself waits; before that, the run waits for the session to be free. */
  suspensionId?: string | undefined;
}

interface TurnCompletionOutcome {
  readonly status: 'completed' | 'failed' | 'canceled';
  readonly content: string;
  readonly error?: string | undefined;
  readonly tokens?: ReplyTokens | undefined;
  /** The answers of a whole reply, the one in the chat first. */
  readonly answers?: readonly AskedAnswer[] | undefined;
}

const STOPPED = 'The reply was stopped.';
const RESTARTED = 'GoodVibes was restarted before the reply was finished.';
const STOPPED_WITH_SERVICE = 'GoodVibes was stopped before the reply was finished.';
const ASK_ONCE_IT_RUNS = 'GoodVibes is being stopped. Ask for this task again once it runs.';
const NOT_TAKEN = 'GoodVibes was stopped before it took this message. Send it again once it runs.';

const MAY_HAVE_FREED_THE_SESSION: ReadonlySet<string> = new Set([
  'turn.completed', 'turn.failed', 'turn.cancelled', 'turn.resumed', 'queue.deleted', 'session.updated',
]);

/** What a reply has used, as OpenAI says it. */
function chatUsage({ input, output, cached }: ReplyTokens): Record<string, unknown> {
  return {
    prompt_tokens: input,
    completion_tokens: output,
    total_tokens: input + output,
    ...(cached !== undefined ? { prompt_tokens_details: { cached_tokens: cached } } : {}),
  };
}

/** A run as it is stored. While its message waits in the queue, the turn's place holds the id of that message. */
function runFromRecord({ turnId, next: _next, ...rest }: ExternalProtocolRunRecord): TrackedExternalRun {
  return { ...rest, ...(turnId !== undefined && rest.status !== 'queued' ? { turnId } : {}), followers: new Set(), goesOnAlone: true };
}

/** What a run does next, as it is stored. A wait that has begun is stored with its session. */
function nextOf({ wait, reply }: TrackedExternalRun): ExternalProtocolRunNext | undefined {
  if (wait && wait.suspensionId === undefined) {
    const { prompt, signalName, wakeAt } = wait;
    return { wait: { prompt, signalName, wakeAt } };
  }
  return reply?.nextMessages.length ? { messageIds: reply.nextMessages } : undefined;
}

/** Which run a wait of a session belongs to: written into the wait itself, so that it is known after a restart too. */
function runIdOfWait(suspension: TurnSuspensionRecord): string | undefined {
  if (!suspension.payloadJson) return undefined;
  const payload: unknown = JSON.parse(suspension.payloadJson);
  const runId: unknown = payload && typeof payload === 'object' ? Reflect.get(payload, 'runId') : undefined;
  return typeof runId === 'string' ? runId : undefined;
}

export class ExternalProtocolsHandler {
  private readonly runsById = new Map<string, TrackedExternalRun>();
  private readonly sessionScopeLookup: ReturnType<typeof createSessionScopeLookup>;

  constructor(private readonly daemon: DaemonContext) {
    this.sessionScopeLookup = createSessionScopeLookup(daemon.sink, daemon.fleet);
    this.reconcilePersistedRunsOnBoot();
  }

  private persistRun(run: TrackedExternalRun): void {
    if (this.daemon.sink.isClosed()) return;
    const current = this.runsById.get(run.id);
    // A caller may give the id of an earlier task to a new one.
    if (current && current !== run) return;
    const turnId = run.status === 'queued' ? run.reply?.messageId : run.turnId;
    const next = nextOf(run);
    this.daemon.sink.upsertExternalProtocolRun({
      id: run.id,
      kind: run.kind,
      sessionId: run.sessionId,
      principalKey: run.principalKey,
      ...(run.model !== undefined ? { model: run.model } : {}),
      ...(turnId !== undefined ? { turnId } : {}),
      status: run.status,
      ...(run.output !== undefined ? { output: run.output } : {}),
      ...(run.error !== undefined ? { error: run.error } : {}),
      ...(next ? { next } : {}),
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    });
  }

  /** Something about the run is different now. It is stored, and its followers hear of it. */
  private changed(run: TrackedExternalRun): void {
    run.updatedAt = this.daemon.clockNow();
    this.persistRun(run);
    for (const { onChange } of [...run.followers]) onChange?.();
  }

  /** Over once the run has ended, or `stop` says so. */
  private async followRun(run: TrackedExternalRun, stop: AbortSignal, follower: RunFollower = {}): Promise<void> {
    if (hasEnded(run) || stop.aborted) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    const entry: RunFollower = {
      ...follower,
      onChange: () => {
        if (hasEnded(run)) resolve();
        else follower.onChange?.();
      },
    };
    const onStop = (): void => resolve();
    run.followers.add(entry);
    stop.addEventListener('abort', onStop, { once: true });
    await promise;
    stop.removeEventListener('abort', onStop);
    run.followers.delete(entry);
  }

  private getRunById(id: string): TrackedExternalRun | undefined {
    const cached = this.runsById.get(id);
    if (cached) return cached;
    const persisted = this.daemon.sink.getExternalProtocolRun(id);
    if (!persisted) return undefined;
    const hydrated = runFromRecord(persisted);
    this.runsById.set(hydrated.id, hydrated);
    this.forgetOldestRuns(hydrated.id);
    return hydrated;
  }

  /** What has been read once is kept for the next question. A run that still works or waits is never dropped. */
  private forgetOldestRuns(except: string): void {
    for (const [id, run] of this.runsById) {
      if (this.runsById.size <= MAX_TRACKED_RUNS) return;
      if (id !== except && run.unsub === undefined && run.wait === undefined) this.runsById.delete(id);
    }
  }

  private reconcilePersistedRunsOnBoot(): void {
    if (this.daemon.sink.isClosed()) return;
    this.daemon.sink.pruneExternalProtocolRuns({ endedBefore: this.daemon.clockNow() - RUN_RETENTION_MS });
    const activeRows = this.daemon.sink.listExternalProtocolRuns({ statuses: ['queued', 'running', 'suspended'] });
    for (const row of activeRows) {
      const run = runFromRecord(row);
      const session = this.daemon.sink.getSession(run.sessionId);
      if (!session || session.status === 'closed') this.endRun(run, 'canceled', 'The session was closed.');
      else if (run.status === 'suspended') this.goOnWaiting(run, activeRows);
      else if (row.next?.wait) this.waitOnceFree(run, row.next.wait);
      else this.goOnWithReply(run, session, row.status === 'queued' ? row.turnId : undefined, row.next?.messageIds);
    }
  }

  private waitOnceFree(run: TrackedExternalRun, asked: WaitAsked): void {
    const wait: RunWait = { ...asked };
    this.runsById.set(run.id, run);
    this.followWait(run, wait);
    this.beginWait(run, wait);
  }

  private goOnWaiting(run: TrackedExternalRun, activeRows: readonly ExternalProtocolRunRecord[]): void {
    const suspension = this.daemon.sink.getActiveSuspension(run.sessionId);
    // A wait from 4.3 does not say whose it is. It is that of the last run that began to wait.
    const newest = activeRows
      .filter((row) => row.sessionId === run.sessionId && row.status === 'suspended')
      .reduce<Pick<TrackedExternalRun, 'id' | 'createdAt'>>((a, b) => (b.createdAt > a.createdAt ? b : a), run);
    if (!suspension || (runIdOfWait(suspension) ?? newest.id) !== run.id) {
      this.endRun(run, 'canceled', 'The wait was cancelled.');
      return;
    }
    this.runsById.set(run.id, run);
    this.followWait(run, { prompt: '', suspensionId: suspension.id });
  }

  private goOnWithReply(
    run: TrackedExternalRun, session: SessionRecord, queuedMessageId: string | undefined, sentAfter: readonly string[] = [],
  ): void {
    const { sink } = this.daemon;
    const queued = new Set(sink.listQueued(session.id).map(({ id }) => id));
    const next = sentAfter.filter((id) => queued.has(id));
    if (queuedMessageId !== undefined && queued.has(queuedMessageId)) {
      this.runsById.set(run.id, run);
      this.followReply(run, { messageId: queuedMessageId, next });
      return;
    }
    run.turnId ??= queuedMessageId === undefined ? undefined : sink.getMessage(queuedMessageId)?.turnId;
    if (run.turnId === undefined) {
      this.endOrGoOn(run, next, 'failed', RESTARTED);
      return;
    }
    if (session.activeTurnId === run.turnId || this.daemon.engine.isCutOffByPause(session.id, run.turnId)) {
      this.runsById.set(run.id, run);
      this.followReply(run, { messageId: queuedMessageId ?? '', turnId: run.turnId, next });
      return;
    }
    const reply = sink.replyOfTurn(session.id, run.turnId);
    if (reply) run.output = sink.textOfReply(session.id, run.turnId) || run.output;
    if (reply?.deliveryState === 'sent') {
      this.endOrGoOn(run, next, 'completed', undefined, reply);
    } else if (reply?.deliveryState === 'cancelled') {
      // Whether the reply goes on is known once GoodVibes has started. Until then the run is at work.
      run.status = 'running';
      run.unsub = () => {};
      this.runsById.set(run.id, run);
      run.afterRestart = this.goOnAfterRestart(run, run.turnId, reply, next);
    } else {
      this.endOrGoOn(run, next, 'failed', reply?.error ?? RESTARTED, reply);
    }
  }

  private async goOnAfterRestart(run: TrackedExternalRun, cutOff: string, before: MessageRecord, next: readonly string[]): Promise<void> {
    const goesOnIn = await this.daemon.cutOffWork.turnAfter(run.sessionId, cutOff);
    // An agent on another machine is still at the same reply.
    const isStillAtIt = this.daemon.clusterBridges?.turnElsewhere(run.sessionId) === cutOff;
    const turnId = goesOnIn ?? (isStillAtIt ? cutOff : undefined);
    if (run.status === 'canceled') {
      const reply = OwnReply.follow(this.daemon, run.sessionId, { messageId: '', turnId, next });
      reply.stop();
      reply.detach();
    } else if (turnId === undefined) {
      this.endOrGoOn(run, next, 'failed', RESTARTED, before);
    } else {
      this.followReply(run, { messageId: '', turnId, next, ...(isStillAtIt ? {} : { before }) });
    }
  }

  /** The last reply of the run is over. What was sent to it since is next, if there is anything. */
  private endOrGoOn(
    run: TrackedExternalRun, [messageId, ...next]: readonly string[], status: 'completed' | 'failed', error?: string, before?: MessageRecord,
  ): void {
    if (messageId === undefined) {
      this.endRun(run, status, error);
      return;
    }
    this.runsById.set(run.id, run);
    this.followReply(run, { messageId, turnId: this.daemon.sink.getMessage(messageId)?.turnId, next, before });
  }

  private endRun(run: TrackedExternalRun, status: 'completed' | 'failed' | 'canceled', error?: string): void {
    this.detachRunTracker(run);
    run.wait = undefined;
    run.status = status;
    run.error = error;
    this.changed(run);
  }

  /** What was written until now stays with the run. */
  private stopRun(run: TrackedExternalRun, error: string): void {
    const { reply } = run;
    run.output = reply?.content || run.output;
    this.endRun(run, 'canceled', error);
    reply?.stop();
  }

  private updateRun(run: TrackedExternalRun, reply: OwnReply): void {
    run.reply = reply;
    run.unsub = reply.isOver ? undefined : () => reply.detach();
    run.turnId = reply.turnId;
    run.status = reply.status;
    if (reply.status === 'completed' || (reply.isOver && reply.content)) run.output = reply.content;
    run.error = reply.error;
    this.changed(run);
  }

  /** What becomes of a reply reaches the run, and whoever follows it. */
  private listenersOf(run: TrackedExternalRun): OwnReplyListeners {
    return {
      onChange: (reply) => this.updateRun(run, reply),
      onDelta: (piece, reply) => { for (const { onDelta } of run.followers) onDelta?.(piece, reply); },
      onAnew: (before) => { for (const { onAnew } of run.followers) onAnew?.(before); },
    };
  }

  /** Whoever sent the task has gone or may no longer see the session: the reply is stopped, and the task keeps nothing of it. */
  private withholdReply(task: TrackedExternalRun): void {
    const { reply } = task;
    task.output = undefined;
    this.endRun(task, 'canceled');
    reply?.stop();
  }

  private sendPromptOfRun(
    run: TrackedExternalRun,
    prompt: string,
    options: { readonly explicitOwnerTurn?: boolean; readonly happened?: Happened | undefined; readonly attachments?: readonly AttachmentRecord[] } = {},
  ): void {
    this.detachRunTracker(run);
    run.wait = undefined;
    try {
      this.updateRun(run, OwnReply.send(this.daemon, run.sessionId, prompt, { ...options, ...this.listenersOf(run) }));
    } catch (err) {
      this.endRun(run, 'failed', err instanceof Error ? err.message : String(err));
    }
  }

  private followReply(run: TrackedExternalRun, sent: Parameters<typeof OwnReply.follow>[2]): void {
    this.detachRunTracker(run);
    run.wait = undefined;
    this.updateRun(run, OwnReply.follow(this.daemon, run.sessionId, sent, this.listenersOf(run)));
  }

  /** Gives a message to a task. One that still works takes it into its reply, or goes on with it after that. */
  private async giveToTask(task: TrackedExternalRun, prompt: string, attachments: readonly AttachmentRecord[], stop: AbortSignal): Promise<TaskTook> {
    const { engine, intoReplies, sessionMutationLocks, sink } = this.daemon;
    const { sessionId } = task;
    await task.afterRestart;
    return withKeyedLock<TaskTook>(sessionMutationLocks, sessionId, async () => {
      if (stop.aborted || task.status === 'canceled') return 'nothing';
      if (hasEnded(task)) return 'over';
      const { reply } = task;
      if (!reply) {
        this.sendPromptOfRun(task, prompt, { attachments });
        return 'message';
      }
      const stops = engine.stopCount(sessionId);
      const assertNotStopped = (): void => {
        if (engine.stopCount(sessionId) !== stops) throw new SteerNotSentError();
      };
      const messageId = randomUUID();
      const own = { explicitOwnerTurn: true, messageId };
      const isReplying = (): boolean => reply.turnId !== undefined && sink.getSession(sessionId)?.activeTurnId === reply.turnId;
      const into = isReplying() ? await intoReplies.put({ sessionId, content: prompt, attachments, messageId, assertNotStopped }) : 'ends';
      if (typeof into === 'object') return 'message';
      if (reply.isOver) return 'over';
      // A program that takes nothing in is stopped and goes on with the message.
      if (into === 'not-possible' && isReplying()) engine.steerMessage(sessionId, prompt, attachments, own);
      else if (engine.sendMessage(sessionId, prompt, { ...own, beganByItself: false, attachments }).queued) reply.goOnWith(messageId);
      return 'message';
    }).catch((err: unknown) => {
      // It was cancelled while it was given the message, which goes with it.
      if (task.status === 'canceled') return 'nothing';
      throw err;
    });
  }

  /** Lets the session wait for a signal or a time as soon as it is free, and sends the run's message after that. */
  private followWait(run: TrackedExternalRun, wait: RunWait): void {
    run.wait = wait;
    run.unsub = this.daemon.sink.subscribe(({ sessionId, event }) => {
      if (event.type === 'session.deleted' && event.sessionId === run.sessionId) {
        this.endRun(run, 'canceled', 'The session was deleted.');
        return;
      }
      if (sessionId !== run.sessionId) return;
      if (event.type === 'session.updated' && event.session.status === 'closed') {
        this.endRun(run, 'canceled', 'The session was closed.');
      } else if (wait.suspensionId === undefined) {
        // After whatever else follows from this event, such as the next message in the queue going out.
        if (MAY_HAVE_FREED_THE_SESSION.has(event.type)) queueMicrotask(() => this.beginWait(run, wait));
      } else if (event.type === 'turn.resumed' && event.suspensionId === wait.suspensionId) {
        // The message is sent next: `sendAfterWait`.
        this.detachRunTracker(run);
      } else if (event.type === 'session.updated' && this.daemon.sink.getActiveSuspension(run.sessionId)?.id !== wait.suspensionId) {
        this.endRun(run, 'canceled', 'The wait was cancelled.');
      }
    });
  }

  private beginWait(run: TrackedExternalRun, wait: RunWait): void {
    const { cutOffWork, engine, sink, execution } = this.daemon;
    // After a restart the reply that was cut off in this session goes on first.
    if (!cutOffWork.hasStarted) {
      void cutOffWork.whenStarted.then(() => this.beginWait(run, wait));
      return;
    }
    if (engine.isHeld(run.sessionId)) return engine.whenTurnsMayBegin(run.sessionId, () => this.beginWait(run, wait));
    if (run.wait !== wait || wait.suspensionId !== undefined || sink.isClosed() || !execution) return;
    if (sink.getSession(run.sessionId)?.status !== 'idle' || sink.listQueued(run.sessionId).length > 0) return;
    const { id } = execution.suspendSessionTurn({
      sessionId: run.sessionId,
      reason: 'another program sent a message for later',
      ...(wait.wakeAt !== undefined ? { wakeAt: wait.wakeAt } : {}),
      ...(wait.signalName ? { signalName: wait.signalName } : {}),
      payload: { runId: run.id, ...(wait.prompt ? { resumePrompt: wait.prompt } : {}) },
    });
    // When its time had already passed, the wait has ended in there and the message has been sent.
    if (run.wait !== wait) return;
    wait.suspensionId = id;
    run.status = 'suspended';
    run.updatedAt = this.daemon.clockNow();
    this.persistRun(run);
  }

  /** The wait of a session is over: sends the message of the run that waited. Undefined when that was no run. */
  sendAfterWait(
    suspension: TurnSuspensionRecord, prompt: string, explicitOwnerTurn: boolean, happened: Happened | undefined,
  ): { readonly turnId?: string | undefined } | undefined {
    const runId = runIdOfWait(suspension);
    for (const run of this.runsById.values()) {
      if (!run.wait || (run.id !== runId && run.wait.suspensionId !== suspension.id)) continue;
      this.sendPromptOfRun(run, prompt, { explicitOwnerTurn, happened });
      return { turnId: run.turnId };
    }
    return undefined;
  }

  /** A signal that comes before the session was free to wait for it. True when a run was waiting for just that. */
  signalBeforeWait(sessionId: string, signalName: string, payload: unknown): boolean {
    for (const run of this.runsById.values()) {
      const { wait } = run;
      if (run.sessionId !== sessionId || !wait || wait.suspensionId !== undefined) continue;
      if (wait.signalName !== undefined && wait.signalName !== signalName) continue;
      if (wait.prompt) this.sendPromptOfRun(run, wait.prompt);
      else this.sendPromptOfRun(run, promptOfSignal(signalName, payload), { happened: goingOn(lineOfSignal(signalName)) });
      return true;
    }
    return false;
  }

  dispose(): void {
    for (const run of this.runsById.values()) {
      try { run.unsub?.(); } catch { /* ignore */ }
      run.unsub = undefined;
    }
    this.runsById.clear();
  }

  /** What a program may not see in a reply. One with all rights gets it as it was written, as the apps do. */
  private hiddenFrom(principal: AuthPrincipal): ExportRedactionContext | undefined {
    if (!isRestrictedDevicePrincipal(principal)) return undefined;
    return getPrincipalRedactionContext(
      principal,
      buildDefaultExportRedactionContext({
        profileValues: this.daemon.live.ownerProfileStore?.exportMaskValues() ?? [],
      }),
    );
  }

  private textFor(principal: AuthPrincipal, text: string): string {
    const hidden = this.hiddenFrom(principal);
    return hidden ? redactExportText(text, hidden) : text;
  }

  private canStartTurns(principal: AuthPrincipal): boolean {
    if (principal.kind === 'owner') return true;
    if (isGuestPrincipal(principal)) return principal.role === 'participate';
    if (isUserPrincipal(principal)) return principal.role !== 'viewer';
    const scopes = new Set(principal.scopes);
    return scopes.has('admin') || scopes.has('session:write') || scopes.has('*');
  }

  private canReadSession(principal: AuthPrincipal, sessionId: string): boolean {
    const denied = authorizePrincipalSessionScope(
      principal,
      'session.detail',
      { sessionId },
      this.sessionScopeLookup,
    );
    return denied === null;
  }

  private detachRunTracker(run: TrackedExternalRun): void {
    const fn = run.unsub;
    run.unsub = undefined;
    if (fn) {
      try { fn(); } catch { /* ignore */ }
    }
  }

  private trackRun(run: TrackedExternalRun): void {
    this.runsById.set(run.id, run);
    this.persistRun(run);
    this.daemon.sink.pruneExternalProtocolRuns({ endedBefore: this.daemon.clockNow() - RUN_RETENTION_MS });
    this.forgetOldestRuns(run.id);
  }

  private resolveOrCreateSession(
    principal: AuthPrincipal,
    opts: {
      readonly sessionId?: string | undefined;
      /** A program may give a new session its id. */
      readonly mayNameNewOne?: boolean | undefined;
      readonly projectId?: string | undefined;
      readonly model?: string | undefined;
      readonly title: string;
      readonly driverId?: DriverId | undefined;
    },
  ): { readonly ok: true; readonly session: SessionRecord } | { readonly ok: false; readonly status: number; readonly message: string } {
    const { sink } = this.daemon;
    const isNewName = opts.mayNameNewOne === true && opts.sessionId !== undefined && !principal.sessionId
      && SESSION_ID.test(opts.sessionId) && sink.missingSessions([opts.sessionId]).unknown.length > 0;
    if (opts.sessionId && !isNewName) {
      const existing = sink.getSession(opts.sessionId);
      if (!existing) {
        return { ok: false, status: 404, message: noSuchChat().message };
      }
      if (existing.status === 'closed') {
        return { ok: false, status: 409, message: CHAT_IS_CLOSED };
      }
      if (!this.canReadSession(principal, existing.id)) {
        return { ok: false, status: 403, message: whyNotThat(principal) };
      }
      return { ok: true, session: existing };
    }
    if (principal.sessionId) {
      const scoped = this.daemon.sink.getSession(principal.sessionId);
      if (!scoped || scoped.status === 'closed') {
        return { ok: false, status: 403, message: `${MAY_ONLY.oneChat} That chat is closed or gone.` };
      }
      return { ok: true, session: scoped };
    }
    if (
      principal.kind === 'guest'
      || (principal.kind === 'user' && (principal.role === 'viewer' || principal.role === 'participant'))
    ) {
      return { ok: false, status: 403, message: `A new chat can't be begun here. ${whyNot(principal)} Name one that is there already (session_id).` };
    }
    const project = this.projectForNewSession(principal, opts.projectId);
    if (!project) {
      return { ok: false, status: 400, message: 'There is no project here that this connection can begin a chat in.' };
    }
    const created = this.daemon.engine.createSession({
      ...(isNewName ? { id: opts.sessionId } : {}),
      projectId: project.id,
      title: firstChars(opts.title, 120),
      ...(opts.model ? { model: opts.model } : {}),
      ...(opts.driverId ? { driverId: opts.driverId } : {}),
    });
    this.daemon.narrowSessionCeiling(created.id, undefined, linkSessionLimit(this.daemon.live.peerLinksStore, principal));
    return { ok: true, session: created };
  }

  private projectForNewSession(principal: AuthPrincipal, projectId: string | undefined): ProjectRecord | undefined {
    const projects = this.daemon.sink.listProjects();
    if (principal.kind === 'user' && principal.workspaceIds !== undefined) {
      const allowed = new Set(principal.workspaceIds);
      return projectId
        ? projects.find((p) => p.id === projectId && allowed.has(p.id))
        : projectsToPickFrom(projects.filter((p) => allowed.has(p.id)))[0];
    }
    return projectId ? this.daemon.sink.getProject(projectId) : projectsToPickFrom(projects)[0];
  }

  /**
   * `/v1/chat/completions` offers GoodVibes' own agent only. Returns why a message cannot be taken
   * when the turn it would start runs in another program, before any session is created or changed.
   * A session the caller cannot use is left to `resolveOrCreateSession` to refuse.
   */
  private async refuseExternalProgramTurn(
    principal: AuthPrincipal,
    opts: {
      readonly sessionId?: string | undefined;
      readonly projectId?: string | undefined;
      readonly model?: string | undefined;
      readonly prompt: string;
    },
  ): Promise<string | undefined> {
    const targetId = opts.sessionId ?? principal.sessionId;
    let turn: { readonly sessionDriverId: DriverId; readonly model?: string | undefined; readonly sessionId: string; readonly cwd: string };
    if (targetId) {
      const session = this.daemon.sink.getSession(targetId);
      if (!session || session.status === 'closed') return undefined;
      if (opts.sessionId && !this.canReadSession(principal, session.id)) return undefined;
      turn = {
        sessionDriverId: session.driverId,
        model: session.model,
        sessionId: session.id,
        cwd: this.daemon.resolveSessionCwd(session.id) ?? this.daemon.dataDir,
      };
    } else {
      const project = this.projectForNewSession(principal, opts.projectId);
      if (!project) return undefined;
      turn = { sessionDriverId: 'native', model: opts.model, sessionId: '', cwd: project.path };
    }
    try {
      const { driver, model } = await resolveTurnDriver(this.daemon, { ...turn, prompt: opts.prompt });
      if (driver.id === 'native') return undefined;
      return `This address answers with GoodVibes' own agent. ${model ?? 'This session'} runs in ${driver.displayName}, which GoodVibes uses only in its own sessions. Choose another model, or start a session in GoodVibes.`;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }

  private async verifyPostAwaitContinuity(
    req: Request,
    initialAuth: ResolvedRequestAuth,
    helpers: HttpRequestHelpers,
  ): Promise<{ readonly ok: true; readonly auth: ResolvedRequestAuth } | { readonly ok: false; readonly response: Response }> {
    if (req.signal.aborted) {
      return { ok: false, response: helpers.withCors(new Response('Client Closed Request', { status: 499 })) };
    }
    if (this.daemon.live.daemonStopped || this.daemon.sink.isClosed()) {
      return { ok: false, response: helpers.withCors(new Response('Service Unavailable', { status: 503 })) };
    }
    const rechecked = await this.daemon.auth.resolveRequestAuthAsync(req);
    if (!this.daemon.auth.isSameAuthContinuity(initialAuth, rechecked)) {
      return { ok: false, response: helpers.withCors(new Response('Unauthorized', { status: 401 })) };
    }
    const badRelay = this.daemon.auth.rejectInvalidPresentedRelayCode(req.headers, { recordLastSeen: false });
    if (badRelay) {
      return { ok: false, response: helpers.withCors(badRelay) };
    }
    return { ok: true, auth: rechecked };
  }

  private async authenticate(
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
    opts?: { readonly allowSameOriginGet?: boolean | undefined; readonly requireMutatingStepUp?: boolean | undefined },
  ): Promise<
    | { readonly ok: true; readonly authRes: ResolvedRequestAuth; readonly principal: AuthPrincipal }
    | { readonly ok: false; readonly response: Response }
  > {
    let liveAuth = await this.daemon.auth.resolveRequestAuthAsync(req);
    if (!liveAuth) {
      return { ok: false, response: helpers.withCors(new Response('Unauthorized', { status: 401 })) };
    }
    if (!helpers.isAllowedForRequest(liveAuth.viaCookie, opts?.allowSameOriginGet === true)) {
      return {
        ok: false,
        response: helpers.withCors(
          Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 }),
        ),
      };
    }
    const badRelay = this.daemon.auth.rejectInvalidPresentedRelayCode(req.headers);
    if (badRelay) {
      return { ok: false, response: helpers.withCors(badRelay) };
    }
    if (opts?.requireMutatingStepUp) {
      const reqTransport = helpers.classifyRequestTransport(liveAuth);
      if (isRemoteAccess(isRelayedHttpRequest(req.headers), reqTransport) && relayStepUpVerifiedStorage.getStore() !== true) {
        const assertionHeader = req.headers.get(STEP_UP_ASSERTION_HEADER)
          ?? req.headers.get('x-goodvibes-step-up-assertion')
          ?? undefined;
        const stepUpBlock = await helpers.evaluateHttpRouteStepUp({
          principal: liveAuth.principal,
          bindingMethod: req.method,
          bindingPath: helpers.url.pathname,
          assertionHeader,
          validatedOrigin: helpers.allowedCorsOrigin,
          boundPort: httpCtx.boundPort,
        });
        if (stepUpBlock) {
          return { ok: false, response: helpers.withCors(Response.json(stepUpBlock, { status: stepUpBlock.status })) };
        }
        const postStepUp = await this.verifyPostAwaitContinuity(req, liveAuth, helpers);
        if (!postStepUp.ok) {
          return { ok: false, response: postStepUp.response };
        }
        liveAuth = postStepUp.auth;
      }
    }
    return { ok: true, authRes: liveAuth, principal: liveAuth.principal };
  }

  private async readJsonBody(
    req: Request,
    helpers: HttpRequestHelpers,
    initialAuth?: ResolvedRequestAuth | undefined,
  ): Promise<{ readonly ok: true; readonly body: Record<string, unknown>; readonly authRes?: ResolvedRequestAuth | undefined } | { readonly ok: false; readonly response: Response }> {
    let pieces: readonly Uint8Array[];
    try {
      pieces = await readRequestPieces(req);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        return {
          ok: false,
          response: helpers.withCors(Response.json({ ok: false, code: 'PAYLOAD_TOO_LARGE', message: err.message }, { status: 413, headers: { connection: 'close' } })),
        };
      }
      if (req.signal.aborted) {
        return { ok: false, response: helpers.withCors(new Response('Client Closed Request', { status: 499 })) };
      }
      return {
        ok: false,
        response: helpers.withCors(Response.json({ ok: false, code: 'INVALID_BODY', message: 'Failed to read body' }, { status: 400 })),
      };
    }
    let parsed: unknown;
    try {
      parsed = await readJsonBytes(pieces);
    } catch {
      return {
        ok: false,
        response: helpers.withCors(Response.json({ ok: false, code: 'INVALID_JSON', message: 'Malformed JSON body' }, { status: 400 })),
      };
    }
    let liveAuth = initialAuth;
    if (initialAuth) {
      const postBody = await this.verifyPostAwaitContinuity(req, initialAuth, helpers);
      if (!postBody.ok) return { ok: false, response: postBody.response };
      liveAuth = postBody.auth;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        response: helpers.withCors(Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'Body must be a JSON object' }, { status: 400 })),
      };
    }
    return { ok: true, body: parsed as Record<string, unknown>, ...(liveAuth ? { authRes: liveAuth } : {}) };
  }

  /** Gets the files of a message. That can take a while, so what the caller may do is looked up again after it. */
  private async takeMessage(
    req: Request,
    helpers: HttpRequestHelpers,
    initialAuth: ResolvedRequestAuth,
    messages: readonly SentMessage[],
  ): Promise<
    | { readonly ok: true; readonly message: ReadyMessage; readonly authRes: ResolvedRequestAuth }
    | { readonly ok: false; readonly refusal: string }
    | { readonly ok: false; readonly response: Response }
  > {
    let message: ReadyMessage;
    try {
      message = await readyMessage(this.daemon.dataDir, messages, req.signal);
    } catch (err) {
      if (err instanceof NotTakenError) return { ok: false, refusal: err.message };
      if (req.signal.aborted) return { ok: false, response: helpers.withCors(new Response('Client Closed Request', { status: 499 })) };
      throw err;
    }
    if (message.files.length === 0) return { ok: true, message, authRes: initialAuth };
    const rechecked = await this.verifyPostAwaitContinuity(req, initialAuth, helpers);
    if (rechecked.ok) return { ok: true, message, authRes: rechecked.auth };
    await removeFiles(message.files);
    return rechecked;
  }

  private createManagedAuthHandle(input: {
    readonly req: Request;
    readonly liveAuth: ResolvedRequestAuth;
    readonly isInactive: () => boolean;
    readonly onRevoke: () => void;
    readonly onServiceStops: () => void;
    readonly authorizePrincipal?: ((principal: AuthPrincipal) => boolean) | undefined;
  }): {
    readonly clientHandle: ActiveSseClient;
    readonly revalidate: () => AuthPrincipal | null;
  } {
    const { req, liveAuth, isInactive, onRevoke, onServiceStops, authorizePrincipal } = input;
    const presentedRelayCode = req.headers.get(RELAY_CODE_HEADER)?.trim() || undefined;
    let currentPrincipal: AuthPrincipal = liveAuth.principal;

    const revalidate = (): AuthPrincipal | null => {
      if (isInactive()) return null;
      if (!this.daemon.auth.isCookieSessionAlive(liveAuth.cookieId)) {
        onRevoke();
        return null;
      }
      const liveNow = this.daemon.auth.revalidateStoredPrincipal({
        rawToken: liveAuth.rawToken,
        principal: currentPrincipal,
        authSource: liveAuth.authSource,
      });
      if (!liveNow) {
        onRevoke();
        return null;
      }
      if (presentedRelayCode && !this.daemon.auth.isPresentedRelayCodeActive(presentedRelayCode)) {
        onRevoke();
        return null;
      }
      if (authorizePrincipal && !authorizePrincipal(liveNow)) {
        onRevoke();
        return null;
      }
      currentPrincipal = liveNow;
      clientHandle.principal = liveNow;
      return liveNow;
    };

    const isPeer = currentPrincipal.kind === 'device' && currentPrincipal.peerCeiling !== undefined;
    const clientHandle: ActiveSseClient = {
      ...(currentPrincipal.kind === 'device'
        ? { deviceId: currentPrincipal.deviceId, authKind: (isPeer ? 'peer' : 'device') as DeviceAuthKind }
        : {}),
      principalKey: toPrincipalKey(currentPrincipal),
      ...(liveAuth.cookieId ? { cookieId: liveAuth.cookieId } : {}),
      ...(presentedRelayCode ? { relayCode: presentedRelayCode } : {}),
      principal: currentPrincipal,
      revalidatePrincipal: revalidate,
      close: () => {
        if (this.daemon.live.daemonStopped) onServiceStops();
        else onRevoke();
      },
    };
    return { clientHandle, revalidate };
  }

  private createManagedSseResponse(input: {
    readonly req: Request;
    readonly httpCtx: HttpRequestContext;
    readonly helpers: HttpRequestHelpers;
    readonly liveAuth: ResolvedRequestAuth;
    readonly authorizePrincipal?: ((principal: AuthPrincipal) => boolean) | undefined;
    /** How a piece of the reply is sent. */
    readonly partOf: (text: string) => Record<string, unknown>;
    /** How it is sent that nothing more comes, and why. */
    readonly refusalOf: (why: string) => Record<string, unknown>;
    readonly run: (ctx: {
      readonly signal: AbortSignal;
      /** Whether the program may not read any more. False when it has gone by itself. */
      readonly isRefused: () => boolean;
      /** `whole` gives all pieces that were sent, one after the other. */
      readonly sendText: (piece: string, whole: () => string) => void;
      /** Sends something after all text that has been written so far, or nothing. It is made when it goes out. */
      readonly send: (payload: (principal: AuthPrincipal) => Record<string, unknown> | undefined) => void;
      readonly closeNormal: (lastLine?: string) => void;
    }) => void;
  }): Response {
    const { req, httpCtx, helpers, liveAuth, authorizePrincipal, partOf, refusalOf, run } = input;
    const encoder = new TextEncoder();
    const dataLine = (payload: Record<string, unknown>): string => `data: ${JSON.stringify(payload)}\n\n`;
    /** Whether the program reads and gets what comes next at once. */
    let isReading = false;
    let handOver: () => void = () => {};
    let clientHasGone: () => void = () => {};

    const stream = new ReadableStream<Uint8Array>(
      {
        start: (controller) => {
          let closed = false;
          let isRefused = false;
          let isEnding = false;
          let keepAlive: ReturnType<typeof setInterval> | undefined;
          const unread = new UnreadReply<string | ((principal: AuthPrincipal) => Record<string, unknown> | undefined)>();
          const portions = new AnswerPortions(httpCtx, () => handOver());
          const streamAbort = new AbortController();
          const combinedSignal = AbortSignal.any([req.signal, streamAbort.signal]);

          const close = (lastWords?: Uint8Array): void => {
            if (closed) return;
            closed = true;
            clearInterval(keepAlive);
            portions.end();
            unread.clear();
            this.daemon.auth.activeSseClients.delete(clientHandle);
            req.signal.removeEventListener('abort', clientHasGone);
            try {
              if (lastWords) controller.enqueue(lastWords);
              controller.close();
            } catch { /* already closed */ }
          };

          clientHasGone = (): void => {
            close();
            streamAbort.abort();
          };

          const rightsAreGone = (): void => {
            isRefused = true;
            // Nothing of the reply, but why it ends here: otherwise what the program has would look like all of it.
            const why = this.daemon.live.daemonStopped
              ? STOPPED_WITH_SERVICE
              : 'What this program signed in with no longer works, or no longer reaches this session.';
            close(encoder.encode(dataLine(refusalOf(why))));
            streamAbort.abort();
          };

          const { clientHandle, revalidate } = this.createManagedAuthHandle({
            req,
            liveAuth,
            isInactive: () => closed || req.signal.aborted,
            onRevoke: rightsAreGone,
            // The reply ends then, and the program hears why.
            onServiceStops: () => streamAbort.abort(),
            authorizePrincipal,
          });

          /** Set for a program that may not see everything: what is hidden may be cut in two by the parts the reply goes out in. */
          let cleaner: TextCleaner | undefined;
          const lineFor = (next: NonNullable<ReturnType<typeof unread.take>>, principal: AuthPrincipal): string | undefined => {
            const hidden = this.hiddenFrom(principal);
            if ('line' in next) {
              if (typeof next.line === 'string') return next.line;
              // The text goes on no further.
              const rest = cleaner?.rest(hidden ?? {});
              const before = rest ? dataLine(partOf(rest)) : '';
              const payload = next.line(principal);
              return payload ? `${before}${dataLine(payload)}` : before;
            }
            if (hidden) cleaner ??= new TextCleaner();
            const text = cleaner ? cleaner.next(next.text, hidden ?? {}) : next.text;
            return text ? dataLine(partOf(text)) : undefined;
          };

          handOver = (): void => {
            const principal = revalidate();
            while (principal && isReading && !unread.isEmpty && portions.hasRoom()) {
              const next = unread.take();
              const text = next && lineFor(next, principal);
              if (!text) continue;
              const line = encoder.encode(text);
              isReading = false;
              portions.give(line.byteLength);
              try {
                controller.enqueue(line);
              } catch {
                clientHasGone();
                return;
              }
            }
            if (isEnding && unread.isEmpty) close();
          };

          if (req.signal.aborted) {
            close();
            return;
          }

          this.daemon.auth.activeSseClients.add(clientHandle);
          req.signal.addEventListener('abort', clientHasGone, { once: true });

          if (!revalidate()) {
            return;
          }

          // While the model thinks, nothing else tells the caller, or a proxy in between, that the answer is still coming.
          keepAlive = setInterval(() => {
            if (unread.isEmpty) unread.addLine(': keepalive\n\n');
            handOver();
          }, KEEP_ALIVE_MS);
          unrefTimer(keepAlive);

          run({
            signal: combinedSignal,
            isRefused: () => {
              revalidate();
              return isRefused;
            },
            sendText: (piece, whole) => {
              if (closed) return;
              unread.addText(piece, whole);
              handOver();
            },
            send: (payload) => {
              if (closed) return;
              unread.addLine(payload);
              handOver();
            },
            closeNormal: (lastLine) => {
              if (closed) return;
              if (lastLine !== undefined) unread.addLine(lastLine);
              isEnding = true;
              handOver();
            },
          });
        },
        pull: () => {
          isReading = true;
          handOver();
        },
        cancel: () => {
          clientHasGone();
        },
      },
      // Nothing waits in the stream itself, so that nothing more of a reply goes out once the rights are gone.
      new ByteLengthQueuingStrategy({ highWaterMark: 0 }),
    );

    return helpers.withCors(
      new Response(stream, {
        status: 200,
        headers: {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      }),
    );
  }

  /** Does `work` in a session, until the program that wants it goes, or may not do that any more: then `stop` says so. */
  private async withManagedAuth<T>(input: {
    readonly req: Request;
    readonly helpers: HttpRequestHelpers;
    readonly liveAuth: ResolvedRequestAuth;
    readonly sessionId: string;
    readonly work: (stop: AbortSignal) => Promise<T>;
  }): Promise<
    | { readonly ok: true; readonly outcome: T; readonly principal: AuthPrincipal }
    | { readonly ok: false; readonly response: Response }
  > {
    const { req, helpers, liveAuth, sessionId, work } = input;
    if (req.signal.aborted) {
      return { ok: false, response: helpers.withCors(new Response('Client Closed Request', { status: 499 })) };
    }
    const authAbort = new AbortController();
    const combinedSignal = AbortSignal.any([req.signal, authAbort.signal]);
    let revoked = false;
    let scopeLost = false;
    let cleaned = false;

    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      this.daemon.auth.activeSseClients.delete(clientHandle);
      req.signal.removeEventListener('abort', cleanup);
    };

    const revokeAndAbort = (): void => {
      revoked = true;
      cleanup();
      if (!authAbort.signal.aborted) {
        authAbort.abort();
      }
    };

    const { clientHandle, revalidate } = this.createManagedAuthHandle({
      req,
      liveAuth,
      isInactive: () => revoked,
      onRevoke: revokeAndAbort,
      onServiceStops: () => authAbort.abort(),
      authorizePrincipal: (p) => {
        const ok = this.canStartTurns(p) && this.canReadSession(p, sessionId);
        if (!ok) scopeLost = true;
        return ok;
      },
    });

    const unauthorizedResponse = (): Response =>
      helpers.withCors(
        Response.json(
          { ok: false, code: 'UNAUTHORIZED', message: 'The key of this connection was taken back or ran out during the reply.' },
          { status: 401, headers: { 'cache-control': 'no-store' } },
        ),
      );
    const forbiddenResponse = (): Response =>
      helpers.withCors(
        Response.json(
          { ok: false, code: 'FORBIDDEN', message: 'This connection may not use this chat any more.' },
          { status: 403, headers: { 'cache-control': 'no-store' } },
        ),
      );

    if (req.signal.aborted) {
      return { ok: false, response: helpers.withCors(new Response('Client Closed Request', { status: 499 })) };
    }
    this.daemon.auth.activeSseClients.add(clientHandle);
    req.signal.addEventListener('abort', cleanup, { once: true });

    let outcome: T;
    try {
      const prePrincipal = revalidate();
      if (!prePrincipal) return { ok: false, response: scopeLost ? forbiddenResponse() : unauthorizedResponse() };
      outcome = await work(combinedSignal);
    } finally {
      cleanup();
    }

    if (revoked) return { ok: false, response: scopeLost ? forbiddenResponse() : unauthorizedResponse() };
    if (req.signal.aborted) {
      return { ok: false, response: helpers.withCors(new Response('Client Closed Request', { status: 499 })) };
    }
    const postPrincipal = revalidate();
    if (!postPrincipal) return { ok: false, response: scopeLost ? forbiddenResponse() : unauthorizedResponse() };
    return { ok: true, outcome, principal: postPrincipal };
  }

  private executeTurnAndAwait(
    sessionId: string,
    prompt: string,
    signal: AbortSignal,
    { attachments, wishes, onDelta }: Pick<OwnReplyListeners, 'onDelta'> & {
      readonly attachments: readonly AttachmentRecord[];
      readonly wishes?: ReplyWishes | undefined;
    },
  ): Promise<TurnCompletionOutcome> {
    return new Promise<TurnCompletionOutcome>((resolvePromise) => {
      if (signal.aborted) {
        resolvePromise({ status: 'canceled', content: '' });
        return;
      }
      let reply: OwnReply | undefined;
      const onAbort = (): void => {
        const error = this.daemon.live.daemonStopped ? STOPPED_WITH_SERVICE : undefined;
        resolvePromise({ status: 'canceled', content: reply?.content ?? '', error });
        reply?.stop();
      };
      const onChange = ({ status, content, error, tokens, answers }: OwnReply): void => {
        if (status === 'queued' || status === 'running') return;
        signal.removeEventListener('abort', onAbort);
        resolvePromise({ status, content, error, tokens, answers });
      };
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        reply = OwnReply.send(this.daemon, sessionId, prompt, { attachments, wishes, onChange, onDelta });
      } catch (err) {
        signal.removeEventListener('abort', onAbort);
        resolvePromise({ status: 'failed', content: '', error: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  /** Why a reply did not finish, in words for whoever asked for it. */
  private failureText({ status, error }: Pick<TrackedExternalRun, 'status' | 'error'>, principal: AuthPrincipal): string {
    return this.textFor(principal, error ?? (status === 'canceled' ? STOPPED : 'The reply failed.'));
  }

  private chatError(outcome: TurnCompletionOutcome, principal: AuthPrincipal): Record<string, string | null> {
    return {
      message: this.failureText(outcome, principal),
      type: 'server_error',
      param: null,
      code: outcome.status === 'canceled' ? 'reply_stopped' : 'reply_failed',
    };
  }

  // -------------------------------------------------------------------------
  // `POST /v1/chat/completions`
  // -------------------------------------------------------------------------

  async handleChatCompletions(
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ): Promise<Response> {
    if (req.method !== 'POST') {
      return helpers.withCors(new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST' } }));
    }
    const auth = await this.authenticate(req, httpCtx, helpers, { requireMutatingStepUp: true });
    if (!auth.ok) return auth.response;
    if (!this.canStartTurns(auth.principal)) {
      return helpers.withCors(Response.json({ ok: false, code: 'FORBIDDEN', message: whyNot(auth.principal) }, { status: 403 }));
    }
    const parsed = await this.readJsonBody(req, helpers, auth.authRes);
    if (!parsed.ok) return parsed.response;
    const { body } = parsed;
    const rawMessages = body['messages'];
    if (!Array.isArray(rawMessages) || rawMessages.length === 0) {
      return helpers.withCors(
        Response.json({ error: { message: 'messages must be a non-empty array', type: 'invalid_request_error' } }, { status: 400 }),
      );
    }
    const taken = await this.takeMessage(req, helpers, parsed.authRes ?? auth.authRes, openAiMessages(rawMessages));
    if (!taken.ok) {
      return 'response' in taken ? taken.response : helpers.withCors(
        Response.json({ error: { message: taken.refusal, type: 'invalid_request_error' } }, { status: 400 }),
      );
    }
    const { authRes: liveAuth, message: { prompt, files } } = taken;
    const livePrincipal = liveAuth.principal;
    const answer = requestPrincipalStorage.run(livePrincipal, async () => {
    if (!this.canStartTurns(livePrincipal)) {
      return helpers.withCors(Response.json({ ok: false, code: 'FORBIDDEN', message: whyNot(livePrincipal) }, { status: 403 }));
    }
    const model = typeof body['model'] === 'string' && body['model'].trim() ? body['model'].trim() : undefined;
    const streamRequested = body['stream'] === true;
    const sessionIdParam = typeof body['session_id'] === 'string' && body['session_id'].trim() ? body['session_id'].trim() : undefined;
    const projectIdParam = typeof body['project_id'] === 'string' && body['project_id'].trim() ? body['project_id'].trim() : undefined;

    if (!prompt) {
      return helpers.withCors(
        Response.json({ error: { message: 'messages contained no text content', type: 'invalid_request_error' } }, { status: 400 }),
      );
    }

    const refusal = await this.refuseExternalProgramTurn(livePrincipal, {
      sessionId: sessionIdParam,
      projectId: projectIdParam,
      model,
      prompt,
    });
    if (refusal !== undefined) {
      return helpers.withCors(
        Response.json({ error: { message: refusal, type: 'invalid_request_error' } }, { status: 400 }),
      );
    }

    const sessionRes = this.resolveOrCreateSession(livePrincipal, {
      sessionId: sessionIdParam,
      projectId: projectIdParam,
      model,
      title: `API Chat: ${firstChars(prompt, 48)}`,
      driverId: 'native',
    });
    if (!sessionRes.ok) {
      return helpers.withCors(
        Response.json({ error: { message: sessionRes.message, type: 'invalid_request_error' } }, { status: sessionRes.status }),
      );
    }
    const session = sessionRes.session;
    const attachments = await attachFiles(this.daemon.dataDir, session.id, files);
    const completionId = `chatcmpl_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
    const createdSec = Math.floor(this.daemon.clockNow() / 1000);
    // A chat that is there already keeps its own model.
    const effectiveModel = session.model ?? model ?? 'goodvibes-default';
    const wishes = openAiWishes(body);
    /** One that is not in the form that was asked for says so where programs look for it. */
    const messageOf = ({ text, wrong }: AskedAnswer, principal: AuthPrincipal): Record<string, string> => {
      const message: Record<string, string> = { role: 'assistant', content: this.textFor(principal, text) };
      if (wrong !== undefined) message['refusal'] = message['content'] ?? '';
      return message;
    };
    const finishOf = ({ isCutOff }: AskedAnswer): string => (isCutOff ? 'length' : 'stop');

    if (streamRequested) {
      const streamOptions = body['stream_options'];
      const asksForUsage = typeof streamOptions === 'object' && streamOptions !== null
        && 'include_usage' in streamOptions && streamOptions.include_usage === true;
      const pieceOf = (choices: readonly Record<string, unknown>[], usage: Record<string, unknown> | null = null): Record<string, unknown> => ({
        id: completionId,
        object: 'chat.completion.chunk',
        created: createdSec,
        model: effectiveModel,
        session_id: session.id,
        choices,
        ...(asksForUsage ? { usage } : {}),
      });
      const chunkOf = (delta: Record<string, string>, index = 0, finishReason: string | null = null): Record<string, unknown> => (
        pieceOf([{ index, delta, finish_reason: finishReason }])
      );
      // Whether an answer has the form that was asked for shows only at its end.
      const isLive = wishes.form === undefined;
      return this.createManagedSseResponse({
        req,
        httpCtx,
        helpers,
        liveAuth,
        authorizePrincipal: (p) => this.canStartTurns(p) && this.canReadSession(p, session.id),
        partOf: (text) => chunkOf({ content: text }),
        refusalOf: (why) => ({ error: { message: why, type: 'authentication_error', param: null, code: 'signed_out' } }),
        run: ({ signal, sendText, send, closeNormal }) => {
          send(() => chunkOf({ role: 'assistant' }));
          void this.executeTurnAndAwait(session.id, prompt, signal, {
            attachments,
            wishes,
            ...(isLive ? { onDelta: (piece, reply) => sendText(piece, () => reply.written) } : {}),
          }).then((outcome) => {
            if (outcome.status === 'completed') {
              const { tokens, answers = [] } = outcome;
              for (const [index, given] of answers.entries()) {
                if (index > 0 || !isLive) send((principal) => chunkOf(messageOf(given, principal), index));
                send(() => chunkOf({}, index, finishOf(given)));
              }
              if (asksForUsage && tokens) send(() => pieceOf([], chatUsage(tokens)));
              closeNormal('data: [DONE]\n\n');
              return;
            }
            // Without `[DONE]`, which says that the reply is whole.
            send((principal) => ({ error: this.chatError(outcome, principal) }));
            closeNormal();
          });
        },
      });
    }

    const managed = await this.withManagedAuth({
      req,
      helpers,
      liveAuth,
      sessionId: session.id,
      work: (stop) => this.executeTurnAndAwait(session.id, prompt, stop, { attachments, wishes }),
    });
    if (!managed.ok) return managed.response;
    const { outcome, principal: activePrincipal } = managed;
    if (outcome.status !== 'completed') {
      return helpers.withCors(
        Response.json(
          { error: this.chatError(outcome, activePrincipal) },
          // Client libraries send a request again after a 500, which would start anew what was stopped on purpose.
          { status: 500, headers: outcome.status === 'canceled' ? { 'x-should-retry': 'false' } : {} },
        ),
      );
    }
    const { tokens, answers = [] } = outcome;
    return helpers.withCors(
      Response.json(
        {
          id: completionId,
          object: 'chat.completion',
          created: createdSec,
          model: effectiveModel,
          session_id: session.id,
          choices: answers.map((given, index) => ({ index, message: messageOf(given, activePrincipal), finish_reason: finishOf(given) })),
          ...(tokens ? { usage: chatUsage(tokens) } : {}),
        },
        { status: 200, headers: { 'cache-control': 'no-store' } },
      ),
    );
    });
    return answer.finally(() => removeFiles(files));
  }

  // -------------------------------------------------------------------------
  // `POST /v1/runs` & `GET /v1/runs/:id`
  // -------------------------------------------------------------------------

  async handleRuns(
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ): Promise<Response> {
    const pathname = helpers.url.pathname;
    const isMutatingRun = pathname === '/v1/runs' && req.method === 'POST';
    const isGetRun = pathname.startsWith('/v1/runs/') && req.method === 'GET';
    const auth = await this.authenticate(req, httpCtx, helpers, {
      allowSameOriginGet: isGetRun,
      requireMutatingStepUp: isMutatingRun,
    });
    if (!auth.ok) return auth.response;

    if (isMutatingRun) {
      if (!this.canStartTurns(auth.principal)) {
        return helpers.withCors(Response.json({ ok: false, code: 'FORBIDDEN', message: whyNot(auth.principal) }, { status: 403 }));
      }
      const parsed = await this.readJsonBody(req, helpers, auth.authRes);
      if (!parsed.ok) return parsed.response;
      const livePrincipal = parsed.authRes?.principal ?? auth.principal;
      const livePrincipalKey = toPrincipalKey(livePrincipal);
      if (!this.canStartTurns(livePrincipal)) {
        return helpers.withCors(Response.json({ ok: false, code: 'FORBIDDEN', message: whyNot(livePrincipal) }, { status: 403 }));
      }
      return requestPrincipalStorage.run(livePrincipal, async () => {
      const body = parsed.body;
      const prompt = typeof body['prompt'] === 'string' ? body['prompt'].trim() : '';
      const model = typeof body['model'] === 'string' && body['model'].trim() ? body['model'].trim() : undefined;
      const sessionIdParam = typeof body['session_id'] === 'string' && body['session_id'].trim() ? body['session_id'].trim() : undefined;
      const projectIdParam = typeof body['project_id'] === 'string' && body['project_id'].trim() ? body['project_id'].trim() : undefined;
      const suspendUntil = typeof body['suspend_until'] === 'number' && Number.isFinite(body['suspend_until'])
        ? Math.floor(body['suspend_until'])
        : undefined;
      const waitForSignal = typeof body['wait_for_signal'] === 'string' && body['wait_for_signal'].trim()
        ? body['wait_for_signal'].trim()
        : undefined;

      if (!prompt && suspendUntil === undefined && !waitForSignal) {
        return helpers.withCors(
          Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'prompt (or suspend_until / wait_for_signal) is required' }, { status: 400 }),
        );
      }

      const sessionRes = this.resolveOrCreateSession(livePrincipal, {
        sessionId: sessionIdParam,
        projectId: projectIdParam,
        model,
        title: `Run: ${firstChars(prompt || waitForSignal || 'scheduled', 48)}`,
      });
      if (!sessionRes.ok) {
        return helpers.withCors(
          Response.json({ ok: false, code: 'INVALID_PARAMS', message: sessionRes.message }, { status: sessionRes.status }),
        );
      }
      const session = sessionRes.session;
      const now = this.daemon.clockNow();
      const run: TrackedExternalRun = {
        id: `run_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
        kind: 'run',
        sessionId: session.id,
        principalKey: livePrincipalKey,
        model: model ?? session.model,
        createdAt: now,
        status: 'queued',
        ...(suspendUntil !== undefined || waitForSignal !== undefined
          ? { wait: { prompt, signalName: waitForSignal, wakeAt: suspendUntil } } : {}),
        followers: new Set(),
        updatedAt: now,
      };
      this.trackRun(run);

      const { wait } = run;
      if (wait) {
        this.followWait(run, wait);
        this.beginWait(run, wait);
        return helpers.withCors(
          Response.json(
            {
              id: run.id,
              object: 'run',
              session_id: run.sessionId,
              status: run.status,
              ...(wait.suspensionId !== undefined ? { suspension_id: wait.suspensionId } : {}),
              created_at: run.createdAt,
            },
            { status: 202, headers: { 'cache-control': 'no-store' } },
          ),
        );
      }

      this.sendPromptOfRun(run, prompt);
      return helpers.withCors(
        Response.json(
          {
            id: run.id,
            object: 'run',
            session_id: run.sessionId,
            ...(run.turnId ? { turn_id: run.turnId } : {}),
            status: run.status,
            created_at: run.createdAt,
          },
          { status: 202, headers: { 'cache-control': 'no-store' } },
        ),
      );
      });
    }

    return requestPrincipalStorage.run(auth.principal, async () => {
    if (pathname.startsWith('/v1/runs/') && req.method === 'GET') {
      let runId: string;
      try {
        runId = decodeURIComponent(pathname.slice('/v1/runs/'.length)).trim();
      } catch {
        return helpers.withCors(Response.json({ ok: false, code: 'INVALID_PARAMS', message: 'Malformed run id' }, { status: 400 }));
      }
      const run = this.getRunById(runId);
      if (!run) {
        return helpers.withCors(Response.json({ ok: false, code: 'NOT_FOUND', message: `There is no run "${runId}". ${HOW_LONG_KEPT}` }, { status: 404 }));
      }
      if (!this.canReadSession(auth.principal, run.sessionId)) {
        return helpers.withCors(Response.json({ ok: false, code: 'FORBIDDEN', message: whyNotThat(auth.principal) }, { status: 403 }));
      }
      const activeSusp = this.daemon.sink.getActiveSuspension(run.sessionId);
      const safeOutput = run.output !== undefined ? this.textFor(auth.principal, run.output) : undefined;
      const safeError = run.error !== undefined ? this.textFor(auth.principal, run.error) : undefined;
      return helpers.withCors(
        Response.json(
          {
            id: run.id,
            object: 'run',
            session_id: run.sessionId,
            ...(run.turnId ? { turn_id: run.turnId } : {}),
            status: run.status,
            ...(safeOutput !== undefined ? { output: safeOutput } : {}),
            ...(safeError !== undefined ? { error: safeError } : {}),
            ...(activeSusp && activeSusp.id === run.wait?.suspensionId ? { suspension: { id: activeSusp.id, status: activeSusp.status, wakeAt: activeSusp.wakeAt, signalName: activeSusp.signalName } } : {}),
            created_at: run.createdAt,
            updated_at: run.updatedAt,
          },
          { status: 200, headers: { 'cache-control': 'no-store' } },
        ),
      );
    }

    return helpers.withCors(new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET, POST' } }));
    });
  }

  // -------------------------------------------------------------------------
  // A2A `GET /.well-known/agent-card.json` & `POST /a2a`
  // -------------------------------------------------------------------------

  /** The newest messages of a chat, as many as a program asks for, or none at all when it doesn't. */
  private historyOf(sessionId: string, asked: unknown, principal: AuthPrincipal): readonly TaskMessage[] | undefined {
    if (typeof asked !== 'number' || !(asked >= 0)) return undefined;
    // Also of those with the role of the user, some are by GoodVibes or an outside program.
    const isSaid = ({ role, content, deliveryState, happened, ownTurn, isSummary }: MessageRecord): boolean =>
      role !== 'system' && !happened && !ownTurn && !isSummary && deliveryState !== 'streaming' && content.trim() !== '';
    let left = Math.floor(asked);
    const messages = left === 0 ? [] : this.daemon.sink.newestMessages(sessionId, (message) => isSaid(message) && (left -= 1) === 0);
    return messages.filter(isSaid).map(({ id, role, content }) => ({ id, isByUser: role === 'user', text: this.textFor(principal, content) }));
  }

  /** What a program hears of a task, with as much of its chat as it asks for. */
  private viewOf(task: TrackedExternalRun, principal: AuthPrincipal, historyLength?: unknown): TaskView {
    const { id, sessionId, status, updatedAt, output = '' } = task;
    return {
      id,
      sessionId,
      status,
      changedAt: updatedAt,
      ...(hasEnded(task) ? { text: this.textFor(principal, output) } : {}),
      ...(status === 'failed' || status === 'canceled' ? { problem: this.failureText(task, principal) }
        : this.daemon.live.daemonStopped && !hasEnded(task) ? { problem: ASK_ONCE_IT_RUNS } : {}),
      history: this.historyOf(sessionId, historyLength, principal),
    };
  }

  private mayReadTask(principal: AuthPrincipal, { sessionId }: TrackedExternalRun): boolean {
    return (!principal.sessionId || principal.sessionId === sessionId) && this.canReadSession(principal, sessionId);
  }

  /** A task that is there, or why a program doesn't get it. */
  private namedTask(principal: AuthPrincipal, id: string): TaskFound {
    const task = this.getRunById(id);
    if (task?.kind !== 'a2a') return { refusal: `There is no task "${id}". ${HOW_LONG_KEPT}`, code: TASK_NOT_FOUND, httpStatus: 200 };
    return this.mayReadTask(principal, task) ? { task } : { refusal: whyNotThat(principal), code: NOT_ALLOWED, httpStatus: 403 };
  }

  /** The task that a message is for: the one it names, as long as that works, or else a new one. */
  private taskFor(principal: AuthPrincipal, form: A2aForm, asked: {
    readonly id?: string | undefined;
    readonly sessionId?: string | undefined;
    readonly projectId?: string | undefined;
    readonly model?: string | undefined;
    readonly title: string;
  }): TaskFound {
    const { id, sessionId, projectId, model, title } = asked;
    const before = id === undefined ? undefined : this.getRunById(id);
    if (form !== 'draft' && id !== undefined) {
      const named = this.namedTask(principal, id);
      if (!('task' in named)) return named;
      if (hasEnded(named.task)) {
        const refusal = `The task "${id}" has ended and takes no more messages. Send this without a task, and with the context "${named.task.sessionId}" to go on in its chat.`;
        return { refusal, code: NOT_SUPPORTED, httpStatus: 200 };
      }
    } else if (before && (before.kind !== 'a2a' || !this.mayReadTask(principal, before))) {
      return { refusal: `Task ID "${before.id}" is already used in a session this caller cannot open`, code: NOT_ALLOWED, httpStatus: 409 };
    }
    if (before && !hasEnded(before)) {
      if (sessionId === undefined || sessionId === before.sessionId) return { task: before };
      const refusal = `The task "${before.id}" is in another chat. Name that chat or none, or send this as a new task.`;
      return { refusal, code: INVALID_PARAMS, httpStatus: 200 };
    }
    // A task that has ended goes on in its chat, if that is still there.
    const chatBefore = before && this.daemon.sink.getSession(before.sessionId);
    const found = this.resolveOrCreateSession(principal, {
      sessionId: sessionId ?? (chatBefore?.status === 'closed' ? undefined : chatBefore?.id),
      mayNameNewOne: true,
      projectId,
      model,
      title,
    });
    if (!found.ok) return { refusal: found.message, code: NOT_ALLOWED, httpStatus: found.status };
    const now = this.daemon.clockNow();
    const task: TrackedExternalRun = {
      id: id ?? `a2a_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      kind: 'a2a',
      sessionId: found.session.id,
      principalKey: toPrincipalKey(principal),
      createdAt: now,
      status: 'queued',
      followers: new Set(),
      updatedAt: now,
    };
    this.trackRun(task);
    return { task };
  }

  /** The tasks that a program of 1.0 may see, the last changed one first. */
  private listTasks(principal: AuthPrincipal, params: Record<string, unknown>): { readonly answer: Record<string, unknown> } | TaskRefusal {
    const { pageSize = 50, historyLength } = params;
    if (typeof pageSize !== 'number' || !Number.isInteger(pageSize) || pageSize < 1 || pageSize > 100) {
      return { refusal: 'pageSize is a whole number from 1 to 100.', code: INVALID_PARAMS, httpStatus: 200 };
    }
    const [chatId, state, after, pageToken] = ['contextId', 'status', 'statusTimestampAfter', 'pageToken'].map((name) => textOf(params[name]));
    const changedSince = after === undefined ? 0 : Date.parse(after);
    const [, lastAt, lastId] = /^(\d+) (.+)$/s.exec(pageToken ?? '') ?? [];
    if (Number.isNaN(changedSince) || (pageToken !== undefined && lastId === undefined)) {
      const refusal = Number.isNaN(changedSince) ? 'statusTimestampAfter is no time.' : 'This pageToken is not from here.';
      return { refusal, code: INVALID_PARAMS, httpStatus: 200 };
    }
    const status = state === undefined || state === 'TASK_STATE_UNSPECIFIED' ? undefined : statusOfState(state);
    const isInNoState = state !== undefined && state !== 'TASK_STATE_UNSPECIFIED' && status === undefined;
    const rows = isInNoState ? [] : this.daemon.sink.listExternalProtocolRuns(status ? { statuses: [status] } : {});
    const tasks = rows.map((row) => this.runsById.get(row.id) ?? runFromRecord(row)).filter((task) => task.kind === 'a2a'
      && (chatId === undefined || task.sessionId === chatId) && task.updatedAt >= changedSince && this.mayReadTask(principal, task));
    const isLater = ({ updatedAt, id }: TrackedExternalRun): boolean => lastId === undefined
      || updatedAt < Number(lastAt) || (updatedAt === Number(lastAt) && id < lastId);
    const rest = tasks.filter(isLater);
    const page = rest.slice(0, pageSize);
    const last = page.at(-1);
    return {
      answer: {
        tasks: page.map((task) => {
          const { artifacts, ...others } = writtenTask('1.0', this.viewOf(task, principal, historyLength));
          return params['includeArtifacts'] === true && artifacts !== undefined ? { ...others, artifacts } : others;
        }),
        nextPageToken: last && rest.length > page.length ? `${last.updatedAt} ${last.id}` : '',
        pageSize,
        totalSize: tasks.length,
      },
    };
  }

  handleAgentCard(
    req: Request,
    _httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ): Response {
    if (req.method !== 'GET') {
      return helpers.withCors(new Response('Method Not Allowed', { status: 405, headers: { allow: 'GET' } }));
    }
    if (req.headers.has('origin') && !helpers.isAllowedForRequest(false)) {
      return helpers.withCors(Response.json({ ok: false, code: 'FORBIDDEN_ORIGIN', message: 'Disallowed Origin' }, { status: 403 }));
    }
    const url = `${helpers.url.protocol}//${helpers.url.host}/a2a`;
    const outputModes = ['text', 'text/plain'];
    // Strictly free of host filesystem paths, bearer/device tokens, and owner PII
    const card = {
      name: 'GoodVibes Agent',
      description: 'Autonomous coding and operations agent exposing A2A JSON-RPC task execution.',
      version: this.daemon.version,
      // Where it is and how to sign in: in the words of 0.3, and then in those of 1.0 and of the first draft.
      url,
      preferredTransport: 'JSONRPC',
      protocolVersion: '0.3.0',
      supportedInterfaces: ['1.0', '0.3'].map((protocolVersion) => ({ url, protocolBinding: 'JSONRPC', protocolVersion })),
      securitySchemes: { bearer: { type: 'http', scheme: 'bearer', httpAuthSecurityScheme: { scheme: 'bearer' } } },
      security: [{ bearer: [] }],
      securityRequirements: [{ schemes: { bearer: { list: [] } } }],
      authentication: {
        schemes: ['bearer'],
      },
      capabilities: {
        streaming: true,
        pushNotifications: false,
        // A task has the messages of its chat, and no list of the states it was in.
        stateTransitionHistory: false,
        extendedAgentCard: false,
      },
      supportsAuthenticatedExtendedCard: false,
      defaultInputModes: A2A_INPUT_MODES,
      defaultOutputModes: outputModes,
      skills: [
        {
          id: 'general-engineering',
          name: 'Engineering & Operations',
          description: 'Execute policy-governed software engineering and operational tasks.',
          tags: ['coding', 'operations'],
          inputModes: A2A_INPUT_MODES,
          outputModes,
        },
      ],
    };
    return helpers.withCors(
      Response.json(card, {
        status: 200,
        headers: {
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      }),
    );
  }

  async handleA2aRpc(
    req: Request,
    httpCtx: HttpRequestContext,
    helpers: HttpRequestHelpers,
  ): Promise<Response> {
    if (req.method !== 'POST') {
      return helpers.withCors(new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST' } }));
    }
    const auth = await this.authenticate(req, httpCtx, helpers, { requireMutatingStepUp: true });
    if (!auth.ok) return auth.response;
    const parsed = await this.readJsonBody(req, helpers, auth.authRes);
    if (!parsed.ok) return parsed.response;
    const rpcBody = parsed.body;
    const rpcId = (typeof rpcBody['id'] === 'string' || typeof rpcBody['id'] === 'number')
      ? rpcBody['id']
      : null;
    const method = typeof rpcBody['method'] === 'string' ? rpcBody['method'].trim() : '';
    const params = rpcBody['params'] && typeof rpcBody['params'] === 'object' && !Array.isArray(rpcBody['params'])
      ? (rpcBody['params'] as Record<string, unknown>)
      : {};

    const a2aError = (code: number, message: string, httpStatus = 200): Response =>
      helpers.withCors(
        Response.json(
          { jsonrpc: '2.0', id: rpcId, error: { code, message } },
          { status: httpStatus, headers: { 'cache-control': 'no-store' } },
        ),
      );

    const a2aAnswer = (result: Record<string, unknown>): Response =>
      helpers.withCors(Response.json({ jsonrpc: '2.0', id: rpcId, result }, { status: 200, headers: { 'cache-control': 'no-store' } }));

    const refuse = ({ code, refusal, httpStatus }: TaskRefusal): Response => a2aError(code, refusal, httpStatus);

    const call = a2aCallOf(method);
    if (!call) return a2aError(UNKNOWN_METHOD, `Unknown A2A method "${method}"`);
    const { action, form } = call;
    if (action === 'push') return a2aError(NO_PUSH, 'GoodVibes sends no push notifications. Follow the task, or ask for it again.');
    const authAfterBody = parsed.authRes ?? auth.authRes;
    const isMessage = action === 'send' || action === 'stream';
    const taken = isMessage && this.canStartTurns(authAfterBody.principal)
      ? await this.takeMessage(req, helpers, authAfterBody, [a2aMessage(params['message'])])
      : { ok: true as const, message: { prompt: '', files: [] }, authRes: authAfterBody };
    if (!taken.ok) return 'response' in taken ? taken.response : a2aError(INVALID_PARAMS, taken.refusal);
    const { authRes: liveAuth, message: { prompt, files } } = taken;
    const principal = liveAuth.principal;

    const answer = requestPrincipalStorage.run(principal, async () => {
      if ((isMessage || action === 'cancel') && !this.canStartTurns(principal)) return a2aError(NOT_ALLOWED, whyNot(principal), 403);
      const toFollow = { req, httpCtx, helpers, liveAuth, rpcId, form };
      if (action === 'list') {
        const listed = this.listTasks(principal, params);
        return 'refusal' in listed ? refuse(listed) : a2aAnswer(listed.answer);
      }
      if (!isMessage) {
        const id = textOf(params['id']);
        if (id === undefined) return a2aError(INVALID_PARAMS, `${method} requires string params.id`);
        const named = this.namedTask(principal, id);
        if (!('task' in named)) return refuse(named);
        const { task } = named;
        if (action === 'get') return a2aAnswer(writtenTask(form, this.viewOf(task, principal, params['historyLength'])));
        if (action === 'follow') {
          if (form !== '1.0' || !hasEnded(task)) return this.streamTask({ ...toFollow, task, isSender: false });
          return a2aError(NOT_SUPPORTED, `The task "${id}" has ended, so nothing more comes. Ask for the task itself.`);
        }
        if (hasEnded(task)) return a2aError(TASK_HAS_ENDED, `The task "${id}" has ended, so it can't be cancelled any more.`);
        this.stopRun(task, STOPPED);
        return a2aAnswer(writtenTask(form, this.viewOf(task, principal)));
      }

      if (!prompt) return a2aError(INVALID_PARAMS, `${method} requires params.message with a text or a file`);
      const { taskId, chatId, historyLength, isAnsweredAtOnce } = addressOf(form, params);
      const meta = fieldsOf(params['metadata']);
      for (;;) {
        const found = this.taskFor(principal, form, {
          id: taskId,
          sessionId: chatId,
          projectId: textOf(meta['projectId']),
          model: textOf(meta['model']),
          title: `A2A Task: ${firstChars(prompt, 48)}`,
        });
        if (!('task' in found)) return refuse(found);
        const { task } = found;
        if (isAnsweredAtOnce || action === 'stream') task.goesOnAlone = true;
        /** What became of the message. */
        const given: { as: TaskTook | { readonly refusal: string } } = { as: 'nothing' };
        const managed = await this.withManagedAuth({
          req,
          helpers,
          liveAuth,
          sessionId: task.sessionId,
          work: async (stop) => {
            try {
              given.as = await this.giveToTask(task, prompt, await attachFiles(this.daemon.dataDir, task.sessionId, files), stop);
            } catch (err) {
              given.as = { refusal: err instanceof Error ? err.message : String(err) };
            }
            if (given.as === 'message' && action === 'send' && !isAnsweredAtOnce) await this.followRun(task, stop);
          },
        });
        const isNew = task.reply === undefined && task.afterRestart === undefined;
        const isEnding = this.daemon.live.daemonStopped;
        if (!managed.ok) {
          // Its message is there, and is answered once GoodVibes runs again.
          if (isEnding && !isNew) return managed.response;
          const isForOthers = req.signal.aborted && (task.goesOnAlone || task.followers.size > 0);
          if (isNew || (given.as === 'message' && !isForOthers)) this.withholdReply(task);
          return managed.response;
        }
        // It has ended before it could take the message, which begins anew then.
        if (given.as === 'over') continue;
        const refusal = typeof given.as === 'object' ? given.as.refusal : given.as === 'nothing' && isEnding ? NOT_TAKEN : undefined;
        if (refusal !== undefined) {
          if (!isNew) return a2aError(NOT_ALLOWED, refusal);
          this.endRun(task, 'failed', refusal);
        }
        if (action === 'stream') return this.streamTask({ ...toFollow, task, isSender: true, historyLength });
        return a2aAnswer(answerToMessage(form, this.viewOf(task, managed.principal, historyLength)));
      }
    });
    return answer.finally(() => removeFiles(files));
  }

  /** Tells a program how a task goes on, until its end. */
  private streamTask(input: {
    readonly req: Request;
    readonly httpCtx: HttpRequestContext;
    readonly helpers: HttpRequestHelpers;
    readonly liveAuth: ResolvedRequestAuth;
    readonly rpcId: string | number | null;
    readonly form: A2aForm;
    readonly task: TrackedExternalRun;
    /** Whether it has sent the task something, and doesn't only read along. */
    readonly isSender: boolean;
    readonly historyLength?: unknown;
  }): Response {
    const { rpcId, form, task, isSender, historyLength, ...request } = input;
    const answerOf = (result: Record<string, unknown>): Record<string, unknown> => ({ jsonrpc: '2.0', id: rpcId, result });
    /** Whether the program has something of the reply. */
    let isBegun = false;
    const pieceOf = (text: string, { append = isBegun, lastChunk = false } = {}): Record<string, unknown> => {
      isBegun = true;
      return answerOf(replyEvent(form, task, text, { append, lastChunk }));
    };
    return this.createManagedSseResponse({
      ...request,
      authorizePrincipal: (p) => (!isSender || this.canStartTurns(p)) && this.mayReadTask(p, task),
      partOf: (text) => pieceOf(text),
      refusalOf: (why) => ({ jsonrpc: '2.0', id: rpcId, error: { code: NOT_ALLOWED, message: why } }),
      run: ({ signal, isRefused, sendText, send, closeNormal }) => {
        /** Says how the task is at this moment, whenever that goes out. */
        const tell = (event: typeof openingEvent, messages?: unknown): void => {
          const now = { ...task };
          send((principal) => answerOf(event(form, this.viewOf(now, principal, messages))));
        };
        tell(openingEvent, historyLength);
        if (hasEnded(task)) {
          closeNormal();
          return;
        }
        // Without the program the task goes on, unless that may not use the chat any more.
        signal.addEventListener('abort', () => {
          if (isSender && !this.daemon.live.daemonStopped && !hasEnded(task) && isRefused()) this.withholdReply(task);
        }, { once: true });
        const before = task.reply?.content ?? '';
        if (before) sendText(before, () => before);
        let from: number | undefined;
        let { status } = task;
        void this.followRun(task, signal, {
          onDelta: (piece, reply) => {
            const start = from ??= reply.written.length - piece.length;
            sendText(piece, () => before + reply.written.slice(start));
          },
          onAnew: (text) => send(() => pieceOf(text, { append: false })),
          onChange: () => {
            if (task.status === status) return;
            status = task.status;
            tell(statusEvent);
          },
        }).then(() => {
          if (hasEnded(task)) {
            const { reply, output = '' } = task;
            if (reply?.isAsWritten ?? true) send(() => (isBegun ? pieceOf('', { lastChunk: true }) : undefined));
            else send((principal) => pieceOf(this.textFor(principal, output), { append: false, lastChunk: true }));
          } else if (!this.daemon.live.daemonStopped) {
            return;
          }
          tell(statusEvent);
          closeNormal();
        });
      },
    });
  }
}
