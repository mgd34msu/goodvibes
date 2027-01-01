/**
 * What goes to a chat channel: the reply to each message that came from it, and what the agent says in that
 * session later by itself. What the user writes in the app is answered in the app.
 */
import { randomUUID } from 'node:crypto';
import { ASSISTANT_CHAT_ID, firstPart, shortTitle, unrefTimer, writtenOf, type Happened, type MessageRecord, type SessionEvent } from '@goodvibes/contracts';
import type { EventSink, IfUndone, SessionEngine } from '@goodvibes/kernel';
import { canBeStoredLater, NEXT_TRY_MS, RepeatedTrouble, StoreWhenPossible } from '@goodvibes/sandbox';
import type { DaemonLiveServices } from './daemon-context.ts';
import { instructionAfter } from './native-reply-options.ts';
import type { DaemonPluginHost } from './plugin-loader.ts';

export interface Chat {
  readonly channelId: string;
  readonly sender: string;
}

/** What is written in a chat, as its session gets it. */
export const chatLine = ({ channelId, sender }: Chat, text: string): string => `[Channel ${channelId} from ${sender}]: ${text}`;

/** A reply that ended before it was finished, and the message it was to. */
export interface CutOffReply {
  readonly to: MessageRecord;
  readonly reply: MessageRecord;
}

/** A chat in which a reply is said. */
interface ChatOfTurn extends Chat {
  /** Its messages that the reply is to; none when no message from there asked for it. */
  readonly messageIds: string[];
  /** When the first of them was written. */
  readonly since: number;
  /** The beginning of the message the reply is written in now, as far as the chat has it, or has nothing to do with it. */
  said: string;
  /** It hears only what the reply says to something that has happened since `since`. */
  readonly isForNews?: boolean | undefined;
}

interface ChatTurn {
  /** Where its reply is said: first in the chat that asked for it, or that the session goes on in. */
  chats: ChatOfTurn[];
  /** The message it is written in now. */
  writesIn: string;
  /** Nothing has been said yet to what was written last. */
  isAwaited: boolean;
  readonly calls: Set<string>;
}

const asChosen = (channelId: string): ChatOfTurn => ({ channelId, sender: '', messageIds: [], since: 0, said: '' });

/** Whether nobody has asked for the reply to this message. What only has the agent go on with a reply says nothing about that. */
const isFromNobody = (message: MessageRecord | undefined): boolean => (
  message?.ownTurn !== undefined || (message?.happened !== undefined && !message.happened.goesOn));

/** Stands in the place of a message for all that no message asked for. */
const LATER = '';

const PLUGIN = 'plugin:';
/** Stands before a chat that only linked machines have: they write what goes there. */
export const LINKED = 'linked:';

/** Has the linked machines write a text. It `stays` while the one that has the chat can't be reached. */
export interface LinkedChats {
  send(channelId: string, text: string, purchaseId: string | undefined): Promise<'done' | 'stays'>;
}

/** What one message to the channel of a plugin holds. Those of GoodVibes itself know what their service takes. */
const PLUGIN_MESSAGE_CHARS = 3_800;
const BEGINNING_CHARS = 60;

interface NewText extends Chat {
  readonly text: string;
  readonly sessionId: string;
  readonly turnId: string;
}

interface WaitingText extends NewText {
  readonly id: number;
  /** The same on all machines; null for one that a version up to 4.4.0, or a backup, has left. */
  readonly key: string | null;
  /** They go out in this order. */
  readonly at: number;
  /** Since when the beginning of it may have arrived. */
  readonly triedAt: number | null;
  /** What that beginning is found by when another machine sent it. */
  readonly foundBy: string | null;
  /** When it came here from the machine that was to send it, which may have done so since without being heard. */
  readonly fromMachineAt: number | null;
  /** It tells the chat that a message may be missing. */
  readonly isNotice: number;
  /** A version up to 4.4.0 was to send it: whether that one had noted that something was sent there since. */
  readonly earlierNoted: number | null;
}

/**
 * `later`: it can go out when there is something else to say. `stays`: GoodVibes ends, the channels are turned off, or
 * another machine sends it from now on.
 */
type Outcome = 'done' | 'later' | 'stays';

/** A text on its way. */
interface Going {
  readonly sessionId: string;
  readonly isToPlugin: boolean;
  readonly end: AbortController;
  readonly isOver: Promise<void>;
}

/** The assistant waits so long before it goes to another machine while a plugin sends something of it, as nothing can stop that. */
const PLUGIN_ANSWERS_WITHIN_MS = 4_000;

export class ChannelReplies {
  /** Those of the running turns that are said in a chat. */
  private readonly turns = new Map<string, ChatTurn>();
  /** Where the message is from that is being sent to a session right now. */
  private arriving: { readonly sessionId: string; readonly chats: readonly Chat[] } | undefined;
  /** Where the messages are from that are being given to a running reply, by their ids. */
  private readonly joining = new Map<string, Chat>();
  /** One text after the other in each channel. */
  private readonly sending = new Map<string, Promise<void>>();
  private readonly going = new Set<Going>();
  /** What could not be stored at once. Nothing more goes out before it is, or the same would be sent twice. */
  private readonly notes = new StoreWhenPossible('Noting what was said in your chats', () => this.sink.isClosed());
  private readonly trouble = new RepeatedTrouble('Sending to your chats');
  /** Channels that wait until something can be stored again. */
  private readonly waitingForRoom = new Set<string>();
  private hasStarted = false;
  private awaitedChanged: (() => void) | undefined;
  private linkedChats: LinkedChats | undefined;

