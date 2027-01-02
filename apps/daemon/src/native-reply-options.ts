import { randomUUID } from 'node:crypto';
import type { AttachmentRecord, EventEnvelope, Happened, MessageRecord, QueuedMessageRecord, TurnUsage } from '@goodvibes/contracts';
import { ANSWER_BEGINS_ANEW, GivenText, type GivenPiece } from '@goodvibes/contracts/partial-answer-text';
import type { AskedAnswer, AskedReply, ReplyWishes } from '@goodvibes/driver-native';
import type { EventSink, SessionEngine } from '@goodvibes/kernel';
import type { ProgramActivities } from './program-activity.ts';

export interface OwnReplyDeps {
  readonly sink: EventSink;
  readonly engine: SessionEngine;
  readonly programActivities: ProgramActivities;
  /** What programs ask of the replies that are on their way, by the message each one is to. */
  readonly askedReplies: Map<string, AskedReply>;
}

export interface OwnReplyListeners {
  /** Called whenever `status` has changed. */
  readonly onChange?: ((reply: OwnReply) => void) | undefined;
  /** Called with each piece that `written` has got longer by. */
  readonly onDelta?: ((delta: string, reply: OwnReply) => void) | undefined;
  /**
   * Called when the model was lost in the middle of its answer. Of what was given only `before` belongs to the reply, and all
   * of the new answer comes next. Without it `onDelta` gets a line that says so.
   */
  readonly onAnew?: ((before: string) => void) | undefined;
}

export interface ReplyTokens {
  readonly input: number;
  readonly output: number;
  /** The part of `input` that came from the cache. */
  readonly cached?: number | undefined;
}

export type OwnReplyStatus = 'queued' | 'running' | 'completed' | 'failed' | 'canceled';

/** The instruction a reply was stopped for, first in the queue unless the user has taken it out. What a program goes on with by itself is none. */
export function instructionAfter(
  sink: EventSink,
  { sessionId, isSteered }: { readonly sessionId: string; readonly isSteered?: boolean | undefined },
): QueuedMessageRecord | undefined {
  const next = isSteered ? sink.listQueued(sessionId)[0] : undefined;
  return next?.ownTurn || next?.happened ? undefined : next;
}

/**
 * One message in a session and the reply to it. The session may work for others too: a reply to what its user or
 * another caller sent is never taken for this one, and stopping this one leaves the others alone.
 */
export class OwnReply {
  status: OwnReplyStatus = 'queued';
  /** The turn that replies; none while the message waits for the session to be free. */
  turnId: string | undefined;
  /** All that has been written, one piece after the other. */
  written = '';
  error: string | undefined;
  /** Where in `written` the message that is written now began. */
  private messageFrom = 0;
  /** That message, once something of it has come. */
  private writesIn: string | undefined;
  /** What the reply is at its end, when that is something else than all that was written, as after an instruction. */
  private ending: string | undefined;
  /** The turn that a pause cut off, until another one goes on with it. */
  private pausedTurnId: string | undefined;
  /** What was written before a pause. */
  private beforePause = '';
  /** What there is of the message it writes in. */
  private inMessage = new GivenText();
  /** The reply is this and what was written from there on. Between them stands the beginning of an answer that broke off. */
  private whole: { readonly before: string; readonly from: number } = { before: '', from: 0 };
  /** What each turn of the reply said last that it has used, missing as long as it has said nothing. */
  private readonly usedByTurn = new Map<string, TurnUsage | undefined>();
  /** The answers the agent gave for what the program asked. */
  private given: readonly AskedAnswer[] | undefined;
  /** The message the agent finds under what the program asks. */
  private askedFor: string;
  /** The messages in the queue that it goes on with, each once the reply to the one before has ended. */
  private next: readonly string[];
  private readonly unsubscribe: () => void;

