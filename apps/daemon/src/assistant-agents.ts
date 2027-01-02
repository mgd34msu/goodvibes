/**
 * The agents of the assistant on all of the user's machines. Each machine keeps how those that have their chat or work on
 * it stand, so that the others know that also while it is off. What the assistant asks about an agent or tells one goes to
 * the machine that has it, and waits there when that one can't be reached.
 */
import { randomUUID } from 'node:crypto';
import { AgentRunRecordSchema, ASSISTANT_CHAT_ID, clockText, RefusedError, unrefTimer, type AgentRunRecord, type SessionEvent, type SessionRecord } from '@goodvibes/contracts';
import { groupTimeOf, withTimesMoved, type GroupTime } from '@goodvibes/kernel';
import type { Assistant, Kept } from '@goodvibes/mod-assistant';
import type { ClusterService } from '@goodvibes/mod-cluster';
import type { DelegateManageRequest, DelegateWaitRequest, DelegateWaitResponse } from '@goodvibes/tools-core';
import { z } from 'zod';
import { waitForAgent } from './agent-wait.ts';
import {
  agentInHand, agentsInHand, hasBeenTold, isAgentOf, listOfAgents, manageAgents, noSuchAgent, standOf, standText, wordsFor,
  type AgentInHand, type AgentsInHand, type AgentStand,
} from './agent-control.ts';
import { assistantClock, type AssistantClock } from './assistant-clock.ts';
import type { AgentToCome } from './assistant-handoff.ts';
import { noteTextsRead } from './assistant-work.ts';
import { isRemoved } from './remote-agent-chats.ts';
import { readPlaces, StartedFromSchema } from './cluster-job-origin.ts';
import type { DaemonContext } from './daemon-context.ts';
import { askWhileThere, lookNow, machineName } from './mesh-request-client.ts';

/** How an agent stands, by its session. */
const AGENT = 'agent';
/** What an agent is told, or that it is to stop, until its machine has it. */
const TOLD = 'agentTold';
/** The machine that was sent it, while it isn't clear whether it got there. */
const SENT = 'agentSent';

const CALL = 'assistant.agents';
/** What an agent does step by step is told to the other machines at most this often. */
const TELL_EVERY_MS = 1_000;
/** So long at once may be spent on noting how agents stand. */
const SLICE_MS = 20;

interface AgentRow {
  /** The machine that this is known from. */
  readonly nodeId: string;
  readonly name: string;
  readonly title: string;
  /** It works there for another machine, which is the one that the assistant has started it on: its session there. */
  readonly agentId?: string | undefined;
  /** The machine it works on, when that is another one. */
  readonly worksOn?: { readonly nodeId: string; readonly name: string } | undefined;
  /** It has gone on there with what it was told there, of which the machine that has sent it may not know. */
  readonly hasGoneOn?: boolean | undefined;
  readonly stand: AgentStand;
  /** What its row in the chat says of it. */
  readonly run: Omit<AgentRunRecord, 'sessionId' | 'title' | 'messages' | 'machine'>;
  readonly asksUser?: true | undefined;
  /** What it has read from outside counts as read by the one that reads its words. */
  readonly readFrom: ReturnType<typeof readPlaces>;
  readonly updatedAt: number;
  /** When it was so. */
  readonly at: number;
  /** All times of it are by the clock of that machine, which was so much ahead of the time that all of them go by. */
  readonly ahead: number;
}

const newestFirst = (a: AgentRow, b: AgentRow): number => b.at - b.ahead - (a.at - a.ahead);

/** What waits for the machine of an agent. Without a message the agent is to stop. */
interface ForAgent {
  readonly agentId: string;
  readonly title: string;
  readonly message?: string | undefined;
  readonly at: number;
}

const ReadSchema = StartedFromSchema.pick({ exposure: true }).extend({ texts: StartedFromSchema.shape.texts.unwrap() });
type Read = z.infer<typeof ReadSchema>;

const AskSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list') }),
  z.object({ action: z.literal('look'), agentId: z.string() }),
  z.object({ action: z.literal('tell'), agentId: z.string(), id: z.string(), message: z.string(), read: ReadSchema }),
  z.object({ action: z.literal('stop'), agentId: z.string() }),
  z.object({ action: z.literal('bring'), agentId: z.string(), conflicts: z.enum(['project', 'agent']).optional() }),
  z.object({ action: z.literal('wait'), agentId: z.string(), timeoutMs: z.number().optional() }),
  /** The answer of a wait didn't reach the assistant, which is told of the end as of any other. */
  z.object({ action: z.literal('letGo'), agentId: z.string() }),
  /** What it has done, for its row in the chat. */
  z.object({ action: z.literal('run'), agentId: z.string() }),
]);
type Ask = z.infer<typeof AskSchema>;

const AnswerSchema = z.object({
  /** The agent isn't there. */
  isUnknown: z.boolean().optional(),
  text: z.string().optional(),
  list: z.object({
    agents: z.array(z.object({
      id: z.string(), isWorker: z.boolean().optional(), isAtWork: z.boolean(), updatedAt: z.number(), text: z.string(), readFrom: ReadSchema.shape.exposure,
    })).readonly(),
    more: z.number(),
  }).optional(),
  ended: z.object({
    sessionId: z.string(), status: z.string(), content: z.string(), worktreePath: z.string().optional(), branchName: z.string().optional(),
  }).optional(),
  /** By what the assistant would be told of the end. It has heard of it once it has this answer. */
  endId: z.string().optional(),
  read: ReadSchema.optional(),
  /** The agent, and after it those it has started in turn. */
  runs: z.array(AgentRunRecordSchema).optional(),
});
type Answer = z.infer<typeof AnswerSchema>;

/** A machine that an agent can be asked for on. */
interface Place {
  readonly nodeId: string;
  readonly name: string;
}

/** A chat of an agent, on the machine that has it. */
export interface ChatPlace extends Place {
  readonly sessionId: string;
}