  constructor(
    private readonly engine: SessionEngine,
    private readonly sink: EventSink,
    private readonly live: Pick<DaemonLiveServices, 'daemonStopped' | 'channelManager' | 'clusterService'>,
    private readonly pluginHost: Pick<DaemonPluginHost, 'sendChannelMessage'>,
    /** Whether the session's program still works on something after its reply. */
    private readonly hasWork: (sessionId: string) => boolean,
    /** The channels the user has chosen for what the assistant writes by itself, when this is its chat. */
    private readonly chosenFor: (sessionId: string, isUrgent: boolean) => readonly string[] = () => [],
    /** The chat of the assistant while it works on another machine, which says there what is to be said of it. */
    private readonly isShownOnly: (sessionId: string) => boolean = () => false,
    /** Settles once the machines that show the assistant's chat have it as it is now; undefined when there are none. */
    private readonly othersKnow: () => Promise<void> | undefined = () => undefined,
  ) {
    sink.keepWithEvents((event, ifUndone) => this.follow(event, ifUndone));
    engine.onLateReply(({ sessionId, turnId, text }) => this.notes.keep(() => {
      const chat = this.chatOf(sessionId, LATER);
      if (chat) this.say(chat, text, sessionId, turnId);
    }));
  }

  sendOver(linkedChats: LinkedChats): void {
    this.linkedChats = linkedChats;
  }

  /** The channels are there now. First goes what GoodVibes had no time to send before it ended. */
  start(): void {
    this.hasStarted = true;
    this.takeUp();
    this.sendWaiting();
  }

  /** This session was at work on another machine until now: what is still to be said of it is said from here. */
  takeOver(sessionId: string): void {
    this.takeUp(sessionId);
    this.sendWaiting();
  }

  /**
   * Another machine says from now on what is to be said of this session. Settles when nothing of it is on its way from
   * here any more, so that it is known what has arrived.
   */
  async letGo(sessionId: string): Promise<void> {
    await Promise.all([...this.going].map((text) => {
      if (text.sessionId !== sessionId) return undefined;
      text.end.abort();
      return text.isToPlugin
        ? Promise.race([text.isOver, new Promise<void>((resolve) => { unrefTimer(setTimeout(resolve, PLUGIN_ANSWERS_WITHIN_MS)); })]) : text.isOver;
    }));
  }

  /** What chats still wait for: in all sessions, or in this one. */
  private takeUp(only?: string): void {
    if (!this.hasStarted) return;
    const taken = new Set<string>();
    for (const { sessionId, messageId } of this.awaited()) {
      if (this.isShownOnly(sessionId) || (only !== undefined && only !== sessionId)) continue;
      const turnId = this.sink.getMessage(messageId)?.turnId;
      if (turnId === undefined || taken.has(turnId)) continue;
      taken.add(turnId);
      const chats = this.waitingFor(sessionId, turnId);
      const reply = this.cutOffIn(sessionId, turnId)?.reply;
      if (reply?.deliveryState === 'sent') {
        // It was finished, and GoodVibes ended before the chat's turn came.
        this.sink.db.transaction(() => {
          this.forgetAll(sessionId, chats);
          this.sayRest(chats, reply.content, sessionId, turnId);
        })();
      } else {
        // One that was still to begin when GoodVibes ended begins now.
        this.follows(sessionId, turnId, reply?.id ?? '', this.withChosen(sessionId, chats[0]?.messageIds[0] ?? messageId, chats));
      }
    }
  }

  /** The channels are there, at the start or turned on again: what waits for them is sent. */
  sendWaiting(): void {
    if (!this.hasStarted) return;
    this.keepTextsOfBackup();
    const waiting = this.sink.db.query<{ channelId: string }, []>('SELECT DISTINCT channel_id AS channelId FROM daemon_channel_texts WHERE from_backup = 0').all();
    for (const { channelId } of waiting) this.sendTexts(channelId);
  }

  /** The texts a backup brought here may have arrived since: they are kept where the user can send them again. */
  private keepTextsOfBackup(): void {
    const { channelManager } = this.live;
    const texts = this.sink.db.query<NewText & Pick<WaitingText, 'id' | 'isNotice'>, []>(`
      SELECT id, channel_id AS channelId, sender, session_id AS sessionId, turn_id AS turnId, text, is_notice AS isNotice
      FROM daemon_channel_texts WHERE from_backup = 1 ORDER BY at, id
    `).all();
    for (const { id, channelId, sessionId, text, isNotice } of texts) {
      const isPlugin = channelId.startsWith(PLUGIN);
      const isLinked = channelId.startsWith(LINKED);
      if (!isPlugin && !isLinked && !channelManager) continue;
      this.sink.db.transaction(() => {
        if (isNotice || isLinked) {
          // It was about a chat of the other installation, or of a machine that one was linked with.
        } else if (!isPlugin) {
          channelManager?.keepUndelivered(channelId, text, 'It was still to be sent when the backup was made, and may have arrived since.');
        } else if (this.sink.getSession(sessionId)) {
          this.engine.addNote({
            sessionId,
            id: `backup_text_${id}`,
            text: `This was still to be sent to ${channelId.slice(PLUGIN.length)} when the backup was made. It may have arrived since, so it was not sent again:\n\n${text}`,
            tone: 'plain',
          });
        }
        this.sink.db.query('DELETE FROM daemon_channel_texts WHERE id = ?').run(id);
      })();
    }
  }

  /** GoodVibes ends: when nothing is on its way any more. What still waits is sent after the next start. */
  async allSent(): Promise<void> {
    await this.live.channelManager?.stopSending();
    await Promise.all(this.sending.values());
  }

