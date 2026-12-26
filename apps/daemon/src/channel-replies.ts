/**
 * What goes to a chat channel: the reply to each message that came from it, and what the agent says in that
 * session later by itself. What the user writes in the app is answered in the app.
 */
import type { MessageRecord, SessionEvent } from '@goodvibes/contracts';
import type { EventSink, SessionEngine } from '@goodvibes/kernel';
import type { DaemonLiveServices } from './daemon-context.ts';
import { instructionAfter } from './own-reply.ts';
import type { DaemonPluginHost } from './plugin-loader.ts';

export interface Chat {
  readonly channelId: string;
  readonly sender: string;
}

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

function inMessages(text: string, limit: number): readonly string[] {
  const parts: string[] = [];
  let rest = text;
  while (rest.length > limit) {
    const room = rest.slice(0, limit);
    const end = ['\n\n', '\n', ' '].map((gap) => room.lastIndexOf(gap)).find((at) => at > limit / 2)
      ?? (/[\uD800-\uDBFF]$/.test(room) ? limit - 1 : limit);
    parts.push(rest.slice(0, end).trimEnd());
    rest = rest.slice(end).replace(/^(?:\n+| )/, '');
  }
  return [...parts, rest];
}

export class ChannelReplies {
  /** Those of the running turns that are said in a chat. */
  private readonly turns = new Map<string, ChatTurn>();
  /** Where the message is from that is being sent to a session right now. */
  private arriving: { readonly sessionId: string; readonly chat: Chat } | undefined;
  /** One text after the other in each channel. */
  private readonly sending = new Map<string, Promise<void>>();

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
      case 'turn.completed': {
        const turn = this.end(event);
        if (turn) this.say(turn.chat, event.content, event.sessionId, event.turnId);
        return;
      }
      case 'turn.failed': {
        const turn = this.end(event);
        const reason = event.error.trim();
        const notice = reason ? `[GoodVibes] Turn failed: ${reason.slice(0, 400)}` : '[GoodVibes] Turn failed before a reply could be generated.';
        if (turn) this.say(turn.chat, notice, event.sessionId, event.turnId);
        return;
      }
      case 'turn.cancelled': {
        // A reply that is paused is said once it has gone on, also after a restart.
        if (event.isPaused) return;
        const turn = this.end(event) ?? this.endPaused(event);
        if (turn?.messageId === undefined) return;
        const instruction = instructionAfter(this.sink, event);
        if (instruction) this.expect(event.sessionId, instruction.id, turn.chat);
        else this.say(turn.chat, '[GoodVibes] Request was cancelled before completion.', event.sessionId, event.turnId);
        return;
      }
      case 'session.deleted':
        this.sink.db.query('DELETE FROM daemon_channel_replies WHERE session_id = ?').run(event.sessionId);
    }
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

  private expect(sessionId: string, messageId: string, { channelId, sender }: Chat): void {
    this.sink.db.query('INSERT OR REPLACE INTO daemon_channel_replies (session_id, message_id, channel_id, sender) VALUES (?, ?, ?, ?)')
      .run(sessionId, messageId, channelId, sender);
  }

  private forget(sessionId: string, messageId: string): void {
    this.sink.db.query('DELETE FROM daemon_channel_replies WHERE session_id = ? AND message_id = ?').run(sessionId, messageId);
  }

  private say(chat: Chat, text: string, sessionId: string, turnId: string): void {
    const said = text.trim();
    if (!said || this.live.daemonStopped || this.sink.isClosed()) return;
    const { channelId } = chat;
    const sent = (this.sending.get(channelId) ?? Promise.resolve()).then(() => this.send(chat, said, sessionId, turnId));
    this.sending.set(channelId, sent);
    void sent.then(() => {
      if (this.sending.get(channelId) === sent) this.sending.delete(channelId);
    });
  }

  /** What a channel does not take is kept there among the messages that were not delivered. */
  private async send({ channelId, sender }: Chat, text: string, sessionId: string, turnId: string): Promise<void> {
    const plugin = channelId.startsWith(PLUGIN) ? channelId.slice(PLUGIN.length).trim() : undefined;
    // Only with the plugin's name in front is it certain which channel is meant.
    if (plugin !== undefined && !/^[^:]+:./.test(plugin)) return;
    const isDiscord = this.live.channelManager?.getProfile(channelId)?.kind === 'discord';
    for (const part of inMessages(text, isDiscord ? DISCORD_MESSAGE_CHARS : MESSAGE_CHARS)) {
      try {
        if (plugin !== undefined) await this.pluginHost.sendChannelMessage(plugin, { text: part, content: part, sessionId, turnId, sender });
        else await this.live.channelManager?.send(channelId, part);
      } catch {
        // The rest of the text may still arrive.
      }
    }
  }
}