export interface ChatOfAgent extends ChatPlace {
  readonly ahead: number;
}

/** What is known of an agent, also while its machines are off. */
interface KnownAgent {
  readonly agentId: string;
  readonly title: string;
  /** In the order in which they are asked. */
  readonly places: readonly Place[];
  /** The machine it works on, and how it stood there last. */
  readonly at: Place;
  readonly row: AgentRow;
}

type Daemon = Pick<
  DaemonContext,
  'assistantMachines' | 'clusterBridges' | 'daemonShutdownAbort' | 'engine' | 'exposure' | 'fleet' | 'intoReplies' | 'live' | 'narrowSessionCeiling' | 'pausedFleetSessions' | 'policy'
  | 'sessionMutationLocks' | 'sessionWaits' | 'sink'
>;

/** Has the other machines ask here about the agents. To be called each time the link to them is set up. */
export function connectAgents(live: DaemonContext['live'], svc: ClusterService | null): void {
  svc?.calls.handle(CALL, (raw, nodeId, signal) => {
    if (!live.assistantAgents) return Promise.resolve({ isUnknown: true } satisfies Answer);
    return live.assistantAgents.answer(AskSchema.parse(raw), nodeId, signal);
  });
  live.assistantAgents?.connect(svc);
}

export class AssistantAgents {
  private readonly stopHearing: () => void;
  private isOver = false;
  private svc: ClusterService | undefined;
  private readonly links: (() => void)[] = [];
  /** Whether these sessions are agents of the assistant, or work here for one. */
  private readonly own = new Map<string, boolean>();
  private readonly toNote = new Set<string>();
  private noting: ReturnType<typeof setTimeout> | undefined;
  /** What is on its way to an agent right now. */
  private readonly sending = new Set<string>();
  /** What other machines just give to an agent here. */
  private readonly takingIn = new Map<string, Promise<string>>();
  private isSendingWaiting = false;
  private isAskedAgain = false;
  private readonly time: GroupTime;
  private readonly clock: AssistantClock;

  /** `changed` has the apps read the list of the assistant anew. */
  constructor(
    private readonly daemon: Daemon,
    private readonly assistant: Assistant,
    private readonly timeZone: () => string,
    private readonly changed: () => void,
  ) {
    this.time = groupTimeOf(daemon.sink.db);
    this.clock = assistantClock(daemon);
    this.stopHearing = daemon.sink.subscribe(({ event }) => this.hear(event));
    this.connect(daemon.live.clusterService ?? null);
  }

  dispose(): void {
    this.isOver = true;
    this.stopHearing();
    this.connect(null);
  }

  private isOff(): boolean {
    return this.isOver || this.daemon.live.daemonStopped || this.daemon.sink.isClosed();
  }

  connect(svc: ClusterService | null): void {
    clearTimeout(this.noting);
    this.noting = undefined;
    for (const stop of this.links.splice(0)) stop();
    this.svc = svc ?? undefined;
    if (!svc || this.isOff()) return;
    const members = (): void => {
      this.forgetRemoved(svc);
      this.noteAll();
    };
    svc.onMembers.add(members);
    const ways = (): void => {
      if (this.isOff()) return;
      this.daemon.live.assistantWork?.noticeWays();
      // The entries of the list say when the machine of their agent is off.
      this.changed();
    };
    this.links.push(
      () => { svc.onMembers.delete(members); },
      svc.known.onMet(() => this.daemon.live.assistantWork?.noticeWays()),
      svc.known.onWays(ways),
      // One of them has fallen silent, or answers again.
      this.daemon.assistantMachines.onMove(ways),
    );
    members();
  }

  // ---------------------------------------------------------------------------
  // How the agents here stand, for the other machines
  // ---------------------------------------------------------------------------

  private rows(): Kept<AgentRow>[] {
    return this.assistant.store.list<AgentRow>(AGENT);
  }

  private isOwn(sessionId: string): boolean {
    const known = this.own.get(sessionId);
    if (known !== undefined) return known;
    const { live, sink } = this.daemon;
    const session = sink.getSession(sessionId);
    if (!session) return false;
    const isOwn = session.agent ? isAgentOf(this.daemon, ASSISTANT_CHAT_ID, session) : live.assistantHandoff?.workerFor(sessionId) !== undefined;
    this.own.set(sessionId, isOwn);
    return isOwn;
  }

  /** This session works here for another machine from now on, which goes on with the agent from what it knows of it itself. */
  worksForOther(sessionId: string): void {
    const { store } = this.assistant;
    const agentId = this.daemon.live.assistantHandoff?.workerFor(sessionId);
    this.own.delete(sessionId);
    for (const { id, value: { hasGoneOn, ...row } } of agentId === undefined ? [] : this.rows()) {
      if (hasGoneOn && row.agentId === agentId && this.isHere(row.nodeId)) store.put(AGENT, id, row satisfies AgentRow);
    }
    this.noteSoon(sessionId);
  }

  private hear(event: SessionEvent): void {
    if (!this.svc || this.isOff()) return;
    switch (event.type) {
      case 'session.created':
      case 'session.updated':
        this.noteSoon(event.session.id);
        return;
      case 'session.deleted':
        if (this.own.delete(event.sessionId) || this.assistant.store.get(AGENT, event.sessionId)) this.assistant.store.drop(AGENT, event.sessionId);
        return;
      case 'turn.started':
      case 'turn.tool_call':
      case 'turn.tool_result':
      case 'turn.completed':
      case 'turn.failed':
      case 'turn.cancelled':
        this.noteSoon(event.sessionId);
        return;
      case 'approval.requested':
      case 'approval.resolved':
        this.noteSoon(event.approval.sessionId);
        return;
      case 'secret_prompt.requested':
        this.noteSoon(event.prompt.sessionId);
        return;
      case 'secret_prompt.resolved':
        this.noteSoon(event.sessionId);
        return;
      default:
    }
  }

