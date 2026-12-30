/**
 * The chat of an agent of the assistant stays on the machine that the agent works or worked on. The apps on the user's other
 * machines open it from there: this one passes on what an app does in it, and while apps have it open, that machine tells
 * what happens in it. Nothing of it is stored here.
 */
import { randomUUID } from 'node:crypto';
import { ASSISTANT_CHAT_ID, RefusedError, type EventEnvelope, type RpcCall, type RpcOutcome, type SessionDetailSnapshot, type SessionEvent, type SessionRecord } from '@goodvibes/contracts';
import { noSuchChat } from '@goodvibes/contracts/rpc-parts';
import { withTimesMoved } from '@goodvibes/kernel';
import type { ClusterService } from '@goodvibes/mod-cluster';
import { z } from 'zod';
import { asDone, DoneSchema, resultOf } from './assistant-machines.ts';
import { requestPrincipalStorage } from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import { askWhileThere, lookNow } from './mesh-asker.ts';
import { isRestrictedDevicePrincipal } from './principal-isolation.ts';

/** What an app does in a chat that it has open. */
const IN_CHAT: ReadonlySet<string> = new Set([
  'autonomy.get', 'autonomy.set', 'compaction.restore', 'compaction.snapshots', 'exposure.clear', 'exposure.list',
  'git.checkpoint.create', 'git.checkpoint.restore', 'knowledge.turnInjections', 'mcp.apps.callTool', 'mcp.apps.ofCall',
  'mcp.apps.readResource', 'mcp.apps.updateModelContext', 'memory.turnInjections', 'permissions.rules.add', 'permissions.setMode',
  'queue.delete', 'queue.edit', 'session.addFile', 'session.agentRuns', 'session.attachedPdf', 'session.attachedPicture',
  'session.branch.summarize', 'session.branch.switch', 'session.checkpoints', 'session.commands', 'session.compact',
  'session.contextEdit', 'session.contextUse', 'session.delete', 'session.detail', 'session.export', 'session.file', 'session.note',
  'session.reply', 'session.restoreCheckpoint', 'session.rewind', 'session.setOverrides', 'session.signal', 'session.tightenCeiling',
  'session.toolOutputs', 'session.tree', 'session.update', 'turn.ahead', 'turn.cancel', 'turn.outcome', 'turn.resend', 'turn.send',
  'turn.steer', 'usage.conversation',
]);
/** What makes something of the chat that belongs to the computer it is done on. */
const ONLY_THERE: ReadonlySet<string> = new Set([
  'drivers.mcp.choose', 'drivers.mcp.signIn', 'session.fork', 'session.handoff', 'session.handoff.save', 'session.workspace.attach',
  'session.workspace.detach',
]);
/** What the apps hear of a chat. What is asked in it comes to them with the cards of all machines. */
const OF_CHAT = /^(?:session|message|queue|turn|workflow|contract|checkpoints?)\./;
/** So many events of a chat wait at most until the other machine has those before them. Then it gets the next ones from the log. */
const MOST_WAITING = 64;

const CHAT_CALL = 'agent.chat';
const FOLLOW_CALL = 'agent.follow';
const NEWS_CALL = 'agent.news';

const id = z.string().min(1);
const isObject = (value: unknown): boolean => value !== null && typeof value === 'object';

const InChatSchema = z.object({
  sessionId: id,
  method: id,
  params: z.unknown(),
  /** The app's name for the call. A call that comes twice with it is done once. */
  key: z.string().optional(),
});
const FollowSchema = z.object({
  id,
  sessionId: id,
  /** The machine that asks. The call may come over another one. */
  to: id,
  /** The last event that is known there. Without it the apps are to load the chat anew. */
  after: z.number().int().positive().optional(),
  /** The chat was taken for one that can't be reached. */
  wasAway: z.boolean().optional(),
});
type Follow = z.infer<typeof FollowSchema>;
const NewsSchema = z.object({
  id,
  sessionId: id,
  session: z.custom<SessionRecord>(isObject).optional(),
  isAnew: z.boolean().optional(),
  events: z.array(z.object({ seq: z.number(), eventId: z.string(), ts: z.number(), event: z.custom<SessionEvent>(isObject) })),
});
type News = z.infer<typeof NewsSchema>;
const HeardSchema = z.object({
  /** No app has the chat open any more. */
  isOver: z.boolean().optional(),
});

interface Place {
  readonly nodeId: string;
  readonly name: string;
}

interface PlaceOfChat extends Place {
  /** By how much the clock here is ahead of the one there. */
  readonly ahead: number;
}

