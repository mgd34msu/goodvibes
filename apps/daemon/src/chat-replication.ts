/**
 * A chat that several of the user's machines have set up goes on wherever it is answered: each machine keeps what was
 * said in it last, and before a session takes a message of it, it gets what was said on the others. When a machine goes
 * away while it works on a reply, another one tells the chat.
 */
import { isInConversation, isWrittenByUser, writtenOf, type MessageRecord, type SessionEvent } from '@goodvibes/contracts';
import type { EventSink, SessionEngine } from '@goodvibes/kernel';
import type { ExposureTracker, PolicyGate } from '@goodvibes/policy';
import { z } from 'zod';
import { chatLine, type ChannelReplies, type Chat } from './channel-replies.ts';
import { digestOf, type ChatSharer } from './cluster-messages.ts';
import type { DaemonLiveServices } from './daemon-context.ts';
import { TakenOutMessages } from './taken-out-messages.ts';

const SAID_KIND = 'message.said';
const HEARD_KIND = 'message.heard';
const FORGET_KIND = 'message.forget';
const FORGOTTEN_KIND = 'message.forgotten';
const BEGUN_KIND = 'message.begun';
const TOLD_KIND = 'message.told';
export const BEGUN_SETTING = 'cluster.begunReplies';

/** So many messages of a chat are kept for the other machines. A session that has it goes on with all of its own. */
const KEPT_MESSAGES = 100;

const IdSchema = z.string().min(1).max(256);
const ReadFromSchema = z.array(z.object({ surface: z.string(), origin: z.string() }));
const SaidSchema = z.object({
  id: IdSchema,
  place: IdSchema,
  sender: z.string(),
  /** The machine it was said on; empty when it was read from the chat service. */
  nodeId: z.string(),
  /** Written in the chat, or in the app in the same session, or a reply, or what stands for the messages before it. */
  kind: z.enum(['chat', 'app', 'reply', 'summary']),
  text: z.string(),
  at: z.number(),
  /** What its session had read from outside by then. */
  readFrom: ReadFromSchema,
});
type Said = z.infer<typeof SaidSchema>;
const WRITTEN_BY: Readonly<Record<Said['kind'], Pick<MessageRecord, 'role' | 'isSummary'>>> = {
  chat: { role: 'user' },
  app: { role: 'user' },
  reply: { role: 'assistant' },
  summary: { role: 'system', isSummary: true },
};
const HeardSchema = z.object({ place: IdSchema, ids: z.array(IdSchema) });
const IdsSchema = z.array(IdSchema);
/** A reply a machine has begun, and the message it is to. `text`: what that message says, while it still waits in the queue of its session. */
const BegunSchema = z.array(z.object({
  id: IdSchema, place: IdSchema, sender: z.string(), goesOn: z.boolean(), text: z.string().optional(), isTold: z.boolean().optional(),
}));
type Begun = z.infer<typeof BegunSchema>;
const AllBegunSchema = z.record(z.string(), BegunSchema);

/** The user's other machines, as far as the chats go. */
export interface ChatMachines {
  readonly nodeId: string;
  nameOf(nodeId: string): string;
  /** All of them, there or not. */
  nodeIds(): readonly string[];
  /** The machines that have this chat too, there or not. */
  othersWith(place: string): readonly string[];
  /** The chats that machine has. */
  placesOf(nodeId: string): readonly string[];
  canReach(nodeId: string): boolean;
  hasEarlierVersion(nodeId: string): boolean;
  /** Whether this machine is the one that answers in this chat. */
  isFirst(place: string): boolean;
  /** Has a message answered by the machine that answers in its chat; the same one only once. */
  answer(message: { readonly place: string; readonly id: string; readonly sender: string; readonly content: string }): Promise<unknown>;
  /** Settles when there is a way to that machine, or it is clear that there is none. */
  lookFor(nodeId: string): Promise<void>;
  tellMachine(nodeId: string, kind: string, about: unknown): void;
}

export interface SharedChatsPort {
  readonly sink: EventSink;
  readonly engine: Pick<SessionEngine, 'addNote' | 'getSessionOverrides'>;
  readonly exposure: Pick<ExposureTracker, 'get' | 'record'>;
  readonly policy: Pick<PolicyGate, 'taintLedger'>;
  readonly live: Pick<DaemonLiveServices, 'channelManager'>;
  readonly replies: Pick<ChannelReplies, 'awaited' | 'onAwaitedChanged'>;
  readonly goesOnAfterRestart: () => boolean;
  /** Undefined while no group is there. */
  readonly machines: () => ChatMachines | undefined;
}