  /** Also those that have started it, as what it asks the user holds them up too. */
  private noteSoon(sessionId: string): void {
    if (!this.svc?.group.isInGroup()) return;
    for (let id: string | undefined = sessionId; id !== undefined && this.isOwn(id) && !this.toNote.has(id); id = this.daemon.sink.getSession(id)?.parentSessionId) {
      this.toNote.add(id);
      // That there is an agent, and that it has ended, is told at once.
      const row = this.assistant.store.get<AgentRow>(AGENT, id);
      const isNews = !row || (row.stand.isAtWork && this.daemon.sink.getSession(id)?.status === 'idle');
      if (isNews && this.noting !== undefined) {
        clearTimeout(this.noting);
        this.noting = undefined;
      }
      this.noteIn(isNews ? 0 : TELL_EVERY_MS);
    }
  }

  private noteIn(ms: number): void {
    if (this.noting !== undefined || this.toNote.size === 0) return;
    this.noting = setTimeout(() => {
      this.noting = undefined;
      if (this.isOff() || !this.svc?.group.isInGroup()) return;
      const until = performance.now() + SLICE_MS;
      for (const id of this.toNote) {
        if (performance.now() > until) break;
        this.toNote.delete(id);
        this.note(this.svc, id);
      }
      this.noteIn(0);
    }, ms);
    unrefTimer(this.noting);
  }

  /** Those that have worked while nobody took note, such as before this machine was linked with others. */
  private noteAll(): void {
    const { live, sink } = this.daemon;
    if (this.isOff() || !this.svc?.group.isInGroup()) return;
    const ids = [...sink.agentsOf(ASSISTANT_CHAT_ID), ...live.assistantWork?.agentsAtWork() ?? [], ...live.assistantHandoff?.workers() ?? []];
    const ahead = this.time.ahead();
    for (const id of ids) {
      const row = this.assistant.store.get<AgentRow>(AGENT, id);
      if (!row || row.stand.isAtWork || row.ahead !== ahead || row.updatedAt !== sink.getSession(id)?.updatedAt) this.toNote.add(id);
    }
    this.noteIn(0);
  }

  private note(svc: ClusterService, id: string): void {
    const { clusterBridges, exposure, live, sink } = this.daemon;
    const session = sink.getSession(id);
    if (!session) return;
    const { nodeId } = svc.group;
    const { store } = this.assistant;
    const before = store.get<AgentRow>(AGENT, id);
    const agentId = live.assistantHandoff?.workerFor(id);
    const stand = standOf(this.daemon, session);
    const [{ sessionId: _id, title, messages: _work, ...run }] = sink.getAgentRun(id) as [AgentRunRecord];
    const worksOn = clusterBridges?.chats.machineOf(id);
    const hasGoneOn = agentId !== undefined && clusterBridges?.jobStateOf(id) !== 'open' && (stand.isAtWork || before?.hasGoneOn === true);
    const { at, ...known } = before ?? { at: 0 };
    const now: Omit<AgentRow, 'at'> = {
      nodeId, name: machineName(svc, nodeId), title, ...(agentId === undefined ? {} : { agentId }), ...(worksOn ? { worksOn } : {}),
      ...(hasGoneOn ? { hasGoneOn } : {}), stand, run, ...(session.status === 'waiting_approval' ? { asksUser: true } : {}),
      readFrom: readPlaces(exposure.get(id)), updatedAt: session.updatedAt, ahead: this.time.ahead(),
    };
    if (at === 0 || JSON.stringify(known) !== JSON.stringify(now)) store.put(AGENT, id, { ...now, at: Date.now() } satisfies AgentRow);
  }

  /** Nobody can ask for the agents on a machine that doesn't belong to the others any more, so nothing of the list is at work there. */
  private forgetRemoved(svc: ClusterService): void {
    const { store } = this.assistant;
    if (this.isOff()) return;
    for (const { id, value: { nodeId, agentId, stand } } of this.rows()) {
      if (nodeId === svc.group.nodeId || !isRemoved(svc, nodeId)) continue;
      store.drop(AGENT, id);
      if (agentId === undefined && stand.isAtWork) this.assistant.noteAgent(id, 'open');
    }
  }

  // ---------------------------------------------------------------------------
  // What is known of them
  // ---------------------------------------------------------------------------

  private isHere(nodeId: string): boolean {
    return nodeId === this.svc?.group.nodeId;
  }

  private isOn(nodeId: string): boolean {
    return this.isHere(nodeId) || this.svc?.known.isAnswering(nodeId) === true;
  }

  /** `id` is that of its session where it was started or where it works. */
  private known(id: string | undefined, rows = this.rows()): KnownAgent | undefined {
    if (id === undefined) return undefined;
    const agentId = rows.find((row) => row.id === id)?.value.agentId ?? id;
    const started = rows.find((row) => row.id === agentId)?.value;
    const working = rows.filter(({ value }) => value.agentId === agentId).map(({ value }) => value).sort(newestFirst);
    // The machine that has started it knows all of it, unless it has gone on elsewhere without that one. While that machine can't
    // be reached, the one the agent works on for it knows more.
    const further = working.find(({ hasGoneOn }) => hasGoneOn);
    const follows = started && (!this.svc || this.isOn(started.nodeId));
    const row = further ?? (follows ? started : working.find(({ nodeId }) => nodeId === started?.worksOn?.nodeId) ?? started) ?? working[0];
    if (!row) return undefined;
    return {
      agentId, title: (started ?? row).title, row, at: further ? row : started?.worksOn ?? row,
      places: further ? [further] : [...(started ? [started] : []), ...working],
    };
  }

  /** Whether a machine that works for the one which has started this agent knows more of it than that one. */
  private isFurther(agentId: string): boolean {
    return this.known(agentId)?.row.hasGoneOn === true;
  }