/** A chat on another machine that apps here have open. */
interface Followed extends Place {
  readonly id: string;
  /** The last event of that machine that the apps have. */
  after: number | undefined;
  /** As that machine has it. */
  record: SessionRecord | undefined;
  /** Set while that machine tells what happens in it. */
  stop?: AbortController | undefined;
  isAway: boolean;
  /** It was asked for once more right after it had ended, and has said nothing since. */
  isAskedAgain: boolean;
}

/** Somebody who hears what happens in a chat. */
interface Listener {
  readonly sessionId: string;
  readonly tell: (event: SessionEvent) => void;
}

export interface AgentChatsPort {
  /** Done with all rights; the machine that asks has looked who may. */
  invoke(method: string, params: unknown, key: string | undefined, signal: AbortSignal): Promise<RpcOutcome>;
  onlyReads(method: string): boolean;
  /** Gives an event to the apps with full rights, and `whenFull` to those that have too much to read. Returns to how many. */
  tellApps(event: SessionEvent, beside: { readonly eventId: string; readonly ts: number; readonly sessionId: string }, whenFull: SessionEvent | undefined): number;
}

const awayText = (name: string): string => `The chat of this agent is on ${name}, which can't be reached right now.`;
const isLinkLost = (err: unknown): boolean => err instanceof RefusedError && err.code === 'LINK_LOST';

export class AgentChats {
  private svc: ClusterService | undefined;
  private readonly stops: (() => void)[] = [];
  private readonly followed = new Map<string, Followed>();
  /** The calls on this machine with an agent on another one. */
  private readonly listeners = new Set<Listener>();
  /** The machines that hear of a chat here. */
  private readonly tellers = new Set<Listener>();

  constructor(
    private readonly daemon: Pick<DaemonContext, 'assistantMachines' | 'live' | 'sink'>,
    private readonly port: AgentChatsPort,
  ) {}

  connect(svc: ClusterService | null): void {
    for (const stop of this.stops.splice(0)) stop();
    this.svc = svc ?? undefined;
    if (svc) {
      const goOn = (): void => {
        for (const chat of this.followed.values()) chat.isAskedAgain = false;
        this.goOn();
      };
      this.stops.push(
        svc.calls.handle(CHAT_CALL, (raw, _from, signal) => this.doHere(InChatSchema.parse(raw), signal)),
        svc.calls.handle(FOLLOW_CALL, (raw, _from, signal) => this.tellOf(svc, FollowSchema.parse(raw), signal)),
        svc.calls.handle(NEWS_CALL, (raw) => Promise.resolve(this.hear(NewsSchema.parse(raw)))),
        svc.known.onWays(goOn),
        this.daemon.assistantMachines.onMove(goOn),
      );
    }
    this.goOn();
  }

  // ---------------------------------------------------------------------------
  // For the apps on this machine
  // ---------------------------------------------------------------------------

  /** The chat of this agent: on the first machine that has it and can be reached. */
  async find(agentId: string): Promise<{ readonly sessionId: string }> {
    const { live, sink } = this.daemon;
    if (sink.getSession(agentId)) return { sessionId: agentId };
    const chats = live.assistantAgents?.chatsOf(agentId) ?? [];
    const { svc } = this;
    const isHere = ({ nodeId }: Place): boolean => nodeId === svc?.group.nodeId;
    const isThere = (chat: Place): boolean => isHere(chat) || svc?.known.isAnswering(chat.nodeId) === true;
    // The link to one may just have been lost, or still be made after a start.
    if (svc && !chats.some(isThere)) await lookNow(svc, chats.map(({ nodeId }) => nodeId));
    const [first] = chats;
    if (!first) throw noSuchChat();
    const there = chats.find(isThere);
    if (!there) throw new RefusedError('LINK_LOST', awayText(first.name));
    return { sessionId: there.sessionId };
  }

  /** The other machine that has this chat, for those that may open it from here. */
  private machineOf(sessionId: string): PlaceOfChat | undefined {
    if (this.daemon.sink.getSession(sessionId) || isRestrictedDevicePrincipal(requestPrincipalStorage.getStore())) return undefined;
    return this.daemon.live.assistantAgents?.chatElsewhere(sessionId);
  }

  isElsewhere(sessionId: string): boolean {
    return this.machineOf(sessionId) !== undefined;
  }

  /** Hears what happens in a chat on another machine. Undefined when it is on none. */
  subscribe(sessionId: string, onEvent: (event: SessionEvent) => void): (() => void) | undefined {
    const at = this.machineOf(sessionId);
    if (!at) return undefined;
    const listener: Listener = { sessionId, tell: onEvent };
    this.listeners.add(listener);
    if (!this.followed.has(sessionId)) this.follow(sessionId, at, { after: undefined, record: undefined });
    return () => { this.listeners.delete(listener); };
  }

