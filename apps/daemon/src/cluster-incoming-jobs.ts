/**
 * The agents and workflow steps of the user's other machines that are worked on here. Each is stopped, paused
 * and resumed from the machine that gave it away, and that machine gets the result even when it was away.
 */
import { resolve } from 'node:path';
import {
  AutonomyLevelSchema,
  DriverIdSchema,
  PermissionModeSchema,
  RefusedError,
  unrefTimer,
  writtenOf,
  type AutonomyLevel,
  type DriverId,
  type PermissionMode,
  type ProjectRecord,
  type SessionRecord,
} from '@goodvibes/contracts';
import { onceAfterImport } from '@goodvibes/kernel';
import type { CiBranch } from '@goodvibes/mod-ci-watch';
import type {
  ClusterJobLeaseManager,
  ClusterService,
  JobClaimFrame,
  JobControlFrame,
  JobDeltaFrame,
  JobHeartbeatFrame,
  JobLeaseRecord,
  JobResultFrame,
} from '@goodvibes/mod-cluster';
import { leftOff } from './resume-message-text.ts';
import { deleteSessionCeiling, stepCallStorage } from './auth-principals.ts';
import { changeLevelOf } from './chat-autonomy-level.ts';
import { programOf } from './remote-agent-chats.ts';
import { OutputsWantedSchema, replyThere, type KeptOutput, type ReplyThere } from './cluster-agent-replies.ts';
import type { ClusterBridgeDaemonPort } from './cluster-bridges.ts';
import { CiRepairSchema, type CiRepair } from './cluster-ci-failures.ts';
import { GO_ON, GoesOnHere, GoOnSchema, messagesOfJob, ProgramSchema, taskId, type GoOn, type Program, type ReadyToGoOn } from './cluster-job-continuation.ts';
import { BETWEEN_REPLIES, toAgentIn, type ClusterLink } from './cluster-outgoing-jobs.ts';
import { holdToStartedFrom, keepReadTexts, StartedFromSchema, type ReadTexts } from './cluster-job-origin.ts';
import { goesOnAfterRestart } from './interrupted-work-resume.ts';
import type { ClusterRuntimePort } from './opt-in-ports.ts';
import { QuestionsOfWork } from './remote-work-questions.ts';
import { TURN_HUNG, watchForHang } from './turn-hang.ts';

/** With fewer characters no link breaks off five times while the result is sent. */
const LONG_RESULT_CHARS = 100_000;
/** These are read on the machine that gave the job away, after "The agent on … did not finish:" or by themselves. */
const STOPPED = 'It was stopped there.';
const CHAT_DELETED = 'Its chat was deleted there.';
const SAID_NOTHING = 'It failed there without saying why.';
const RESTARTED = 'GoodVibes was restarted there while it worked on this.';
const FROM_BACKUP = 'GoodVibes was set up there again from a backup that was made while it worked on this. It may be done in part or in full, so it was not run again.';

interface JobHere {
  readonly frame: JobClaimFrame;
  readonly abort: AbortController;
  /** What the job asks here, and the sessions it works in. */
  readonly questions: QuestionsOfWork;
  /** What the machine that sent it last heard: whether it waits for the user here. */
  saidToAsk: boolean;
  readonly detach: Array<() => void>;
  /** The session of an agent; a workflow step has none that can be paused. */
  agentSessionId?: string | undefined;
  /** The session a restart interrupted a workflow step in, or that was made for an agent that goes on, before that has begun. */
  continueIn?: string | undefined;
  /** The texts it goes on from, while it has no session yet. */
  readTexts?: ReadTexts | undefined;
  /** The replies of the agent, by message: the turn of each, and what it has written. */
  readonly written: Map<string, Written>;
  sentText: string;
  /** How many replies the other machine knows of. */
  sentReplies: number;
  sentDeltas: number;
  /** How often the agent has gone on after a restart. */
  restarts: number;
  /** When the other machine asked for the last Pause or Resume that was followed here, by its clock. */
  followed?: number | undefined;
  isStopped: boolean;
  /** The other machine was away and has missed something. */
  isBehind: boolean;
  /** GoodVibes ended while this was worked on, and it has not gone on yet. */
  isCutOff: boolean;
  /** What the other machine wanted meanwhile. */
  readonly waitingControls: JobControlFrame[];
  /** How many messages of the other machine are still on their way to the agent. */
  openSteers: number;
  /** Those that it did not take, as the other machine has heard. */
  readonly refusedSteers: string[];
  /** The other machine shows a reply while it is written; one with an earlier version stores all of it for each portion. */
  readonly takesPortions: boolean;
  isOver: boolean;
  /** The CI failure the job repairs. */
  readonly ci: CiRepair | undefined;
}

export class JobsHere {
  private readonly jobs = new Map<string, JobHere>();
  /** Settled once the agent has a session here, by the session it has on the machine that sent it. */
  private readonly beginning = new Map<string, Promise<void>>();
  /** Called once when what a job waits for may be there. */
  private readonly waiting = new Set<() => void>();

  /** `link` is the last one there was while the link is off: a job goes on without it, and its result is kept. */
  constructor(
    private readonly daemon: ClusterBridgeDaemonPort,
    private readonly clusterRt: ClusterRuntimePort,
    private link: ClusterLink,
  ) {}

  /** The link is on. */
  connect(link: ClusterLink): void {
    this.link = link;
    const me = link.svc.group.nodeId;
    for (const { frame, sessionId } of link.leases.listOpenClaims(me)) {
      if (!this.jobs.has(frame.jobId)) this.takeUp(frame, sessionId);
    }
    // This machine may have finished them before it was set up again.
    onceAfterImport(this.daemon.sink.db, 'jobs_here', () => {
      for (const job of [...this.jobs.values()]) if (job.isCutOff && !this.isPaused(job)) this.finish(job, false, undefined, FROM_BACKUP);
    });
    link.leases.endWorkerJobs(me, RESTARTED, [...this.jobs.keys()]);
    link.leases.bringBackGivenUp(me, (sessionId, job) => this.longResultIn(sessionId, job));
    link.leases.forgetResultsFor((nodeId) => link.svc.group.isMemberRevoked(nodeId));
    if (this.daemon.cutOffWork.hasStarted) this.goOn();
  }

