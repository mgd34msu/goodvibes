/**
 * Follows what works without the user: the agents the assistant has started, whose end and whose questions it is told of
 * in its chat, and what schedules, triggers and watchers have begun, which is something new for it to look at. Each is
 * noted while it works, so that no end is missed over a restart.
 */
import { randomUUID } from 'node:crypto';
import type { MessageRecord, SessionEvent, SessionRecord } from '@goodvibes/contracts';
import type { EventSink } from '@goodvibes/kernel';
import type { Assistant } from '@goodvibes/mod-assistant';
import { lastReplyText } from './after-restart.ts';
import { readFromIn } from './assistant-sources.ts';
import { isToldLater, MAX_SHOWN_CHARS } from './cluster-jobs-elsewhere.ts';
import type { DaemonContext } from './daemon-context.ts';
import { TURN_HUNG } from './turn-hang.ts';

const RUN = 'run';

interface Run {
  /** The machine it is followed on. */
  readonly on: string;
  readonly title: string;
}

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
}

export function howItEnded(sink: Pick<EventSink, 'wasCutOff'>, sessionId: string, { deliveryState, error, turnId }: MessageRecord): Ended {
  if (deliveryState === 'failed') return { how: `It could not finish: ${error?.trim() || 'no reason was given.'}`, short: 'could not finish', hasFailed: true };
  if (deliveryState !== 'cancelled') return { how: 'It is done.', short: 'is done', hasFailed: false };
  return turnId !== undefined && sink.wasCutOff(sessionId, turnId)
    ? { how: 'GoodVibes was restarted while it worked, and it did not go on by itself. A message to it lets it go on.', short: 'was cut off by a restart', hasFailed: true }
    : { how: 'It was stopped before it was done.', short: 'was stopped', hasFailed: false };
}

