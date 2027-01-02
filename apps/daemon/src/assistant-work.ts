/**
 * Follows what works without the user: the agents the assistant has started, whose end and whose questions it is told of
 * in its chat, and what schedules, triggers and watchers have begun, which is something new for it to look at. Each is
 * noted while it works, so that no end is missed over a restart.
 */
import { askedInShort, firstChars, lastChars, unrefTimer, worksInCopy, type Happened, type MessageRecord, type SessionEvent, type SessionRecord } from '@goodvibes/contracts';
import type { EventSink } from '@goodvibes/kernel';
import type { Assistant, OutsideText } from '@goodvibes/mod-assistant';
import { canBeStoredLater, NEXT_TRY_MS, StoreWhenPossible } from '@goodvibes/sandbox';
import { lastReplyText } from './resume-message-text.ts';
import { readFromIn } from './assistant-sources.ts';
import { replyOf } from './cluster-agent-replies.ts';
import { endOfAgent, isToldLater, MAX_SHOWN_CHARS, mayStillFinish } from './cluster-outgoing-jobs.ts';
import type { DaemonContext } from './daemon-context.ts';
import { machineName } from './mesh-request-client.ts';
import { TURN_HUNG } from './turn-hang.ts';

const RUN = 'run';

interface Run {
  /** The machine it is followed on. */
  readonly on: string;
  readonly title: string;
  /** Another machine had it done here, and it has ended. */
  readonly job?: EndedJob;
}

/** What an agent of the assistant that another machine has sent has done here. */
interface EndedJob {
  readonly jobId: string;
  /** Its session on the machine that has sent it. */
  readonly agentId: string;
  readonly sentFrom: string;
  /** Where it worked here; missing when it came to nothing. */
  readonly sessionId?: string | undefined;
  readonly end: Ended;
}

/** The id under which the end of such a job is kept. */
const jobRun = (jobId: string): string => `job:${jobId}`;

type Daemon = Pick<
  DaemonContext,
  'sink' | 'engine' | 'tools' | 'policy' | 'exposure' | 'live' | 'clusterBridges' | 'assistantMachines' | 'assistantCards' | 'isUnattended' | 'worksByItself'
  | 'whenToolsReady'
>;

const cardId = (id: string): string => `card:${id}`;

/** Where the user finds what they are asked, for the model, and that they are, in a few words for the user. */
const ON_CARD = {
  how: 'The question stands on a card in the apps and on their phone. You can\'t answer it for them.',
  short: 'waits for your answer',
};
const IN_BROWSER: typeof ON_CARD = {
  how: 'They are told on their devices, and have a button at the top of this chat that opens the page. You can\'t do it for them.',
  short: 'needs you in the browser',
};

/** How a session ended, in a sentence for the model and in a few words for the user. */
interface Ended {
  readonly how: string;
  readonly short: string;
  /** Something went wrong with it: it isn't done, and nobody has stopped it. */
  readonly hasFailed: boolean;
  /** Its machine can't be reached, so nobody knows yet how it ends. */
  readonly isLost?: boolean;
}

const DONE: Ended = { how: 'It is done.', short: 'is done', hasFailed: false };
const STOPPED: Ended = { how: 'It was stopped before it was done.', short: 'was stopped', hasFailed: false };
const failedWith = (error: string | undefined): Ended =>
  ({ how: `It could not finish: ${error?.trim() || 'no reason was given.'}`, short: 'could not finish', hasFailed: true });

export function howItEnded(sink: Pick<EventSink, 'wasCutOff'>, sessionId: string, { deliveryState, error, turnId }: MessageRecord): Ended {
  if (deliveryState === 'failed') return failedWith(error);
  if (deliveryState !== 'cancelled') return DONE;
  return turnId !== undefined && sink.wasCutOff(sessionId, turnId)
    ? { how: 'GoodVibes was restarted while it worked, and it did not go on by itself. A message to it lets it go on.', short: 'was cut off by a restart', hasFailed: true }
    : STOPPED;
}