  /** What a job that was over by then has written in its session here, when that is long. */
  private longResultIn(sessionId: string, { jobId, sessionId: waitsForIt, updatedAt: finishedAt }: JobLeaseRecord): unknown {
    const { sink, exposure } = this.daemon;
    const chars = sink.db.query<{ chars: number | null }, [string]>(
      "SELECT SUM(LENGTH(content)) AS chars FROM messages WHERE session_id = ? AND role = 'assistant'",
    ).get(sessionId)?.chars ?? 0;
    if (chars < LONG_RESULT_CHARS) return undefined;
    const replies = messagesOfJob(sink.listMessages(sessionId), jobId)
      .filter((message) => message.role === 'assistant' && message.createdAt <= finishedAt && message.content);
    const written = replies.map(({ content, turnId = '' }) => ({ text: content, turnId }));
    const exposed = exposure.isExposed(sessionId);
    return waitsForIt.startsWith('workflow:') ? { output: written.at(-1)?.text, exposed }
      : { output: textOfAll(written), ...placesOf(written), ...turnsOf(written), replies: replies.map((message, reply) => replyThere(reply, message)), exposed };
  }

  /** Goes on with what a restart cut off, once GoodVibes has started. */
  goOn(): void {
    for (const job of [...this.jobs.values()]) {
      if (job.isCutOff) void (isStep(job.frame) ? this.goOnWithStep(job) : this.goOnWith(job, RESTARTED));
    }
  }

  /** Whether an agent of another machine works in this session, or a step of one goes on in it. */
  has(sessionId: string): boolean {
    return [...this.jobs.values()].some((job) => job.agentSessionId === sessionId || job.continueIn === sessionId);
  }

  /** Begins a job another machine gives to this one. */
  async begin(frame: JobClaimFrame): Promise<void> {
    if (this.isClosing() || frame.workerNodeId !== this.svc.group.nodeId || this.jobs.has(frame.jobId)) return;
    // Its work may be done in part or in full, so it is never begun a second time.
    if (this.isForAnother(frame) && (this.leases.getLease(frame.jobId)?.fencingEpoch ?? 0) >= frame.fencingEpoch) return;
    const job = this.add(frame);
    try {
      this.leases.claimJob({
        jobId: frame.jobId,
        sessionId: frame.sessionId,
        ownerNodeId: frame.ownerNodeId,
        workerNodeId: frame.workerNodeId,
        leaseTtlMs: frame.leaseTtlMs,
        minFencingEpoch: frame.fencingEpoch,
      });
    } catch {
      // This machine gave the job to itself, so the lease is there already.
    }
    if (this.isForAnother(frame)) this.leases.keepClaim(frame);
    await this.start(job);
  }

  private async start(job: JobHere): Promise<void> {
    const { method } = job.frame;
    try {
      if (method === 'delegate.spawn') await this.beginAgent(job);
      else if (method === GO_ON) await this.goOnAgent(job);
      else if (isStep(job.frame)) await this.runStep(job);
      else this.finish(job, false, undefined, `GoodVibes there does not know this kind of work ("${method}"). Update it there.`);
    } catch (err) {
      this.finish(job, false, undefined, err instanceof Error ? err.message : String(err));
    }
  }

  /** Takes up an agent or a step that was not over when GoodVibes ended; `goOn` decides what becomes of it. */
  private takeUp(frame: JobClaimFrame, sessionId: string | undefined): void {
    const job = this.add(frame);
    job.isCutOff = true;
    // The other machine gets all of it again.
    job.isBehind = true;
    this.leases.keepOwnLease(frame.jobId, frame.workerNodeId);
    if (sessionId === undefined) return;
    if (isStep(frame) || (frame.method === GO_ON && !this.hasTask(sessionId, taskId(frame.jobId)))) {
      job.continueIn = sessionId;
      return;
    }
    this.readWritten(job, sessionId);
    this.followAgent(job, sessionId);
  }

  /** Whether the agent has the message that it goes on with, or it is in the queue there. */
  private hasTask(sessionId: string, messageId: string): boolean {
    const { sink } = this.daemon;
    return sink.getMessage(messageId)?.sessionId === sessionId || sink.listQueued(sessionId).some(({ id }) => id === messageId);
  }

  /** What the agent had written for this job before it was followed. */
  private readWritten(job: JobHere, sessionId: string): void {
    for (const message of messagesOfJob(this.daemon.sink.listMessages(sessionId), job.frame.jobId)) {
      if (message.role === 'assistant') job.written.set(message.id, { turnId: message.turnId ?? '', text: writtenOf(message) });
      else if (goesOnAfterRestart(message)) job.restarts += 1;
    }
  }

  /** A step goes on as in a workflow of this machine: in the session it was in. A tool is called again only when that does no harm. */
  private async goOnWithStep(job: JobHere): Promise<void> {
    job.isCutOff = false;
    const toolName = textOf(paramsOf(job.frame)['toolName']);
    await this.daemon.whenToolsReady(toolName ? [toolName] : [], job.abort.signal);
    if (job.isOver || this.isClosing()) return;
    if (job.isStopped) this.finishStopped(job, STOPPED);
    else await this.start(job);
  }

  /** Has an agent go on that nothing goes on with by itself, or says why it can't: `otherwise` when nothing better is known. */
  private goOnWith(job: JobHere, otherwise: string): Promise<void> {
    job.isCutOff = false;
    const { agentSessionId } = job;
    if (agentSessionId === undefined) return this.goOnNow(job, otherwise);
    return new Promise((resolve) => {
      this.daemon.engine.whenTurnsMayBegin(agentSessionId, () => resolve(this.goOnNow(job, otherwise)));
    });
  }

  private async goOnNow(job: JobHere, otherwise: string): Promise<void> {
    if (job.isOver || this.isClosing()) return;
    const sessionId = job.agentSessionId;
    const session = sessionId === undefined ? undefined : this.daemon.sink.getSession(sessionId);
    if (job.isStopped) this.finishStopped(job, STOPPED);
    else if (sessionId === undefined) await this.start(job);
    else if (!session) this.finishStopped(job, CHAT_DELETED);
    else if (session.status === 'closed') this.finishStopped(job, 'Its chat was closed there.');
    else this.goOnIn(job, session, otherwise);
    for (const frame of job.waitingControls.splice(0)) this.control(frame);
  }

  private goOnIn(job: JobHere, session: SessionRecord, otherwise: string): void {
    const { sink, cutOffWork } = this.daemon;
    const { stillToCome, lastReply } = this.leftOff(job, session);
    if (this.isPaused(job) || stillToCome) return;
    if (lastReply?.deliveryState === 'sent') {
      this.replied(job, session.id, lastReply.id, lastReply.content);
      return;
    }
    let refusal: string | undefined;
    try {
      refusal = cutOffWork.goOnWithJob(session, otherwise);
    } catch (err) {
      refusal = err instanceof Error ? err.message : String(err);
    }
    // A message that waits in the queue is answered as part of the job.
    if (refusal !== undefined && sink.listQueued(session.id).length === 0) this.finish(job, false, undefined, refusal);
  }