  /** What `send` sends to the session is answered in this chat, also when it has to wait there. */
  answerIn<T>(sessionId: string, chat: Chat | undefined, send: () => T): T {
    return this.answerInAll(sessionId, chat ? [chat] : [], send);
  }

  private answerInAll<T>(sessionId: string, chats: readonly Chat[], send: () => T): T {
    this.arriving = { sessionId, chats };
    try {
      return send();
    } finally {
      this.arriving = undefined;
    }
  }

  /** `put` gives a message from this chat to the reply that runs, and from there on the reply is said in the chat too. */
  async answerInRunning<T>(messageId: string, chat: Chat, put: () => Promise<T>): Promise<T> {
    this.joining.set(messageId, chat);
    try {
      return await put();
    } finally {
      this.joining.delete(messageId);
    }
  }

  /**
   * The agent has said something, and goes on with its work. What it says first to a message from a chat goes there now, and
   * not only with the end of the reply.
   */
  hasSpoken(sessionId: string, turnId: string): void {
    this.notes.keep(() => {
      const takeBack = this.asItIs(turnId);
      try {
        this.sayBeginning(sessionId, turnId);
      } catch (err) {
        takeBack();
        throw err;
      }
    });
  }

  /** Gives what brings back what is known here of a turn now. */
  private asItIs(turnId: string): () => void {
    const turn = this.turns.get(turnId);
    const before = turn && { ...turn, chats: turn.chats.map((chat) => ({ ...chat, messageIds: [...chat.messageIds] })) };
    return () => {
      if (before) this.turns.set(turnId, before);
      else this.turns.delete(turnId);
    };
  }

  private sayBeginning(sessionId: string, turnId: string): void {
    const turn = this.turns.get(turnId);
    const written = turn?.isAwaited ? this.sink.replySoFar(turn.writesIn) : undefined;
    if (!turn || !written?.content.trim()) return;
    const asked = turn.chats.filter(({ messageIds, isForNews, since }) => (messageIds.length > 0 || isForNews) && since <= written.createdAt);
    if (asked.length === 0) return;
    turn.isAwaited = false;
    this.sink.db.transaction(() => {
      this.sayRest(asked, written.content, sessionId, turnId);
      this.noteSaid(sessionId, asked, written.content);
    })();
    this.haveHeard(turn, written);
  }

  /** Those that are told only of what has happened have this message now, and the work the reply goes on with is nothing to them. */
  private haveHeard(turn: ChatTurn, { createdAt }: MessageRecord): void {
    turn.chats = turn.chats.filter(({ isForNews, since }) => !isForNews || since > createdAt);
  }

  /**
   * The session goes on by itself with what `send` sends: with a reply that was cut off, or else with what it
   * was last at work on. That is said where the reply was to be said, after what had been written of it.
   */
  goOn<T>(sessionId: string, cutOff: CutOffReply | undefined, send: () => T): T {
    if (cutOff) return this.answerInAll(sessionId, this.sink.db.transaction(() => this.sayCutOff(sessionId, cutOff))(), send);
    return this.answerIn(sessionId, this.chatOf(sessionId, LATER), send);
  }

  /** The channel of the chat this session, or the one that started it, goes on in; none when the user goes on in the app. */
  channelOf(sessionId: string): string | undefined {
    for (let at: string | undefined = sessionId; at; at = this.sink.getSession(at)?.parentSessionId) {
      const chat = this.chatOf(at, LATER);
      if (chat) return chat.channelId;
    }
    return undefined;
  }

  /** Whether what is said in this session by itself is said in a chat. */
  isInChat(sessionId: string): boolean {
    return this.chatOf(sessionId, LATER) !== undefined;
  }

  /** What GoodVibes has to say in this channel by itself. A question about a purchase goes out only while that one waits. */
  tell(channelId: string, text: string, purchaseId = ''): void {
    this.say({ channelId, sender: '' }, text, '', purchaseId);
  }

  /** What the assistant writes by itself in this session, for the channels the user has chosen for that. */
  tellOutside(sessionId: string, text: string, isUrgent: boolean): void {
    for (const channelId of this.chosenFor(sessionId, isUrgent)) this.notes.keep(() => this.say({ channelId, sender: '' }, text, sessionId, ''));
  }

  /**
   * These texts, which the assistant has written by itself, tell the same. So one of them goes out in each channel, and none
   * of those that still wait when another one has been sent there.
   */
  sayOnce(sessionId: string, texts: readonly string[]): void {
    const said = new Set(texts.map((text) => text.trim()));
    const { db } = this.sink;
    const waiting = db.query<{ id: number; channelId: string; text: string; triedAt: number | null }, [string]>(`
      SELECT id, channel_id AS channelId, text, tried_at AS triedAt FROM daemon_channel_texts
      WHERE session_id = ? AND turn_id = '' AND is_notice = 0 AND from_backup = 0 ORDER BY tried_at IS NULL, at, id
    `).all(sessionId).filter(({ text }) => said.has(text));
    for (const channelId of new Set(waiting.map((text) => text.channelId))) {
      const inIt = waiting.filter((text) => text.channelId === channelId);
      const needless = inIt.length < texts.length ? inIt : inIt.slice(1);
      for (const { id, triedAt } of needless) if (triedAt === null) db.query('DELETE FROM daemon_channel_texts WHERE id = ?').run(id);
    }
  }

  /** A message from this chat reaches no session: the chat is told why. */
  tellNotTaken(chat: Chat, why: string): void {
    this.say(chat, `[GoodVibes] ${why}`, '', '');
  }