interface SaidRow {
  readonly id: string;
  readonly place: string;
  readonly sender: string;
  readonly node_id: string;
  readonly kind: string;
  readonly text: string;
  readonly at: number;
  readonly read_from: string;
  readonly is_summed_up: number;
}

/**
 * A message read from the chat service has no answer yet, as far as is known. In a session it goes by this id, so that it
 * is not taken for one that was given to the session to be answered.
 */
const readAs = (id: string): string => `read_${id}`;

/**
 * Of what a chat shows, the messages that another machine would begin with. The others put them in order by their time, and a reply
 * is made in the same moment as the message it answers, so each counts as written after the one before.
 */
function lastOf(shown: readonly MessageRecord[]): readonly MessageRecord[] {
  let at = 0;
  return shown.filter((m) => isInConversation(m) && m.content.trim() && m.deliveryState === 'sent' && !m.ownTurn && !m.happened).slice(-KEPT_MESSAGES).map((m) => {
    at = Math.max(at + 1, m.createdAt);
    return { ...m, createdAt: at };
  });
}

function asSaid(chat: Chat, { id, role, content, isSummary, createdAt: at }: MessageRecord): Pick<Said, 'id' | 'kind' | 'text' | 'at'> {
  const line = chatLine(chat, '');
  const isChat = content.startsWith(line);
  return {
    id, at,
    kind: isSummary ? 'summary' : role === 'assistant' ? 'reply' : isChat ? 'chat' : 'app',
    text: isChat ? content.slice(line.length) : content,
  };
}

const saidOf = ({ node_id, read_from, ...row }: SaidRow): Said => SaidSchema.parse({ ...row, nodeId: node_id, readFrom: JSON.parse(read_from) });

export class SharedChats implements ChatSharer {
  /** What each linked machine was told last of the replies begun here. */
  private readonly toldBegun = new Map<string, string>();
  /** The chats in which another machine answered while it could not be reached. */
  private readonly unread = new Set<string>();
  private begunElsewhere: Map<string, Begun> | undefined;
  /** The machines that are back with an earlier version: what they had begun is being answered, and then the rest is told. */
  private readonly wentBack = new Map<string, 'answering' | 'telling'>();
  /**
   * The replies a chat is being told of at this moment, each with all that the same text is about. It is stored once that is done, so that
   * nothing stays untold when GoodVibes ends meanwhile.
   */
  private readonly beingTold = new Map<string, ReadonlySet<string>>();
  /** What was said here and the other machines don't have yet. */
  private readonly toTell: Said[] = [];
  private readonly takenOut: TakenOutMessages;
  private hasStarted = false;
  private isAboutToTell = false;

  constructor(private readonly port: SharedChatsPort) {
    this.takenOut = new TakenOutMessages(port.sink, () => port.machines()?.nodeIds());
    port.sink.keepWithEvents((event, ifUndone) => {
      const { length } = this.toTell;
      try {
        this.keepSaid(event);
      } finally {
        if (this.toTell.length > length) ifUndone(() => { this.toTell.length = length; });
      }
    });
    port.sink.subscribe(({ event }) => this.follow(event));
    port.replies.onAwaitedChanged(() => {
      if (this.isAboutToTell) return;
      this.isAboutToTell = true;
      queueMicrotask(() => {
        this.isAboutToTell = false;
        this.tellBegun();
      });
    });
  }

  /** Every channel is there now, and so are the messages from before a restart. */
  start(): void {
    this.hasStarted = true;
    this.takenOut.start();
    this.tellTakenOut();
    for (const nodeId of [...this.begun().keys()]) void (this.port.machines()?.hasEarlierVersion(nodeId) ? this.isBackAsBefore(nodeId) : this.gone(nodeId));
  }

  /** There is a way to that machine, and it has said which chats it has. */
  met(nodeId: string): void {
    const machines = this.port.machines();
    if (!machines) return;
    // First of all, so that it doesn't tell this machine of them anew.
    this.tellTakenOut(nodeId);
    const theirs = machines.placesOf(nodeId);
    for (const { channelId, place } of this.chatsHere()) {
      if (!theirs.includes(place)) continue;
      this.keepEarlier(channelId, place);
      const ids = this.port.sink.db.query<{ id: string }, [string]>('SELECT id FROM daemon_shared_chats WHERE place = ?').all(place).map(({ id }) => id);
      machines.tellMachine(nodeId, HEARD_KIND, { place, ids });
    }
    this.toldBegun.delete(nodeId);
    this.tellBegunTo(machines, nodeId, this.begunHere());
  }