  /** Where the agent stands. A reply from before this job says nothing of it. */
  private leftOff(job: JobHere, session: SessionRecord): ReturnType<typeof leftOff> {
    const { stillToCome, lastReply } = leftOff(this.daemon.engine, session);
    return { stillToCome, ...(lastReply && job.written.has(lastReply.id) ? { lastReply } : {}) };
  }

  private add(frame: JobClaimFrame): JobHere {
    const job: JobHere = {
      frame,
      abort: new AbortController(),
      questions: new QuestionsOfWork(this.daemon),
      saidToAsk: false,
      detach: [],
      written: new Map(),
      sentText: '',
      sentReplies: 0,
      sentDeltas: 0,
      restarts: 0,
      isStopped: false,
      isBehind: false,
      isCutOff: false,
      waitingControls: [],
      openSteers: 0,
      refusedSteers: [],
      takesPortions: paramsOf(frame)['takesPortions'] === true,
      isOver: false,
      ci: CiRepairSchema.safeParse(paramsOf(frame)['ci']).data,
    };
    this.jobs.set(frame.jobId, job);
    const beats = setInterval(() => {
      if (this.isClosing()) this.forget(job);
      else this.beat(job);
    }, Math.max(1_000, Math.min(30_000, Math.floor(frame.leaseTtlMs / 3))));
    unrefTimer(beats);
    job.detach.push(() => clearInterval(beats));
    return job;
  }

  /** What the machine that gave a job away wants of it; the frame has been checked against its lease. */
  control(frame: JobControlFrame): void {
    const job = this.jobs.get(frame.jobId);
    if (!job || job.frame.fencingEpoch !== frame.fencingEpoch || job.frame.ownerNodeId !== frame.senderNodeId || this.isClosing()) return;
    if (frame.action === 'kill' || frame.action === 'interrupt') {
      this.stopWork(job, frame.action);
      if (!this.isReplying(job) && (job.agentSessionId || job.isCutOff)) this.finishStopped(job, STOPPED);
    } else if (job.isCutOff || (!job.agentSessionId && !isStep(job.frame))) {
      // The agent begins, or goes on, first.
      job.waitingControls.push(frame);
    } else if (job.agentSessionId) {
      if (frame.action === 'steer') {
        if (frame.steerMessage) void this.steer(job, job.agentSessionId, frame.steerMessage, frame);
        return;
      }
      job.followed = frame.issuedAt;
      if (frame.action === 'pause') this.pause(job, job.agentSessionId);
      else this.resume(job, job.agentSessionId);
    }
  }

  /** A message from the other machine reaches the agent as one from the fleet here does. */
  private async steer(job: JobHere, sessionId: string, message: string, { steerId, isByUser, readFrom = [] }: Pick<JobControlFrame, 'steerId' | 'isByUser' | 'readFrom'>): Promise<void> {
    job.openSteers += 1;
    let refusal: string | undefined;
    for (const { surface, origin } of readFrom) this.daemon.exposure.record(sessionId, surface, origin);
    if (isByUser) {
      this.daemon.noteUserWrites(sessionId);
      this.daemon.live.activePaymentsHandle?.wroteForBank(sessionId, message);
    }
    try {
      await this.daemon.fleet.steerNodeAsync(`session:${sessionId}`, message, steerId);
    } catch (err) {
      refusal = err instanceof Error ? err.message : String(err);
      if (steerId !== undefined) job.refusedSteers.push(steerId);
    }
    job.openSteers -= 1;
    if (job.isOver || this.isClosing()) return;
    if (refusal !== undefined && !job.isStopped) this.sendDelta(job, 'status', '', { notTaken: refusal });
    // The reply it was meant for ended meanwhile.
    if (this.isPaused(job) || this.isReplying(job)) return;
    const session = this.daemon.sink.getSession(sessionId);
    const lastReply = session && this.leftOff(job, session).lastReply;
    if (lastReply?.deliveryState === 'sent') this.replied(job, sessionId, lastReply.id, lastReply.content);
    else if (lastReply?.deliveryState === 'failed') this.failed(job, sessionId, lastReply.id, lastReply.error);
    else if (lastReply?.deliveryState === 'cancelled') this.cutOff(job, sessionId);
  }

  /** A Stop for a job that does not run here, or no more, is answered, so that nobody waits for it. */
  answerStop(senderId: string, payload: unknown): void {
    if (!payload || typeof payload !== 'object') return;
    const { action, jobId, sessionId, senderNodeId, targetWorkerNodeId, fencingEpoch } = payload as Partial<JobControlFrame>;
    if ((action !== 'kill' && action !== 'interrupt') || typeof jobId !== 'string' || typeof sessionId !== 'string') return;
    if (senderNodeId !== senderId || targetWorkerNodeId !== this.svc.group.nodeId || typeof fencingEpoch !== 'number') return;
    if (this.jobs.has(jobId) || this.isClosing()) return;
    this.send(senderId, {
      kind: 'job.result',
      jobId,
      sessionId,
      workerNodeId: targetWorkerNodeId,
      fencingEpoch,
      ok: false,
      error: 'It does not run there.',
      finishedAt: this.daemon.clockNow(),
    });
  }

  /** Whether a job here repairs this branch. */
  isRepairing({ forge, repo, ref }: CiBranch): boolean {
    return [...this.jobs.values()].some(({ ci }) => ci?.forge === forge && ci.repo === repo && ci.ref === ref);
  }

  /** The branch that this session, or the one that started it, repairs for another machine. */
  branchOf(sessionId: string): CiBranch | undefined {
    if (this.jobs.size === 0) return undefined;
    return [...this.jobs.values()].find((job) => job.ci && job.questions.has(sessionId))?.ci;
  }

  /** What was sent to this machine from now on may not have arrived. */
  lost(nodeId: string): void {
    this.leases.linkLost(nodeId);
    for (const job of this.jobs.values()) {
      if (job.frame.ownerNodeId === nodeId) job.isBehind = true;
    }
  }

  /** This machine can be reached: it gets what it has missed. */
  reached(nodeId: string): void {
    if (this.isClosing()) return;
    this.changed();
    for (const job of this.jobs.values()) {
      if (job.frame.ownerNodeId !== nodeId || !job.isBehind) continue;
      job.isBehind = false;
      this.beat(job);
      this.sendAll(job);
    }
    if (this.svc.isPeerReachableOnMesh(nodeId)) this.leases.repeatResults(this.svc.group, nodeId);
  }