  /** A message from this chat has reached its session without these files. */
  tellMissing(chat: Chat, missing: readonly string[]): void {
    this.notes.keep(() => this.tellNotTaken(chat, missing.join('\n')));
  }

  /** This reply was cut off by a restart and does not go on: the chats that wait for it are told. */
  tellCutOff(sessionId: string, turnId: string): void {
    const chats = this.waitingFor(sessionId, turnId);
    this.forgetAll(sessionId, chats);
    this.sayIn(chats, '[GoodVibes] A restart cut off the reply, and it goes on only when you write again.', sessionId, turnId);
  }

  /** The agent of this session waited for work in the background that is gone, and does not go on: the chat it goes on in is told. */
  tellWorkEnded(sessionId: string, turnId: string): void {
    const chat = this.chatOf(sessionId, LATER);
    if (chat) this.say(chat, "[GoodVibes] The agent's work in the background ended before it was done. Write again and the agent goes on.", sessionId, turnId);
  }

  /** Says what had been written of a reply that goes on now, and gives the chats it was to be said in. */
  private sayCutOff(sessionId: string, { to, reply }: CutOffReply): readonly Chat[] {
    const { turnId = reply.id } = reply;
    const asked = this.waitingFor(sessionId, turnId);
    this.forgetAll(sessionId, asked);
    const later = asked.length === 0 && isFromNobody(to) ? this.chatOf(sessionId, LATER) : undefined;
    const chats = later ? [{ ...asChosen(later.channelId), ...later }] : asked;
    this.sayRest(this.above(reply, this.withChosen(sessionId, to.id, chats)), reply.content, sessionId, turnId);
    return chats;
  }

  /** Those that had asked for the reply before this message of it was begun. */
  private above({ createdAt }: MessageRecord, chats: readonly ChatOfTurn[]): readonly ChatOfTurn[] {
    return chats.filter(({ since }) => since <= createdAt);
  }

  /** Where a reply is said: in these chats, and what the assistant answers to something that has happened also in the channels chosen for that. */
  private withChosen(sessionId: string, messageId: string, chats: readonly ChatOfTurn[]): ChatOfTurn[] {
    const happened = this.chosenFor(sessionId, true).length > 0 ? this.happenedBehind(sessionId, messageId) : undefined;
    const chosen = happened && !happened.isToldBefore ? this.chosenFor(sessionId, happened.needsUser === true) : [];
    return [...chats, ...chosen.filter((channelId) => !chats.some((chat) => chat.channelId === channelId)).map(asChosen)];
  }

  /** What has happened that this message tells of, or the one before it when it only has the agent go on. */
  private happenedBehind(sessionId: string, messageId: string): Happened | undefined {
    const goesOn = (id: string): boolean => {
      const message = this.sink.getMessage(id);
      return message?.ownTurn !== undefined || message?.happened?.goesOn === true;
    };
    if (!goesOn(messageId)) return this.sink.aboutMessage(messageId)?.happened;
    let isBefore = false;
    return this.sink.lastMessage(sessionId, ({ id, role }) => {
      if (id === messageId) isBefore = true;
      else if (isBefore && role === 'user') return !goesOn(id);
      return false;
    })?.happened;
  }

  private cutOffIn(sessionId: string, turnId: string): CutOffReply | undefined {
    const messages = this.sink.listMessages(sessionId).filter((message) => message.turnId === turnId);
    const to = messages.find((message) => message.role === 'user');
    const reply = messages.findLast((message) => message.role === 'assistant');
    return to && reply && { to, reply };
  }

  private follow(event: SessionEvent, ifUndone: IfUndone): void {
    switch (event.type) {
      case 'queue.enqueued':
        if (this.arriving?.sessionId !== event.item.sessionId) return;
        for (const chat of this.arriving.chats) this.expect(event.item.sessionId, event.item.id, chat);
        return;
      case 'queue.deleted':
        this.forget(event.sessionId, event.itemId);
        return;
      case 'turn.started':
        if (this.isShownOnly(event.sessionId)) return;
        ifUndone(this.asItIs(event.turnId));
        if (event.goesOnFrom !== undefined) ifUndone(this.asItIs(event.goesOnFrom));
        this.begin(event);
        return;
      case 'message.upserted':
        if (event.message.turnId === undefined || this.isShownOnly(event.message.sessionId)) return;
        ifUndone(this.asItIs(event.message.turnId));
        this.goesOn(event.message, event.message.turnId, ifUndone);
        return;
      case 'turn.tool_call': {
        const calls = this.turns.get(event.turnId)?.calls;
        const { callId } = event.tool;
        if (!calls || calls.has(callId)) return;
        ifUndone(this.asItIs(event.turnId));
        ifUndone(() => calls.delete(callId));
        calls.add(callId);
        this.sayBeginning(event.sessionId, event.turnId);
        return;
      }
      case 'turn.completed':
      case 'turn.failed':
      case 'turn.cancelled':
        if (this.isShownOnly(event.sessionId)) return;
        ifUndone(this.asItIs(event.turnId));
        this.sayEnd(event);
        return;
      case 'session.deleted':
        this.sink.db.query('DELETE FROM daemon_channel_replies WHERE session_id = ?').run(event.sessionId);
        this.awaitedChanged?.();
    }
  }