/** One chat gets to read what another one has written: what that one had read from outside, it has too now. */
export function noteReadIn({ exposure, policy }: Pick<DaemonContext, 'exposure' | 'policy'>, from: string, to: string): void {
  exposure.inherit(from, to);
  policy.taintLedger.inherit(from, to);
}

/** An agent that has ended, as the assistant is told of it. */
interface EndedAgent {
  /** Its session where the assistant started it, by which the assistant knows it. */
  readonly agentId: string;
  /** The session in which it worked here, if there is one. */
  readonly session: SessionRecord | undefined;
  readonly title: string;
  readonly end: Ended;
}

/** What asks the user something: an agent, or a look. */
interface Asking {
  readonly id: string;
  readonly title: string;
  /** The machine that has sent it here, for an agent that works here for another one. */
  readonly sentFrom?: string | undefined;
}

/** A chat has read these texts. One that it knows already isn't kept twice. */
export function noteTextsRead({ exposure, policy }: Pick<DaemonContext, 'exposure' | 'policy'>, sessionId: string, texts: readonly OutsideText[]): void {
  const known = new Set(policy.taintLedger.getSources(sessionId).map(({ surface, origin, text }) => [surface, origin, text].join('\0')));
  for (const { surface, origin, text } of texts) {
    exposure.record(sessionId, surface, origin);
    if (!known.has([surface, origin, text].join('\0'))) policy.taintLedger.recordRead(sessionId, surface, origin, text);
  }
}

export class AssistantWork {
  private readonly stop: () => void;
  private isOver = false;
  private readonly hung = new Set<string>();
  /** The ends whose texts are just being prepared. */
  private readonly telling = new Set<string>();
  /** What agents that work on other machines ask there, with the agent here. */
  private readonly askedElsewhere = new Map<string, string>();
  /** What the user is asked to do in the browser, with the agent or the look that asks. */
  private readonly askedInBrowser = new Map<string, { readonly sessionId: string; readonly what: string }>();

  /** The agents whose end the assistant waits for on another machine, which it hears of there, with that machine. */
  private readonly awaited = new Map<string, string>();
  /** Those that work here for another machine, and of whose end the assistant needn't hear, or has heard before that machine has it. */
  private readonly heardBefore = new Set<string>();
  private isLookingAtAll = false;
  private readonly notes = new StoreWhenPossible('Noting what the agents of your assistant do', () => this.isOff());

  constructor(private readonly daemon: Daemon, private readonly assistant: Assistant) {
    const stopHearing = daemon.sink.subscribe(({ event }) => this.note(event));
    // Another machine may have told of an end meanwhile.
    const stopFollowing = assistant.store.onChange(() => this.lookAtTold());
    this.stop = () => {
      stopHearing();
      stopFollowing();
    };
    // By then what goes on after a restart has begun again.
    void daemon.whenToolsReady([]).then(() => {
      if (this.isOff()) return;
      for (const { id } of this.assistant.store.list<Run>(RUN)) this.look(id);
      this.noteElsewhere();
    });
  }

  dispose(): void {
    this.isOver = true;
    this.stop();
  }

  private isOff(): boolean {
    return this.isOver || this.daemon.live.daemonStopped || this.daemon.sink.isClosed();
  }

  /** The agent of the assistant on another machine that works here in this session. */
  private workerFor(sessionId: string): string | undefined {
    return this.daemon.live.assistantHandoff?.workerFor(sessionId);
  }

  /** The machines that are linked have given this one what they know of the assistant, such as which ends it was told of. */
  private async untilAllIsHeard(): Promise<void> {
    const svc = this.daemon.live.clusterService;
    if (svc) await Promise.all(svc.connectedPeerIds().map((nodeId) => svc.copies.untilHeard('assistant', nodeId)));
  }

  /** Whether the assistant has started this agent, in its chat or in a look. */
  isItsAgent({ id, agent, parentSessionId }: SessionRecord): boolean {
    return agent === true && parentSessionId !== undefined && !this.assistant.wasLook(id)
      && (this.assistant.isChat(parentSessionId) || this.assistant.wasLook(parentSessionId));
  }

