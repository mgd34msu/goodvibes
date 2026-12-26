/**
 * What goes to a chat channel: the reply to each message that came from it, and what the agent says in that
 * session later by itself. What the user writes in the app is answered in the app.
 */
import { createHash } from 'node:crypto';
import type { MessageRecord, SessionEvent } from '@goodvibes/contracts';
import type { EventSink, SessionEngine } from '@goodvibes/kernel';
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
  readonly chat: Chat;
  /** The message it replies to; none when the program began the turn by itself. */
  readonly messageId?: string | undefined;
}

/** Stands in the place of a message for all that no message asked for. */
const LATER = '';

const PLUGIN = 'plugin:';

/** What one message may hold. */
const MESSAGE_CHARS = 3_800;
const DISCORD_MESSAGE_CHARS = 2_000;

/** What of a text goes into one message, and what is left for the next ones. */
function split(text: string, limit: number): readonly [part: string, rest: string] {
  if (text.length <= limit) return [text, ''];
  const room = text.slice(0, limit);
  const end = ['\n\n', '\n', ' '].map((gap) => room.lastIndexOf(gap)).find((at) => at > limit / 2)
    ?? (/[\uD800-\uDBFF]$/.test(room) ? limit - 1 : limit);
  return [text.slice(0, end).trimEnd(), text.slice(end).replace(/^(?:\n+| )/, '')];
}

interface WaitingText extends Chat {
  readonly id: number;
  readonly text: string;
  readonly sessionId: string;
  readonly turnId: string;
}

export class ChannelReplies {
  /** Those of the running turns that are said in a chat. */
  private readonly turns = new Map<string, ChatTurn>();
  /** Where the message is from that is being sent to a session right now. */
  private arriving: { readonly sessionId: string; readonly chat: Chat } | undefined;
  /** One text after the other in each channel. */
  private readonly sending = new Map<string, Promise<void>>();
  private hasStarted = false;
  private awaitedChanged: (() => void) | undefined;

  constructor(
    private readonly engine: SessionEngine,
    private readonly sink: EventSink,
    private readonly live: Pick<DaemonLiveServices, 'daemonStopped' | 'channelManager'>,
    private readonly pluginHost: Pick<DaemonPluginHost, 'sendChannelMessage'>,
    /** Whether the session's program still works on something after its reply. */
    private readonly hasWork: (sessionId: string) => boolean,
  ) {
    sink.subscribe(({ event }) => this.follow(event));
    engine.onLateReply(({ sessionId, turnId, text }) => {
      const chat = this.chatOf(sessionId, LATER);
      if (chat) this.say(chat, text, sessionId, turnId);
    });
  }