  /** The way to that machine is lost. */
  async gone(nodeId: string): Promise<void> {
    this.toldBegun.delete(nodeId);
    if (!this.begun().get(nodeId)?.some(({ isTold }) => !isTold)) return;
    await this.port.machines()?.lookFor(nodeId);
    await this.tellGone();
  }

  /**
   * That machine has an earlier version now, and with it the data from before its update. So it knows nothing of what it
   * had begun, and the messages are answered here.
   */
  async isBackAsBefore(nodeId: string): Promise<void> {
    const machines = this.port.machines();
    const begun = this.begun().get(nodeId);
    if (!machines || !begun || !this.hasStarted || this.wentBack.has(nodeId)) return;
    this.wentBack.set(nodeId, 'answering');
    const { db } = this.port.sink;
    const settled = (ids: ReadonlySet<string>): void => this.keepBegun(nodeId, (this.begun().get(nodeId) ?? []).filter(({ id }) => !ids.has(id)));
    try {
      const open = begun.filter(({ goesOn }) => goesOn).map(({ text, ...reply }) => ({
        ...reply, text: text ?? db.query<{ text: string }, [string]>('SELECT text FROM daemon_shared_chats WHERE id = ?').get(reply.id)?.text,
      }));
      // They come into the session here with their answer, and not as something that is being answered elsewhere.
      for (const { id, text } of open) if (text !== undefined) db.query('UPDATE daemon_shared_chats SET is_here = 1 WHERE id = ?').run(id);
      const what = `[${machines.nameOf(nodeId)} was at work on this before it went back to an earlier version of GoodVibes, and does not go on with it. It may be done in part there.]`;
      for (const { id, place, sender, text } of open) {
        if (text === undefined) continue;
        await machines.answer({ place, id: `again_${id}`, sender, content: `${what}\n\n${text}` });
        settled(new Set([id]));
      }
      // The rest can only be told. That a reply goes on there is no longer true, also where a chat is just hearing it.
      for (const { id, goesOn } of this.begun().get(nodeId) ?? []) if (goesOn) this.beingTold.delete(id);
      this.keepBegun(nodeId, (this.begun().get(nodeId) ?? []).map((reply) => (reply.goesOn ? { ...reply, isTold: false } : reply)));
      this.wentBack.set(nodeId, 'telling');
      await this.tellGone();
      settled(new Set(begun.map(({ id }) => id)));
    } catch {
      // GoodVibes ends, and goes on with this after the next start.
    } finally {
      this.wentBack.delete(nodeId);
    }
  }

  /** Another machine has answered a message of this chat and can't be asked what it said. */
  missed(place: string): void {
    this.unread.add(place);
  }

  receive(nodeId: string, kind: string, about: unknown): void {
    const machines = this.port.machines();
    if (!machines) return;
    const { db } = this.port.sink;
    switch (kind) {
      case SAID_KIND: {
        const said = SaidSchema.safeParse(about).data;
        // What was said here and is gone was deleted by the user.
        if (!said || said.nodeId === machines.nodeId || !this.chatsHere().some(({ place }) => place === said.place)) return;
        // Only the machine it was said on knows that it is back in the chat. Another one may not have heard yet that it was gone.
        if (said.nodeId === nodeId) this.takenOut.isBack(said.id);
        else if (this.takenOut.has(said.id)) return;
        this.insert(said, '', this.isKnown(said));
        return;
      }
      case HEARD_KIND: {
        const heard = HeardSchema.safeParse(about).data;
        if (!heard) return;
        const known = new Set(heard.ids);
        const rows = db.query<SaidRow, [string, string]>(
          "SELECT * FROM daemon_shared_chats WHERE place = ? AND node_id NOT IN ('', ?) ORDER BY at, id",
        ).all(heard.place, nodeId);
        for (const row of rows) if (!known.has(row.id)) machines.tellMachine(nodeId, SAID_KIND, saidOf(row));
        return;
      }
      case FORGET_KIND: {
        const ids = IdsSchema.safeParse(about).data;
        if (!ids) return;
        // What was said here goes only when it is taken out here.
        const drop = db.query('DELETE FROM daemon_shared_chats WHERE id = ? AND node_id <> ?');
        db.transaction(() => {
          this.takenOut.isTold(nodeId, ids);
          this.takenOut.add(ids.filter((id) => drop.run(id, machines.nodeId).changes > 0), nodeId);
        })();
        machines.tellMachine(nodeId, FORGOTTEN_KIND, ids);
        this.tellTakenOut();
        return;
      }
      case FORGOTTEN_KIND:
        this.takenOut.isTold(nodeId, IdsSchema.safeParse(about).data ?? []);
        return;
      case BEGUN_KIND: {
        const begun = BegunSchema.safeParse(about).data;
        if (!begun) return;
        const told = new Set(this.begun().get(nodeId)?.flatMap(({ id, isTold }) => (isTold ? [id] : [])));
        this.keepBegun(nodeId, begun.map((reply) => ({ ...reply, isTold: told.has(reply.id) })));
        return;
      }
      case TOLD_KIND: {
        const ids = new Set(IdsSchema.safeParse(about).data);
        for (const [at, begun] of this.begun()) {
          if (begun.some(({ id }) => ids.has(id))) this.keepBegun(at, begun.map((reply) => (ids.has(reply.id) ? { ...reply, isTold: true } : reply)));
        }
      }
    }
  }