  /** Those that are at work, whether it started them in its chat or in a look. */
  agentsAtWork(): string[] {
    return this.assistant.store.list<Run>(RUN).map(({ id }) => id).filter((id) => this.daemon.sink.isAgentSession(id));
  }

  /** Whether agents that were started in this chat of the assistant are still at work. */
  hasAgents(sessionId: string): boolean {
    return this.assistant.isChat(sessionId)
      && this.assistant.store.list<Run>(RUN).some(({ id }) => this.daemon.sink.getSession(id)?.parentSessionId === sessionId);
  }

  /** Whether this goes on after a restart: its agents, and what it looks at here, unless another machine has begun that anew. */
  isWaitedFor(session: SessionRecord): boolean {
    return this.assistant.looksHere().includes(session.id) || this.isItsAgent(session)
      || (this.workerFor(session.id) !== undefined && this.assistant.store.get<Run>(RUN, session.id) !== undefined);
  }

  private note(event: SessionEvent): void {
    switch (event.type) {
      case 'session.created':
        this.followFrom(event.session.id, () => this.follow(event.session));
        return;
      case 'session.updated':
        // One that works on another machine has no turns here.
        if (event.session.status === 'running' && event.session.agent) this.followFrom(event.session.id, () => this.follow(event.session));
        else this.lookSoon(event.session.id);
        return;
      case 'turn.started':
        this.followFrom(event.sessionId, () => this.followNow(event.sessionId));
        return;
      case 'turn.completed':
      case 'turn.failed':
      case 'turn.cancelled':
        this.lookSoon(event.sessionId);
        return;
      case 'session.deleted':
        this.notes.keep(() => this.settle(event.sessionId));
        return;
      case 'approval.requested':
        if (event.approval.status === 'pending') this.notes.keep(() => this.ask(event.approval.id, event.approval.sessionId, askedInShort(event.approval)));
        return;
      case 'approval.resolved':
        this.notes.keep(() => this.answered(event.approval.id, event.approval.sessionId));
        return;
      case 'secret_prompt.requested':
        this.notes.keep(() => this.ask(event.prompt.id, event.prompt.sessionId, event.prompt.label));
        return;
      case 'secret_prompt.resolved':
        this.notes.keep(() => this.answered(event.promptId, event.sessionId));
        return;
      default:
    }
  }

  // ---------------------------------------------------------------------------
  // The end of what works
  // ---------------------------------------------------------------------------

  private followFrom(sessionId: string, follow: () => void): void {
    let isLate = false;
    this.notes.keep(() => {
      // It could not be noted at once, and may have ended since.
      if (isLate) queueMicrotask(() => this.look(sessionId));
      isLate = true;
      follow();
    });
  }

  /** To be called when a session was marked as one that has begun by itself, for one that works on another machine. */
  followNow(sessionId: string): void {
    const session = this.daemon.sink.getSession(sessionId);
    if (session) this.follow(session);
  }

  private follow(session: SessionRecord): void {
    if (this.isOff() || !this.assistant.chat) return;
    const agentId = session.agent ? session.id : this.workerFor(session.id);
    if (agentId === session.id ? !this.isItsAgent(session) : agentId === undefined && !this.hasBegunByItself(session)) return;
    // The end of a job of another machine is told of by itself.
    if (agentId !== undefined && agentId !== session.id && this.daemon.clusterBridges?.jobStateOf(session.id) === 'open') return;
    const { store } = this.assistant;
    if (!store.get<Run>(RUN, session.id)) store.put(RUN, session.id, { on: store.origin, title: session.title } satisfies Run);
    if (agentId !== undefined) this.assistant.noteAgent(agentId, 'working');
  }