  private constructor(
    private readonly deps: OwnReplyDeps,
    readonly sessionId: string,
    /** The message it replies to: the one sent, or an instruction it was stopped for since. */
    public messageId: string,
    turnId: string | undefined,
    private readonly listeners: OwnReplyListeners,
    earlier: readonly EventEnvelope[],
    before?: MessageRecord | undefined,
    private readonly wishes?: ReplyWishes | undefined,
    next: readonly string[] = [],
  ) {
    this.askedFor = messageId;
    this.next = next;
    if (before) {
      if (before.turnId !== undefined) this.usedByTurn.set(before.turnId, before.usage);
      const text = before.turnId === undefined ? before.content : deps.sink.textOfReply(sessionId, before.turnId);
      this.beforePause = text && `${text}\n\n`;
      this.written = this.beforePause;
      this.messageFrom = this.written.length;
    }
    if (turnId !== undefined) this.usedByTurn.set(turnId, undefined);
    if (turnId !== undefined && deps.engine.isCutOffByPause(sessionId, turnId)) {
      this.pausedTurnId = turnId;
      this.beforePause = deps.sink.textOfReply(sessionId, turnId);
      this.written = this.beforePause;
    } else if (turnId !== undefined) {
      this.turnId = turnId;
      this.status = 'running';
    }
    this.unsubscribe = deps.sink.subscribe((env) => this.read(env));
    for (const env of earlier) this.read(env);
  }

  /** Sends the message, which waits for its turn when the session is busy. Throws when the session takes none. */
  static send(
    deps: OwnReplyDeps,
    sessionId: string,
    prompt: string,
    options: OwnReplyListeners & {
      readonly explicitOwnerTurn?: boolean;
      readonly attachments?: readonly AttachmentRecord[] | undefined;
      readonly wishes?: ReplyWishes | undefined;
      /** When GoodVibes itself has worded the message: the line that is read of it. */
      readonly happened?: Happened | undefined;
    } = {},
  ): OwnReply {
    const earlier: EventEnvelope[] = [];
    const stopCollecting = deps.sink.subscribe((env) => { earlier.push(env); });
    const messageId = randomUUID();
    let reply: OwnReply | undefined;
    try {
      const { explicitOwnerTurn = true, attachments, wishes, happened } = options;
      // The reply may begin at once, so what is asked of it is there before the message.
      if (wishes) deps.askedReplies.set(messageId, { wishes, onAnswers: (answers) => { if (reply) reply.given = answers; } });
      const sent = deps.engine.sendMessage(sessionId, prompt, { explicitOwnerTurn, beganByItself: false, attachments, messageId, happened });
      reply = new OwnReply(deps, sessionId, sent.messageId, sent.turnId, options, earlier, undefined, wishes);
      return reply;
    } finally {
      stopCollecting();
      if (!reply) deps.askedReplies.delete(messageId);
    }
  }

  /** Goes on with a message that has been sent already. */
  static follow(
    deps: OwnReplyDeps,
    sessionId: string,
    sent: {
      readonly messageId: string;
      readonly turnId?: string | undefined;
      /** The reply that was cut off, and that this turn goes on with. */
      readonly before?: MessageRecord | undefined;
      /** The messages in the queue that it goes on with after that. */
      readonly next?: readonly string[] | undefined;
    },
    listeners: OwnReplyListeners = {},
  ): OwnReply {
    return new OwnReply(deps, sessionId, sent.messageId, sent.turnId, listeners, [], sent.before, undefined, sent.next);
  }

  /** One more message of the program, which waits in the queue. The reply to it belongs to this one and stands below what was said before. */
  goOnWith(messageId: string): void {
    this.next = [...this.next, messageId];
    this.listeners.onChange?.(this);
  }

  /** The messages in the queue that it has still to go on with. */
  get nextMessages(): readonly string[] {
    return this.next;
  }

  /** What has been written so far, and at the end the whole reply. */
  get content(): string {
    return this.ending ?? this.whole.before + this.written.slice(this.whole.from);
  }

  /** What the program that asked gets of the whole reply: the answer in the chat, and those it wanted beside it. */
  get answers(): readonly AskedAnswer[] {
    const given = this.given ?? [{ text: this.content, isCutOff: false }];
    // One in a form of its own is not all that is in the chat.
    if (this.wishes?.form) return given;
    return given.map((answer, i) => ({ ...answer, text: i === 0 ? this.content : this.beforePause + answer.text }));
  }

  /** The reply goes on in another turn, to this message. What the program allows it is less by what was written already, about 4 characters a token. */
  private askAgainFor(messageId: string): void {
    if (!this.wishes) return;
    const { askedReplies } = this.deps;
    const { longest } = this.wishes;
    const wishes = longest === undefined ? this.wishes : { ...this.wishes, longest: Math.max(1, longest - Math.ceil(this.content.length / 4)) };
    askedReplies.delete(this.askedFor);
    askedReplies.set(messageId, { wishes, onAnswers: (answers) => { this.given = answers; } });
    this.askedFor = messageId;
  }