  /**
   * Gives the session what was said in the chat on the other machines, before the message `messageId` of that chat goes
   * to it. Where no other machine could tell, that is asked of the chat service.
   */
  async bringUp(sessionId: string, chat: Chat, { isNew, messageId }: { readonly isNew: boolean; readonly messageId: string | undefined }): Promise<void> {
    const place = this.placeOf(chat.channelId);
    if (place === undefined) return;
    // Now it gets through to the chat, if it did not when the other machine went away.
    void this.tellGone();
    const { sink, engine, exposure, policy } = this.port;
    const { db } = sink;
    const isUnread = this.unread.delete(place)
      || (isNew && !db.query('SELECT 1 FROM daemon_shared_chats WHERE place = ? AND sender = ? LIMIT 1').get(place, chat.sender));
    if (isUnread && messageId !== undefined && this.port.machines()?.othersWith(place).length) await this.askService(chat, place, messageId);
    if (sink.isClosed()) return;
    const said = db.query<SaidRow, [string, string]>('SELECT * FROM daemon_shared_chats WHERE place = ? AND sender = ? AND is_here = 0 ORDER BY at, id')
      .all(place, chat.sender).map(saidOf).filter(({ id }) => id !== messageId);
    if (said.length === 0) return;
    const begunOn = new Map([...this.begun()].flatMap(([nodeId, begun]) => begun.map(({ id, goesOn }) => [id, this.saidOfBegun(nodeId, goesOn)] as const)));
    let at = db.query<{ at: number | null }, [string]>('SELECT MAX(created_at) AS at FROM messages WHERE session_id = ?').get(sessionId)?.at ?? 0;
    const bring = (id: string, who: Pick<MessageRecord, 'role' | 'isSummary'>, content: string, writtenAt: number): void => {
      at = Math.max(at, writtenAt);
      sink.commit(sink.asNewestMessage({ id, sessionId, ...who, content, deliveryState: 'sent', isFromElsewhere: true, createdAt: at, updatedAt: at }));
    };
    db.transaction(() => {
      engine.addNote({ sessionId, id: `chat_${said[0]!.id}`, tone: 'plain', text: this.whereSaid(said) });
      for (const { id, nodeId, kind, text, at: writtenAt } of said) {
        if (this.isInSession(id)) continue;
        bring(nodeId === '' ? readAs(id) : id, WRITTEN_BY[kind], kind === 'chat' ? chatLine(chat, text) : text, writtenAt);
        const begun = begunOn.get(id);
        if (begun !== undefined) bring(`${id}_begun`, WRITTEN_BY.reply, begun, writtenAt);
      }
      db.query('UPDATE daemon_shared_chats SET is_here = 1 WHERE place = ? AND sender = ?').run(place, chat.sender);
    })();
    for (const { surface, origin } of said.flatMap(({ readFrom }) => readFrom)) {
      exposure.record(sessionId, surface, origin);
      policy.taintLedger.recordRead(sessionId, surface, origin, '', { isPartial: true });
    }
  }