  private hasBegunByItself({ id, assistant, parentSessionId }: SessionRecord): boolean {
    const { isUnattended, worksByItself, sink, clusterBridges } = this.daemon;
    return !assistant && !parentSessionId && isUnattended(id) && worksByItself(id)
      // The step of a workflow is told of with the workflow, and what another machine has sent there.
      && sink.db.query('SELECT 1 FROM daemon_workflow_run_sessions WHERE session_id = ?').get(id) === null
      && clusterBridges?.jobStateOf(id) === undefined;
  }

  /** To be called before the run of a schedule is stopped because nothing came from it any more. */
  noteHung(sessionId: string): void {
    if (this.assistant.store.get<Run>(RUN, sessionId)) this.hung.add(sessionId);
  }

  /** What else hears of the event is done with it by then. */
  private lookSoon(sessionId: string): void {
    if (!this.isOff() && this.assistant.store.get<Run>(RUN, sessionId)) queueMicrotask(() => this.look(sessionId));
  }

  /** Takes note of a session that has ended. What can't be stored of that now is looked at again. */
  private look(sessionId: string): void {
    void this.lookAt(sessionId).catch((err: unknown) => {
      if (!canBeStoredLater(err)) throw err;
      unrefTimer(setTimeout(() => this.look(sessionId), NEXT_TRY_MS));
    });
  }

  private async lookAt(sessionId: string): Promise<void> {
    if (this.isOff()) return;
    const { sink } = this.daemon;
    const { store } = this.assistant;
    const run = store.get<Run>(RUN, sessionId);
    if (run?.on !== store.origin) return;
    if (run.job) return this.lookAtJob(run.title, run.job);
    const session = sink.getSession(sessionId);
    if (!session) {
      this.settle(sessionId);
      return;
    }
    const reply = this.endOfWork(session);
    if (!reply) return;
    if (session.agent || this.workerFor(sessionId) !== undefined) await this.agentEnded(session, reply);
    else this.ranByItself(session, reply);
  }

  /** The last message of a session that is at work no more. */
  private endOfWork({ id, activeTurnId, status }: SessionRecord): MessageRecord | undefined {
    const { sink, engine, clusterBridges } = this.daemon;
    const isAtWork = Boolean(activeTurnId) || (status !== 'idle' && status !== 'closed')
      || engine.isCutOffByPause(id) || sink.listQueued(id).length > 0 || clusterBridges?.worksElsewhere(id) === true;
    const last = isAtWork ? undefined : sink.lastMessage(id, ({ role }) => role !== 'system');
    return last?.role === 'assistant' && last.deliveryState !== 'streaming' ? last : undefined;
  }

  private settle(sessionId: string): void {
    if (this.isOff()) return;
    const agentId = this.workerFor(sessionId) ?? sessionId;
    this.awaited.delete(sessionId);
    this.assistant.store.drop(RUN, sessionId);
    // Told more meanwhile, it may be at work again where it works.
    if (!this.daemon.live.assistantAgents?.hasGoneOn(agentId)) this.assistant.noteAgent(agentId, 'open');
  }

  /** The end of an agent that worked here for another machine is known. */
  private settleJob({ jobId, agentId, sessionId, sentFrom }: EndedJob): void {
    if (this.isOff()) return;
    const session = sessionId === undefined ? undefined : this.daemon.sink.getSession(sessionId);
    if (sessionId !== undefined) this.awaited.delete(sessionId);
    this.assistant.store.drop(RUN, jobRun(jobId));
    // The machine that has sent it brings the entry up to date itself, as it knows whether there is more for it.
    if (!this.isLinked(sentFrom) && (!session || this.endOfWork(session))) this.assistant.noteAgent(agentId, 'open');
  }

  private isLinked(nodeId: string): boolean {
    return this.daemon.live.clusterService?.isPeerReachableOnMesh(nodeId) === true;
  }