  private sayEnd(event: Extract<SessionEvent, { type: 'turn.completed' | 'turn.failed' | 'turn.cancelled' }>): void {
    const { sessionId, turnId } = event;
    if (event.type === 'turn.cancelled') {
      // A reply that is paused is said once it has gone on, also after a restart. So is one that another machine was at.
      if (event.isPaused || event.isCutOff) return;
      const chats = (this.end(event) ?? this.waitingFor(sessionId, turnId)).filter(({ messageIds }) => messageIds.length > 0);
      if (chats.length === 0) return;
      this.forgetAll(sessionId, chats);
      const instruction = instructionAfter(this.sink, event);
      if (instruction) for (const chat of chats) this.expect(sessionId, instruction.id, chat);
      else this.sayIn(chats, '[GoodVibes] The agent was stopped.', sessionId, turnId);
      return;
    }
    const chats = this.end(event);
    if (!chats) return;
    if (event.type === 'turn.completed') {
      this.sayRest(chats, event.content, sessionId, turnId);
      return;
    }
    const reason = event.error.trim();
    this.sayIn(chats, reason ? `[GoodVibes] The agent could not finish: ${shortTitle(reason, 400)}` : '[GoodVibes] The agent could not finish.', sessionId, turnId);
  }

  private begin({ sessionId, turnId, goesOnFrom, userMessageId: messageId, assistantMessageId }: Extract<SessionEvent, { type: 'turn.started' }>): void {
    const paused = goesOnFrom === undefined ? undefined : this.cutOffIn(sessionId, goesOnFrom);
    if (goesOnFrom !== undefined) this.turns.delete(goesOnFrom);
    const goesOnIn = paused ? this.sayCutOff(sessionId, paused) : [];
    const arriving = this.arriving?.sessionId === sessionId && this.arriving.chats.length > 0 ? this.arriving.chats
      : this.chatOf(sessionId, messageId) ? [] : goesOnIn;
    for (const chat of arriving) this.expect(sessionId, messageId, chat);
    const asked = this.waitingFor(sessionId, turnId);
    const newest = asked.at(-1);
    if (newest) {
      this.expect(sessionId, LATER, newest);
      this.follows(sessionId, turnId, assistantMessageId, this.withChosen(sessionId, messageId, asked));
      return;
    }
    const chat = this.chatOf(sessionId, LATER);
    const isNobodys = isFromNobody(this.sink.getMessage(messageId));
    const chats = this.withChosen(sessionId, messageId, isNobodys && chat ? [{ ...asChosen(chat.channelId), ...chat }] : []);
    if (chats.length > 0) this.follows(sessionId, turnId, assistantMessageId, chats);
    if (isNobodys || chats.length > 0 || !chat) return;
    // The user goes on in the app. What the chat asked for and is still at work is told there all the same, but
    // nothing more is said to someone else.
    const isOthers = this.engine.getSessionOverrides(sessionId)?.turnInputParty?.party === 'other';
    if (isOthers || !this.hasWork(sessionId)) this.forget(sessionId, LATER);
  }

  private follows(sessionId: string, turnId: string, writesIn: string, chats: ChatOfTurn[]): ChatTurn {
    const calls = new Set(this.sink.callsOfTurn(sessionId, turnId).map(({ callId }) => callId));
    const turn: ChatTurn = { chats, writesIn, isAwaited: chats.every(({ said }) => said === ''), calls };
    this.turns.set(turnId, turn);
    return turn;
  }

  /** Something was written into a reply, or the reply goes on below that in a message of its own. */
  private goesOn(message: MessageRecord, turnId: string, ifUndone: IfUndone): void {
    const { id, sessionId, role, deliveryState } = message;
    const from = role === 'user' ? this.joining.get(id) : undefined;
    if (from) {
      ifUndone(() => this.joining.set(id, from));
      this.join(from, message, turnId);
      return;
    }
    if (message.happened) {
      this.tellsOf(message, turnId);
      return;
    }
    const turn = this.turns.get(turnId);
    if (role !== 'assistant' || deliveryState !== 'streaming' || !turn || turn.writesIn === id) return;
    const above = this.sink.getMessage(turn.writesIn);
    if (above) {
      const chats = this.above(above, turn.chats);
      this.sayRest(chats, writtenOf(above), sessionId, turnId);
      if (above.deliveryState === 'failed') {
        const reason = shortTitle(above.error ?? '', 400);
        this.sayIn(chats, `[GoodVibes] No answer came from the model${reason ? `: ${reason}` : '.'}\nWhat the agent has begun goes on.`, sessionId, turnId);
      }
      this.haveHeard(turn, above);
    }
    turn.writesIn = id;
    turn.isAwaited = true;
    this.noteSaid(sessionId, turn.chats, '');
  }

  /** The chat has written something into a reply, and hears from there on what it says. */
  private join(chat: Chat, { id, sessionId, createdAt }: MessageRecord, turnId: string): void {
    this.joining.delete(id);
    const turn = this.turns.get(turnId) ?? this.follows(sessionId, turnId, this.sink.replyOfTurn(sessionId, turnId)?.id ?? '', []);
    turn.chats = turn.chats.filter(({ channelId, isForNews }) => !isForNews || channelId !== chat.channelId);
    const known = turn.chats.find(({ channelId }) => channelId === chat.channelId);
    const said = known ? known.said : this.sink.replySoFar(turn.writesIn)?.content ?? '';
    this.expect(sessionId, LATER, chat);
    this.expect(sessionId, id, chat, said);
    if (known) known.messageIds.push(id);
    else turn.chats.push({ ...chat, messageIds: [id], since: createdAt, said });
  }