  private whereSaid(said: readonly Said[]): string {
    const names = [...new Set(said.map(({ nodeId }) => nodeId))].filter((nodeId) => nodeId !== '').map((nodeId) => this.nameOf(nodeId));
    const from = names.length > 0 ? `Said in this chat on ${names.join(' and ')}:` : 'Said in this chat before:';
    return said.length < KEPT_MESSAGES ? from : `${from} the last ${said.length} messages. The ones before are in the session there.`;
  }

  /** Stands in the session here for a reply that another machine has begun. */
  private saidOfBegun(nodeId: string, goesOn: boolean): string {
    return goesOn || this.port.machines()?.canReach(nodeId)
      ? `[${this.nameOf(nodeId)} is at work on this. It goes on there and is not begun again here.]`
      : `[${this.nameOf(nodeId)} went off while it was at work on this, and does not go on with it. It may be done in part there.]`;
  }

  private nameOf(nodeId: string): string {
    return this.port.machines()?.nameOf(nodeId) ?? 'another machine';
  }

  /** Keeps the last messages that the chat service knows and no session here has. */
  private async askService(chat: Chat, place: string, messageId: string): Promise<void> {
    const listed = await this.port.live.channelManager?.lastMessages(chat.channelId, chat.sender).catch(() => undefined);
    const { sink } = this.port;
    // What comes after this message is still on its way to a session.
    const until = listed?.findIndex(({ id }) => id === messageId) ?? -1;
    if (!listed || until < 0 || sink.isClosed()) return;
    const texts = sink.db.query<{ text: string }, [string, string]>('SELECT text FROM daemon_shared_chats WHERE place = ? AND sender = ?')
      .all(place, chat.sender).map(({ text }) => text);
    for (const { id, isReply, text, at } of listed.slice(0, until)) {
      // A long reply went out in several messages.
      const isKnown = this.isInSession(id) || (isReply && texts.some((known) => known.includes(text.trim())));
      this.insert({ id, place, sender: chat.sender, nodeId: '', kind: isReply ? 'reply' : 'chat', text, at, readFrom: [] }, '', isKnown);
    }
  }

  private keepSaid(event: SessionEvent): void {
    if (event.type === 'turn.started') this.keepAsked(event);
    else if (event.type === 'turn.completed') this.keepReply(event);
    else if (event.type === 'session.deleted') this.takeOut(event.sessionId, () => true);
    else if (event.type === 'session.rewound') this.keepShown(event.sessionId);
    else if (event.type === 'session.updated' && event.branchSwitched) {
      if (event.isShortened !== undefined) this.noteSummedUp(event.session.id);
      if (!event.isShortened) this.keepShown(event.session.id, this.sharedChatOf(event.session.id));
    } else if (event.type === 'message.upserted' && this.isIntoReply(event.message)) {
      const chat = this.sharedChatOf(event.message.sessionId);
      if (chat) this.keepWritten(chat, event.message);
    }
  }

  /** What has left the chat for a summary is in it still. */
  private noteSummedUp(sessionId: string): void {
    this.port.sink.db.query(`
      UPDATE daemon_shared_chats SET is_summed_up = id NOT IN (SELECT id FROM messages WHERE session_id = ?1) WHERE session_id = ?1
    `).run(sessionId);
  }

  /** What the chat doesn't show any more goes. `chat` when it may show something again that had gone. */
  private keepShown(sessionId: string, chat?: Chat & { readonly place: string }): void {
    const { sink } = this.port;
    if (!chat && !sink.db.query('SELECT 1 FROM daemon_shared_chats WHERE session_id = ? LIMIT 1').get(sessionId)) return;
    const shown = sink.listMessages(sessionId);
    const ids = new Set(shown.map(({ id }) => id));
    const hasSummary = shown.some(({ isSummary }) => isSummary);
    this.takeOut(sessionId, ({ id, is_summed_up }) => !ids.has(id) && !(hasSummary && is_summed_up));
    if (!chat) return;
    for (const message of lastOf(shown)) if (!message.isFromElsewhere) this.keep(chat, sessionId, asSaid(chat, message));
  }

  /** So that no session begins with these messages of this one, here or on another machine. */
  private takeOut(sessionId: string, isGone: (row: Pick<SaidRow, 'id' | 'is_summed_up'>) => boolean): void {
    const { db } = this.port.sink;
    const rows = db.query<Pick<SaidRow, 'id' | 'is_summed_up'>, [string]>('SELECT id, is_summed_up FROM daemon_shared_chats WHERE session_id = ?').all(sessionId);
    const ids = rows.filter(isGone).map(({ id }) => id);
    for (const id of ids) db.query('DELETE FROM daemon_shared_chats WHERE id = ?').run(id);
    this.takenOut.add(ids);
  }