  /** The channels are there now. First goes what GoodVibes had no time to send before it ended. */
  start(): void {
    this.hasStarted = true;
    const asked = this.sink.db.query<Chat & { readonly sessionId: string; readonly messageId: string }, []>(
      "SELECT session_id AS sessionId, message_id AS messageId, channel_id AS channelId, sender FROM daemon_channel_replies WHERE message_id <> ''",
    ).all();
    for (const { sessionId, messageId, ...chat } of asked) {
      const turnId = this.sink.getMessage(messageId)?.turnId;
      const reply = turnId && this.cutOffIn(sessionId, turnId)?.reply;
      // It was finished, and GoodVibes ended before the chat's turn came.
      if (!reply || reply.deliveryState !== 'sent') continue;
      this.sink.db.transaction(() => {
        this.forget(sessionId, messageId);
        this.say(chat, reply.content, sessionId, turnId);
      })();
    }
    this.sendWaiting();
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
    const texts = this.sink.db.query<WaitingText, []>(`
      SELECT id, channel_id AS channelId, sender, session_id AS sessionId, turn_id AS turnId, text
      FROM daemon_channel_texts WHERE from_backup = 1 ORDER BY id
    `).all();
    for (const { id, channelId, sessionId, text } of texts) {
      const isPlugin = channelId.startsWith(PLUGIN);
      if (!isPlugin && !channelManager) continue;
      this.sink.db.transaction(() => {
        if (!isPlugin) {
          const limit = this.limitOf(channelId);
          for (let [part, rest] = split(text, limit); part; [part, rest] = split(rest, limit)) {
            channelManager?.keepUndelivered(channelId, part, 'It was still to be sent when the backup was made, and may have arrived since.');
          }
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

  private limitOf(channelId: string): number {
    return this.live.channelManager?.getProfile(channelId)?.kind === 'discord' ? DISCORD_MESSAGE_CHARS : MESSAGE_CHARS;
  }

  /** When nothing is on its way any more. What still waits is sent after the next start. */
  async allSent(): Promise<void> {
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
    return this.answerIn(sessionId, cutOff ? this.sayCutOff(sessionId, cutOff) : this.chatOf(sessionId, LATER), send);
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

  /** What GoodVibes has to say in this channel by itself. */
  tell(channelId: string, text: string): void {
    this.say({ channelId, sender: '' }, text, '', '');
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

  /** Says what had been written of a reply that goes on now, and gives the chat it was to be said in. */
  private sayCutOff(sessionId: string, { to, reply }: CutOffReply): Chat | undefined {
    const asked = this.chatOf(sessionId, to.id);
    if (asked) this.forget(sessionId, to.id);
    const chat = asked ?? (to.ownTurn ? this.chatOf(sessionId, LATER) : undefined);
    if (chat) this.say(chat, reply.content, sessionId, reply.turnId ?? reply.id);
    return chat;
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
        this.begin(event);
        return;
      case 'turn.completed':
      case 'turn.failed':
      case 'turn.cancelled':
        // In one step: a reply is expected until its text waits to be sent.
        this.sink.db.transaction(() => this.sayEnd(event))();
        return;
      case 'session.deleted':
        this.sink.db.query('DELETE FROM daemon_channel_replies WHERE session_id = ?').run(event.sessionId);
        this.awaitedChanged?.();
    }
  }

  private sayEnd(event: Extract<SessionEvent, { type: 'turn.completed' | 'turn.failed' | 'turn.cancelled' }>): void {
    const { sessionId, turnId } = event;
    if (event.type === 'turn.cancelled') {
      // A reply that is paused is said once it has gone on, also after a restart.
      if (event.isPaused) return;
      const turn = this.end(event) ?? this.endPaused(event);
      if (turn?.messageId === undefined) return;
      const instruction = instructionAfter(this.sink, event);
      if (instruction) this.expect(sessionId, instruction.id, turn.chat);
      else this.say(turn.chat, '[GoodVibes] Request was cancelled before completion.', sessionId, turnId);
      return;
    }
    const turn = this.end(event);
    if (!turn) return;
    if (event.type === 'turn.completed') {
      this.say(turn.chat, event.content, sessionId, turnId);
      return;
    }
    const reason = event.error.trim();
    this.say(turn.chat, reason ? `[GoodVibes] Turn failed: ${reason.slice(0, 400)}` : '[GoodVibes] Turn failed before a reply could be generated.', sessionId, turnId);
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
      this.turns.set(turnId, { chat: asked, messageId });
      return;
    }
    const chat = this.chatOf(sessionId, LATER);
    if (!chat) return;
    if (this.sink.getMessage(messageId)?.ownTurn) {
      this.turns.set(turnId, { chat });
      return;
    }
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
    return { chat, messageId };
  }

  private chatOf(sessionId: string, messageId: string): Chat | undefined {
    return this.sink.db.query<Chat, [string, string]>(
      'SELECT channel_id AS channelId, sender FROM daemon_channel_replies WHERE session_id = ? AND message_id = ?',
    ).get(sessionId, messageId) ?? undefined;
  }

  /** The messages that chats wait for a reply to. */
  awaited(): readonly (Chat & { readonly messageId: string })[] {
    return this.sink.db.query<Chat & { readonly messageId: string }, []>(
      "SELECT message_id AS messageId, channel_id AS channelId, sender FROM daemon_channel_replies WHERE message_id <> ''",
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

  private say({ channelId, sender }: Chat, text: string, sessionId: string, turnId: string): void {
    const said = text.trim();
    if (!said || this.sink.isClosed()) return;
    this.sink.db.query('INSERT INTO daemon_channel_texts (channel_id, sender, session_id, turn_id, text) VALUES (?, ?, ?, ?, ?)')
      .run(channelId, sender, sessionId, turnId, said);
    this.sendTexts(channelId);
  }

  private sendTexts(channelId: string): void {
    if (!this.hasStarted || this.sending.has(channelId)) return;
    this.sending.set(channelId, Promise.resolve().then(() => this.sendAll(channelId)));
  }

  private async sendAll(channelId: string): Promise<void> {
    try {
      for (let text = this.nextText(channelId); text; text = this.nextText(channelId)) {
        const [part, rest] = split(text.text, this.limitOf(channelId));
        const isDone = await this.send(text, part);
        if (!isDone || this.sink.isClosed()) return;
        if (rest) this.sink.db.query('UPDATE daemon_channel_texts SET text = ? WHERE id = ?').run(rest, text.id);
        else this.sink.db.query('DELETE FROM daemon_channel_texts WHERE id = ?').run(text.id);
      }
    } finally {
      this.sending.delete(channelId);
    }
  }

  private nextText(channelId: string): WaitingText | undefined {
    if (this.live.daemonStopped || this.sink.isClosed()) return undefined;
    return this.sink.db.query<WaitingText, [string]>(`
      SELECT id, channel_id AS channelId, sender, session_id AS sessionId, turn_id AS turnId, text
      FROM daemon_channel_texts WHERE channel_id = ? AND from_backup = 0 ORDER BY id LIMIT 1
    `).get(channelId) ?? undefined;
  }

  /**
   * What a channel does not take is kept there among the messages that were not delivered. False when GoodVibes ended
   * before it was sent.
   */
  private async send({ id, text, channelId, sender, sessionId, turnId }: WaitingText, part: string): Promise<boolean> {
    const plugin = channelId.startsWith(PLUGIN) ? channelId.slice(PLUGIN.length).trim() : undefined;
    // Only with the plugin's name in front is it certain which channel is meant.
    if (plugin !== undefined && !/^[^:]+:./.test(plugin)) return true;
    if (plugin === undefined) {
      const { channelManager } = this.live;
      if (!channelManager) return false;
      if (channelManager.getProfile(channelId)?.enabled === false) {
        channelManager.keepUndelivered(channelId, part, 'The channel was turned off.');
        return true;
      }
      // GoodVibes may end between the service taking it and the note of that here.
      const onceId = `gvt${createHash('sha256').update(JSON.stringify([id, sessionId, turnId, text])).digest('hex').slice(0, 20)}`;
      const sent = await channelManager.send(channelId, part, { onceId }).catch(() => undefined);
      // The rest of the text may still arrive.
      return sent?.delivered === true || !channelManager.isOver;
    }
    try {
      await this.pluginHost.sendChannelMessage(plugin, { text: part, content: part, sessionId, turnId, sender });
      return true;
    } catch {
      return !this.live.daemonStopped;
    }
  }
}