  /** The tokens of all of it, or none when a part of it has not said what it used. `input` holds the cached ones. */
  get tokens(): ReplyTokens | undefined {
    // Claude Code counts what came from the cache or went there apart.
    const isApart = this.deps.sink.getSession(this.sessionId)?.driverId === 'claude-code';
    let tokens: ReplyTokens | undefined;
    for (const used of this.usedByTurn.values()) {
      if (!used) return undefined;
      const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens = 0 } = used;
      const cached = cacheReadTokens === undefined ? tokens?.cached : (tokens?.cached ?? 0) + cacheReadTokens;
      tokens = {
        input: (tokens?.input ?? 0) + inputTokens + (isApart ? (cacheReadTokens ?? 0) + cacheWriteTokens : 0),
        output: (tokens?.output ?? 0) + outputTokens,
        ...(cached !== undefined ? { cached } : {}),
      };
    }
    return tokens;
  }

  get isOver(): boolean {
    return this.status !== 'queued' && this.status !== 'running';
  }

  /** Whether `content` is the pieces that `onDelta` was given, one after the other. */
  get isAsWritten(): boolean {
    return this.ending === undefined;
  }

  /** Takes the message out of the queue, or stops the reply to it. What it would go on with is taken out first. */
  stop(): void {
    if (this.isOver) return;
    const { next } = this;
    this.next = [];
    try {
      for (const messageId of next) this.deps.engine.deleteQueuedMessage(this.sessionId, messageId);
      if (this.pausedTurnId !== undefined) this.deps.engine.dropPausedTurn(this.sessionId);
      else if (this.turnId === undefined) this.deps.engine.deleteQueuedMessage(this.sessionId, this.messageId);
      else if (this.deps.programActivities.isReplying(this.sessionId, this.turnId)) this.deps.programActivities.stop(this.sessionId);
    } catch {
      // The session is closed or gone, and the message with it.
    }
  }

  /** No longer listens; the message and its reply go on. */
  detach(): void {
    this.unsubscribe();
    this.deps.askedReplies.delete(this.askedFor);
  }

  /** What it has said up to here is over. False when nothing more was sent for it. */
  private goesOnWithNext(said: string): boolean {
    const [messageId, ...next] = this.next;
    if (messageId === undefined) return false;
    this.next = next;
    if (said) {
      this.beforePause += `${said}\n\n`;
      this.write('\n\n');
    }
    this.messageId = messageId;
    this.turnId = undefined;
    this.pausedTurnId = undefined;
    this.status = 'queued';
    this.listeners.onChange?.(this);
    return true;
  }

  private settle(status: 'completed' | 'failed' | 'canceled', content: string | undefined, error?: string): void {
    this.status = status;
    if (content && content !== this.content) this.ending = content;
    this.error = error;
    this.detach();
    this.listeners.onChange?.(this);
  }

  private write(text: string): void {
    this.written += text;
    this.listeners.onDelta?.(text, this);
  }

  /** What comes now is of this message. When the user has written something into the reply, that is another one than before. */
  private goesOnIn(messageId: string): void {
    if (this.writesIn !== undefined && this.writesIn !== messageId) {
      if (this.written.length > this.messageFrom) this.write('\n\n');
      this.beginMessage();
    }
    this.writesIn = messageId;
  }

  /** The last of a very long text comes only with the end of it, and so does all of one that was not written piece by piece. */
  private writeRest(messageId: string, content: string): void {
    if (!content) return;
    this.goesOnIn(messageId);
    this.give(this.inMessage.rest(content));
  }

  private beginMessage(): void {
    this.messageFrom = this.written.length;
    this.inMessage = new GivenText();
  }

  private give({ text, isAnew }: GivenPiece): void {
    if (isAnew) {
      const { before, from } = this.whole;
      const above = before + this.written.slice(from, this.messageFrom);
      if (this.listeners.onAnew) this.listeners.onAnew(above);
      else this.write(`\n\n${ANSWER_BEGINS_ANEW}\n\n`);
      this.messageFrom = this.written.length;
      this.whole = { before: above, from: this.messageFrom };
    }
    if (text) this.write(text);
  }

  /** All that a turn has said, of which `last` stands in its last message. */
  private wholeOf(turnId: string, last: string): string {
    return this.deps.sink.partsOfReply(this.sessionId, turnId).length > 1 ? this.deps.sink.textOfReply(this.sessionId, turnId) : last;
  }

  private read(env: EventEnvelope): void {
    if (this.isOver) return;
    const event = env.event;
    switch (event.type) {
      case 'session.deleted':
        if (event.sessionId === this.sessionId) this.settle('canceled', undefined, 'The session was deleted.');
        return;
      case 'session.updated':
        if (event.session.id === this.sessionId && event.session.status === 'closed') this.settle('canceled', undefined, 'The session was closed.');
        return;
      case 'queue.dequeued':
        if (event.itemId !== this.messageId) return;
        this.turnId = event.turnId;
        this.usedByTurn.set(event.turnId, undefined);
        this.beginMessage();
        this.writesIn = undefined;
        this.status = 'running';
        this.listeners.onChange?.(this);
        return;
      case 'queue.deleted':
        if (event.itemId === this.messageId) {
          if (!this.goesOnWithNext('')) this.settle('canceled', undefined, 'The message was taken out of the queue.');
        } else if (this.next.includes(event.itemId)) {
          this.next = this.next.filter((id) => id !== event.itemId);
          this.listeners.onChange?.(this);
        }
        return;
      case 'turn.delta':
        if (event.turnId !== this.turnId) return;
        this.goesOnIn(event.assistantMessageId);
        this.give(this.inMessage.next(event.delta));
        return;
      case 'message.upserted': {
        // It ends here, and the reply goes on below what was written into it.
        const { id, role, turnId, deliveryState, content } = event.message;
        if (role !== 'assistant' || deliveryState !== 'sent' || turnId === undefined || turnId !== this.turnId) return;
        if (this.writesIn === undefined || this.writesIn === id) this.writeRest(id, content);
        return;
      }
      case 'turn.usage':
        // Nothing at all is what GoodVibes' own agent says when the provider has not said it.
        if (this.usedByTurn.has(event.turnId) && event.usage.inputTokens + event.usage.outputTokens > 0) this.usedByTurn.set(event.turnId, event.usage);
        return;
      case 'turn.started':
        if (event.turnId === this.turnId && event.assistantMessageId === this.writesIn) this.inMessage.beginsAnew();
        if (event.goesOnFrom === undefined || event.goesOnFrom !== this.pausedTurnId) return;
        this.pausedTurnId = undefined;
        this.turnId = event.turnId;
        this.askAgainFor(event.userMessageId);
        this.usedByTurn.set(event.turnId, undefined);
        this.status = 'running';
        this.listeners.onChange?.(this);
        if (this.beforePause) {
          this.beforePause += '\n\n';
          this.write('\n\n');
        }
        this.beginMessage();
        this.writesIn = undefined;
        return;
      case 'turn.completed': {
        if (event.turnId !== this.turnId) return;
        this.writeRest(event.assistantMessageId, event.content);
        const said = this.wholeOf(event.turnId, event.content);
        if (!this.goesOnWithNext(said)) this.settle('completed', this.beforePause + said);
        return;
      }
      case 'turn.failed':
        if (event.turnId !== this.turnId) return;
        if (!this.goesOnWithNext(this.deps.sink.textOfReply(this.sessionId, event.turnId))) this.settle('failed', undefined, event.error);
        return;
      case 'turn.cancelled': {
        if (event.turnId !== (this.turnId ?? this.pausedTurnId)) return;
        if (this.turnId !== undefined) this.writeRest(event.assistantMessageId, event.partialContent);
        if (event.isPaused) {
          this.pausedTurnId = event.turnId;
          this.beforePause += this.wholeOf(event.turnId, event.partialContent);
          this.turnId = undefined;
          this.status = 'queued';
          this.listeners.onChange?.(this);
          return;
        }
        // Stopped for an instruction, it goes on with that in the next turn.
        const instruction = instructionAfter(this.deps.sink, event);
        if (!instruction) {
          const said = this.pausedTurnId === undefined ? this.wholeOf(event.turnId, event.partialContent) : '';
          if (!this.goesOnWithNext(said)) this.settle('canceled', this.beforePause + said, 'The reply was stopped.');
          return;
        }
        this.messageId = instruction.id;
        this.next = this.next.filter((id) => id !== instruction.id);
        this.askAgainFor(instruction.id);
        this.turnId = undefined;
        this.status = 'queued';
        this.listeners.onChange?.(this);
      }
    }
  }
}