  private endOf({ id }: SessionRecord, reply: MessageRecord): Ended {
    const lostWith = mayStillFinish(reply) ? this.daemon.clusterBridges?.chats.machineOf(id)?.name : undefined;
    if (lostWith !== undefined) {
      return {
        how: `It was at work on ${lostWith}, which can't be reached now. It may still finish there, and you are told as soon as that is known.`,
        short: `was at work on ${lostWith}, which is off`,
        hasFailed: true,
        isLost: true,
      };
    }
    return reply.deliveryState === 'cancelled' && this.hung.delete(id)
      ? { how: `It was ${TURN_HUNG}.`, short: 'was stopped', hasFailed: true }
      : howItEnded(this.daemon.sink, id, reply);
  }

  private ranByItself(session: SessionRecord, reply: MessageRecord): void {
    const text = lastReplyText(this.daemon.sink, session.id).trim();
    this.assistant.arrived([{
      source: 'automation',
      key: `${session.id}:${reply.id}`,
      id: session.id,
      title: session.title,
      text: [this.endOf(session, reply).how, text && `This is what it wrote:\n${text}`].filter(Boolean).join('\n'),
      readFrom: readFromIn(this.daemon.exposure, session.id),
    }]);
    this.assistant.store.drop(RUN, session.id);
  }

  /** By what the assistant knows the end of this agent, which is the same on the machine that has sent it and the one it worked on. */
  endIdOf(sessionId: string): string | undefined {
    const { sink } = this.daemon;
    const agentId = this.workerFor(sessionId);
    const job = agentId === undefined ? undefined : this.jobsHere().findLast((each) => each.sessionId === sessionId);
    if (job) return endOfAgent(job.agentId, job.jobId);
    const session = sink.getSession(sessionId);
    const reply = session && (agentId !== undefined || this.isItsAgent(session)) ? sink.lastMessage(sessionId, ({ role }) => role === 'assistant') : undefined;
    return reply && this.endId(agentId ?? sessionId, reply);
  }

  private endId(agentId: string, reply: MessageRecord): string {
    const id = endOfAgent(agentId, replyOf(reply.id)?.jobId ?? reply.id);
    // It may still come to its real end there.
    return mayStillFinish(reply) ? `${id}:lost` : id;
  }

  /** What has ended here for another machine and isn't settled yet. */
  private jobsHere(): EndedJob[] {
    const { store } = this.assistant;
    return store.list<Run>(RUN).flatMap(({ value: { job, on } }) => (job && on === store.origin ? [job] : []));
  }

  /** `delegate_wait` has just given the assistant the answer of this agent, or the assistant is stopping it. */
  heard(sessionId: string): void {
    if (this.isOff()) return;
    if (this.workerFor(sessionId) !== undefined && this.daemon.clusterBridges?.jobStateOf(sessionId) === 'open') {
      this.heardBefore.add(sessionId);
      return;
    }
    const id = this.endIdOf(sessionId);
    if (id !== undefined) this.assistant.needsNoTelling(id);
  }

  /** The assistant waits for the end of this agent on that machine, and takes note there once it has the answer. */
  isAwaitedOn(sessionId: string, nodeId: string): void {
    this.awaited.set(sessionId, nodeId);
  }

  /** It doesn't get the answer there after all, so it is told of the end like of any other. */
  isAwaitedNoMore(sessionId: string): void {
    if (this.awaited.delete(sessionId)) this.look(sessionId);
  }

  /** Looks once more at the ends that another machine may have told of. */
  private lookAtTold(): void {
    if (this.isLookingAtAll) return;
    this.isLookingAtAll = true;
    queueMicrotask(() => {
      this.isLookingAtAll = false;
      if (this.isOff()) return;
      for (const id of [...this.awaited.keys()]) this.look(id);
      for (const { agentId, jobId } of this.jobsHere()) if (this.assistant.knowsOf(endOfAgent(agentId, jobId))) this.look(jobRun(jobId));
    });
  }