  /** The assistant was told of this while it writes a reply, and what it says to that goes where it would without one. */
  private tellsOf({ id, sessionId, createdAt }: MessageRecord, turnId: string): void {
    const reply = this.sink.replyOfTurn(sessionId, turnId);
    // One that begins with it is looked at when it begins.
    if (!reply || reply.parentId === id) return;
    const goesOnIn = this.chatOf(sessionId, LATER);
    const hearing = this.withChosen(sessionId, id, goesOnIn ? [{ ...asChosen(goesOnIn.channelId), ...goesOnIn }] : []);
    if (hearing.length === 0) return;
    const turn = this.turns.get(turnId) ?? this.follows(sessionId, turnId, reply.id, []);
    const said = this.sink.replySoFar(reply.id)?.content ?? '';
    for (const chat of hearing) {
      const hearsIt = turn.chats.some(({ channelId, isForNews, since }) => channelId === chat.channelId && (!isForNews || since > reply.createdAt));
      if (!hearsIt) turn.chats.push({ ...chat, since: createdAt, said, isForNews: true });
    }
  }

  /** The turn is over. Gives the chats that hear of it. */
  private end({ sessionId, turnId }: { readonly sessionId: string; readonly turnId: string }): readonly ChatOfTurn[] | undefined {
    const turn = this.turns.get(turnId);
    if (!turn) return undefined;
    this.turns.delete(turnId);
    this.forgetAll(sessionId, turn.chats);
    return turn.chats;
  }

  private chatOf(sessionId: string, messageId: string): Chat | undefined {
    return this.sink.db.query<Chat, [string, string]>(
      'SELECT channel_id AS channelId, sender FROM daemon_channel_replies WHERE session_id = ? AND message_id = ?',
    ).get(sessionId, messageId) ?? undefined;
  }

  /** The chats whose messages the reply of a turn is to, the first one first. */
  private waitingFor(sessionId: string, turnId: string): ChatOfTurn[] {
    const rows = this.sink.db.query<Chat & { readonly messageId: string; readonly since: number; readonly said: string }, [string, string]>(`
      SELECT asked.channel_id AS channelId, asked.sender, asked.message_id AS messageId, messages.created_at AS since, asked.said
      FROM daemon_channel_replies AS asked JOIN messages ON messages.id = asked.message_id
      WHERE asked.session_id = ? AND messages.turn_id = ? ORDER BY messages.created_at, messages.rowid
    `).all(sessionId, turnId);
    const chats = new Map<string, ChatOfTurn>();
    for (const { messageId, ...chat } of rows) {
      const known = chats.get(chat.channelId);
      if (known) known.messageIds.push(messageId);
      else chats.set(chat.channelId, { ...chat, messageIds: [messageId] });
    }
    return [...chats.values()];
  }

  /** The messages that chats wait for a reply to. */
  awaited(): readonly (Chat & { readonly sessionId: string; readonly messageId: string })[] {
    return this.sink.db.query<Chat & { readonly sessionId: string; readonly messageId: string }, []>(
      "SELECT session_id AS sessionId, message_id AS messageId, channel_id AS channelId, sender FROM daemon_channel_replies WHERE message_id <> ''",
    ).all();
  }

  onAwaitedChanged(listener: () => void): void {
    this.awaitedChanged = listener;
  }

  /** Several chats can wait for the reply to one message, but a session goes on in one. */
  private expect(sessionId: string, messageId: string, { channelId, sender }: Chat, said = ''): void {
    if (messageId === LATER) this.forget(sessionId, LATER);
    this.sink.db.query('INSERT OR REPLACE INTO daemon_channel_replies (session_id, message_id, channel_id, sender, said) VALUES (?, ?, ?, ?, ?)')
      .run(sessionId, messageId, channelId, sender, said);
    if (messageId !== LATER) this.awaitedChanged?.();
  }

  private forget(sessionId: string, messageId: string): void {
    this.sink.db.query('DELETE FROM daemon_channel_replies WHERE session_id = ? AND message_id = ?').run(sessionId, messageId);
    if (messageId !== LATER) this.awaitedChanged?.();
  }

  private forgetAll(sessionId: string, chats: readonly ChatOfTurn[]): void {
    for (const messageId of new Set(chats.flatMap(({ messageIds }) => messageIds))) this.forget(sessionId, messageId);
  }

  /** So much of the message that the reply is written in now these chats have. */
  private noteSaid(sessionId: string, chats: readonly ChatOfTurn[], said: string): void {
    for (const chat of chats) {
      if (chat.said === said) continue;
      chat.said = said;
      for (const messageId of chat.messageIds) {
        this.sink.db.query('UPDATE daemon_channel_replies SET said = ? WHERE session_id = ? AND message_id = ? AND channel_id = ?')
          .run(said, sessionId, messageId, chat.channelId);
      }
    }
  }

  private sayIn(chats: readonly Chat[], text: string, sessionId: string, turnId: string): void {
    for (const chat of chats) this.say(chat, text, sessionId, turnId);
  }

  /** Says what the chats don't have yet of the message that the reply is written in now. */
  private sayRest(chats: readonly ChatOfTurn[], written: string, sessionId: string, turnId: string): void {
    for (const chat of chats) this.say(chat, written.startsWith(chat.said) ? written.slice(chat.said.length) : written, sessionId, turnId);
  }

  private say({ channelId, sender }: Chat, text: string, sessionId: string, turnId: string): void {
    const said = text.trim();
    if (!said || this.sink.isClosed()) return;
    this.keep({ channelId, sender, sessionId, turnId, text: said });
    this.sendTexts(channelId);
  }

  private keep({ channelId, sender, sessionId, turnId, text }: NewText, isNotice = false): void {
    this.sink.db.query(`
      INSERT INTO daemon_channel_texts (channel_id, sender, session_id, turn_id, text, is_notice, key, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, MAX(?, (SELECT COALESCE(MAX(at), 0) + 1 FROM daemon_channel_texts)))
    `).run(channelId, sender, sessionId, turnId, text, isNotice ? 1 : 0, randomUUID(), Date.now());
  }