  /** What the machine says that has the chat a call is about. Undefined when that is this one, or nobody knows it. */
  answer(method: string, params: unknown, call: RpcCall, key: string | undefined): Promise<unknown> | undefined {
    if (!IN_CHAT.has(method) && !ONLY_THERE.has(method)) return undefined;
    const { sessionId } = params as { readonly sessionId?: unknown };
    const at = typeof sessionId === 'string' ? this.machineOf(sessionId) : undefined;
    if (!at || typeof sessionId !== 'string') return undefined;
    if (ONLY_THERE.has(method)) return Promise.reject(new Error(`This can only be done on ${at.name}, where this chat is.`));
    // Only a call whose signal somebody has asked for says that it can be stopped.
    return this.passOn(at, { sessionId, method, params, ...(key === undefined ? {} : { key }) }, call.signal);
  }

  private async passOn(at: PlaceOfChat, call: z.infer<typeof InChatSchema>, signal: AbortSignal | undefined): Promise<unknown> {
    const { sessionId, method } = call;
    const isWhole = method === 'session.detail' && (call.params as { readonly before?: unknown }).before === undefined;
    const answer = await this.ask(at, call, signal).catch((err: unknown) => {
      // An app that has asked for it gets it as soon as that machine can be reached.
      if (isWhole && isLinkLost(err)) this.follow(sessionId, at, { after: undefined, record: undefined });
      throw err;
    });
    // What a page of another program gets is none of ours.
    const result = withTimesMoved(resultOf(DoneSchema.parse(answer)), method.startsWith('mcp.') ? 0 : at.ahead);
    if (method !== 'session.detail') return this.shownIn(sessionId, result, at);
    const { programServers: _servers, programAccounts: _accounts, ...detail } = result as SessionDetailSnapshot;
    if (isWhole) this.follow(sessionId, at, { after: detail.cursor, record: detail.session });
    // The apps number everything by the events of this machine.
    return { ...detail, cursor: this.daemon.sink.getCurrentSeq(), session: this.shown(detail.session, at) } satisfies SessionDetailSnapshot;
  }

  private async ask(at: Place, call: z.infer<typeof InChatSchema>, signal: AbortSignal | undefined): Promise<unknown> {
    const { svc, daemon: { assistantMachines } } = this;
    const away = new RefusedError('LINK_LOST', awayText(at.name));
    if (!svc) throw away;
    const isThere = (): boolean => svc.known.isAnswering(at.nodeId);
    await lookNow(svc, [at.nodeId]);
    if (!isThere()) throw away;
    const { stream: _stream, ...params } = call.params as Readonly<Record<string, unknown>>;
    const ask = (): Promise<unknown> => askWhileThere(svc, assistantMachines, at.nodeId, CHAT_CALL, { ...call, params } satisfies z.infer<typeof InChatSchema>, signal);
    const isRead = this.port.onlyReads(call.method);
    try {
      return await ask().catch((err: unknown) => {
        if (isLinkLost(err) && (isRead || call.key !== undefined) && isThere()) return ask();
        throw err;
      });
    } catch (err) {
      if (!isLinkLost(err)) throw err;
      throw isRead ? away : new RefusedError('LINK_LOST', `The link to ${at.name} was lost while this was done there. Look whether it was, and try again if not.`);
    }
  }

  /** The chat as the apps here have it, among the agents of the assistant. Its project and its folders are on the other computer. */
  private shown(session: SessionRecord, { nodeId, name }: Place, isAway = false): SessionRecord {
    const { live, sink } = this.daemon;
    const { worktreePath: _path, workspaceRoots: _roots, parentSessionId: parent, ...rest } = session;
    return {
      ...rest,
      projectId: sink.getSession(ASSISTANT_CHAT_ID)?.projectId ?? session.projectId,
      agent: true,
      parentSessionId: parent !== undefined && live.assistantAgents?.chatElsewhere(parent) ? parent : ASSISTANT_CHAT_ID,
      ...(isAway ? { status: session.status === 'closed' ? 'closed' : 'idle', activeTurnId: null } : {}),
      machine: { nodeId, name, ...(isAway ? { isAway: true } : {}) },
    };
  }