  /** To be called when other machines may have come or gone: what one of them would have told is told from here when it is off. */
  noticeWays(): void {
    if (this.isOff()) return;
    const { live: { clusterService }, sink } = this.daemon;
    for (const [sessionId, nodeId] of [...this.awaited]) if (!clusterService?.known.isAnswering(nodeId)) this.isAwaitedNoMore(sessionId);
    for (const { jobId } of this.jobsHere()) this.look(jobRun(jobId));
    for (const card of sink.listApprovals(true)) if (this.rootOf(card.sessionId)?.sentFrom !== undefined) this.ask(card.id, card.sessionId, askedInShort(card));
    for (const { id, sessionId, label } of sink.listSecretPrompts()) if (this.rootOf(sessionId)?.sentFrom !== undefined) this.ask(id, sessionId, label);
    for (const [card, { sessionId, what }] of this.askedInBrowser) if (this.rootOf(sessionId)?.sentFrom !== undefined) this.ask(card, sessionId, what, IN_BROWSER);
  }

  /**
   * An agent of another machine has ended here. That machine tells the assistant of it, as it has the result. This one does
   * when that one can't be reached.
   */
  endedForOther({ jobId, agentId, sentFrom, sessionId, title, isStopped, error }: {
    readonly jobId: string;
    readonly agentId: string;
    readonly sentFrom: string;
    /** Missing when it came to none. */
    readonly sessionId?: string;
    readonly title: string;
    readonly isStopped?: boolean;
    readonly error?: string;
  }): void {
    if (this.isOff() || !this.assistant.chat) return;
    const { store } = this.assistant;
    if (sessionId !== undefined && this.heardBefore.delete(sessionId)) this.assistant.needsNoTelling(endOfAgent(agentId, jobId));
    const end: Ended = isStopped ? STOPPED : error === undefined ? DONE : failedWith(error);
    const job: EndedJob = { jobId, agentId, sentFrom, end, ...(sessionId === undefined ? {} : { sessionId }) };
    store.put(RUN, jobRun(jobId), { on: store.origin, title, job } satisfies Run);
    this.look(jobRun(jobId));
  }

  private async lookAtJob(title: string, job: EndedJob): Promise<void> {
    const { live: { assistantAgents, clusterService }, sink } = this.daemon;
    const { assistant } = this;
    const { jobId, agentId, sentFrom, sessionId, end } = job;
    const id = endOfAgent(agentId, jobId);
    // One that has gone off only for a moment is there again by then.
    await clusterService?.lookForPeer(sentFrom);
    await this.untilAllIsHeard();
    if (this.isOff() || !assistant.store.get<Run>(RUN, jobRun(jobId))) return;
    if (assistant.knowsOf(id) || !assistant.chat || assistantAgents?.isDeleted(agentId)) {
      this.settleJob(job);
      return;
    }
    if (this.isLinked(sentFrom) || (sessionId !== undefined && this.awaited.has(sessionId))) return;
    const session = sessionId === undefined ? undefined : sink.getSession(sessionId);
    if (await this.tellEnd(id, { agentId, session, title, end })) this.settleJob(job);
  }

  private async agentEnded(session: SessionRecord, reply: MessageRecord): Promise<void> {
    const { sink } = this.daemon;
    const { assistant } = this;
    const agentId = this.workerFor(session.id) ?? session.id;
    // Its machine can't be reached. How it ends is told once that is known, and until then its entry says where it was at work.
    const isLost = mayStillFinish(reply);
    if (isLost && assistant.openItems().some(({ agentSessionId }) => agentSessionId === agentId)) return;
    const id = this.endId(agentId, reply);
    // The machine it worked on may have told the assistant of its end already.
    if (replyOf(reply.id)) await this.untilAllIsHeard();
    if (this.isOff() || !assistant.store.get<Run>(RUN, session.id)) return;
    // The end of an agent whose machine was away is told where its result comes in.
    const isTold = !assistant.chat || assistant.knowsOf(id) || isToldLater(sink, session.id, assistant.chat.sessionId);
    if (!isTold && (this.awaited.has(session.id) || !await this.tellEnd(id, { agentId, session, title: session.title, end: this.endOf(session, reply) }))) return;
    if (isLost) return;
    // Told more meanwhile, it is followed until that is done.
    const now = sink.getSession(session.id);
    if (!now || this.endOfWork(now)?.id === reply.id) this.settle(session.id);
  }