  /** The link was turned off, or GoodVibes ends. */
  disconnect(): void {
    for (const job of [...this.jobs.values()]) {
      // What the end of GoodVibes cuts off is reported when it runs again.
      if (this.isClosing()) this.forget(job);
      else job.isBehind = true;
    }
    this.changed();
  }

  /** Settles when something has happened that a job here can have waited for. */
  private untilChanged(sessionId?: string): Promise<void> {
    const { promise, resolve } = Promise.withResolvers<void>();
    this.waiting.add(resolve);
    if (sessionId === undefined) return promise;
    const stop = this.daemon.sink.subscribe(({ event }) => {
      const of = event.type === 'session.updated' ? event.session.id : 'sessionId' in event ? event.sessionId : undefined;
      // The job that worked there is done with it by then.
      if (of === sessionId) queueMicrotask(() => this.changed());
    });
    return promise.finally(stop);
  }

  private changed(): void {
    for (const goOn of [...this.waiting]) {
      this.waiting.delete(goOn);
      goOn();
    }
  }

  private get svc(): ClusterService {
    return this.link.svc;
  }

  private get leases(): ClusterJobLeaseManager {
    return this.link.leases;
  }

  private isClosing(): boolean {
    return this.daemon.live.daemonStopped || this.daemon.sink.isClosed();
  }

  private isForAnother(frame: JobClaimFrame): boolean {
    return frame.ownerNodeId !== this.svc.group.nodeId;
  }

  private isReplying(job: JobHere): boolean {
    return Boolean(job.agentSessionId && this.daemon.sink.getSession(job.agentSessionId)?.activeTurnId);
  }

  /** The texts a job goes on from. `id` is the session an agent stands in on the machine that sent it, or the job of a step. */
  takeReadTexts(ownerNodeId: string, id: string, texts: ReadTexts): void {
    const job = [...this.jobs.values()].find(({ frame }) => frame.ownerNodeId === ownerNodeId && (frame.sessionId === id || frame.jobId === id));
    if (!job) return;
    const [sessionId] = job.questions.sessionIds;
    if (sessionId === undefined) job.readTexts = texts;
    else keepReadTexts(this.daemon, sessionId, texts);
  }

  /** What steps of an agent gave back here that another machine has given its work. */
  outputsOf(raw: unknown): readonly KeptOutput[] {
    const { agentId, turnId, callIds } = OutputsWantedSchema.parse(raw);
    return this.leases.workerSessionsOf(agentId).flatMap((sessionId) => this.daemon.sink.getToolOutputs(sessionId, turnId, callIds));
  }

  /**
   * Begins an agent, unless it was begun already: two machines that can't see each other both send the same work that has
   * waited for this one. The later one hears what the agent does, as if it had been the first.
   */
  private beginAgent(job: JobHere): Promise<void> {
    const { sessionId: agentId, workerNodeId } = job.frame;
    return this.oneAfterAnother(job, async () => {
      const begunIn = this.leases.workerSessionOf(agentId, workerNodeId);
      if (begunIn !== undefined) this.joinAgent(job, begunIn);
      else await this.beginNewAgent(job);
    });
  }

  /** What is to begin for the same agent begins in the order in which it came. */
  private async oneAfterAnother(job: JobHere, begin: () => Promise<void>): Promise<void> {
    const { sessionId: agentId } = job.frame;
    for (let first = this.beginning.get(agentId); first; first = this.beginning.get(agentId)) await first;
    if (job.isOver || this.isClosing()) return;
    const { promise, resolve } = Promise.withResolvers<void>();
    this.beginning.set(agentId, promise);
    try {
      await begin();
    } finally {
      this.beginning.delete(agentId);
      resolve();
    }
  }

  /** An agent that has ended gets more to do. */
  private async goOnAgent(job: JobHere): Promise<void> {
    const { daemon } = this;
    const { frame } = job;
    const asked = GoOnSchema.safeParse(paramsOf(frame)).data;
    if (!asked) throw new Error('It arrived there without a task.');
    // The machine that sent it knows then that it has arrived, also when the agent has to wait before it begins.
    this.beat(job);
    const goesOn = new GoesOnHere({
      daemon,
      leases: this.leases,
      ask: (name, params) => this.askSender(job, name, params),
      isFree: (session) => session.status === 'idle' && !session.activeTurnId && !daemon.engine.isHeld(session.id)
        && ![...this.jobs.values()].some((other) => other !== job && other.agentSessionId === session.id),
      untilChanged: (sessionId) => this.untilChanged(sessionId),
      makeSession: () => this.makeSession(job, asked),
      noteMade: (sessionId) => {
        job.continueIn = sessionId;
        if (this.isForAnother(frame)) this.leases.setWorkerSession(frame.jobId, sessionId);
      },
    }, frame, asked);
    const isOver = (): boolean => job.isOver || job.isStopped || this.isClosing();
    try {
      await this.oneAfterAnother(job, () => goesOn.begin(job.continueIn, isOver, (ready) => this.goOnReady(job, asked, ready)));
    } catch (err) {
      if (!job.isStopped) throw err;
    }
    if (job.isStopped && !job.agentSessionId) this.finishStopped(job, STOPPED);
  }

  private goOnReady(job: JobHere, { turnId, by, isByUser, changed }: GoOn, { session: { id }, isNew, prompt, files }: ReadyToGoOn): void {
    const { daemon } = this;
    const { frame } = job;
    if (changed.isChosen) {
      const { reasoningEffort: _effort, systemPrompt: _instructions, ...rest } = daemon.engine.getSessionOverrides(id) ?? {};
      daemon.engine.setSessionOverrides(id, Object.keys(rest).length > 0 ? rest : undefined);
    }
    this.holdTo(job, id);
    this.followAgent(job, id);
    this.beat(job);
    if (isNew) daemon.narrowSessionCeiling(id, undefined, levelOf(frame));
    else if (changed.isLevel) {
      changeLevelOf(daemon, id, () => {
        deleteSessionCeiling(daemon.sink, id);
        const { permissionMode: _mode, autonomyLevel: _level, ...rest } = daemon.engine.getSessionOverrides(id) ?? {};
        daemon.engine.setSessionOverrides(id, Object.keys(rest).length > 0 ? rest : undefined);
        daemon.narrowSessionCeiling(id, undefined, levelOf(frame));
      });
    }
    if (isByUser) {
      daemon.noteUserWrites(id);
      daemon.live.activePaymentsHandle?.wroteForBank(id, prompt);
    }
    daemon.fleet.clearSessionTerminated(id);
    daemon.engine.sendMessage(id, prompt, { ...by, messageId: taskId(frame.jobId), turnId, ...(files.length > 0 ? { attachments: files } : {}) });
    for (const control of job.waitingControls.splice(0)) this.control(control);
  }