  /** The session of this agent here, where it was started or where it works. */
  private here(agentId: string): SessionRecord | undefined {
    const { live, sink } = this.daemon;
    const works = (): SessionRecord[] => (live.assistantHandoff?.workers() ?? [])
      .flatMap((id) => (live.assistantHandoff?.workerFor(id) === agentId ? sink.getSession(id) ?? [] : [])).sort((a, b) => b.updatedAt - a.updatedAt);
    return agentInHand(this.daemon, ASSISTANT_CHAT_ID, agentId) ?? works()[0];
  }

  /** Whether this is the chat of an agent here, which the apps on the user's other machines may read and write in. */
  isChatOfAgent(sessionId: string): boolean {
    return this.isOwn(sessionId);
  }

  /**
   * Where this chat of an agent on another machine is read and written in, and by how much the clock here is ahead of the one
   * there. While its own machine can't be reached, or when the agent has gone on without that one, it is the chat that the
   * agent has where it works, which can be this machine.
   */
  chatElsewhere(sessionId: string): ChatOfAgent | undefined {
    const { store } = this.assistant;
    const own = store.get<AgentRow>(AGENT, sessionId);
    if (!own || this.isHere(own.nodeId)) return undefined;
    const isOwn = (chat: ChatPlace): boolean => chat.sessionId === sessionId;
    const chats = this.chatsOf(sessionId);
    const there = chats.filter(({ nodeId }) => this.isOn(nodeId));
    const at = there.find(isOwn) ?? there[0] ?? chats.find(isOwn) ?? chats[0];
    const row = at && store.get<AgentRow>(AGENT, at.sessionId);
    return row ? { ...at, ahead: this.aheadOf(row) } : { nodeId: own.nodeId, name: own.name, sessionId, ahead: this.aheadOf(own) };
  }

  private aheadOf(row: AgentRow): number {
    return this.time.ahead() - row.ahead;
  }

  /** The chats of this agent, the one that has all of it first. Each stands on a machine of its own. */
  chatsOf(id: string): readonly ChatPlace[] {
    const rows = this.rows();
    const known = this.known(id, rows);
    return known?.places.flatMap(({ nodeId, name }) => {
      const its = rows.filter(({ value }) => value.nodeId === nodeId);
      const row = its.find((one) => one.id === known.agentId)
        ?? its.filter(({ value }) => value.agentId === known.agentId).sort((a, b) => newestFirst(a.value, b.value))[0];
      return row ? [{ nodeId, name, sessionId: row.id }] : [];
    }) ?? [];
  }

  titleOf(id: string): string | undefined {
    const agentId = this.called(ASSISTANT_CHAT_ID, id);
    return this.assistant.store.get<AgentRow>(AGENT, agentId)?.title ?? this.daemon.live.assistantHandoff?.oneToCome(agentId)?.title;
  }

  /** How these agents get on whose session isn't here, as far as that is known on this machine. */
  runsElsewhere(ids: readonly string[]): AgentRunRecord[] {
    const rows = ids.length > 0 ? this.rows() : [];
    return ids.flatMap((id) => {
      const known = this.known(id, rows);
      return known ? [this.runOf(id, known)] : [];
    });
  }

  private runOf(id: string, { title, at, row }: KnownAgent): AgentRunRecord {
    return {
      ...withTimesMoved(row.run, this.aheadOf(row)), sessionId: id, title,
      machine: { name: at.name, ...(this.isOn(at.nodeId) ? {} : { isAway: true }), ...(row.asksUser ? { asksUser: true } : {}) },
    };
  }

  /** The same with what they have done, and those they have started in turn, from the machines that have it and can be reached. */
  async workElsewhere(ids: readonly string[], signal?: AbortSignal): Promise<AgentRunRecord[]> {
    const rows = ids.length > 0 ? this.rows() : [];
    const all = await Promise.all(ids.map(async (id): Promise<AgentRunRecord[]> => {
      const known = this.known(id, rows);
      if (!known) return [];
      const run = this.runOf(id, known);
      const { answer, nodeId } = await this.atItsPlace(known, {
        here: async (session) => ({ runs: this.daemon.sink.getAgentRun(session.id) }), there: { action: 'run', agentId: known.agentId },
      }, signal);
      // They come by the group's time from another machine.
      const [own, ...started] = withTimesMoved(answer?.runs ?? [], nodeId === undefined ? 0 : this.time.ahead());
      return own ? [{ ...own, sessionId: id, title: run.title, machine: run.machine }, ...started.map((one) => ({ ...one, machine: run.machine }))] : [run];
    }));
    return all.flat();
  }

  /** It was deleted where it was started. */
  isDeleted(agentId: string): boolean {
    return this.assistant.store.knows(AGENT, agentId) && this.assistant.store.get(AGENT, agentId) === undefined;
  }

  /** Whether it is at work on another machine with what it was told there. */
  hasGoneOn(agentId: string): boolean {
    return this.rows().some(({ value }) => value.agentId === agentId && value.hasGoneOn === true && value.stand.isAtWork && !this.isHere(value.nodeId));
  }

  /** The machine that this agent was at work on and that is off now. */
  awayOf(agentId: string): { readonly agent: string; readonly machine: string } | undefined {
    const known = this.known(agentId);
    // While the link is off, only what is here is known to be on.
    const isOn = known && (this.svc ? this.isOn(known.at.nodeId) : this.here(agentId) !== undefined && known.row.worksOn === undefined);
    return known && !isOn ? { agent: known.title, machine: known.at.name } : undefined;
  }

  /** The agents on other machines that are at work, as far as those are on. */
  atWorkElsewhere(): { readonly sessionId: string; readonly title: string }[] {
    return this.elsewhere().filter(({ row, at }) => row.stand.isAtWork && this.isOn(at.nodeId)).map(({ agentId, title }) => ({ sessionId: agentId, title }));
  }