  /** Whether the assistant is told now. */
  private async tellEnd(id: string, { agentId, session, title, end: { how, short, isLost } }: EndedAgent): Promise<boolean> {
    const { sink, exposure, policy, clusterBridges, live: { clusterService } } = this.daemon;
    const { assistant } = this;
    const chat = assistant.chat && sink.getSession(assistant.chat.sessionId);
    if (!chat || this.telling.has(id)) return false;
    if (session) noteReadIn({ exposure, policy }, session.id, chat.id);
    const written = session ? lastReplyText(sink, session.id).trim() : '';
    const items = assistant.openItems().filter(({ agentSessionId }) => agentSessionId === agentId);
    const isElsewhere = agentId !== session?.id || !this.isReadHere();
    const on = isElsewhere && clusterService ? ` on ${machineName(clusterService, clusterService.group.nodeId)}` : '';
    this.telling.add(id);
    const shown = await this.shownTo(chat, (session && clusterBridges?.answerFor(chat.id, session.id, written)) ?? written)
      .finally(() => this.telling.delete(id));
    if (this.isOff()) return false;
    assistant.happened(id, [
      `The agent "${title}" (session ${agentId}) ${isLost ? 'is out of reach' : `has ended${on}`}. ${how}`,
      ...items.map((item) => `It worked on the entry "${item.title}" [${item.id}] of your list.`),
      ...(session && worksInCopy(session) ? [`What it has changed is in its copy of the project${on}. \`delegate_bring\` brings it into the project.`] : session?.branchName ? [`Its changes are on the branch ${session.branchName}${session.worktreePath ? ` in ${session.worktreePath}` : ''}${on}.`] : []),
      shown ? `Its answer:\n${shown}` : 'It wrote no answer.',
    ].join('\n'), { source: 'agent', id: agentId, title, text: `"${title}" ${short}` });
    return true;
  }

  /** Whether the assistant reads what it is told now on this machine. A reply can still run here after it has gone to another one, and the next one runs there. */
  private isReadHere(): boolean {
    const { assistantMachines } = this.daemon;
    return assistantMachines.isHere() && assistantMachines.isChatHere();
  }

  /** An answer as the assistant reads it. */
  private async shownTo(chat: SessionRecord, answer: string): Promise<string> {
    const { tools, live: { clusterService } } = this.daemon;
    if (answer.length <= MAX_SHOWN_CHARS) return answer;
    // A file with all of it would be on this computer, and the assistant works on another one.
    if (!this.isReadHere() && clusterService) {
      const half = MAX_SHOWN_CHARS / 2;
      const left = answer.length - MAX_SHOWN_CHARS;
      return `${firstChars(answer, half)}\n\n[${left} characters are left out here. All of it stands in the chat of the agent on ${machineName(clusterService, clusterService.group.nodeId)}.]\n\n${lastChars(answer, half)}`;
    }
    // Only GoodVibes' own agent finds the file with all of a long text. Another program gets the text itself.
    return chat.driverId === 'native' ? tools.answerForModel(answer, MAX_SHOWN_CHARS, chat.id).catch(() => answer) : answer;
  }

  /** What has become of an agent whose machine was away. That one may have told the assistant itself. */
  tellOfEnd(id: string, what: string, happened: Happened): void {
    void this.untilAllIsHeard().then(() => { if (!this.isOff()) this.assistant.happened(id, what, happened); });
  }

  // ---------------------------------------------------------------------------
  // What waits for the user
  // ---------------------------------------------------------------------------

  /** The agent or the look that a session belongs to, whose agent it can be in turn. */
  private rootOf(sessionId: string): Asking | undefined {
    const { sink, live: { assistantHandoff } } = this.daemon;
    let session = sink.getSession(sessionId);
    for (let depth = 0; session && depth < 16; depth += 1) {
      const worksFor = this.workerFor(session.id);
      if (worksFor !== undefined) return { id: worksFor, title: session.title, sentFrom: assistantHandoff?.sentFrom(session.id) };
      if (!session.agent) return undefined;
      if (this.isItsAgent(session) || this.assistant.isLook(session.id)) return session;
      session = session.parentSessionId === undefined ? undefined : sink.getSession(session.parentSessionId);
    }
    return undefined;
  }