  /** Has the machine that sent a job do something for it, once that one can be reached. */
  private async askSender(job: JobHere, name: string, params: unknown): Promise<unknown> {
    for (;;) {
      try {
        return await this.svc.known.call(job.frame.ownerNodeId, name, params, job.abort.signal);
      } catch (err) {
        if (!(err instanceof RefusedError) || err.code !== 'LINK_LOST' || job.isOver || this.isClosing()) throw err;
      }
      await this.untilChanged();
    }
  }

  /** The machine that sent this job hears of an agent that was begun for another one, also when that one is over. */
  private joinAgent(job: JobHere, sessionId: string): void {
    const { sink, cutOffWork } = this.daemon;
    const session = sink.getSession(sessionId);
    if (!session) {
      this.finishStopped(job, CHAT_DELETED);
      return;
    }
    this.readWritten(job, sessionId);
    this.followAgent(job, sessionId);
    this.beat(job);
    this.sendAll(job);
    if (job.isStopped) this.stopWork(job, 'interrupt');
    if (!cutOffWork.hasStarted) {
      // Once it is settled what goes on after the start, `goOn` settles this one too.
      job.isCutOff = true;
      return;
    }
    const { stillToCome, lastReply } = this.leftOff(job, session);
    if (!stillToCome && !this.isPaused(job) && sink.listQueued(sessionId).length === 0) {
      if (lastReply?.deliveryState === 'sent') this.replied(job, sessionId, lastReply.id, lastReply.content);
      else if (lastReply?.deliveryState === 'cancelled') this.finishStopped(job, STOPPED);
      else this.finish(job, false, undefined, lastReply?.error ?? SAID_NOTHING);
    }
    for (const control of job.waitingControls.splice(0)) this.control(control);
  }

  private async beginNewAgent(job: JobHere): Promise<void> {
    const { daemon } = this;
    const { frame, ci } = job;
    const params = paramsOf(frame);
    const prompt = textOf(params['prompt']);
    if (!prompt) throw new Error('It arrived there without a task.');
    // Another machine that watches the branch may ask this one when the one that sent the job is away.
    if (ci) daemon.live.ciWatchService?.knownFailures.noteTakenBy(ci.runs, frame.ownerNodeId);
    const session = await this.makeSession(job, ProgramSchema.parse(params));
    if (!session) {
      if (job.isStopped) this.finishStopped(job, STOPPED);
      return;
    }
    if (isOfSchedule(frame)) daemon.markTriggerOrigin(session.id);
    if (ci) {
      daemon.exposure.record(session.id, 'ci', ci.repo);
      daemon.policy.taintLedger.recordRead(session.id, 'ci', ci.repo, ci.summary);
    }
    this.holdTo(job, session.id);
    this.followAgent(job, session.id);
    // The machine that sent it knows then that it has arrived, also when the link is lost before the agent writes anything.
    this.beat(job);
    // The job runs at the level it has on the machine that sent it, or at this machine's when that is lower
    daemon.narrowSessionCeiling(session.id, undefined, levelOf(frame));
    daemon.engine.sendMessage(session.id, prompt, { explicitOwnerTurn: false });
    for (const control of job.waitingControls.splice(0)) this.control(control);
  }

  /** The session of an agent that has none here yet. Undefined when the job was stopped, or GoodVibes ends. */
  private async makeSession(job: JobHere, { driverId: named, model: asked, options, acpAgentId }: Program): Promise<SessionRecord | undefined> {
    const { daemon } = this;
    const { frame, ci } = job;
    const params = paramsOf(frame);
    const parsedDriver = named ? DriverIdSchema.safeParse(named) : undefined;
    if (parsedDriver && !parsedDriver.success) throw new Error(`GoodVibes there does not know the program "${named}". Update it there.`);
    const isSchedule = isOfSchedule(frame);
    // An agent gets one of the models for agents that this machine has. What runs by itself has the model of new chats.
    const { driverId: chosen, model } = isSchedule ? { driverId: parsedDriver?.data, model: asked } : await daemon.agentModels.forAgent({ driverId: parsedDriver?.data, model: asked });
    const driverId: DriverId = chosen ?? daemon.sink.getSetting<DriverId>('drivers.default', 'native');
    daemon.assertDriverAllowedByManagedPolicy(driverId);
    const title = textOf(params['title']) ?? `Cluster job ${frame.jobId}`;
    const project = projectOfJob(daemon, params);
    const tellWarnings = await daemon.runPreSessionHooks({
      projectId: project.id,
      title,
      cwd: project.path,
      ...(isSchedule
        ? { source: ci ? 'ci-watch' : 'schedule' }
        : { driverId, ...(model ? { model } : {}), source: 'delegate' }),
    });
    if (job.isOver || job.isStopped || this.isClosing()) return undefined;
    const session = daemon.engine.createSession({
      projectId: project.id,
      title,
      driverId,
      ...(model ? { model } : {}),
      ...(options ? { options } : {}),
      ...(acpAgentId ? { acpAgentId } : {}),
    });
    if (acpAgentId) daemon.engine.setSessionOverrides(session.id, { ...daemon.engine.getSessionOverrides(session.id), acpAgentId });
    tellWarnings(session.id);
    return session;
  }

  /** Holds the session of an agent to what goes along with its work. */
  private holdTo(job: JobHere, sessionId: string): void {
    const { daemon } = this;
    const { isForAssistant, isStartedByAssistant, depth, startedFrom } = paramsOf(job.frame);
    if (isForAssistant === true) {
      const { sessionId: agentId, ownerNodeId: sentFrom } = job.frame;
      daemon.live.assistantHandoff?.noteAgentFromElsewhere(sessionId, { agentId, sentFrom, isItsOwn: isStartedByAssistant === true });
    }
    if (typeof depth === 'number') {
      // How deep it is counts for the agents it starts. It takes a place among those of the machine that sent it.
      daemon.markDelegatedChild(sessionId, depth);
      daemon.releaseDelegatedChild(sessionId);
    }
    if (startedFrom !== undefined) holdToStartedFrom(daemon, sessionId, StartedFromSchema.parse(startedFrom));
  }