  /** What agents that were started on other machines have done since then, for a briefing. */
  doneElsewhere(since: number): { readonly text: string; readonly readFrom: AgentRow['readFrom'] }[] {
    return this.elsewhere().filter(({ row }) => this.clock.toHere(row.updatedAt - row.ahead) >= since)
      .map(({ title, row, at }) => ({ text: `"${title}" on ${at.name}: ${row.stand.isAtWork ? 'It still works.' : row.stand.state.text}`, readFrom: row.readFrom }));
  }

  private elsewhere(): KnownAgent[] {
    const { sink } = this.daemon;
    const rows = this.rows();
    const ids = new Set(rows.map(({ id, value }) => value.agentId ?? id));
    return [...ids].flatMap((id) => {
      const known = this.known(id, rows);
      return !known || (sink.getSession(id) && !known.row.hasGoneOn) ? [] : [known];
    });
  }

  // ---------------------------------------------------------------------------
  // What the assistant asks and says
  // ---------------------------------------------------------------------------

  /** Whether this chat looks after agents on other machines too. */
  private isForAll(sessionId: string): boolean {
    return this.assistant.isChat(sessionId) && this.svc?.group.isInGroup() === true;
  }

  /** The one that the assistant calls by the entry of its list on which it works, or by its own id. */
  private called(chatId: string, id: string): string {
    return (this.assistant.isChat(chatId) ? this.daemon.live.assistantHandoff?.agentOf(id) : undefined) ?? id;
  }

  /** One of which nothing is known yet on any machine, as it is still to begin. */
  private toCome(chatId: string, agentId: string): AgentToCome | undefined {
    if (!this.assistant.isChat(chatId) || this.known(agentId) || this.here(agentId)) return undefined;
    return this.daemon.live.assistantHandoff?.oneToCome(agentId);
  }

  private toldTo(agentId: string): Kept<ForAgent>[] {
    return this.assistant.store.list<ForAgent>(TOLD).filter(({ value }) => value.agentId === agentId).sort((a, b) => a.value.at - b.value.at);
  }

  /** Whether the assistant has stopped it, and it doesn't know that yet. */
  isToStop(agentId: string): boolean {
    return this.toldTo(agentId).some(({ value }) => value.message === undefined);
  }

  /** It was stopped before it began. */
  neverCame(agentId: string): void {
    for (const { id } of this.toldTo(agentId)) this.assistant.store.drop(TOLD, id);
  }

  private manageToCome({ agentId, item, title, stand }: AgentToCome, { action, message }: DelegateManageRequest): string {
    const { store } = this.assistant;
    const before = this.toldTo(agentId);
    const tell = (words?: string): void => store.put(TOLD, randomUUID(), { agentId, title, ...(words === undefined ? {} : { message: words }), at: this.clock.now() } satisfies ForAgent);
    if (action === 'tell') {
      tell(wordsFor(message));
      return `"${title}": ${stand} It gets this then. You are told when it is done.`;
    }
    if (action === 'stop') {
      store.together(() => {
        for (const { id } of before) store.drop(TOLD, id);
        tell();
      });
      this.daemon.live.assistantHandoff?.beginWaiting();
      return `"${title}" had not begun, and doesn't begin any more. It stands on your list as [${item}], and nobody works on it.`;
    }
    return [`"${title}": ${stand}`, ...before.flatMap(({ value }) => (value.message === undefined ? [] : [`It gets this then: ${value.message}`]))].join('\n');
  }

  async manage(asked: DelegateManageRequest): Promise<string> {
    const { parentSessionId: chatId, action } = asked;
    const childSessionId = asked.childSessionId === undefined ? undefined : this.called(chatId, asked.childSessionId);
    const req = { ...asked, childSessionId };
    const toCome = childSessionId === undefined || action === 'list' ? undefined : this.toCome(chatId, childSessionId);
    if (toCome) return this.manageToCome(toCome, req);
    if (!this.isForAll(chatId)) return manageAgents(this.daemon, req);
    if (action === 'list') return this.list(chatId);
    const known = this.known(childSessionId);
    if (!known) {
      // One that has begun just now.
      if (childSessionId !== undefined && this.here(childSessionId)) return manageAgents(this.daemon, req);
      throw noSuchAgent(childSessionId, await this.list(chatId));
    }
    switch (action) {
      case 'look':
        return this.look(chatId, known);
      case 'tell':
        return this.tell(known, wordsFor(req.message));
      case 'stop':
        return this.stop(known);
      case 'bring':
        return this.bring(known, req);
    }
  }

  private async bring(known: KnownAgent, req: DelegateManageRequest): Promise<string> {
    const { agentId, title, at } = known;
    const { answer } = await this.atItsPlace(known, {
      here: async ({ id }) => ({ text: await manageAgents(this.daemon, { ...req, childSessionId: id }) }),
      there: { action: 'bring', agentId, ...(req.conflicts === undefined ? {} : { conflicts: req.conflicts }) },
    });
    return answer?.text ?? `Nothing was brought in: "${title}" worked on ${at.name}, which can't be reached now. Try again once that computer can be.`;
  }

