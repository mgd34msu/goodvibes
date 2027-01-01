import { randomUUID } from 'node:crypto';
import { CHAT_IS_CLOSED, firstChars, goingOn, MAY_ONLY, noSuchChat, unrefTimer, type AttachmentRecord, type DriverId, type Happened, type MessageRecord, type ProjectRecord, type SessionRecord, type TurnSuspensionRecord } from '@goodvibes/contracts';
import type { AskedAnswer, ReplyWishes } from '@goodvibes/driver-native';
import type { ExternalProtocolRunNext, ExternalProtocolRunRecord } from '@goodvibes/kernel';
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
  type ActiveSseClient,
  type AuthPrincipal,
  type DeviceAuthKind,
  type ResolvedRequestAuth,
} from './auth-principals.ts';
import { getPrincipalRedactionContext } from './principal-isolation.ts';
import type { DaemonContext } from './daemon-context.ts';
import { lineOfSignal, promptOfSignal } from './execution-runtime.ts';
import type { HttpRequestContext } from './http/loopback-uid.ts';
import { BodyTooLargeError, readRequestPieces, type HttpRequestHelpers } from './http/shared.ts';
import { UnreadReply } from './http/reply-backpressure.ts';
import { AnswerPortions } from './http/response-backpressure.ts';
import { OwnReply, type OwnReplyListeners, type ReplyTokens } from './native-reply-options.ts';
import {
  a2aMessage, attachFiles, NotTakenError, openAiMessages, openAiWishes, readyMessage, removeFiles, type ReadyMessage, type SentMessage,
} from './program-messages.ts';
import { resolveTurnDriver } from './turn-driver.ts';

// ---------------------------------------------------------------------------
// External Protocol Surfaces:
// - OpenAI-compatible `POST /v1/chat/completions` (JSON + SSE `stream: true`)
// - Durable Async Runs `POST /v1/runs` & `GET /v1/runs/:id`
// - A2A `GET /.well-known/agent.json` & `POST /a2a` (`tasks/{send,get,cancel,sendSubscribe}`)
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
  unsub?: (() => void) | undefined;
  updatedAt: number;
}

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

const RESTARTED = 'GoodVibes was restarted before the reply was finished.';
const STOPPED_WITH_SERVICE = 'GoodVibes was stopped before the reply was finished.';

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
  return { ...rest, ...(turnId !== undefined && rest.status !== 'queued' ? { turnId } : {}) };
}

/** What a run does next, as it is stored. A wait that has begun is stored with its session. */
function nextOf({ wait }: TrackedExternalRun): ExternalProtocolRunNext | undefined {
  if (!wait || wait.suspensionId !== undefined) return undefined;
  const { prompt, signalName, wakeAt } = wait;
  return { wait: { prompt, signalName, wakeAt } };
}

/** Which run a wait of a session belongs to: written into the wait itself, so that it is known after a restart too. */
function runIdOfWait(suspension: TurnSuspensionRecord): string | undefined {
  if (!suspension.payloadJson) return undefined;
  const payload: unknown = JSON.parse(suspension.payloadJson);
  const runId: unknown = payload && typeof payload === 'object' ? Reflect.get(payload, 'runId') : undefined;
  return typeof runId === 'string' ? runId : undefined;
}