  /** An answer that holds the chat itself. */
  private shownIn(sessionId: string, result: unknown, at: Place): unknown {
    if (!isObject(result)) return result;
    const answer = result as Readonly<Record<string, unknown>>;
    const isChat = (value: unknown): value is SessionRecord => isObject(value) && (value as Partial<SessionRecord>).id === sessionId && 'projectId' in (value as object);
    if (isChat(answer)) return this.shown(answer, at);
    return {
      ...answer,
      ...(isChat(answer['session']) ? { session: this.shown(answer['session'], at) } : {}),
      ...(typeof answer['cursor'] === 'number' ? { cursor: this.daemon.sink.getCurrentSeq() } : {}),
    };
  }

  // ---------------------------------------------------------------------------
  // What happens in it, while apps here have it open
  // ---------------------------------------------------------------------------

  private follow(sessionId: string, { nodeId, name }: Place, { after, record }: Pick<Followed, 'after' | 'record'>): void {
    const before = this.followed.get(sessionId);
    if (before?.stop) return;
    this.followed.set(sessionId, {
      id: randomUUID(), nodeId, name, after, record: record ?? before?.record, isAway: after === undefined, isAskedAgain: false,
    });
    this.goOn();
  }

  private goOn(): void {
    for (const [sessionId, chat] of this.followed) {
      if (chat.stop) continue;
      if (this.svc?.known.isAnswering(chat.nodeId)) void this.listen(this.svc, sessionId, chat);
      else this.showAway(sessionId, chat);
    }
  }

  private async listen(svc: ClusterService, sessionId: string, chat: Followed): Promise<void> {
    const { assistantMachines, live, sink } = this.daemon;
    const stop = new AbortController();
    chat.stop = stop;
    const { id: name, nodeId, after, isAway } = chat;
    const asked: Follow = { id: name, sessionId, to: svc.group.nodeId, ...(after ? { after } : {}), ...(isAway ? { wasAway: true } : {}) };
    const isGone = await askWhileThere(svc, assistantMachines, nodeId, FOLLOW_CALL, asked, stop.signal)
      .then(() => false, (err: unknown) => err instanceof RefusedError && err.code === 'SESSION_NOT_FOUND');
    chat.stop = undefined;
    if (this.followed.get(sessionId) !== chat || live.daemonStopped || sink.isClosed()) return;
    if (isGone) {
      this.followed.delete(sessionId);
      return;
    }
    if (this.svc?.known.isAnswering(nodeId) && chat.isAskedAgain) return;
    chat.isAskedAgain = true;
    this.goOn();
  }

  private showAway(sessionId: string, chat: Followed): void {
    if (chat.isAway || !chat.record || this.daemon.live.daemonStopped) return;
    chat.isAway = true;
    const isShown = this.port.tellApps(
      { type: 'session.updated', session: this.shown(chat.record, chat, true) }, { eventId: `away_${randomUUID()}`, ts: Date.now(), sessionId }, undefined,
    ) > 0;
    if (!isShown) this.followed.delete(sessionId);
  }

  private hear(news: News): z.infer<typeof HeardSchema> {
    const { id: name, sessionId } = news;
    const chat = this.followed.get(sessionId);
    if (chat?.id !== name) return { isOver: true };
    const { session, isAnew, events } = withTimesMoved(news, this.daemon.live.assistantAgents?.chatElsewhere(sessionId)?.ahead ?? 0);
    chat.isAskedAgain = false;
    let isHeard = true;
    const tell = (event: SessionEvent, eventId: string, ts: number): void => {
      const whenFull: SessionEvent | undefined = chat.record && { type: 'session.updated', session: this.shown(chat.record, chat), branchSwitched: true };
      isHeard = this.port.tellApps(event, { eventId, ts, sessionId }, whenFull) > 0;
      for (const listener of this.listeners) {
        if (listener.sessionId !== sessionId) continue;
        isHeard = true;
        listener.tell(event);
      }
    };
    if (session) {
      chat.record = session;
      chat.isAway = false;
      tell({ type: 'session.updated', session: this.shown(session, chat), ...(isAnew ? { branchSwitched: true } : {}) }, `now_${randomUUID()}`, Date.now());
    }
    for (const { seq, eventId, ts, event } of events) {
      if (seq > 0) chat.after = seq;
      if (event.type === 'session.updated' && event.session.id === sessionId) chat.record = event.session;
      tell('session' in event ? { ...event, session: this.shown(event.session, chat) } : event, eventId, ts);
      if (event.type === 'session.deleted') isHeard = false;
    }
    if (isHeard) return {};
    this.followed.delete(sessionId);
    return { isOver: true };
  }

  // ---------------------------------------------------------------------------
  // For the other machines
  // ---------------------------------------------------------------------------