  private async list(chatId: string): Promise<string> {
    const here = agentsInHand(this.daemon, ASSISTANT_CHAT_ID);
    const rows = this.rows();
    const nodes = [...new Set(rows.map(({ value }) => value.nodeId))].filter((nodeId) => !this.isHere(nodeId));
    const answers = await Promise.all(nodes.map(async (nodeId) => ({ nodeId, list: (await this.ask(nodeId, { action: 'list' }).catch(() => undefined))?.list })));
    const reached = answers.flatMap(({ list }) => (list ? { ...list, agents: list.agents.map((agent) => ({ ...agent, updatedAt: this.time.toHere(agent.updatedAt) })) } : []));
    const all = new Map<string, AgentInHand>();
    for (const agent of [here, ...reached].flatMap(({ agents }) => agents)) {
      const other = all.get(agent.id);
      // The machine that has started it knows all of it, unless it has gone on elsewhere without that one.
      const isBetter = agent.isWorker === true ? this.isFurther(agent.id) : other?.isWorker === true && !this.isFurther(agent.id);
      if (!other || isBetter) all.set(agent.id, agent);
    }
    const silent = new Set(answers.flatMap(({ nodeId, list }) => (list ? [] : [nodeId])));
    const away = this.elsewhere().filter(({ agentId, row }) => silent.has(row.nodeId) && !all.has(agentId))
      .map(({ agentId, title, row, at }): AgentInHand => ({
        id: agentId, isAtWork: row.stand.isAtWork, updatedAt: this.time.toHere(row.updatedAt - row.ahead), readFrom: row.readFrom,
        text: `- ${agentId} "${title}" on ${at.name}${this.knownAt(at, row)}: ${standText(row.stand, row.at)}`,
      }));
    const known: AgentsInHand = {
      agents: [...all.values(), ...away.filter(({ isAtWork }) => !isAtWork)], more: here.more + reached.reduce((sum, { more }) => sum + more, 0),
    };
    return listOfAgents(this.daemon, chatId, known, away.filter(({ isAtWork }) => isAtWork));
  }

  /** From when that is known, and when the machine was last on. */
  private knownAt({ nodeId }: Place, { at, ahead }: AgentRow): string {
    const zone = this.timeZone();
    const lastOn = this.svc?.known.lastOnAt(nodeId);
    return `, as of ${clockText(this.time.toHere(at - ahead), zone)}${lastOn === undefined ? '' : ` (that computer was last on at ${clockText(lastOn, zone)})`}`;
  }

  /** For this chat to read. */
  private lastKnown(chatId: string, { title, at, row }: KnownAgent): string {
    this.noteRead(chatId, { exposure: row.readFrom, texts: { sources: [], incomplete: row.readFrom.length > 0 } });
    const isAtWork = row.stand.isAtWork ? 'was at work' : 'is';
    return `"${title}" ${isAtWork} on ${at.name}, which can't be reached now. This is known of it${this.knownAt(at, row)}: ${standText(row.stand, row.at)}`;
  }

  private async look(chatId: string, known: KnownAgent): Promise<string> {
    const { answer } = await this.atItsPlace(known, {
      here: async ({ id }) => ({ text: await manageAgents(this.daemon, { parentSessionId: chatId, action: 'look', childSessionId: id }) }),
      there: { action: 'look', agentId: known.agentId },
    });
    if (answer?.text === undefined) return this.lastKnown(chatId, known);
    this.noteRead(chatId, answer.read);
    return answer.text;
  }

  private async tell(known: KnownAgent, message: string): Promise<string> {
    const { agentId, title } = known;
    const id = randomUUID();
    const told: ForAgent = { agentId, title, message, at: this.clock.now() };
    // It gets this also when GoodVibes ends now, or the assistant goes to another machine.
    this.assistant.store.put(TOLD, id, told);
    return await this.give(id, told, known) ?? [
      `"${title}" ${known.row.stand.isAtWork ? 'was at work' : 'is'} on ${known.at.name}, which can't be reached now. It gets this as soon as that computer can be.`,
      await this.wake(known, id), 'You are told when it has ended.',
    ].filter(Boolean).join(' ');
  }

  private async stop(known: KnownAgent): Promise<string> {
    const { store } = this.assistant;
    const { agentId, title, at, row } = known;
    const before = store.list<ForAgent>(TOLD).filter(({ id, value }) => value.agentId === agentId && !this.sending.has(id));
    store.together(() => { for (const { id } of before) store.drop(TOLD, id); });
    const taken = before.some(({ value }) => value.message !== undefined) ? ['What you told it, and what waited for its computer, doesn\'t go to it any more.'] : [];
    const id = randomUUID();
    const told: ForAgent = { agentId, title, at: this.clock.now() };
    store.put(TOLD, id, told);
    const said = await this.give(id, told, known);
    if (said === undefined && !row.stand.isAtWork) store.drop(TOLD, id);
    return [
      said ?? (row.stand.isAtWork ? `"${title}" was at work on ${at.name}, which can't be reached now. It is stopped as soon as that computer can be.` : `"${title}" has ended already.`),
      ...taken,
    ].join(' ');
  }

  /** Turns the machine of an agent on that is to go on with something. Says what comes of it. */
  private async wake({ at, title }: KnownAgent, id: string): Promise<string> {
    const { live: { assistantHandoff } } = this.daemon;
    const why = await assistantHandoff?.callFor(at, title, () => this.assistant.store.get(TOLD, id) !== undefined);
    return why ?? `${at.name} was sent the signal that turns it on over the network. You are told if it doesn't come.`;
  }

  async wait(asked: DelegateWaitRequest): Promise<DelegateWaitResponse> {
    const { engine, sessionWaits } = this.daemon;
    const { parentSessionId: chatId, timeoutMs, signal } = asked;
    const childSessionId = this.called(chatId, asked.childSessionId);
    const req = { ...asked, childSessionId };
    const toCome = this.toCome(chatId, childSessionId);
    if (toCome) return { sessionId: childSessionId, status: 'waiting', content: `"${toCome.title}": ${toCome.stand}\nYou are told when it has ended.` };
    const known = this.isForAll(chatId) ? this.known(childSessionId) : undefined;
    const { agentId } = known ?? { agentId: childSessionId };
    const here = this.isForAll(chatId) ? this.here(agentId) : undefined;
    if (!known || (here?.id === agentId && !known.row.hasGoneOn)) {
      if (this.isForAll(chatId) && !here) throw noSuchAgent(childSessionId, await this.list(chatId));
      return waitForAgent(this.daemon, { ...req, childSessionId: agentId });
    }
    const stopped: DelegateWaitResponse = { sessionId: agentId, status: 'cancelled', content: '' };
    try {
      const { answer, nodeId } = await sessionWaits.whileAgentWorks(chatId, agentId, () => engine.whileOthersWork(chatId, () => this.atItsPlace(known, {
        here: (session) => this.waitHere(session, this.svc?.group.nodeId ?? '', { timeoutMs, signal }),
        there: { action: 'wait', agentId, ...(timeoutMs === undefined ? {} : { timeoutMs }) },
      }, signal)));
      if (!answer?.ended) return { sessionId: agentId, status: 'waiting', content: `${this.lastKnown(chatId, known)}\nYou are told when it has ended.` };
      if (signal?.aborted && answer.endId !== undefined && nodeId !== undefined) {
        void this.ask(nodeId, { action: 'letGo', agentId }).catch(() => {});
        return stopped;
      }
      if (answer.endId !== undefined) this.assistant.needsNoTelling(answer.endId);
      this.noteRead(chatId, answer.read);
      return { ...answer.ended, sessionId: agentId };
    } catch (err) {
      if (signal?.aborted) return stopped;
      throw err;
    }
  }