function mapRunStatusToA2aState(
  status: TrackedExternalRun['status'],
): 'submitted' | 'working' | 'input-required' | 'completed' | 'failed' | 'canceled' {
  switch (status) {
    case 'queued':
      return 'submitted';
    case 'running':
      return 'working';
    case 'suspended':
      return 'input-required';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'canceled':
      return 'canceled';
  }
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
      else this.goOnWithReply(run, session, row.status === 'queued' ? row.turnId : undefined);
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
      .reduce((a, b) => (b.createdAt > a.createdAt ? b : a), run);
    if (!suspension || (runIdOfWait(suspension) ?? newest.id) !== run.id) {
      this.endRun(run, 'canceled', 'The wait was cancelled.');
      return;
    }
    this.runsById.set(run.id, run);
    this.followWait(run, { prompt: '', suspensionId: suspension.id });
  }

  private goOnWithReply(run: TrackedExternalRun, session: SessionRecord, queuedMessageId: string | undefined): void {
    const { sink } = this.daemon;
    if (queuedMessageId !== undefined && sink.listQueued(session.id).some((item) => item.id === queuedMessageId)) {
      this.runsById.set(run.id, run);
      this.followReply(run, { messageId: queuedMessageId });
      return;
    }
    run.turnId ??= queuedMessageId === undefined ? undefined : sink.getMessage(queuedMessageId)?.turnId;
    if (run.turnId === undefined) {
      this.endRun(run, 'failed', RESTARTED);
      return;
    }
    if (session.activeTurnId === run.turnId || this.daemon.engine.isCutOffByPause(session.id, run.turnId)) {
      this.runsById.set(run.id, run);
      this.followReply(run, { messageId: queuedMessageId ?? '', turnId: run.turnId });
      return;
    }
    const reply = sink.replyOfTurn(session.id, run.turnId);
    if (reply) run.output = sink.textOfReply(session.id, run.turnId) || run.output;
    if (reply?.deliveryState === 'sent') {
      this.endRun(run, 'completed');
    } else if (reply?.deliveryState === 'cancelled') {
      // Whether the reply goes on is known once GoodVibes has started. Until then the run is at work.
      run.status = 'running';
      run.unsub = () => {};
      this.runsById.set(run.id, run);
      void this.goOnAfterRestart(run, run.turnId, reply);
    } else {
      this.endRun(run, 'failed', reply?.error ?? RESTARTED);
    }
  }

  private async goOnAfterRestart(run: TrackedExternalRun, cutOff: string, before: MessageRecord): Promise<void> {
    const next = await this.daemon.cutOffWork.turnAfter(run.sessionId, cutOff);
    // An agent on another machine is still at the same reply.
    const isStillAtIt = this.daemon.clusterBridges?.turnElsewhere(run.sessionId) === cutOff;
    const turnId = next ?? (isStillAtIt ? cutOff : undefined);
    const isCancelled = run.status === 'canceled';
    if (turnId === undefined) {
      if (!isCancelled) this.endRun(run, 'failed', RESTARTED);
    } else if (isCancelled) {
      OwnReply.follow(this.daemon, run.sessionId, { messageId: '', turnId }).stop();
    } else {
      this.followReply(run, { messageId: '', turnId, ...(isStillAtIt ? {} : { before }) });
    }
  }

  private endRun(run: TrackedExternalRun, status: 'completed' | 'failed' | 'canceled', error?: string): void {
    this.detachRunTracker(run);
    run.wait = undefined;
    run.status = status;
    run.error = error;
    run.updatedAt = this.daemon.clockNow();
    this.persistRun(run);
  }

  private updateRun(run: TrackedExternalRun, reply: OwnReply): void {
    run.reply = reply;
    run.unsub = reply.isOver ? undefined : () => reply.detach();
    run.turnId = reply.turnId;
    run.status = reply.status;
    if (reply.status === 'completed' || (reply.isOver && reply.content)) run.output = reply.content;
    run.error = reply.error;
    run.updatedAt = this.daemon.clockNow();
    this.persistRun(run);
  }

  /** Whoever sent the task has gone or may no longer see the session: the task keeps nothing of the reply. */
  private withholdReply(task: TrackedExternalRun): void {
    task.output = undefined;
    this.endRun(task, 'canceled');
  }

  private sendPromptOfRun(run: TrackedExternalRun, prompt: string, explicitOwnerTurn = true, happened?: Happened | undefined): void {
    this.detachRunTracker(run);
    run.wait = undefined;
    try {
      const reply = OwnReply.send(this.daemon, run.sessionId, prompt, {
        explicitOwnerTurn,
        happened,
        onChange: (changed) => this.updateRun(run, changed),
      });
      this.updateRun(run, reply);
    } catch (err) {
      this.endRun(run, 'failed', err instanceof Error ? err.message : String(err));
    }
  }

  private followReply(run: TrackedExternalRun, sent: Parameters<typeof OwnReply.follow>[2]): void {
    this.detachRunTracker(run);
    run.wait = undefined;
    const reply = OwnReply.follow(this.daemon, run.sessionId, sent, { onChange: (changed) => this.updateRun(run, changed) });
    this.updateRun(run, reply);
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
      this.sendPromptOfRun(run, prompt, explicitOwnerTurn, happened);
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
      else this.sendPromptOfRun(run, promptOfSignal(signalName, payload), true, goingOn(lineOfSignal(signalName)));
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
      readonly projectId?: string | undefined;
      readonly model?: string | undefined;
      readonly title: string;
      readonly driverId?: DriverId | undefined;
    },
  ): { readonly ok: true; readonly session: SessionRecord } | { readonly ok: false; readonly status: number; readonly message: string } {
    if (opts.sessionId) {
      const existing = this.daemon.sink.getSession(opts.sessionId);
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
        : projects.find((p) => allowed.has(p.id));
    }
    return projectId ? this.daemon.sink.getProject(projectId) : projects[0];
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
      readonly revalidate: () => AuthPrincipal | null;
      readonly sendText: (piece: string, reply: OwnReply) => void;
      /** Sends something after all text that has been written so far. It is made when it goes out. */
      readonly send: (payload: (principal: AuthPrincipal) => Record<string, unknown>) => void;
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
          let isEnding = false;
          let keepAlive: ReturnType<typeof setInterval> | undefined;
          const unread = new UnreadReply<string | ((principal: AuthPrincipal) => Record<string, unknown>)>();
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
              return `${rest ? dataLine(partOf(rest)) : ''}${dataLine(next.line(principal))}`;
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
            revalidate,
            sendText: (piece, reply) => {
              if (closed) return;
              unread.addText(piece, () => reply.written);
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

  private async executeTurnWithManagedAuth(input: {
    readonly req: Request;
    readonly helpers: HttpRequestHelpers;
    readonly liveAuth: ResolvedRequestAuth;
    readonly sessionId: string;
    readonly prompt: string;
    readonly attachments: readonly AttachmentRecord[];
    readonly wishes?: ReplyWishes | undefined;
    readonly onChange?: OwnReplyListeners['onChange'];
  }): Promise<
    | { readonly ok: true; readonly outcome: TurnCompletionOutcome; readonly principal: AuthPrincipal }
    | { readonly ok: false; readonly response: Response }
  > {
    const { req, helpers, liveAuth, sessionId, prompt, attachments, wishes, onChange } = input;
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

    let outcome: TurnCompletionOutcome;
    try {
      const prePrincipal = revalidate();
      if (!prePrincipal) return { ok: false, response: scopeLost ? forbiddenResponse() : unauthorizedResponse() };
      outcome = await this.executeTurnAndAwait(sessionId, prompt, combinedSignal, { attachments, wishes, onChange });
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
    { attachments, wishes, ...listeners }: OwnReplyListeners & {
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
      const onChange = (changed: OwnReply): void => {
        listeners.onChange?.(changed);
        const { status, content, error, tokens, answers } = changed;
        if (status === 'queued' || status === 'running') return;
        signal.removeEventListener('abort', onAbort);
        resolvePromise({ status, content, error, tokens, answers });
      };
      signal.addEventListener('abort', onAbort, { once: true });
      try {
        reply = OwnReply.send(this.daemon, sessionId, prompt, { ...listeners, attachments, wishes, onChange });
        if (!reply.isOver) listeners.onChange?.(reply);
      } catch (err) {
        signal.removeEventListener('abort', onAbort);
        resolvePromise({ status: 'failed', content: '', error: err instanceof Error ? err.message : String(err) });
      }
    });
  }

  /** Why a reply did not finish, in words for whoever asked for it. */
  private failureText(outcome: TurnCompletionOutcome, principal: AuthPrincipal): string {
    return this.textFor(principal, outcome.error ?? (outcome.status === 'canceled' ? 'The reply was stopped.' : 'The reply failed.'));
  }

  /** What a task has to say: its reply, or why there is none. */
  private taskText(outcome: TurnCompletionOutcome, principal: AuthPrincipal): string {
    const text = this.textFor(principal, outcome.content);
    return outcome.status === 'completed' ? text : [text, this.failureText(outcome, principal)].filter(Boolean).join('\n\n');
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
          void this.executeTurnAndAwait(session.id, prompt, signal, { attachments, wishes, ...(isLive ? { onDelta: sendText } : {}) }).then((outcome) => {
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

    const managed = await this.executeTurnWithManagedAuth({
      req,
      helpers,
      liveAuth,
      sessionId: session.id,
      prompt,
      attachments,
      wishes,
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
  // A2A `GET /.well-known/agent.json` & `POST /a2a`
  // -------------------------------------------------------------------------

  /** The newest messages of a chat, as many as a program asks for, or none at all when it doesn't. */
  private historyOf(sessionId: string, asked: unknown): readonly MessageRecord[] | undefined {
    if (typeof asked !== 'number' || !(asked >= 0)) return undefined;
    // Also of those with the role of the user, some are by GoodVibes or an outside program.
    const isSaid = ({ role, content, deliveryState, happened, ownTurn, isSummary }: MessageRecord): boolean =>
      role !== 'system' && !happened && !ownTurn && !isSummary && deliveryState !== 'streaming' && content.trim() !== '';
    let left = Math.floor(asked);
    if (left === 0) return [];
    return this.daemon.sink.newestMessages(sessionId, (message) => isSaid(message) && (left -= 1) === 0).filter(isSaid);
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
    const baseOrigin = `${helpers.url.protocol}//${helpers.url.host}`;
    // Strictly free of host filesystem paths, bearer/device tokens, and owner PII
    const card = {
      name: 'GoodVibes Agent',
      description: 'Autonomous coding and operations agent exposing A2A JSON-RPC task execution.',
      url: `${baseOrigin}/a2a`,
      version: this.daemon.version,
      capabilities: {
        streaming: true,
        pushNotifications: false,
        // A task has the messages of its chat, and no list of the states it was in.
        stateTransitionHistory: false,
      },
      authentication: {
        schemes: ['bearer'],
      },
      defaultInputModes: A2A_INPUT_MODES,
      defaultOutputModes: ['text'],
      skills: [
        {
          id: 'general-engineering',
          name: 'Engineering & Operations',
          description: 'Execute policy-governed software engineering and operational tasks.',
          inputModes: A2A_INPUT_MODES,
          outputModes: ['text'],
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

    const authAfterBody = parsed.authRes ?? auth.authRes;
    const mayNotStart = (): Response => a2aError(-32003, whyNot(authAfterBody.principal), 403);
    const isNewTask = method === 'tasks/send' || method === 'tasks/sendSubscribe';
    if (isNewTask && !this.canStartTurns(authAfterBody.principal)) return mayNotStart();
    const taken = isNewTask
      ? await this.takeMessage(req, helpers, authAfterBody, [a2aMessage(params['message'])])
      : { ok: true as const, message: { prompt: '', files: [] }, authRes: authAfterBody };
    if (!taken.ok) return 'response' in taken ? taken.response : a2aError(-32602, taken.refusal);
    const { authRes: liveAuth, message: { prompt, files } } = taken;
    const livePrincipal = liveAuth.principal;
    const livePrincipalKey = toPrincipalKey(livePrincipal);

    const answer = requestPrincipalStorage.run(livePrincipal, async () => {
    if (method === 'tasks/get') {
      const taskId = typeof params['id'] === 'string' ? params['id'].trim() : '';
      if (!taskId) return a2aError(-32602, 'tasks/get requires string params.id');
      const task = this.getRunById(taskId);
      if (!task || task.kind !== 'a2a') return a2aError(TASK_NOT_FOUND, `There is no task "${taskId}". ${HOW_LONG_KEPT}`);
      if ((livePrincipal.sessionId && task.sessionId !== livePrincipal.sessionId) || !this.canReadSession(livePrincipal, task.sessionId)) {
        return a2aError(-32003, whyNotThat(livePrincipal), 403);
      }
      const { status, output, error } = task;
      const safeOut = status === 'completed' || status === 'failed' || status === 'canceled'
        ? this.taskText({ status, content: output ?? '', error }, livePrincipal)
        : undefined;
      const history = this.historyOf(task.sessionId, params['historyLength']);
      return helpers.withCors(
        Response.json(
          {
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              id: task.id,
              sessionId: task.sessionId,
              status: {
                state: mapRunStatusToA2aState(task.status),
                timestamp: new Date(task.updatedAt).toISOString(),
                ...(safeOut !== undefined
                  ? { message: { role: 'agent', parts: [{ type: 'text', text: safeOut }] } }
                  : {}),
              },
              ...(safeOut !== undefined ? { artifacts: [{ parts: [{ type: 'text', text: safeOut }] }] } : {}),
              ...(history ? {
                history: history.map(({ role, content }) => ({
                  role: role === 'user' ? 'user' : 'agent',
                  parts: [{ type: 'text', text: this.textFor(livePrincipal, content) }],
                })),
              } : {}),
            },
          },
          { status: 200, headers: { 'cache-control': 'no-store' } },
        ),
      );
    }

    if (method === 'tasks/cancel') {
      if (!this.canStartTurns(livePrincipal)) {
        return a2aError(-32003, whyNot(livePrincipal), 403);
      }
      const taskId = typeof params['id'] === 'string' ? params['id'].trim() : '';
      if (!taskId) return a2aError(-32602, 'tasks/cancel requires string params.id');
      const task = this.getRunById(taskId);
      if (!task || task.kind !== 'a2a') return a2aError(TASK_NOT_FOUND, `There is no task "${taskId}". ${HOW_LONG_KEPT}`);
      if ((livePrincipal.sessionId && task.sessionId !== livePrincipal.sessionId) || !this.canReadSession(livePrincipal, task.sessionId)) {
        return a2aError(-32003, whyNotThat(livePrincipal), 403);
      }
      if (task.status === 'completed' || task.status === 'failed' || task.status === 'canceled') {
        return a2aError(TASK_HAS_ENDED, `The task "${taskId}" has ended, so it can't be cancelled any more.`);
      }
      task.reply?.stop();
      task.status = 'canceled';
      task.updatedAt = this.daemon.clockNow();
      this.persistRun(task);
      return helpers.withCors(
        Response.json(
          {
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              id: task.id,
              sessionId: task.sessionId,
              status: {
                state: 'canceled',
                timestamp: new Date(task.updatedAt).toISOString(),
              },
            },
          },
          { status: 200, headers: { 'cache-control': 'no-store' } },
        ),
      );
    }

    if (isNewTask) {
      if (!this.canStartTurns(livePrincipal)) return mayNotStart();
      if (!prompt) {
        return a2aError(-32602, `${method} requires params.message with a text or a file`);
      }
      const taskId = typeof params['id'] === 'string' && params['id'].trim()
        ? params['id'].trim()
        : `a2a_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
      const existingTask = this.getRunById(taskId);
      if (existingTask && !this.canReadSession(livePrincipal, existingTask.sessionId)) {
        return a2aError(-32003, `Task ID "${taskId}" is already used in a session this caller cannot open`, 409);
      }
      const sessionIdParam = typeof params['sessionId'] === 'string' && params['sessionId'].trim()
        ? params['sessionId'].trim()
        : undefined;
      const meta = params['metadata'] && typeof params['metadata'] === 'object' && !Array.isArray(params['metadata'])
        ? (params['metadata'] as Record<string, unknown>)
        : {};
      const projectIdParam = typeof meta['projectId'] === 'string' ? meta['projectId'].trim() : undefined;
      const modelParam = typeof meta['model'] === 'string' ? meta['model'].trim() : undefined;

      const sessionRes = this.resolveOrCreateSession(livePrincipal, {
        sessionId: sessionIdParam,
        projectId: projectIdParam,
        model: modelParam,
        title: `A2A Task: ${firstChars(prompt, 48)}`,
      });
      if (!sessionRes.ok) {
        return a2aError(-32000, sessionRes.message, sessionRes.status);
      }
      const session = sessionRes.session;
      const attachments = await attachFiles(this.daemon.dataDir, session.id, files);
      const now = this.daemon.clockNow();
      const task: TrackedExternalRun = {
        id: taskId,
        kind: 'a2a',
        sessionId: session.id,
        principalKey: livePrincipalKey,
        createdAt: now,
        status: 'running',
        updatedAt: now,
      };
      this.trackRun(task);
      const followTask = (reply: OwnReply): void => this.updateRun(task, reply);

      if (method === 'tasks/sendSubscribe') {
        const answerOf = (result: Record<string, unknown>): Record<string, unknown> => ({ jsonrpc: '2.0', id: rpcId, result: { id: task.id, ...result } });
        const { sessionId } = task;
        return this.createManagedSseResponse({
          req,
          httpCtx,
          helpers,
          liveAuth,
          authorizePrincipal: (p) => this.canStartTurns(p) && this.canReadSession(p, session.id),
          partOf: (text) => answerOf({ artifact: { parts: [{ type: 'text', text }], append: true } }),
          refusalOf: (why) => ({ jsonrpc: '2.0', id: rpcId, error: { code: -32003, message: why } }),
          run: ({ signal, revalidate, sendText, send, closeNormal }) => {
            const startedAt = new Date(this.daemon.clockNow()).toISOString();
            send(() => answerOf({ sessionId, status: { state: 'working', timestamp: startedAt }, final: false }));
            void this.executeTurnAndAwait(
              session.id,
              prompt,
              signal,
              {
                attachments,
                onChange: followTask,
                onDelta: sendText,
                onAnew: (text) => send(() => answerOf({ artifact: { parts: [{ type: 'text', text }], append: false } })),
              },
            ).then((outcome) => {
              if (!revalidate()) {
                this.withholdReply(task);
                return;
              }
              task.status = outcome.status;
              task.output = outcome.content;
              task.error = outcome.error;
              task.updatedAt = this.daemon.clockNow();
              this.persistRun(task);
              const state = mapRunStatusToA2aState(task.status);
              const timestamp = new Date(task.updatedAt).toISOString();
              send((principal) => answerOf({
                sessionId,
                status: { state, timestamp, message: { role: 'agent', parts: [{ type: 'text', text: this.taskText(outcome, principal) }] } },
                final: true,
              }));
              closeNormal();
            });
          },
        });
      }

      const managed = await this.executeTurnWithManagedAuth({
        req,
        helpers,
        liveAuth,
        sessionId: session.id,
        prompt,
        attachments,
        onChange: followTask,
      });
      if (!managed.ok) {
        this.withholdReply(task);
        return managed.response;
      }
      const { outcome, principal: activePrincipal } = managed;
      task.status = outcome.status;
      task.output = outcome.content;
      task.error = outcome.error;
      task.updatedAt = this.daemon.clockNow();
      this.persistRun(task);
      const safeOut = this.taskText(outcome, activePrincipal);
      return helpers.withCors(
        Response.json(
          {
            jsonrpc: '2.0',
            id: rpcId,
            result: {
              id: task.id,
              sessionId: task.sessionId,
              status: {
                state: mapRunStatusToA2aState(task.status),
                timestamp: new Date(task.updatedAt).toISOString(),
                message: { role: 'agent', parts: [{ type: 'text', text: safeOut }] },
              },
              artifacts: [
                {
                  parts: [{ type: 'text', text: safeOut }],
                },
              ],
            },
          },
          { status: 200, headers: { 'cache-control': 'no-store' } },
        ),
      );
    }

    return a2aError(-32601, `Unknown A2A method "${method}"`);
    });
    return answer.finally(() => removeFiles(files));
  }
}
