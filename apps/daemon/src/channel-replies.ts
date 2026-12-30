/**
 * What goes to a chat channel: the reply to each message that came from it, and what the agent says in that
 * session later by itself. What the user writes in the app is answered in the app.
 */
import { firstPart, shortTitle, type Happened, type MessageRecord, type SessionEvent } from '@goodvibes/contracts';
import type { EventSink, SessionEngine } from '@goodvibes/kernel';
import { goesOnAfterRestart } from './cut-off-work.ts';
import type { DaemonLiveServices } from './daemon-context.ts';
import { instructionAfter } from './own-reply.ts';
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

interface ChatTurn {
  /** Where its reply is said: first in the chat that asked for it, or that the session goes on in. */
  readonly chats: readonly Chat[];
  /** The message it replies to; none when no message from a chat asked for it. */
  readonly messageId?: string | undefined;
}

/** Whether nobody has asked for the reply to this message. What only has the agent go on with a reply says nothing about that. */
const isFromNobody = (message: MessageRecord | undefined): boolean => (
  message?.ownTurn !== undefined || (message?.happened !== undefined && !goesOnAfterRestart(message)));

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

interface WaitingText extends Chat {
  readonly id: number;
  readonly text: string;
  readonly sessionId: string;
  readonly turnId: string;
  /** Since when the beginning of it may have arrived. */
  readonly triedAt: number | null;
  /** It tells the chat that a message may be missing. */
  readonly isNotice: number;
  /** A version up to 4.4.0 was to send it: whether that one had noted that something was sent there since. */
  readonly earlierNoted: number | null;
}

/** `later`: it can go out when there is something else to say. `stays`: GoodVibes ends, or the channels are turned off. */
type Outcome = 'done' | 'later' | 'stays';

export class ChannelReplies {
  /** Those of the running turns that are said in a chat. */
  private readonly turns = new Map<string, ChatTurn>();
  /** Where the message is from that is being sent to a session right now. */
  private arriving: { readonly sessionId: string; readonly chat: Chat } | undefined;
  /** One text after the other in each channel. */
  private readonly sending = new Map<string, Promise<void>>();
  private hasStarted = false;
  private awaitedChanged: (() => void) | undefined;
  private linkedChats: LinkedChats | undefined;