  /**
   * Does it here when the agent is here, or has the first machine do it that has the agent and can be reached. Gives nothing
   * when there is none.
   */
  private async atItsPlace(
    { agentId, places }: KnownAgent,
    { here, there }: { readonly here: (session: SessionRecord) => Promise<Answer>; readonly there: Ask },
    signal?: AbortSignal,
  ): Promise<{ readonly answer?: Answer; readonly nodeId?: string }> {
    await this.untilLinked(places);
    for (const { nodeId } of places) {
      const session = this.isHere(nodeId) ? this.here(agentId) : undefined;
      if (session) return { answer: await here(session) };
      const answer = this.isHere(nodeId) ? undefined : await this.ask(nodeId, there, signal);
      if (answer && !answer.isUnknown) return { answer, nodeId };
    }
    return {};
  }

  /** One whose link was just lost, or is still being made after a start, may be there in a moment. */
  private async untilLinked(places: readonly Place[]): Promise<void> {
    const { svc } = this;
    if (svc && !places.some(({ nodeId }) => this.isOn(nodeId))) await lookNow(svc, places.map(({ nodeId }) => nodeId));
  }

  /** What that machine says; undefined when it can't be reached. */
  private async ask(nodeId: string, ask: Ask, signal?: AbortSignal): Promise<Answer | undefined> {
    const { svc } = this;
    if (!svc) return undefined;
    try {
      return AnswerSchema.parse(await askWhileThere(svc, this.daemon.assistantMachines, nodeId, CALL, ask, signal));
    } catch (err) {
      if (err instanceof RefusedError && err.code === 'LINK_LOST') return undefined;
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // What goes to an agent
  // ---------------------------------------------------------------------------

  /** To be called where the assistant works, when other machines may have come: what waits for them goes there. */
  sendWaiting(): void {
    if (this.isSendingWaiting) {
      this.isAskedAgain = true;
      return;
    }
    if (this.isOff() || !this.svc || this.assistant.store.list(TOLD).length === 0) return;
    this.isSendingWaiting = true;
    this.isAskedAgain = false;
    void this.sendAll().catch((err: unknown) => {
      if (!this.isOff()) console.error(`[goodvibes-daemon] What waits for an agent on another machine could not be sent: ${err instanceof Error ? err.message : String(err)}`);
    }).finally(() => {
      this.isSendingWaiting = false;
      if (this.isAskedAgain) this.sendWaiting();
    });
  }

  private async sendAll(): Promise<void> {
    const { store } = this.assistant;
    /** What comes after something that still waits, waits with it. */
    const waiting = new Set<string>();
    for (const { id, value } of store.list<ForAgent>(TOLD).sort((a, b) => a.value.at - b.value.at)) {
      const { agentId, title, message } = value;
      if (this.isOff()) return;
      if (waiting.has(agentId) || store.get(TOLD, id) === undefined) continue;
      const known = this.known(agentId);
      if (!known && this.isToCome(agentId)) {
        waiting.add(agentId);
        continue;
      }
      let why = known ? undefined : 'its chat isn\'t there any more';
      try {
        if (known && await this.give(id, value, known) === undefined) waiting.add(agentId);
      } catch (err) {
        why = err instanceof Error ? err.message : String(err);
      }
      if (why === undefined) continue;
      store.drop(TOLD, id);
      if (message === undefined) continue;
      this.assistant.happened(`notTold:${id}`, `The agent "${title}" (session ${agentId}) did not get what you told it: ${why}.\nThis was it: ${message}`, {
        source: 'agent', id: agentId, title, text: `"${title}" did not get a message`,
      });
    }
  }

  /** It has not begun yet, or nothing was heard of it so far. One that was deleted doesn't come any more. */
  private isToCome(agentId: string): boolean {
    return !this.assistant.store.knows(AGENT, agentId) && this.daemon.live.assistantHandoff?.isExpected(agentId) === true;
  }

  /** Gives it to the agent, wherever that is. Undefined when it waits on for a machine. */
  private async give(id: string, { agentId, message }: ForAgent, known: KnownAgent): Promise<string | undefined> {
    const { store } = this.assistant;
    if (this.sending.has(id)) return undefined;
    this.sending.add(id);
    const waitsNoMore = (): void => store.together(() => {
      store.drop(TOLD, id);
      store.drop(SENT, id);
    });
    try {
      await this.untilLinked(known.places);
      // One that may have it already is asked first, and no other one as long as that isn't clear.
      const sentTo = store.get<string>(SENT, id);
      const places = known.places.toSorted((a, b) => Number(b.nodeId === sentTo) - Number(a.nodeId === sentTo));
      for (const { nodeId } of places) {
        if (!this.isOn(nodeId)) {
          if (nodeId === sentTo) return undefined;
          continue;
        }
        const session = this.isHere(nodeId) ? this.here(agentId) : undefined;
        if (session) {
          const said = await this.takeHere(session, id, message);
          waitsNoMore();
          return said;
        }
        if (this.isHere(nodeId)) continue;
        store.put(SENT, id, nodeId);
        const answer = await this.ask(nodeId, message === undefined ? { action: 'stop', agentId }
          : { action: 'tell', agentId, id, message, read: this.readBy(ASSISTANT_CHAT_ID) });
        // The link was lost in the middle of it.
        if (!answer) return undefined;
        if (answer.text !== undefined) {
          waitsNoMore();
          return answer.text;
        }
        store.drop(SENT, id);
      }
      return undefined;
    } catch (err) {
      waitsNoMore();
      throw err;
    } finally {
      this.sending.delete(id);
    }
  }

  /** An agent here gets a message once, also when it is sent again because the answer to it was lost. */
  private takeHere(session: SessionRecord, id: string, message: string | undefined): Promise<string> {
    const taking = this.takingIn.get(id) ?? this.takeIn(session, id, message).finally(() => { this.takingIn.delete(id); });
    this.takingIn.set(id, taking);
    return taking;
  }

  private async takeIn({ id: sessionId, title }: SessionRecord, id: string, message: string | undefined): Promise<string> {
    const { store } = this.assistant;
    if ((store.knows(TOLD, id) && store.get(TOLD, id) === undefined) || hasBeenTold(this.daemon, sessionId, id)) return `"${title}" has this already.`;
    const said = await manageAgents(this.daemon, {
      parentSessionId: ASSISTANT_CHAT_ID, childSessionId: sessionId, ...(message === undefined ? { action: 'stop' } : { action: 'tell', message }),
    }, id);
    store.together(() => {
      if (!store.knows(TOLD, id)) store.put(TOLD, id, null);
      store.drop(TOLD, id);
    });
    return said;
  }

  // ---------------------------------------------------------------------------
  // For the machine that has the assistant
  // ---------------------------------------------------------------------------

  async answer(ask: Ask, nodeId: string, signal: AbortSignal): Promise<Answer> {
    const { daemon, svc } = this;
    if (ask.action === 'list') {
      const { agents, more } = agentsInHand(daemon, ASSISTANT_CHAT_ID, svc && machineName(svc, svc.group.nodeId));
      return { list: { agents: agents.map((agent) => ({ ...agent, updatedAt: this.time.fromHere(agent.updatedAt) })), more } };
    }
    const session = this.here(ask.agentId);
    if (!session) return { isUnknown: true };
    const { id } = session;
    switch (ask.action) {
      case 'look':
        return { text: await manageAgents(daemon, { parentSessionId: ASSISTANT_CHAT_ID, action: 'look', childSessionId: id }), read: this.readBy(id) };
      case 'tell':
        this.noteRead(id, ask.read);
        return { text: await this.takeHere(session, ask.id, ask.message) };
      case 'stop':
        return { text: await manageAgents(daemon, { parentSessionId: ASSISTANT_CHAT_ID, action: 'stop', childSessionId: id }) };
      case 'bring':
        return { text: await manageAgents(daemon, { parentSessionId: ASSISTANT_CHAT_ID, action: 'bring', childSessionId: id, conflicts: ask.conflicts }) };
      case 'wait':
        return this.waitHere(session, nodeId, { timeoutMs: ask.timeoutMs, signal });
      case 'letGo':
        daemon.live.assistantWork?.isAwaitedNoMore(id);
        return {};
      case 'run':
        return { runs: withTimesMoved(daemon.sink.getAgentRun(id), -this.time.ahead()) };
    }
  }

  /** Waits for an agent here while the assistant isn't told of its end, as it hears of that by the answer. */
  private async waitHere(
    { id }: SessionRecord,
    askedFrom: string,
    { timeoutMs, signal }: { readonly timeoutMs: number | undefined; readonly signal: AbortSignal | undefined },
  ): Promise<Answer> {
    const { daemon } = this;
    const { clusterBridges, live: { assistantWork }, sink } = daemon;
    const until = timeoutMs === undefined ? undefined : performance.now() + timeoutMs;
    assistantWork?.isAwaitedOn(id, askedFrom);
    try {
      for (;;) {
        let hasEnded = false;
        const ended = await waitForAgent(daemon, {
          childSessionId: id, ...(until === undefined ? {} : { timeoutMs: Math.max(0, until - performance.now()) }), ...(signal ? { signal } : {}), onEnd: () => { hasEnded = true; },
        });
        // Told more in the middle of its work, it goes on with that by itself.
        if (hasEnded && !sink.isClosed() && sink.getSession(id)?.activeTurnId && clusterBridges?.jobStateOf(id) === 'open') continue;
        const endId = hasEnded && !signal?.aborted ? assistantWork?.endIdOf(id) : undefined;
        if (endId === undefined) assistantWork?.isAwaitedNoMore(id);
        return {
          ended: hasEnded ? { ...ended, content: clusterBridges?.answerFor(ASSISTANT_CHAT_ID, id, ended.content) ?? ended.content } : ended,
          ...(endId === undefined ? {} : { endId }),
          read: this.readBy(id),
        };
      }
    } catch (err) {
      assistantWork?.isAwaitedNoMore(id);
      throw err;
    }
  }

  // ---------------------------------------------------------------------------
  // What was read from outside
  // ---------------------------------------------------------------------------

  private readBy(sessionId: string): Read {
    const { exposure, policy: { taintLedger } } = this.daemon;
    return {
      exposure: readPlaces(exposure.get(sessionId)),
      texts: {
        sources: taintLedger.getSources(sessionId).map(({ surface, origin, text }) => ({ surface, origin, text })),
        incomplete: taintLedger.isIncomplete(sessionId),
      },
    };
  }

  private noteRead(sessionId: string, read: Read | undefined): void {
    if (!read) return;
    const { exposure, policy } = this.daemon;
    for (const { surface, origin } of read.exposure) exposure.record(sessionId, surface, origin);
    noteTextsRead({ exposure, policy }, sessionId, read.texts.sources);
    if (read.texts.incomplete) policy.taintLedger.recordRead(sessionId, 'mcp', '', '', { isPartial: true });
  }
}
