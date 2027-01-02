/**
 * The chat of an agent of the assistant stays on the machine that the agent was started on. The apps on the user's other
 * machines open it from there: this one passes on what an app does in it, and while apps have it open, that machine tells
 * what happens in it. Nothing of it is stored here. An agent that works for that machine on yet another one has a chat there
 * too: an app that has the first one open goes on with this while the first can't be reached, and notices nothing of it.
 */
import { randomUUID } from 'node:crypto';
import { ASSISTANT_CHAT_ID, RefusedError, type EventEnvelope, type MessageRecord, type RpcCall, type RpcOutcome, type SessionDetailSnapshot, type SessionEvent, type SessionRecord } from '@goodvibes/contracts';
import { noSuchChat } from '@goodvibes/contracts/chunked-rpc';
import { withTimesMoved } from '@goodvibes/kernel';
import type { ClusterService } from '@goodvibes/mod-cluster';
import { z } from 'zod';
import type { ChatOfAgent } from './assistant-agents.ts';
import { asDone, DoneSchema, resultOf } from './assistant-machines.ts';
import { requestPrincipalStorage } from './auth-principals.ts';
import type { DaemonContext } from './daemon-context.ts';
import { askWhileThere, lookNow } from './mesh-request-client.ts';
import { isRestrictedDevicePrincipal } from './principal-isolation.ts';