  /** Tells this machine what was taken out, or all that are there, as far as each doesn't know it. */
  private tellTakenOut(nodeId?: string): void {
    const machines = this.port.machines();
    for (const other of nodeId === undefined ? machines?.nodeIds() ?? [] : [nodeId]) {
      const ids = machines?.canReach(other) ? this.takenOut.toTell(other) : [];
      if (ids.length > 0) machines?.tellMachine(other, FORGET_KIND, ids);
    }
  }

  /** What the user has written into a reply that goes on. */
  private isIntoReply({ sessionId, role, turnId }: MessageRecord): boolean {
    return role === 'user' && turnId !== undefined && this.port.sink.getSession(sessionId)?.activeTurnId === turnId;
  }

  private follow(event: SessionEvent): void {
    switch (event.type) {
      case 'turn.started':
      case 'turn.completed':
        this.tellSaid();
        return;
      case 'message.upserted':
        if (event.message.role === 'user') this.tellSaid();
        return;
      case 'queue.edited':
        this.tellBegun();
        return;
      case 'session.updated':
        if (!event.branchSwitched) return;
        this.tellTakenOut();
        this.tellSaid();
        return;
      case 'session.rewound':
      case 'session.deleted':
        this.tellTakenOut();
    }
  }

  private keepAsked({ sessionId, goesOnFrom, userMessageId }: Extract<SessionEvent, { type: 'turn.started' }>): void {
    const chat = this.sharedChatOf(sessionId);
    if (!chat) return;
    const { sink } = this.port;
    if (goesOnFrom !== undefined) this.keepParts(chat, sink.partsOfReply(sessionId, goesOnFrom));
    const message = sink.getMessage(userMessageId);
    if (message) this.keepWritten(chat, message);
  }

  private keepWritten(chat: Chat & { readonly place: string }, message: MessageRecord): void {
    if (isWrittenByUser(message)) this.keep(chat, message.sessionId, asSaid(chat, message));
  }

  private keepReply({ sessionId, turnId, assistantMessageId: id, content: text }: Extract<SessionEvent, { type: 'turn.completed' }>): void {
    const chat = this.sharedChatOf(sessionId);
    if (!chat) return;
    this.keepParts(chat, this.port.sink.partsOfReply(sessionId, turnId).filter((part) => part.id !== id));
    this.keep(chat, sessionId, { id, kind: 'reply', text, at: Date.now() });
  }

  private keepParts(chat: Chat & { readonly place: string }, parts: readonly MessageRecord[]): void {
    for (const part of parts) this.keep(chat, part.sessionId, { id: part.id, kind: 'reply', text: writtenOf(part), at: part.createdAt });
  }

  private keep(chat: Chat & { readonly place: string }, sessionId: string, message: Pick<Said, 'id' | 'kind' | 'text' | 'at'>): void {
    const machines = this.port.machines();
    if (!machines || !message.text.trim()) return;
    const readFrom = this.port.exposure.get(sessionId).map(({ surface, origin }) => ({ surface, origin }));
    const said: Said = { ...message, place: chat.place, sender: chat.sender, nodeId: machines.nodeId, readFrom };
    if (!this.insert(said, sessionId, true)) return;
    this.takenOut.isBack(said.id);
    this.toTell.push(said);
  }

  private tellSaid(): void {
    const machines = this.port.machines();
    for (const said of this.toTell.splice(0)) {
      for (const nodeId of machines?.othersWith(said.place) ?? []) if (machines?.canReach(nodeId)) machines.tellMachine(nodeId, SAID_KIND, said);
    }
  }