  /** Follow what the agent does in this session, until its job is over. */
  private followAgent(job: JobHere, sessionId: string): void {
    const { daemon } = this;
    job.agentSessionId = sessionId;
    this.follow(job, sessionId);
    const hangWatch = isOfSchedule(job.frame)
      ? watchForHang({
          sessionId,
          getSession: (id) => (this.isClosing() ? undefined : daemon.sink.getSession(id)),
          isTurnRunning: (id) => daemon.engine.isTurnRunning(id),
          isPaused: (id) => daemon.engine.isCutOffByPause(id),
          onHang: () => {
            if (job.isOver) return;
            this.finish(job, false, undefined, `It was ${TURN_HUNG}`);
            this.stopWork(job, 'interrupt');
          },
        })
      : undefined;
    if (hangWatch) job.detach.push(() => hangWatch.cancel());
    job.detach.push(daemon.sink.subscribe((envelope) => {
      if (job.isOver) return;
      hangWatch?.onEnvelope(envelope);
      const { event } = envelope;
      switch (event.type) {
        case 'message.upserted':
          if (event.message.sessionId !== sessionId || event.message.role !== 'assistant') return;
          // It goes on below what was written into it, or in another turn.
          job.written.set(event.message.id, { turnId: event.message.turnId ?? '', text: writtenOf(event.message) });
          this.sendText(job, event.message.id);
          return;
        case 'turn.delta':
          if (event.sessionId !== sessionId) return;
          job.written.set(event.assistantMessageId, { turnId: event.turnId, text: (job.written.get(event.assistantMessageId)?.text ?? '') + event.delta });
          if (job.takesPortions) this.sendText(job);
          return;
        case 'turn.tool_call':
          if (event.sessionId === sessionId) this.sendStep(job, sessionId, event.turnId, event.tool.callId);
          return;
        case 'turn.tool_progress':
        case 'turn.tool_result':
          if (event.sessionId === sessionId) this.sendStep(job, sessionId, event.turnId, event.callId);
          return;
        case 'turn.started':
          if (event.sessionId !== sessionId) return;
          // The other machine shows the end of the one before with the beginning of this one.
          const before = [...job.written.keys()].at(-1);
          job.written.set(event.assistantMessageId, { turnId: event.turnId, text: '' });
          if (goesOnAfterRestart(daemon.sink.getMessage(event.userMessageId))) job.restarts += 1;
          this.sendText(job, before);
          // It may have been resumed here.
          if (event.goesOnFrom) this.beat(job);
          return;
        case 'turn.completed':
          if (event.sessionId === sessionId) this.replied(job, sessionId, event.assistantMessageId, event.content);
          return;
        case 'turn.failed':
          if (event.sessionId === sessionId) this.failed(job, sessionId, event.assistantMessageId, event.error);
          return;
        case 'turn.cancelled':
          if (event.sessionId !== sessionId) return;
          job.written.set(event.assistantMessageId, { turnId: event.turnId, text: event.partialContent });
          this.sendText(job, event.assistantMessageId);
          // It may have been resumed before the pause had ended the reply.
          if (event.isPaused) this.beat(job);
          else this.cutOff(job, sessionId);
          return;
        case 'session.deleted':
          if (event.sessionId === sessionId) this.finishStopped(job, CHAT_DELETED);
      }
    }));
  }