/** What an app does in a chat that it has open. */
const IN_CHAT: ReadonlySet<string> = new Set([
  'agents.bringIn', 'autonomy.get', 'autonomy.set', 'compaction.restore', 'compaction.snapshots', 'exposure.clear', 'exposure.list',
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

const CHAT_CALL = 'agent.inChat';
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
  /** With `isAnew` the newest reply, for a call that has heard a part of it. */
  reply: z.custom<MessageRecord>(isObject).optional(),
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

/** A chat on another machine that apps here have open. */
interface Followed extends Place {
  readonly id: string;
  /** Its session there. */
  readonly chatId: string;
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
  /** Settles once all parts have been started here, or have failed. */
  whenStarted(): Promise<void>;
  /** Done with all rights; the machine that asks has looked who may. */
  invoke(method: string, params: unknown, key: string | undefined, signal: AbortSignal): Promise<RpcOutcome>;
  onlyReads(method: string): boolean;
  /** Gives an event to the apps with full rights, and `whenFull` to those that have too much to read. Returns to how many. */
  tellApps(event: SessionEvent, beside: { readonly eventId: string; readonly ts: number; readonly sessionId: string }, whenFull: SessionEvent | undefined): number;
}

/** The same with the chat called by another name, wherever it stands. */
function calledAs<T>(value: T, from: string, to: string): T {
  if (from === to || value === undefined) return value;
  return JSON.parse(JSON.stringify(value), (_key, one: unknown) => (one === from ? to : one)) as T;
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
        ...[CHAT_CALL, FOLLOW_CALL, NEWS_CALL].map((name) => svc.calls.handle(name, (raw, _from, signal) => this.doFor(svc, name, raw, signal))),
        svc.known.onWays(goOn),
        this.daemon.assistantMachines.onMove(goOn),
      );
    }
    this.goOn();
  }

  private doFor(svc: ClusterService, name: string, raw: unknown, signal: AbortSignal): Promise<unknown> {
    switch (name) {
      case CHAT_CALL: return this.doHere(InChatSchema.parse(raw), signal);
      case FOLLOW_CALL: return this.tellOf(svc, FollowSchema.parse(raw), signal);
      default: return Promise.resolve(this.hear(NewsSchema.parse(raw)));
    }
  }

  /** Asks another machine, or this one, which has a chat of its own of an agent that was started on another one. */
  private askAt(svc: ClusterService, nodeId: string, name: string, params: unknown, signal = new AbortController().signal): Promise<unknown> {
    return this.isHere(nodeId) ? this.doFor(svc, name, params, signal) : askWhileThere(svc, this.daemon.assistantMachines, nodeId, name, params, signal);
  }

  private isHere(nodeId: string): boolean {
    return nodeId === this.svc?.group.nodeId;
  }

  private isOn(nodeId: string): boolean {
    return this.isHere(nodeId) || this.svc?.known.isAnswering(nodeId) === true;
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
    const isThere = ({ nodeId }: Place): boolean => this.isOn(nodeId);
    // The link to one may just have been lost, or still be made after a start.
    if (svc && !chats.some(isThere)) await lookNow(svc, chats.map(({ nodeId }) => nodeId));
    const [first] = chats;
    if (!first) throw noSuchChat();
    const there = chats.find(isThere);
    if (!there) throw new RefusedError('LINK_LOST', awayText(first.name));
    return { sessionId: there.sessionId };
  }

  /** The other machine that has this chat, for those that may open it from here. */
  private machineOf(sessionId: string): ChatOfAgent | undefined {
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
    const chat = this.followed.get(sessionId);
    if (!chat) this.follow(sessionId, at, { after: undefined, record: undefined });
    else if (chat.record) {
      const event: SessionEvent = { type: 'session.updated', session: this.shown(chat.record, chat, chat.isAway) };
      queueMicrotask(() => { if (this.listeners.has(listener)) onEvent(event); });
    }
    return () => { this.listeners.delete(listener); };
  }

  /** What the machine says that has the chat a call is about. Undefined when that is this one, or nobody knows it. */
  answer(method: string, params: unknown, call: RpcCall, key: string | undefined): Promise<unknown> | undefined {
    if (!IN_CHAT.has(method) && !ONLY_THERE.has(method)) return undefined;
    const { sessionId } = params as { readonly sessionId?: unknown };
    const at = typeof sessionId === 'string' ? this.machineOf(sessionId) : undefined;
    if (!at || typeof sessionId !== 'string') return undefined;
    if (ONLY_THERE.has(method) && !this.isHere(at.nodeId)) return Promise.reject(new Error(`This can only be done on ${at.name}, where this chat is.`));
    // Only a call whose signal somebody has asked for says that it can be stopped.
    return this.passOn(at, { sessionId, method, params, ...(key === undefined ? {} : { key }) }, call.signal);
  }

  private async passOn(known: ChatOfAgent, call: z.infer<typeof InChatSchema>, signal: AbortSignal | undefined): Promise<unknown> {
    const { sessionId, method } = call;
    const { live: { assistantAgents }, sink } = this.daemon;
    const isWhole = method === 'session.detail' && (call.params as { readonly before?: unknown }).before === undefined;
    let at = known;
    // Its link may just have been lost, or still be made after a start.
    if (this.svc && assistantAgents && !this.isOn(at.nodeId)) {
      await lookNow(this.svc, assistantAgents.chatsOf(sessionId).map(({ nodeId }) => nodeId));
      at = assistantAgents.chatElsewhere(sessionId) ?? at;
    }
    if ((this.followed.get(sessionId)?.chatId ?? at.sessionId) !== at.sessionId) this.goOn();
    const answer = await this.ask(at, { ...call, sessionId: at.sessionId, params: calledAs(call.params, sessionId, at.sessionId) }, signal).catch((err: unknown) => {
      // An app that has asked for it gets it as soon as that machine can be reached.
      if (isWhole && isLinkLost(err)) this.follow(sessionId, at, { after: undefined, record: undefined });
      throw err;
    });
    // What a page of another program gets is none of ours.
    const result = calledAs(withTimesMoved(resultOf(DoneSchema.parse(answer)), method.startsWith('mcp.') ? 0 : at.ahead), at.sessionId, sessionId);
    if (method !== 'session.detail') return this.shownIn(sessionId, result, at);
    const { programServers: _servers, programAccounts: _accounts, ...detail } = result as SessionDetailSnapshot;
    if (isWhole) this.follow(sessionId, at, { after: detail.cursor, record: detail.session });
    // The apps number everything by the events of this machine.
    return { ...detail, cursor: sink.getCurrentSeq(), session: this.shown(detail.session, at) } satisfies SessionDetailSnapshot;
  }

  private async ask(at: Place, call: z.infer<typeof InChatSchema>, signal: AbortSignal | undefined): Promise<unknown> {
    const { svc } = this;
    const away = new RefusedError('LINK_LOST', awayText(at.name));
    const isThere = (): boolean => this.isOn(at.nodeId);
    if (!svc || !isThere()) throw away;
    const { stream: _stream, ...params } = call.params as Readonly<Record<string, unknown>>;
    const ask = (): Promise<unknown> => this.askAt(svc, at.nodeId, CHAT_CALL, { ...call, params } satisfies z.infer<typeof InChatSchema>, signal);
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

  private follow(sessionId: string, { nodeId, name, sessionId: chatId }: ChatOfAgent, { after, record }: Pick<Followed, 'after' | 'record'>): void {
    const before = this.followed.get(sessionId);
    if (before?.stop && before.chatId === chatId) return;
    this.followed.set(sessionId, {
      id: randomUUID(), nodeId, name, chatId, after, record: record ?? before?.record, isAway: after === undefined, isAskedAgain: false,
    });
    before?.stop?.abort();
    this.goOn();
  }

  private goOn(): void {
    for (const [sessionId, chat] of [...this.followed]) {
      const at = this.daemon.live.assistantAgents?.chatElsewhere(sessionId);
      // The apps load it anew from where it is now.
      if (at && at.sessionId !== chat.chatId && this.isOn(at.nodeId)) {
        this.follow(sessionId, at, { after: undefined, record: undefined });
        return;
      }
      if (chat.stop) continue;
      if (this.svc && this.isOn(chat.nodeId)) void this.listen(this.svc, sessionId, chat);
      else this.showAway(sessionId, chat);
    }
  }

  private async listen(svc: ClusterService, sessionId: string, chat: Followed): Promise<void> {
    const { live, sink } = this.daemon;
    const stop = new AbortController();
    chat.stop = stop;
    const { id: name, nodeId, chatId, after, isAway } = chat;
    const asked: Follow = { id: name, sessionId: chatId, to: svc.group.nodeId, ...(after ? { after } : {}), ...(isAway ? { wasAway: true } : {}) };
    const isGone = await this.askAt(svc, nodeId, FOLLOW_CALL, asked, stop.signal)
      .then(() => false, (err: unknown) => err instanceof RefusedError && err.code === 'SESSION_NOT_FOUND');
    chat.stop = undefined;
    if (this.followed.get(sessionId) !== chat || live.daemonStopped || sink.isClosed()) return;
    if (isGone) {
      this.followed.delete(sessionId);
      return;
    }
    if (this.isOn(nodeId) && chat.isAskedAgain) return;
    chat.isAskedAgain = true;
    this.goOn();
  }

  private showAway(sessionId: string, chat: Followed): void {
    if (chat.isAway || !chat.record || this.daemon.live.daemonStopped) return;
    chat.isAway = true;
    const isHeard = this.tellHere(sessionId, { type: 'session.updated', session: this.shown(chat.record, chat, true) }, { eventId: `away_${randomUUID()}`, ts: Date.now() });
    if (!isHeard) this.followed.delete(sessionId);
  }

  /** Gives it to the apps and to the calls in this chat. @returns whether there are any */
  private tellHere(sessionId: string, event: SessionEvent, beside: { readonly eventId: string; readonly ts: number }, whenFull?: SessionEvent): boolean {
    let isHeard = this.port.tellApps(event, { ...beside, sessionId }, whenFull) > 0;
    for (const listener of this.listeners) {
      if (listener.sessionId !== sessionId) continue;
      isHeard = true;
      listener.tell(event);
    }
    return isHeard;
  }

  private hear(news: News): z.infer<typeof HeardSchema> {
    const [sessionId, chat] = [...this.followed].find(([, { id: name }]) => name === news.id) ?? [];
    if (sessionId === undefined || !chat) return { isOver: true };
    const moved = withTimesMoved(news, this.daemon.live.assistantAgents?.chatElsewhere(sessionId)?.ahead ?? 0);
    const { session, isAnew, reply, events } = calledAs(moved, chat.chatId, sessionId);
    chat.isAskedAgain = false;
    let isHeard = true;
    const tell = (event: SessionEvent, eventId: string, ts: number): void => {
      const whenFull: SessionEvent | undefined = chat.record && { type: 'session.updated', session: this.shown(chat.record, chat), branchSwitched: true };
      isHeard = this.tellHere(sessionId, event, { eventId, ts }, whenFull);
    };
    if (session) {
      chat.record = session;
      chat.isAway = false;
      tell({ type: 'session.updated', session: this.shown(session, chat), ...(isAnew ? { branchSwitched: true } : {}) }, `now_${randomUUID()}`, Date.now());
    }
    if (reply) this.tellCalls(sessionId, reply);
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

  /** The apps load the chat anew, and the calls in it only have what they are told: how the newest reply stands. */
  private tellCalls(sessionId: string, message: MessageRecord): void {
    const { id: assistantMessageId, turnId, content, deliveryState } = message;
    const events: SessionEvent[] = [{ type: 'message.upserted', message }];
    if (turnId !== undefined) {
      const its = { sessionId, turnId, assistantMessageId };
      if (deliveryState === 'sent') events.push({ type: 'turn.completed', ...its, content });
      else if (deliveryState === 'cancelled') events.push({ type: 'turn.cancelled', ...its, partialContent: content });
      else if (deliveryState === 'failed') events.push({ type: 'turn.failed', ...its, error: '' });
    }
    for (const { sessionId: of, tell } of this.listeners) if (of === sessionId) for (const event of events) tell(event);
  }

  // ---------------------------------------------------------------------------
  // For the other machines
  // ---------------------------------------------------------------------------

  private async doHere({ sessionId, method, params, key }: z.infer<typeof InChatSchema>, signal: AbortSignal): Promise<z.infer<typeof DoneSchema>> {
    const { live, sink } = this.daemon;
    const wanted = params as Readonly<Record<string, unknown>>;
    if (!(IN_CHAT.has(method) || ONLY_THERE.has(method)) || wanted['sessionId'] !== sessionId) throw new Error(`"${method}" can't be done from another computer.`);
    if (!live.assistantAgents) await this.port.whenStarted();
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
  private async tellOf(svc: ClusterService, { id: name, sessionId, to, after, wasAway }: Follow, signal: AbortSignal): Promise<Record<string, never>> {
    const { live, sink } = this.daemon;
    if (!live.assistantAgents) await this.port.whenStarted();
    if (signal.aborted) return {};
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
            const reply = isAnew ? sink.lastMessage(sessionId, ({ role }) => role === 'assistant') : undefined;
            const news: News = {
              id: name, sessionId, ...(session ? { session } : {}), ...(isAnew ? { isAnew } : {}), ...(reply ? { reply } : {}), events: waiting.splice(0),
            };
            isAnew = false;
            isWanted = false;
            const { isOver } = HeardSchema.parse(await this.askAt(svc, to, NEWS_CALL, news, signal));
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