  /** Sends what waits for this channel. */
  sendTexts(channelId: string): void {
    if (!this.hasStarted || this.sending.has(channelId)) return;
    this.sending.set(channelId, Promise.resolve().then(() => this.sendAll(channelId)));
  }

  private async sendAll(channelId: string): Promise<void> {
    let after: Pick<WaitingText, 'at' | 'id'> = { at: 0, id: 0 };
    try {
      while (this.notes.storeAll()) {
        const text = this.nextText(channelId, after);
        if (!text) return;
        if (text.earlierNoted !== null) {
          if (await this.settleEarlier(channelId)) continue;
          return;
        }
        const outcome = await this.sendNext(text);
        this.trouble.wentWell();
        // One that another machine sends from now on isn't among those that come next.
        if (this.sink.isClosed() || (outcome === 'stays' && !this.isShownOnly(text.sessionId))) return;
        if (outcome === 'later') after = text;
      }
      this.sendAgain(channelId);
    } catch (err) {
      if (!canBeStoredLater(err)) throw err;
      this.trouble.failed(err);
      this.sendAgain(channelId);
    } finally {
      this.sending.delete(channelId);
    }
  }

  private sendAgain(channelId: string): void {
    if (this.waitingForRoom.has(channelId)) return;
    this.waitingForRoom.add(channelId);
    unrefTimer(setTimeout(() => {
      this.waitingForRoom.delete(channelId);
      if (!this.sink.isClosed()) this.sendTexts(channelId);
    }, NEXT_TRY_MS));
  }

  private async sendNext(text: WaitingText): Promise<Outcome> {
    const { id, channelId, sessionId } = text;
    const isToPlugin = channelId.startsWith(PLUGIN);
    const { promise: isOver, resolve } = Promise.withResolvers<void>();
    const going: Going = { sessionId, isToPlugin, end: new AbortController(), isOver };
    this.going.add(going);
    try {
      const outcome = isToPlugin ? await this.sendToPlugin(text)
        : channelId.startsWith(LINKED) ? await this.sendToLinked(text) : await this.sendToChannel(text, going.end.signal);
      if (outcome === 'done' && !this.sink.isClosed()) {
        this.notes.keep(() => this.sink.db.query('DELETE FROM daemon_channel_texts WHERE id = ?').run(id));
        void this.tellOthers(sessionId);
      }
      return outcome;
    } finally {
      this.going.delete(going);
      resolve();
    }
  }

  /**
   * The last replies of a version up to 4.4.0: the chat shows which of them it has. The others go out now. Where it
   * can't be asked, one that may be missing is kept in the app, and nothing is said in the chat. False when GoodVibes
   * ends before that.
   */
  private async settleEarlier(channelId: string): Promise<boolean> {
    const { channelManager } = this.live;
    // After an update that was undone and made again, what was still to be sent then waits here as well.
    this.sink.db.query(`
      DELETE FROM daemon_channel_texts AS found WHERE channel_id = ? AND earlier_noted IS NOT NULL AND EXISTS (
        SELECT 1 FROM daemon_channel_texts WHERE session_id = found.session_id AND turn_id = found.turn_id AND earlier_noted IS NULL
      )
    `).run(channelId);
    const texts = this.sink.db.query<Pick<WaitingText, 'id' | 'text' | 'triedAt' | 'earlierNoted'>, [string]>(`
      SELECT id, text, tried_at AS triedAt, earlier_noted AS earlierNoted
      FROM daemon_channel_texts WHERE channel_id = ? AND earlier_noted IS NOT NULL AND from_backup = 0 ORDER BY id
    `).all(channelId);
    if (texts.length === 0) return true;
    const areThere = await channelManager?.whichSaid(channelId, texts.map(({ text }) => text), texts[0]?.triedAt ?? 0);
    if (!channelManager || this.live.channelManager !== channelManager || this.live.daemonStopped || this.sink.isClosed()) return false;
    this.sink.db.transaction(() => {
      texts.forEach(({ id, text, earlierNoted }, at) => {
        if (areThere?.[at] === false) {
          this.sink.db.query('UPDATE daemon_channel_texts SET tried_at = NULL, earlier_noted = NULL WHERE id = ?').run(id);
          return;
        }
        if (areThere?.[at] === undefined && !earlierNoted) channelManager.keepUndelivered(channelId, text, 'GoodVibes ended for an update before it knew whether this had arrived.');
        this.sink.db.query('DELETE FROM daemon_channel_texts WHERE id = ?').run(id);
      });
    })();
    return true;
  }

  /** Those of the assistant's chat go out from the machine it works on. */
  private nextText(channelId: string, after: Pick<WaitingText, 'at' | 'id'>): WaitingText | undefined {
    if (this.live.daemonStopped || this.sink.isClosed()) return undefined;
    return this.sink.db.query<WaitingText, [string, number, number, string | null]>(`
      SELECT id, channel_id AS channelId, sender, session_id AS sessionId, turn_id AS turnId, text, key, at, tried_at AS triedAt,
        found_by AS foundBy, from_machine_at AS fromMachineAt, is_notice AS isNotice, earlier_noted AS earlierNoted
      FROM daemon_channel_texts WHERE channel_id = ? AND (at, id) > (?, ?) AND from_backup = 0 AND session_id IS NOT ? ORDER BY at, id LIMIT 1
    `).get(channelId, after.at, after.id, this.isShownOnly(ASSISTANT_CHAT_ID) ? ASSISTANT_CHAT_ID : null) ?? undefined;
  }