  /** What was said before another machine had this chat too. */
  private keepEarlier(channelId: string, place: string): void {
    const { sink, exposure, engine } = this.port;
    const machines = this.port.machines();
    if (!machines || sink.db.query('SELECT 1 FROM daemon_shared_chats WHERE place = ? LIMIT 1').get(place)) return;
    const bound = sink.db.query<{ session_id: string; sender_key: string | null }, [string]>(
      'SELECT session_id, sender_key FROM channel_session_bindings WHERE channel_id = ? ORDER BY created_at DESC',
    ).all(channelId);
    const senders = new Set<string>();
    for (const { session_id: sessionId, sender_key } of bound) {
      const sender = sender_key ?? '';
      const session = sink.getSession(sessionId);
      if (senders.has(sender) || !session || session.status === 'closed' || session.assistant || engine.getSessionOverrides(sessionId)?.turnInputParty?.party === 'other') continue;
      senders.add(sender);
      const readFrom = exposure.get(sessionId).map(({ surface, origin }) => ({ surface, origin }));
      for (const message of lastOf(sink.listMessages(sessionId))) {
        this.insert({ ...asSaid({ channelId, sender }, message), place, sender, nodeId: machines.nodeId, readFrom }, sessionId, true);
      }
    }
  }

  private insert({ id, place, sender, nodeId, kind, text, at, readFrom }: Said, sessionId: string, isHere: boolean): boolean {
    const { db } = this.port.sink;
    // What was only read from the chat service becomes that of the machine that answers it.
    const isNew = db.query(`
      INSERT INTO daemon_shared_chats (id, place, sender, node_id, session_id, kind, text, at, read_from, is_here)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (id) DO UPDATE SET node_id = excluded.node_id, session_id = excluded.session_id, read_from = excluded.read_from
      WHERE daemon_shared_chats.node_id = '' AND excluded.node_id <> ''
    `).run(id, place, sender, nodeId, sessionId, kind, text, at, JSON.stringify(readFrom), isHere ? 1 : 0).changes > 0;
    if (isNew) {
      db.query(`
        DELETE FROM daemon_shared_chats WHERE place = ?1 AND sender = ?2
        AND id NOT IN (SELECT id FROM daemon_shared_chats WHERE place = ?1 AND sender = ?2 ORDER BY at DESC, id DESC LIMIT ?3)
      `).run(place, sender, KEPT_MESSAGES);
    }
    return isNew;
  }

  /** A session here has it already, from the other machine or as the chat service had it. */
  private isKnown({ id, place, sender, kind, text }: Said): boolean {
    if (this.isInSession(id)) return true;
    return kind === 'reply' && this.port.sink.db.query<{ text: string }, [string, string]>(
      "SELECT text FROM daemon_shared_chats WHERE place = ? AND sender = ? AND node_id = '' AND kind = 'reply'",
    ).all(place, sender).some((known) => text.includes(known.text.trim()));
  }

  private isInSession(id: string): boolean {
    const { sink } = this.port;
    return sink.getMessage(id) !== undefined || sink.getMessage(readAs(id)) !== undefined;
  }

  /** The replies begun here that a chat waits for. */
  private begunHere(): Begun {
    const goesOn = this.port.goesOnAfterRestart();
    const { db } = this.port.sink;
    return this.port.replies.awaited().flatMap(({ sessionId, messageId: id, channelId, sender }) => {
      const place = this.placeOf(channelId);
      if (place === undefined || this.isAssistants(sessionId)) return [];
      const waiting = db.query<{ content: string }, [string]>('SELECT content FROM queued_messages WHERE id = ?').get(id)?.content;
      const line = chatLine({ channelId, sender }, '');
      return [{ id, place, sender, goesOn, ...(waiting === undefined ? {} : { text: waiting.startsWith(line) ? waiting.slice(line.length) : waiting }) }];
    });
  }

  private tellBegun(): void {
    const machines = this.port.sink.isClosed() ? undefined : this.port.machines();
    if (!machines) return;
    const begun = this.begunHere();
    const others = new Set(this.chatsHere().flatMap(({ place }) => machines.othersWith(place)));
    for (const nodeId of others) if (machines.canReach(nodeId)) this.tellBegunTo(machines, nodeId, begun);
  }

  private tellBegunTo(machines: ChatMachines, nodeId: string, all: Begun): void {
    const places = machines.placesOf(nodeId);
    const begun = all.filter(({ place }) => places.includes(place));
    const text = JSON.stringify(begun);
    if (this.toldBegun.get(nodeId) === text) return;
    this.toldBegun.set(nodeId, text);
    machines.tellMachine(nodeId, BEGUN_KIND, begun);
  }