  private async doHere({ sessionId, method, params, key }: z.infer<typeof InChatSchema>, signal: AbortSignal): Promise<z.infer<typeof DoneSchema>> {
    const { live, sink } = this.daemon;
    const wanted = params as Readonly<Record<string, unknown>>;
    if (!IN_CHAT.has(method) || wanted['sessionId'] !== sessionId) throw new Error(`"${method}" can't be done from another computer.`);
    const session = sink.getSession(sessionId);
    if (!session || !live.assistantAgents?.isChatOfAgent(sessionId)) throw noSuchChat();
    // The app only knows folders of its own computer.
    const folder = 'cwd' in wanted ? session.worktreePath ?? sink.getProject(session.projectId)?.path : undefined;
    return asDone(await this.port.invoke(method, folder === undefined ? wanted : { ...wanted, cwd: folder }, key, signal));
  }

  /** To be called with what the apps are told of a chat beside the events that are stored. */
  tell(event: SessionEvent): void {
    for (const { sessionId, tell } of this.tellers) if ('sessionId' in event && event.sessionId === sessionId) tell(event);
  }

  /** Tells another machine what happens in a chat here, until that one stops it or no app there has it open any more. */
  private tellOf(svc: ClusterService, { id: name, sessionId, to, after, wasAway }: Follow, signal: AbortSignal): Promise<Record<string, never>> {
    const { assistantMachines, live, sink } = this.daemon;
    const { hub } = live;
    if (!hub || !live.assistantAgents?.isChatOfAgent(sessionId)) throw noSuchChat();
    return new Promise((resolve, reject) => {
      const waiting: News['events'] = [];
      let isAnew = after === undefined;
      let isWanted = isAnew || wasAway === true;
      let isSending = false;
      const end = (err?: unknown): void => {
        this.tellers.delete(teller);
        signal.removeEventListener('abort', stop);
        feed.onClose();
        if (err === undefined) resolve({});
        else reject(err instanceof Error ? err : new Error(String(err)));
      };
      const stop = (): void => end();
      const send = async (): Promise<void> => {
        if (isSending) return;
        isSending = true;
        try {
          while (this.tellers.has(teller) && (isWanted || waiting.length > 0)) {
            // What happens at the same moment goes together.
            await new Promise<void>((resolveNow) => { setImmediate(resolveNow); });
            const session = isWanted ? sink.getSession(sessionId) : undefined;
            const news: News = { id: name, sessionId, ...(session ? { session } : {}), ...(isAnew ? { isAnew } : {}), events: waiting.splice(0) };
            isAnew = false;
            isWanted = false;
            const { isOver } = HeardSchema.parse(await askWhileThere(svc, assistantMachines, to, NEWS_CALL, news, signal));
            if (isOver) return end();
            feed.onRoom();
          }
        } catch (err) {
          end(err);
        } finally {
          isSending = false;
        }
      };
      const put = ({ seq, eventId, ts, event }: Pick<EventEnvelope, 'seq' | 'eventId' | 'ts' | 'event'>): void => {
        waiting.push({ seq, eventId, ts, event });
        void send();
      };
      const teller: Listener = { sessionId, tell: (event) => put({ seq: 0, eventId: `live_${randomUUID()}`, ts: Date.now(), event }) };
      this.tellers.add(teller);
      const feed = hub.attach({
        hasRoom: () => waiting.length < MOST_WAITING,
        loadsFilesLater: true,
        send: (frame) => {
          if (frame.kind === 'gap') {
            waiting.length = 0;
            isAnew = true;
            isWanted = true;
            void send();
          } else if (frame.kind === 'event') {
            const { envelope } = frame;
            const { event } = envelope;
            if (event.type === 'approval.requested' || event.type === 'approval.resolved') {
              // The card comes to them with all cards. That the chat waits for it, or goes on, they hear of here.
              const session = event.approval.sessionId === sessionId ? sink.getSession(sessionId) : undefined;
              if (session) put({ ...envelope, event: { type: 'session.updated', session } });
            } else if (OF_CHAT.test(event.type) && (envelope.sessionId === sessionId || ('session' in event && event.session.parentSessionId === sessionId))) put(envelope);
          }
          return true;
        },
        close: (why) => end(why === 'failed' ? new Error('What happens in this chat can\'t be told any more.') : undefined),
      });
      signal.addEventListener('abort', stop, { once: true });
      void feed.onMessage(JSON.stringify({ kind: 'subscribe', sinceSeq: after ?? sink.getCurrentSeq(), readReports: true }));
      if (isWanted) void send();
    });
  }
}