/** One chat gets to read what another one has written: what that one had read from outside, it has too now. */
export function noteReadIn({ exposure, policy }: Pick<DaemonContext, 'exposure' | 'policy'>, from: string, to: string): void {
  exposure.inherit(from, to);
  policy.taintLedger.inherit(from, to);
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
  private readonly askedInBrowser = new Map<string, string>();

  constructor(private readonly daemon: Daemon, private readonly assistant: Assistant) {
    this.stop = daemon.sink.subscribe(({ event }) => this.note(event));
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

  /** Whether this goes on after a restart: its agents, and what it looks at while it works here. */
  isWaitedFor(session: SessionRecord): boolean {
    return this.assistant.looksHere().includes(session.id) ? this.daemon.assistantMachines.isHere() : this.isItsAgent(session);
  }

  private note(event: SessionEvent): void {
    switch (event.type) {
      case 'session.created':
        this.follow(event.session);
        return;
      case 'session.updated':
        // One that works on another machine has no turns here.
        if (event.session.status === 'running' && event.session.agent) this.follow(event.session);
        else this.lookSoon(event.session.id);
        return;
      case 'turn.started':
        this.followNow(event.sessionId);
        return;
      case 'turn.completed':
      case 'turn.failed':
      case 'turn.cancelled':
        this.lookSoon(event.sessionId);
        return;
      case 'session.deleted':
        this.settle(event.sessionId);
        return;
      case 'approval.requested':
        if (event.approval.status === 'pending') this.ask(event.approval.id, event.approval.sessionId, event.approval.summary);
        return;
      case 'approval.resolved':
        this.answered(event.approval.id, event.approval.sessionId);
        return;
      case 'secret_prompt.requested':
        this.ask(event.prompt.id, event.prompt.sessionId, event.prompt.label);
        return;
      case 'secret_prompt.resolved':
        this.answered(event.promptId, event.sessionId);
        return;
      default:
    }
  }

  // ---------------------------------------------------------------------------
  // The end of what works
  // ---------------------------------------------------------------------------

  /** To be called when a session was marked as one that has begun by itself, for one that works on another machine. */
  followNow(sessionId: string): void {
    const session = this.daemon.sink.getSession(sessionId);
    if (session) this.follow(session);
  }

  private follow(session: SessionRecord): void {
    if (this.isOff() || !(session.agent ? this.isItsAgent(session) : this.hasBegunByItself(session)) || !this.assistant.chat) return;
    const { store } = this.assistant;
    if (!store.get<Run>(RUN, session.id)) store.put(RUN, session.id, { on: store.origin, title: session.title } satisfies Run);
    if (session.agent) this.assistant.noteAgent(session.id, 'working');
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

  /** Takes note of a session that has ended. */
  private look(sessionId: string): void {
    if (this.isOff()) return;
    const { sink, engine, clusterBridges } = this.daemon;
    const { store } = this.assistant;
    const run = store.get<Run>(RUN, sessionId);
    if (run?.on !== store.origin) return;
    const session = sink.getSession(sessionId);
    if (!session) {
      this.settle(sessionId);
      return;
    }
    const isAtWork = Boolean(session.activeTurnId) || (session.status !== 'idle' && session.status !== 'closed')
      || engine.isCutOffByPause(sessionId) || sink.listQueued(sessionId).length > 0 || clusterBridges?.worksElsewhere(sessionId) === true;
    const reply = isAtWork ? undefined : sink.lastMessage(sessionId, ({ role }) => role !== 'system');
    if (reply?.role !== 'assistant' || reply.deliveryState === 'streaming') return;
    if (session.agent) this.agentEnded(session, reply);
    else this.ranByItself(session, reply);
  }

  private settle(sessionId: string): void {
    if (this.isOff()) return;
    this.assistant.store.drop(RUN, sessionId);
    this.assistant.noteAgent(sessionId, 'open');
  }

  private endOf({ id }: SessionRecord, reply: MessageRecord): Ended {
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
      at: Date.now(),
      readFrom: readFromIn(this.daemon.exposure, session.id),
    }]);
    this.assistant.store.drop(RUN, session.id);
  }

  private readonly endId = (sessionId: string, replyId: string): string => `agent:${sessionId}:${replyId}`;

  /** `delegate_wait` has just given the assistant the answer of this agent. */
  heard(sessionId: string): void {
    if (this.isOff()) return;
    const session = this.daemon.sink.getSession(sessionId);
    const reply = session && this.isItsAgent(session) ? this.daemon.sink.lastMessage(sessionId, ({ role }) => role === 'assistant') : undefined;
    if (reply) this.assistant.needsNoTelling(this.endId(sessionId, reply.id));
  }

  private agentEnded(session: SessionRecord, reply: MessageRecord): void {
    const { sink, exposure, policy, tools, clusterBridges } = this.daemon;
    const { assistant } = this;
    const chat = assistant.chat && sink.getSession(assistant.chat.sessionId);
    const id = this.endId(session.id, reply.id);
    // The end of an agent whose machine was away is told where its result comes in.
    if (!chat || assistant.knowsOf(id) || isToldLater(sink, session.id, chat.id)) {
      this.settle(session.id);
      return;
    }
    if (this.telling.has(id)) return;
    this.telling.add(id);
    noteReadIn({ exposure, policy }, session.id, chat.id);
    const { how, short } = this.endOf(session, reply);
    const written = lastReplyText(sink, session.id).trim();
    const items = assistant.openItems().filter(({ agentSessionId }) => agentSessionId === session.id);
    const tell = (shown: string): void => {
      this.telling.delete(id);
      if (this.isOff()) return;
      assistant.happened(id, [
        `The agent "${session.title}" (session ${session.id}) has ended. ${how}`,
        ...items.map(({ id: itemId, title }) => `It worked on the entry "${title}" [${itemId}] of your list.`),
        ...(session.branchName ? [`Its changes are on the branch ${session.branchName}${session.worktreePath ? ` in ${session.worktreePath}` : ''}.`] : []),
        shown ? `Its answer:\n${shown}` : 'It wrote no answer.',
      ].join('\n'), { source: 'agent', id: session.id, title: session.title, text: `"${session.title}" ${short}` });
      this.settle(session.id);
    };
    const answer = clusterBridges?.answerFor(chat.id, session.id, written) ?? written;
    // Only GoodVibes' own agent finds the file with all of a long text. Another program gets the text itself.
    if (answer.length <= MAX_SHOWN_CHARS || chat.driverId !== 'native') tell(answer);
    else void tools.answerForModel(answer, MAX_SHOWN_CHARS, chat.id).catch(() => answer).then(tell);
  }

  // ---------------------------------------------------------------------------
  // What waits for the user
  // ---------------------------------------------------------------------------

  /** The agent or the look that a session belongs to, whose agent it can be in turn. */
  private rootOf(sessionId: string): SessionRecord | undefined {
    const { sink } = this.daemon;
    let session = sink.getSession(sessionId);
    for (let depth = 0; session?.agent && depth < 16; depth += 1) {
      if (this.isItsAgent(session) || this.assistant.isLook(session.id)) return session;
      session = session.parentSessionId === undefined ? undefined : sink.getSession(session.parentSessionId);
    }
    return undefined;
  }

  /**
   * An agent or a look asks the user to do something in the browser, also one of an agent. It is to be called for each time.
   * What it gives back is called once that is over.
   */
  askInBrowser(sessionId: string, what: string): () => void {
    const card = `browser:${randomUUID()}`;
    this.askedInBrowser.set(card, sessionId);
    this.ask(card, sessionId, what, IN_BROWSER);
    return () => {
      if (this.askedInBrowser.delete(card)) this.answered(card, sessionId);
    };
  }

  private ask(id: string, sessionId: string, what: string, { how, short } = ON_CARD): void {
    if (this.isOff()) return;
    const session = this.rootOf(sessionId);
    if (!session) return;
    const { assistant } = this;
    const isLook = assistant.isLook(session.id);
    if (assistant.chat) noteReadIn(this.daemon, sessionId, assistant.chat.sessionId);
    assistant.noteAgent(session.id, 'needsYou');
    assistant.happened(cardId(id), [
      `${isLook ? `Your look at "${session.title}"` : `The agent "${session.title}"`} (session ${session.id}) can't go on without the user. It asks: ${what}`,
      how,
    ].join('\n'), { source: 'agent', id: session.id, title: session.title, text: `"${session.title}" ${short}`, needsUser: true });
  }

  private answered(id: string, sessionId: string): void {
    if (this.isOff() || !this.assistant.knowsOf(cardId(id))) return;
    this.assistant.needsNoTelling(cardId(id));
    const session = this.rootOf(sessionId);
    if (!session) return;
    const asked = [...this.daemon.sink.listApprovals(true).map((card) => [card.id, card.sessionId] as const), ...this.askedElsewhere, ...this.askedInBrowser];
    if (!asked.some(([other, asker]) => other !== id && this.rootOf(asker)?.id === session.id)) this.assistant.noteAgent(session.id, 'working');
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