  private async runStep(job: JobHere): Promise<void> {
    const { daemon } = this;
    const { frame } = job;
    const params = paramsOf(frame);
    const project = projectOfJob(daemon, params);
    const record = (value: unknown): Record<string, unknown> | undefined =>
      value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
    const { runId, stepId, stepName, kind, prompt, toolName, timeoutMs } = params;
    const toolInput = record(params['toolInput']);
    const priorOutputs = record(params['priorOutputs']);
    const from = record(params['startedFrom']);
    const invoked = await stepCallStorage.run(
      { onSession: (sessionId) => this.follow(job, sessionId), signal: job.abort.signal },
      () => daemon.registry.invoke('workflows.executeStep', {
        runId: typeof runId === 'string' ? runId : frame.sessionId,
        projectId: project.id,
        stepId: typeof stepId === 'string' ? stepId : frame.jobId,
        ...(typeof stepName === 'string' ? { stepName } : {}),
        ...(kind === 'prompt' || kind === 'tool' ? { kind } : {}),
        prompt: typeof prompt === 'string' ? prompt : '',
        ...(typeof toolName === 'string' ? { toolName } : {}),
        ...(toolInput ? { toolInput } : {}),
        ...(priorOutputs ? { priorOutputs } : {}),
        ...(typeof timeoutMs === 'number' && Number.isInteger(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {}),
        fencingEpoch: frame.fencingEpoch,
        ...(job.continueIn ? { continueIn: job.continueIn } : {}),
        ...(from ? { startedFrom: from } : {}),
      }),
    );
    if (invoked.ok) this.finish(job, true, invoked.result);
    else this.finish(job, false, invoked.code === 'STEP_GIVEN_UP' ? { isGivenUp: true } : undefined, invoked.message || SAID_NOTHING);
  }

  /** Follow what a session of the job, or an agent it started, asks here. */
  private follow(job: JobHere, sessionId: string): void {
    if (job.isOver) return;
    const { questions } = job;
    if (this.isForAnother(job.frame)) this.leases.setWorkerSession(job.frame.jobId, sessionId);
    questions.sessionIds.add(sessionId);
    if (questions.sessionIds.size > 1) return;
    if (job.readTexts) keepReadTexts(this.daemon, sessionId, job.readTexts);
    job.readTexts = undefined;
    // The machine that sent the job hears at once; the next heartbeat repeats it.
    job.detach.push(questions.follow(() => { if (questions.isAsking() !== job.saidToAsk) this.beat(job); }));
  }

  private stopWork(job: JobHere, action: 'kill' | 'interrupt'): void {
    job.isStopped = true;
    job.abort.abort();
    this.changed();
    if (!job.agentSessionId) return;
    const nodeId = `session:${job.agentSessionId}`;
    try {
      if (action === 'kill') this.daemon.fleet.killNode(nodeId);
      else this.daemon.fleet.interruptNode(nodeId);
    } catch {
      this.daemon.engine.cancelTurn(job.agentSessionId);
    }
  }

  /** Whether the agent is paused, from the machine that sent it or here. */
  private isPaused(job: JobHere): boolean {
    return job.agentSessionId !== undefined && this.daemon.pausedFleetSessions.has(job.agentSessionId);
  }

  private pause(job: JobHere, sessionId: string): void {
    if (!this.isPaused(job)) {
      try {
        this.daemon.fleet.pauseNode(`session:${sessionId}`);
      } catch {
        // Its reply has just ended.
      }
    }
    this.beat(job);
  }

  private resume(job: JobHere, sessionId: string): void {
    if (this.isPaused(job)) {
      try {
        this.daemon.fleet.resumeNode(`session:${sessionId}`);
      } catch {
        // What becomes of the job then is said below.
      }
      // The reply the pause cuts off may still be ending; the agent goes on right after that.
      if (!this.isReplying(job)) {
        const failed = 'It could not go on there after the pause.';
        if (this.daemon.engine.isCutOffByPause(sessionId)) this.finish(job, false, undefined, failed);
        else void this.goOnWith(job, failed);
      }
    }
    this.beat(job);
  }

  private replied(job: JobHere, sessionId: string, messageId: string, content: string): void {
    job.written.set(messageId, { turnId: job.written.get(messageId)?.turnId ?? '', text: content });
    if (this.goesOnWithMessage(job, sessionId)) return;
    this.finish(job, true, { ...this.allReplies(job), exposed: this.daemon.exposure.isExposed(sessionId) });
  }

  private failed(job: JobHere, sessionId: string, messageId: string, error: string | undefined): void {
    if (this.goesOnWithMessage(job, sessionId)) this.sendText(job, messageId);
    else this.finish(job, false, undefined, error || SAID_NOTHING);
  }

  /** A message that waits in the queue, or is on its way to the agent, is answered as part of the job. */
  private goesOnWithMessage(job: JobHere, sessionId: string): boolean {
    return !job.isStopped && (job.openSteers > 0 || this.daemon.sink.listQueued(sessionId).length > 0);
  }

  /** How far work got that did not finish; the other machine may have been away while an agent wrote. */
  private gotSoFar(job: JobHere): Record<string, unknown> {
    const exposed = [...job.questions.sessionIds].some((id) => this.daemon.exposure.isExposed(id));
    return job.written.size === 0 && !exposed ? {} : { ...this.allReplies(job), exposed };
  }

  /** All that the agent has written and done, and which messages it got. The other machine may have missed some of it. */
  private allReplies(job: JobHere): Record<string, unknown> {
    const replies = this.wholeReplies(job, [...job.written.keys()]);
    const written = [...job.written.values()];
    return {
      output: textOfAll(written), ...placesOf(written), ...(written.length > 0 ? { ...turnsOf(written), replies } : {}), ...restartsOf(job),
      steers: this.steersOf(job),
    };
  }

  private steersOf({ agentSessionId, frame, refusedSteers }: JobHere): readonly string[] {
    const messages = agentSessionId === undefined ? [] : this.daemon.sink.listMessages(agentSessionId);
    return [...refusedSteers, ...messages.flatMap(({ id }) => (id.startsWith(toAgentIn(frame.jobId)) ? [id] : []))];
  }

  private cutOff(job: JobHere, sessionId: string): void {
    // A reply that was stopped for a message goes on with that message.
    if (!this.goesOnWithMessage(job, sessionId)) this.finishStopped(job, STOPPED);
  }

  /** The user has ended it, here or on the machine that sent it. */
  private finishStopped(job: JobHere, error: string): void {
    this.finish(job, false, { isStopped: true }, error);
  }

  private beat(job: JobHere): void {
    if (job.isOver) return;
    const { frame } = job;
    this.leases.keepOwnLease(frame.jobId, frame.workerNodeId);
    job.saidToAsk = job.questions.isAsking();
    const works = job.agentSessionId === undefined ? undefined : this.daemon.sink.getSession(job.agentSessionId);
    const isSent = this.send(frame.ownerNodeId, {
      kind: 'job.heartbeat',
      jobId: frame.jobId,
      workerNodeId: frame.workerNodeId,
      fencingEpoch: frame.fencingEpoch,
      leaseTtlMs: frame.leaseTtlMs,
      ...(job.saidToAsk ? { waitingForUser: true as const } : {}),
      ...(this.isPaused(job) ? { paused: true as const } : {}),
      ...(job.followed !== undefined ? { followed: job.followed } : {}),
      ...(works ? { worksWith: programOf(this.daemon, works) } : {}),
      sentAt: this.daemon.clockNow(),
    });
    if (!isSent) job.isBehind = true;
  }

  /** Sends what the agent has written since the last time. The reply in the message `changed` goes along with all its steps. */
  private sendText(job: JobHere, changed?: string): void {
    const text = textOfAll([...job.written.values()]);
    if (changed === undefined && text === job.sentText && job.written.size === job.sentReplies) return;
    let from = text.startsWith(job.sentText) ? job.sentText.length : 0;
    if (from === 0) {
      while (from < job.sentText.length && text[from] === job.sentText[from]) from += 1;
    }
    // Where there is another text now, the steps can stand in other places among it.
    this.sendFrom(job, from, from < job.sentText.length ? [...job.written.keys()] : changed === undefined ? [] : [changed]);
  }

  /** Sends all of it to a machine that may have missed some. */
  private sendAll(job: JobHere): void {
    if (job.written.size > 0) this.sendFrom(job, 0, [...job.written.keys()]);
  }

  private sendFrom(job: JobHere, from: number, whole: readonly string[]): void {
    // First, because what the store had still to write of them is sent meanwhile.
    const replies = this.wholeReplies(job, whole);
    const written = [...job.written.values()];
    const text = textOfAll(written);
    const isSent = this.sendDelta(job, 'text', text.slice(from), {
      from,
      ...placesOf(written),
      ...(written.length !== job.sentReplies || whole.length === written.length ? turnsOf(written) : {}),
      ...(replies.length > 0 ? { replies } : {}),
      ...restartsOf(job),
    });
    if (isSent) {
      job.sentText = text;
      job.sentReplies = written.length;
    } else {
      job.isBehind = true;
    }
  }

  /** These replies of the agent with all their steps, as they stand in its session here. */
  private wholeReplies(job: JobHere, messageIds: readonly string[]): readonly ReplyThere[] {
    const all = [...job.written.keys()];
    return messageIds.flatMap((id) => {
      const message = this.daemon.sink.getMessage(id);
      return message ? [replyThere(all.indexOf(id), message)] : [];
    });
  }

  /** Sends a step of the agent that has begun, has got further or has ended. */
  private sendStep(job: JobHere, sessionId: string, turnId: string, callId: string): void {
    const message = this.daemon.sink.partsOfReply(sessionId, turnId).find(({ tools }) => tools?.some((tool) => tool.callId === callId));
    const tool = message?.tools?.find((one) => one.callId === callId);
    const reply = message ? [...job.written.keys()].indexOf(message.id) : -1;
    if (!tool || reply < 0) return;
    // What the agent wrote before it stands above it, and the other machine has heard of the reply it belongs to.
    this.sendText(job);
    if (!this.sendDelta(job, tool.status === 'running' ? 'tool_start' : 'tool_end', tool.label, { step: { reply, tool } })) job.isBehind = true;
  }

  private sendDelta(job: JobHere, deltaKind: JobDeltaFrame['deltaKind'], content: string, metadata: Readonly<Record<string, unknown>>): boolean {
    job.sentDeltas += 1;
    const { frame, agentSessionId } = job;
    // Whoever reads there what the agent writes reads what comes from outside.
    const exposed = agentSessionId !== undefined && this.daemon.exposure.isExposed(agentSessionId);
    return this.send(frame.ownerNodeId, {
      kind: 'job.delta',
      jobId: frame.jobId,
      sessionId: frame.sessionId,
      workerNodeId: frame.workerNodeId,
      fencingEpoch: frame.fencingEpoch,
      seq: job.sentDeltas,
      deltaKind,
      content,
      metadata: exposed ? { ...metadata, exposed } : metadata,
      sentAt: this.daemon.clockNow(),
    });
  }

  private finish(job: JobHere, ok: true, result: unknown): void;
  private finish(job: JobHere, ok: false, result: { readonly isStopped: true } | { readonly isGivenUp: true } | undefined, error: string): void;
  private finish(job: JobHere, ok: boolean, given: unknown, error?: string): void {
    // What the end of GoodVibes cuts off is reported when it runs again.
    if (job.isOver || this.daemon.sink.isClosed() || (this.daemon.live.daemonStopped && !ok)) return;
    this.forget(job);
    const workedIn = job.agentSessionId ?? job.continueIn;
    if (workedIn !== undefined) this.daemon.cutOffWork.settle(workedIn);
    const { frame } = job;
    const result = ok ? given : { ...this.gotSoFar(job), ...(given ?? {}) };
    const outcome: JobResultFrame = {
      kind: 'job.result',
      jobId: frame.jobId,
      sessionId: frame.sessionId,
      workerNodeId: frame.workerNodeId,
      fencingEpoch: frame.fencingEpoch,
      ok,
      ...(result !== undefined ? { result } : {}),
      ...(error !== undefined ? { error } : {}),
      finishedAt: this.daemon.clockNow(),
    };
    if (this.isForAnother(frame)) {
      this.leases.keepResult(outcome);
      if (paramsOf(frame)['isStartedByAssistant'] === true) this.tellAssistant(job, workedIn, ok, error);
    }
    if (!this.svc.isPeerReachableOnMesh(frame.ownerNodeId)) return;
    try {
      this.leases.sendResult(this.svc.group, frame.ownerNodeId, outcome);
    } catch {
      // It is sent again when that machine can be reached.
    }
  }

  /** The machine that sent it may be off, and the assistant is to hear of the end of its agent all the same. */
  private tellAssistant({ frame, isStopped }: JobHere, sessionId: string | undefined, isDone: boolean, error: string | undefined): void {
    this.daemon.live.assistantWork?.endedForOther({
      jobId: frame.jobId,
      agentId: frame.sessionId,
      sentFrom: frame.ownerNodeId,
      title: textOf(paramsOf(frame)['title']) ?? 'Agent',
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(isDone ? {} : isStopped || error === STOPPED ? { isStopped: true } : { error: error ?? SAID_NOTHING }),
    });
  }

  private send(ownerNodeId: string, frame: JobHeartbeatFrame | JobDeltaFrame | JobResultFrame): boolean {
    if (!this.svc.isPeerReachableOnMesh(ownerNodeId)) return false;
    try {
      // What the agent has written may be long. That the job goes on gets past it.
      if (frame.kind === 'job.delta') this.leases.sendAbout(this.svc.group, frame, frame, ownerNodeId, { isKept: true });
      else this.clusterRt.sendMeshExecutionFrame(this.svc.group, frame, ownerNodeId);
      return true;
    } catch {
      return false;
    }
  }

  private forget(job: JobHere): void {
    job.isOver = true;
    for (const detach of job.detach.splice(0)) detach();
    if (this.jobs.get(job.frame.jobId) === job) this.jobs.delete(job.frame.jobId);
    this.changed();
  }
}

interface Written {
  readonly turnId: string;
  readonly text: string;
}

const textOfAll = (written: readonly Written[]): string => written.map(({ text }) => text).filter(Boolean).join(BETWEEN_REPLIES);

/** Where in that text each reply begins, also one without a word yet; once there are several. */
function placesOf(written: readonly Written[]): { readonly starts?: readonly number[] } {
  let at = 0;
  const starts = written.map(({ text }) => {
    const start = at;
    if (text) at += text.length + BETWEEN_REPLIES.length;
    return start;
  });
  return starts.length > 1 ? { starts } : {};
}

const turnsOf = (written: readonly Written[]): { readonly turns: readonly string[] } => ({ turns: written.map(({ turnId }) => turnId) });

const restartsOf = ({ restarts }: JobHere): { readonly restarts?: number } => (restarts > 0 ? { restarts } : {});

function paramsOf({ params }: JobClaimFrame): Readonly<Record<string, unknown>> {
  return params && typeof params === 'object' && !Array.isArray(params) ? (params as Record<string, unknown>) : {};
}

/** The level that an agent may have at most. */
function levelOf(frame: JobClaimFrame): { readonly permissionMode?: PermissionMode; readonly autonomyLevel?: AutonomyLevel } {
  const params = paramsOf(frame);
  const sentMode = frame.permissionCeiling ?? params['permissionCeiling'];
  const autonomyLevel = AutonomyLevelSchema.safeParse(params['autonomyCeiling']).data;
  return {
    ...(sentMode === undefined ? {} : { permissionMode: PermissionModeSchema.catch('plan').parse(sentMode) }),
    ...(autonomyLevel ? { autonomyLevel } : {}),
  };
}

const isStep = ({ method }: JobClaimFrame): boolean => method === 'workflows.executeStep';

/** Whether GoodVibes started the agent by itself on the other machine. */
const isOfSchedule = (frame: JobClaimFrame): boolean => paramsOf(frame)['origin'] === 'schedule';

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * The project here that a job is for. The machine that sends it has asked for its id before; one with an earlier version
 * sends the id and folder it has itself. Never another project: the work would be done in the wrong place.
 */
function projectOfJob(daemon: ClusterBridgeDaemonPort, params: Readonly<Record<string, unknown>>): ProjectRecord {
  const id = textOf(params['projectId']);
  const folder = textOf(params['projectPath']);
  // By its id it can also be the assistant's own folder, which is in no list.
  const found = (id && daemon.sink.getProject(id)) || (folder ? daemon.sink.listProjects().find((p) => resolve(p.path) === resolve(folder)) : undefined);
  if (found) return found;
  const name = textOf(params['projectName']);
  if (!id && !folder) throw new Error('It was not said there which project this is for.');
  throw new Error(name
    ? `The project "${name}"${folder ? ` (${folder})` : ''} is not open there. Open it there first, and update GoodVibes on the machine this was sent from.`
    : 'The project is not there any more.');
}