  constructor(
    private readonly engine: SessionEngine,
    private readonly sink: EventSink,
    private readonly live: Pick<DaemonLiveServices, 'daemonStopped' | 'channelManager'>,
    private readonly pluginHost: Pick<DaemonPluginHost, 'sendChannelMessage'>,
    /** Whether the session's program still works on something after its reply. */
    private readonly hasWork: (sessionId: string) => boolean,
    /** The channels the user has chosen for what the assistant writes by itself, when this is its chat. */
    private readonly chosenFor: (sessionId: string, isUrgent: boolean) => readonly string[] = () => [],
    /** The chat of the assistant while it works on another machine, which says there what is to be said of it. */
    private readonly isShownOnly: (sessionId: string) => boolean = () => false,
  ) {
    sink.keepWithEvents((event) => this.follow(event));
    engine.onLateReply(({ sessionId, turnId, text }) => {
      const chat = this.chatOf(sessionId, LATER);
      if (chat) this.say(chat, text, sessionId, turnId);
    });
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

  /** What chats still wait for: in all sessions, or in one that another machine was at work in until now. */
  takeUp(only?: string): void {
    if (!this.hasStarted) return;
    for (const { sessionId, messageId, ...chat } of this.awaited()) {
      if (this.isShownOnly(sessionId) || (only !== undefined && only !== sessionId)) continue;
      const turnId = this.sink.getMessage(messageId)?.turnId;
      if (turnId === undefined) continue;
      const reply = this.cutOffIn(sessionId, turnId)?.reply;
      if (reply?.deliveryState === 'sent') {
        // It was finished, and GoodVibes ended before the chat's turn came.
        this.sink.db.transaction(() => {
          this.forget(sessionId, messageId);
          this.say(chat, reply.content, sessionId, turnId);
        })();
      } else {
        // One that was still to begin when GoodVibes ended begins now.
        this.turns.set(turnId, { chats: this.withChosen(sessionId, messageId, chat), messageId });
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
    const texts = this.sink.db.query<Omit<WaitingText, 'triedAt' | 'earlierNoted'>, []>(`
      SELECT id, channel_id AS channelId, sender, session_id AS sessionId, turn_id AS turnId, text, is_notice AS isNotice
      FROM daemon_channel_texts WHERE from_backup = 1 ORDER BY id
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
    this.arriving = chat && { sessionId, chat };
    try {
      return send();
    } finally {
      this.arriving = undefined;
    }
  }

  /**
   * The session goes on by itself with what `send` sends: with a reply that was cut off, or else with what it
   * was last at work on. That is said where the reply was to be said, after what had been written of it.
   */
  goOn<T>(sessionId: string, cutOff: CutOffReply | undefined, send: () => T): T {
    const chat = cutOff ? this.sink.db.transaction(() => this.sayCutOff(sessionId, cutOff))() : this.chatOf(sessionId, LATER);
    return this.answerIn(sessionId, chat, send);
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

  /** A message from this chat reaches no session: the chat is told why. */
  tellNotTaken(chat: Chat, why: string): void {
    this.say(chat, `[GoodVibes] ${why}`, '', '');
  }

  /** The reply to this message was cut off by a restart and does not go on: the chat that waits for it is told. */
  tellCutOff(sessionId: string, messageId: string, turnId: string): void {
    const chat = this.chatOf(sessionId, messageId);
    if (!chat) return;
    this.forget(sessionId, messageId);
    this.say(chat, '[GoodVibes] A restart cut off the reply, and it goes on only when you write again.', sessionId, turnId);
  }

  /** The agent of this session waited for work in the background that is gone, and does not go on: the chat it goes on in is told. */
  tellWorkEnded(sessionId: string, turnId: string): void {
    const chat = this.chatOf(sessionId, LATER);
    if (chat) this.say(chat, "[GoodVibes] The agent's work in the background ended before it was done. Write again and the agent goes on.", sessionId, turnId);
  }

  /** Says what had been written of a reply that goes on now, and gives the chat it was to be said in. */
  private sayCutOff(sessionId: string, { to, reply }: CutOffReply): Chat | undefined {
    const asked = this.chatOf(sessionId, to.id);
    if (asked) this.forget(sessionId, to.id);
    const chat = asked ?? (isFromNobody(to) ? this.chatOf(sessionId, LATER) : undefined);
    this.sayIn(this.withChosen(sessionId, to.id, chat), reply.content, sessionId, reply.turnId ?? reply.id);
    return chat;
  }

  /** Where a reply is said: in this chat, and what the assistant answers to something that has happened also in the channels chosen for that. */
  private withChosen(sessionId: string, messageId: string, chat: Chat | undefined): readonly Chat[] {
    const happened = this.chosenFor(sessionId, true).length > 0 ? this.happenedBehind(sessionId, messageId) : undefined;
    const chosen = happened ? this.chosenFor(sessionId, happened.needsUser === true) : [];
    return [...(chat ? [chat] : []), ...chosen.filter((channelId) => channelId !== chat?.channelId).map((channelId) => ({ channelId, sender: '' }))];
  }

  /** What has happened that this message tells of, or the one before it when it only has the agent go on. */
  private happenedBehind(sessionId: string, messageId: string): Happened | undefined {
    const goesOn = (id: string): boolean => {
      const message = this.sink.getMessage(id);
      return message?.ownTurn !== undefined || goesOnAfterRestart(message);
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

  private follow(event: SessionEvent): void {
    switch (event.type) {
      case 'queue.enqueued':
        if (this.arriving?.sessionId === event.item.sessionId) this.expect(event.item.sessionId, event.item.id, this.arriving.chat);
        return;
      case 'queue.deleted':
        this.forget(event.sessionId, event.itemId);
        return;
      case 'turn.started':
        if (!this.isShownOnly(event.sessionId)) this.begin(event);
        return;
      case 'turn.completed':
      case 'turn.failed':
      case 'turn.cancelled':
        if (!this.isShownOnly(event.sessionId)) this.sayEnd(event);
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
      const turn = this.end(event) ?? this.endPaused(event);
      const [chat] = turn?.messageId === undefined ? [] : turn.chats;
      if (!chat) return;
      const instruction = instructionAfter(this.sink, event);
      if (instruction) this.expect(sessionId, instruction.id, chat);
      else this.say(chat, '[GoodVibes] The agent was stopped.', sessionId, turnId);
      return;
    }
    const turn = this.end(event);
    if (!turn) return;
    if (event.type === 'turn.completed') {
      this.sayIn(turn.chats, event.content, sessionId, turnId);
      return;
    }
    const reason = event.error.trim();
    this.sayIn(turn.chats, reason ? `[GoodVibes] The agent could not finish: ${shortTitle(reason, 400)}` : '[GoodVibes] The agent could not finish.', sessionId, turnId);
  }

  private begin({ sessionId, turnId, goesOnFrom, userMessageId: messageId }: Extract<SessionEvent, { type: 'turn.started' }>): void {
    const paused = goesOnFrom === undefined ? undefined : this.cutOffIn(sessionId, goesOnFrom);
    if (goesOnFrom !== undefined) this.turns.delete(goesOnFrom);
    const goesOnIn = paused && this.sayCutOff(sessionId, paused);
    const arriving = this.arriving?.sessionId === sessionId ? this.arriving.chat
      : this.chatOf(sessionId, messageId) ? undefined : goesOnIn;
    if (arriving) this.expect(sessionId, messageId, arriving);
    const asked = arriving ?? this.chatOf(sessionId, messageId);
    if (asked) {
      this.expect(sessionId, LATER, asked);
      this.turns.set(turnId, { chats: this.withChosen(sessionId, messageId, asked), messageId });
      return;
    }
    const chat = this.chatOf(sessionId, LATER);
    const isNobodys = isFromNobody(this.sink.getMessage(messageId));
    const chats = this.withChosen(sessionId, messageId, isNobodys ? chat : undefined);
    if (chats.length > 0) this.turns.set(turnId, { chats });
    if (isNobodys || chats.length > 0 || !chat) return;
    // The user goes on in the app. What the chat asked for and is still at work is told there all the same, but
    // nothing more is said to someone else.
    const isOthers = this.engine.getSessionOverrides(sessionId)?.turnInputParty?.party === 'other';
    if (isOthers || !this.hasWork(sessionId)) this.forget(sessionId, LATER);
  }

  private end({ sessionId, turnId }: { readonly sessionId: string; readonly turnId: string }): ChatTurn | undefined {
    const turn = this.turns.get(turnId);
    if (!turn) return undefined;
    this.turns.delete(turnId);
    if (turn.messageId !== undefined) this.forget(sessionId, turn.messageId);
    return turn;
  }

  /** A reply that was paused before the last restart, and stopped now. */
  private endPaused({ sessionId, turnId }: { readonly sessionId: string; readonly turnId: string }): ChatTurn | undefined {
    const messageId = this.cutOffIn(sessionId, turnId)?.to.id;
    const chat = messageId && this.chatOf(sessionId, messageId);
    if (!chat) return undefined;
    this.forget(sessionId, messageId);
    return { chats: [chat], messageId };
  }

  private chatOf(sessionId: string, messageId: string): Chat | undefined {
    return this.sink.db.query<Chat, [string, string]>(
      'SELECT channel_id AS channelId, sender FROM daemon_channel_replies WHERE session_id = ? AND message_id = ?',
    ).get(sessionId, messageId) ?? undefined;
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

  private expect(sessionId: string, messageId: string, { channelId, sender }: Chat): void {
    this.sink.db.query('INSERT OR REPLACE INTO daemon_channel_replies (session_id, message_id, channel_id, sender) VALUES (?, ?, ?, ?)')
      .run(sessionId, messageId, channelId, sender);
    if (messageId !== LATER) this.awaitedChanged?.();
  }

  private forget(sessionId: string, messageId: string): void {
    this.sink.db.query('DELETE FROM daemon_channel_replies WHERE session_id = ? AND message_id = ?').run(sessionId, messageId);
    if (messageId !== LATER) this.awaitedChanged?.();
  }

  private sayIn(chats: readonly Chat[], text: string, sessionId: string, turnId: string): void {
    for (const chat of chats) this.say(chat, text, sessionId, turnId);
  }

  private say({ channelId, sender }: Chat, text: string, sessionId: string, turnId: string): void {
    const said = text.trim();
    if (!said || this.sink.isClosed()) return;
    this.sink.db.query('INSERT INTO daemon_channel_texts (channel_id, sender, session_id, turn_id, text) VALUES (?, ?, ?, ?, ?)')
      .run(channelId, sender, sessionId, turnId, said);
    this.sendTexts(channelId);
  }

  /** Sends what waits for this channel. */
  sendTexts(channelId: string): void {
    if (!this.hasStarted || this.sending.has(channelId)) return;
    this.sending.set(channelId, Promise.resolve().then(() => this.sendAll(channelId)));
  }

  private async sendAll(channelId: string): Promise<void> {
    let after = 0;
    try {
      for (let text = this.nextText(channelId, after); text; text = this.nextText(channelId, after)) {
        if (text.earlierNoted !== null) {
          if (await this.settleEarlier(channelId)) continue;
          return;
        }
        const outcome = channelId.startsWith(PLUGIN) ? await this.sendToPlugin(text)
          : channelId.startsWith(LINKED) ? await this.sendToLinked(text) : await this.sendToChannel(text);
        if (outcome === 'stays' || this.sink.isClosed()) return;
        if (outcome === 'later') after = text.id;
        else this.sink.db.query('DELETE FROM daemon_channel_texts WHERE id = ?').run(text.id);
      }
    } finally {
      this.sending.delete(channelId);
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

  private nextText(channelId: string, after: number): WaitingText | undefined {
    if (this.live.daemonStopped || this.sink.isClosed()) return undefined;
    return this.sink.db.query<WaitingText, [string, number]>(`
      SELECT id, channel_id AS channelId, sender, session_id AS sessionId, turn_id AS turnId, text, tried_at AS triedAt, is_notice AS isNotice, earlier_noted AS earlierNoted
      FROM daemon_channel_texts WHERE channel_id = ? AND id > ? AND from_backup = 0 ORDER BY id LIMIT 1
    `).get(channelId, after) ?? undefined;
  }

  private keepRest(id: number, rest: string, triedAt: number | undefined): void {
    if (this.sink.isClosed()) return;
    this.sink.db.query('UPDATE daemon_channel_texts SET text = ?, tried_at = ? WHERE id = ?').run(rest, triedAt ?? null, id);
  }

  /** What a channel does not take is kept there among the messages that did not arrive. */
  private async sendToChannel({ id, text, channelId, sessionId, turnId, triedAt, isNotice }: WaitingText): Promise<Outcome> {
    const { channelManager } = this.live;
    if (!channelManager) return 'stays';
    if (channelManager.getProfile(channelId)?.enabled === false) {
      if (!isNotice) channelManager.keepUndelivered(channelId, text, 'The channel was turned off.');
      return 'done';
    }
    const sent = await channelManager.send(channelId, text, {
      // GoodVibes may end between the service taking a message and the note of that here.
      onceId: JSON.stringify([id, sessionId, turnId]),
      triedAt: triedAt ?? undefined,
      onMessage: (rest, since) => this.keepRest(id, rest, since),
      skipDlq: isNotice !== 0,
    }).catch(() => undefined);
    // It threw because the channels were turned off meanwhile, or because this one can't send at all.
    if (!sent) return this.live.channelManager === channelManager ? 'done' : 'stays';
    if (sent.delivered) return 'done';
    if (sent.isCutShort || (isNotice && !sent.isRefused && sent.triedAt === undefined)) {
      this.keepRest(id, sent.rest ?? text, sent.triedAt);
      return sent.isCutShort ? 'stays' : 'later';
    }
    if (isNotice) return 'done';
    const isPartOfIt = sent.rest !== undefined && sent.rest !== text;
    if (!this.sink.isClosed() && (sent.triedAt !== undefined || isPartOfIt)) {
      const message = `the message that begins with "${shortTitle((sent.rest ?? text).trim().split('\n', 1)[0] ?? '', BEGINNING_CHARS)}"`;
      this.sink.db.query("INSERT INTO daemon_channel_texts (channel_id, sender, session_id, turn_id, text, is_notice) VALUES (?, '', '', '', ?, 1)").run(
        channelId,
        `[GoodVibes] ${sent.triedAt === undefined ? `T${message.slice(1)} could not be sent here.` : `It isn't known whether ${message} has arrived here.`} It is kept in the app among the messages that did not arrive, where you can send it again.`,
      );
    }
    return 'done';
  }

  private async sendToLinked({ text, channelId, sessionId, turnId }: WaitingText): Promise<Outcome> {
    return await this.linkedChats?.send(channelId, text, sessionId === '' && turnId !== '' ? turnId : undefined) ?? 'stays';
  }

  private async sendToPlugin({ id, text, channelId, sender, sessionId, turnId }: WaitingText): Promise<Outcome> {
    const plugin = channelId.slice(PLUGIN.length).trim();
    // Only with the plugin's name in front is it certain which channel is meant.
    if (!/^[^:]+:./.test(plugin)) return 'done';
    for (let rest = text; rest;) {
      const [part, next] = firstPart(rest, PLUGIN_MESSAGE_CHARS);
      try {
        await this.pluginHost.sendChannelMessage(plugin, { text: part, content: part, sessionId, turnId, sender });
      } catch (err) {
        if (this.live.daemonStopped) return 'stays';
        if (this.sink.isClosed() || !this.sink.getSession(sessionId)) return 'done';
        this.engine.addNote({
          sessionId,
          id: `channel_text_${id}`,
          text: `This could not be sent to ${plugin}: ${err instanceof Error ? err.message : String(err)}\n\n${rest}`,
          tone: 'plain',
        });
        return 'done';
      }
      rest = next;
      if (rest) this.keepRest(id, rest, undefined);
    }
    return 'done';
  }
}