  /** Tells the chats that wait for a reply of a machine that is gone, each once and by one of the machines that are left. */
  private async tellGone(): Promise<void> {
    const { channelManager } = this.port.live;
    // GoodVibes can have ended while that machine was looked for.
    const machines = this.port.sink.isClosed() ? undefined : this.port.machines();
    if (!machines || !channelManager) return;
    for (const nodeId of [...this.begun().keys()]) {
      for (const { channelId, place } of this.chatsHere()) {
        // As it is now: while a text to the chat before was on its way, that machine may have come back, or another round may have told this chat.
        const isBackAsBefore = this.wentBack.get(nodeId);
        if (isBackAsBefore === 'answering' || (machines.canReach(nodeId) && !isBackAsBefore)) break;
        const replies = (this.begun().get(nodeId) ?? []).filter((reply) => reply.place === place && !reply.isTold && !this.beingTold.has(reply.id));
        if (replies.length === 0 || !machines.isFirst(place)) continue;
        const ids = new Set(replies.map(({ id }) => id));
        for (const id of ids) this.beingTold.set(id, ids);
        const [name, here] = [machines.nameOf(nodeId), machines.nameOf(machines.nodeId)];
        const goesOn = `[GoodVibes] ${name} is at work on the reply, and ${here} can't reach it any more. The reply goes on as soon as ${name} is back. ${here} answers what you write until then.`;
        const isOver = `[GoodVibes] ${name} was at work on the reply, and ${here} can't reach it any more. Write your message again, and ${here} answers it.`;
        const text = isBackAsBefore
          ? `[GoodVibes] ${name} was at work on the reply before it went back to an earlier version, and does not go on with it. Write your message again.`
          : replies.some((reply) => reply.goesOn) ? goesOn : isOver;
        const sent = await channelManager.send(channelId, text, { skipDlq: true }).catch(() => undefined);
        // Where that is no longer true by now, the chat still has to hear what is.
        const told = [...ids].filter((id) => this.beingTold.get(id) === ids);
        for (const id of told) this.beingTold.delete(id);
        // GoodVibes has ended, and tells the rest after the next start.
        if (this.port.sink.isClosed()) return;
        // Without a connection of its own, this machine can't tell whether the other one is gone.
        if (told.length === 0 || (!sent?.delivered && sent?.triedAt === undefined)) continue;
        this.keepBegun(nodeId, (this.begun().get(nodeId) ?? []).map((reply) => (told.includes(reply.id) ? { ...reply, isTold: true } : reply)));
        for (const other of machines.othersWith(place)) if (machines.canReach(other)) machines.tellMachine(other, TOLD_KIND, told);
      }
    }
  }

  private begun(): ReadonlyMap<string, Begun> {
    return this.begunElsewhere ??= new Map(Object.entries(AllBegunSchema.safeParse(this.port.sink.getSetting<unknown>(BEGUN_SETTING, {})).data ?? {}));
  }

  private keepBegun(nodeId: string, begun: Begun): void {
    const all = new Map(this.begun());
    if (begun.length === 0 && !all.has(nodeId)) return;
    if (begun.length > 0) all.set(nodeId, begun);
    else all.delete(nodeId);
    this.begunElsewhere = all;
    this.port.sink.setSetting(BEGUN_SETTING, Object.fromEntries(all));
  }

  /** Its chat is whole on all machines, and it goes on with the messages of a machine that goes off. */
  private isAssistants(sessionId: string): boolean {
    return this.port.sink.getSession(sessionId)?.assistant === true;
  }

  /** The chat this session goes on in, when another machine has it too. What other people write stays here. */
  private sharedChatOf(sessionId: string): (Chat & { readonly place: string }) | undefined {
    const machines = this.port.machines();
    const bound = machines && this.port.sink.db.query<{ channelId: string; sender: string | null }, [string]>(
      'SELECT channel_id AS channelId, sender_key AS sender FROM channel_session_bindings WHERE session_id = ? ORDER BY created_at DESC LIMIT 1',
    ).get(sessionId);
    const place = bound ? this.placeOf(bound.channelId) : undefined;
    if (!bound || place === undefined || machines.othersWith(place).length === 0) return undefined;
    if (this.isAssistants(sessionId) || this.port.engine.getSessionOverrides(sessionId)?.turnInputParty?.party === 'other') return undefined;
    return { channelId: bound.channelId, sender: bound.sender ?? '', place };
  }

  private chatsHere(): readonly { readonly channelId: string; readonly place: string }[] {
    return (this.port.live.channelManager?.listening() ?? []).map(({ id, place }) => ({ channelId: id, place: digestOf(place) }));
  }

  private placeOf(channelId: string): string | undefined {
    return this.chatsHere().find((chat) => chat.channelId === channelId)?.place;
  }
}