  private keepRest(id: number, rest: string, triedAt: number | undefined, foundBy?: string | undefined): void {
    if (this.sink.isClosed()) return;
    this.sink.db.query('UPDATE daemon_channel_texts SET text = ?, tried_at = ?, found_by = ?, from_machine_at = NULL WHERE id = ?')
      .run(rest, triedAt ?? null, foundBy ?? null, id);
  }

  /** The machine that takes the assistant over knows by this whether a text has gone out, and what may have arrived of it. */
  private tellOthers(sessionId: string): Promise<void> | undefined {
    return sessionId === ASSISTANT_CHAT_ID ? this.othersKnow() : undefined;
  }

  /** What a channel does not take is kept there among the messages that did not arrive. */
  private async sendToChannel(
    { id, key, text, channelId, sessionId, turnId, triedAt, foundBy, fromMachineAt, isNotice }: WaitingText, end: AbortSignal,
  ): Promise<Outcome> {
    const { channelManager } = this.live;
    if (!channelManager) return 'stays';
    if (channelManager.getProfile(channelId)?.enabled === false) {
      if (!isNotice) channelManager.keepUndelivered(channelId, text, 'The channel was turned off.');
      return 'done';
    }
    let isTried = triedAt !== null;
    const sent = await channelManager.send(channelId, text, {
      // GoodVibes may end between the service taking a message and the note of that here.
      onceId: JSON.stringify([key ?? id, sessionId, turnId]),
      triedAt: triedAt ?? fromMachineAt ?? undefined,
      foundBy: foundBy ?? undefined,
      // The machine it comes from says before it sends one. Only when that got lost could it have arrived.
      mayRepeat: triedAt === null && fromMachineAt !== null,
      onMessage: (rest, since, foundByNow) => {
        isTried = true;
        this.keepRest(id, rest, since, foundByNow);
        return this.tellOthers(sessionId);
      },
      skipDlq: isNotice !== 0,
      end,
    }).catch((err: unknown) => {
      if (canBeStoredLater(err)) throw err;
      return undefined;
    });
    // It threw because the channels were turned off meanwhile, or because this one can't send at all.
    if (!sent) return this.live.channelManager === channelManager ? 'done' : 'stays';
    if (sent.delivered) return 'done';
    if (sent.isCutShort || (isNotice && !sent.isRefused && sent.triedAt === undefined)) {
      if (isTried || sent.triedAt === undefined) this.keepRest(id, sent.rest ?? text, sent.triedAt, sent.foundBy);
      return sent.isCutShort ? 'stays' : 'later';
    }
    if (isNotice) return 'done';
    const isPartOfIt = sent.rest !== undefined && sent.rest !== text;
    if (!this.sink.isClosed() && (sent.triedAt !== undefined || isPartOfIt)) {
      const group = this.live.clusterService?.group;
      // Each of the user's computers keeps its own.
      const place = group?.isInGroup() && group.listMembers().some(({ nodeId, revoked }) => !revoked && nodeId !== group.nodeId) ? ` on ${group.name}` : '';
      const message = `the message that begins with "${shortTitle((sent.rest ?? text).trim().split('\n', 1)[0] ?? '', BEGINNING_CHARS)}"`;
      this.keep({
        channelId,
        sender: '',
        sessionId: '',
        turnId: '',
        text: `[GoodVibes] ${sent.triedAt === undefined ? `T${message.slice(1)} could not be sent here.` : `It isn't known whether ${message} has arrived here.`} It is kept in the app${place} among the messages that did not arrive, where you can send it again.`,
      }, true);
    }
    return 'done';
  }

  private async sendToLinked({ text, channelId, sessionId, turnId }: WaitingText): Promise<Outcome> {
    return await this.linkedChats?.send(channelId, text, sessionId === '' && turnId !== '' ? turnId : undefined) ?? 'stays';
  }

  private async sendToPlugin({ id, key, text, channelId, sender, sessionId, turnId, triedAt, fromMachineAt }: WaitingText): Promise<Outcome> {
    const plugin = channelId.slice(PLUGIN.length).trim();
    // Only with the plugin's name in front is it certain which channel is meant.
    if (!/^[^:]+:./.test(plugin)) return 'done';
    const noteThat = (what: string, rest: string): 'done' => {
      if (!this.sink.isClosed() && this.sink.getSession(sessionId)) {
        this.engine.addNote({ sessionId, id: `channel_text_${key ?? id}`, text: `${what}\n\n${rest}`, tone: 'plain' });
      }
      return 'done';
    };
    if (triedAt !== null && fromMachineAt !== null) {
      return noteThat(`Another computer was sending this to ${plugin} when it went off, and it isn't known whether it has arrived:`, text);
    }
    for (let rest = text; rest;) {
      const [part, next] = firstPart(rest, PLUGIN_MESSAGE_CHARS);
      this.keepRest(id, rest, Date.now());
      await this.tellOthers(sessionId);
      if (this.live.daemonStopped || this.isShownOnly(sessionId)) {
        this.keepRest(id, rest, undefined);
        return 'stays';
      }
      try {
        await this.pluginHost.sendChannelMessage(plugin, { text: part, content: part, sessionId, turnId, sender });
      } catch (err) {
        if (this.live.daemonStopped) {
          this.keepRest(id, rest, undefined);
          return 'stays';
        }
        return noteThat(`This could not be sent to ${plugin}: ${err instanceof Error ? err.message : String(err)}`, rest);
      }
      rest = next;
      if (rest) {
        const left = rest;
        this.notes.keep(() => this.keepRest(id, left, undefined));
      }
    }
    return 'done';
  }
}