  /**
   * An agent or a look asks the user to do something in the browser, also one of an agent. It is to be called for each time,
   * once the page has it. What it gives back is called when that is over.
   */
  askInBrowser(sessionId: string, what: string): (() => void) | undefined {
    const card = this.daemon.live.assistantBrowsers?.askedHere(sessionId);
    if (card === undefined) return undefined;
    this.askedInBrowser.set(card, { sessionId, what });
    this.ask(card, sessionId, what, IN_BROWSER);
    return () => {
      if (this.askedInBrowser.delete(card)) this.answered(card, sessionId);
    };
  }

  private ask(id: string, sessionId: string, what: string, { how, short } = ON_CARD): void {
    if (this.isOff()) return;
    const asking = this.rootOf(sessionId);
    // The machine that has sent an agent here hears of it and tells the assistant, as long as it can be reached.
    if (!asking || (asking.sentFrom !== undefined && this.isLinked(asking.sentFrom))) return;
    const { assistant } = this;
    if (assistant.chat) noteReadIn(this.daemon, sessionId, assistant.chat.sessionId);
    assistant.noteAgent(asking.id, 'needsYou');
    assistant.happened(cardId(id), [
      `${assistant.isLook(asking.id) ? `Your look at "${asking.title}"` : `The agent "${asking.title}"`} (session ${asking.id}) can't go on without the user. It asks: ${what}`,
      how,
    ].join('\n'), { source: 'agent', id: asking.id, title: asking.title, text: `"${asking.title}" ${short}`, needsUser: true });
  }

  private answered(id: string, sessionId: string): void {
    if (this.isOff() || !this.assistant.knowsOf(cardId(id))) return;
    this.assistant.needsNoTelling(cardId(id));
    const asking = this.rootOf(sessionId);
    if (!asking || (asking.sentFrom !== undefined && this.isLinked(asking.sentFrom))) return;
    const asked = [
      ...this.daemon.sink.listApprovals(true).map((card) => [card.id, card.sessionId] as const),
      ...this.askedElsewhere,
      ...[...this.askedInBrowser].map(([card, by]) => [card, by.sessionId] as const),
    ];
    if (!asked.some(([other, asker]) => other !== id && this.rootOf(asker)?.id === asking.id)) this.assistant.noteAgent(asking.id, 'working');
  }

  /** To be called when something else is asked on other machines. The chat hears of an agent there from the machine that sent it. */
  noteElsewhere(): void {
    if (this.isOff()) return;
    const { sink, live: { assistantBrowsers }, assistantCards } = this.daemon;
    const { approvals, secretPrompts } = sink.listAskedElsewhere();
    const asked = [
      ...approvals.map(({ id, summary, elsewhere }) => ({ id, what: summary, agentId: elsewhere?.agentId, where: ON_CARD })),
      ...secretPrompts.map(({ id, label, elsewhere }) => ({ id, what: label, agentId: elsewhere?.agentId, where: ON_CARD })),
      ...(assistantBrowsers?.asked() ?? []).map((each) => ({ ...each, where: IN_BROWSER })),
    ];
    for (const { id, what, agentId, where } of asked) {
      if (agentId === undefined || this.askedElsewhere.has(id) || !this.rootOf(agentId)) continue;
      this.askedElsewhere.set(id, agentId);
      this.ask(id, agentId, what, where);
    }
    for (const [id, agentId] of [...this.askedElsewhere]) {
      if (asked.some((card) => card.id === id) || assistantCards.isAskedElsewhere(id) || assistantBrowsers?.isAsked(id)) continue;
      this.askedElsewhere.delete(id);
      this.answered(id, agentId);
    }
  }
}
