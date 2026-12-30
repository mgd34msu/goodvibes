/**
 * A reply that can be talked to while it works: what the user writes into it, and the calls that go on beside the
 * conversation meanwhile. The model gets the result of such a call in a message of its own once it is there.
 */
import type { AttachmentRecord } from '@goodvibes/contracts';
import type { CallsBeside } from '@goodvibes/tools-core';
import type { ConversationMessage } from './wire-shared.ts';

/** What the user has written into a reply, or GoodVibes tells of there. */
export interface MessageIn {
  readonly id: string;
  /** What the model reads. */
  readonly content: string;
  /** What the user wrote of it. */
  readonly written: string;
  readonly attachments?: readonly AttachmentRecord[] | undefined;
  /** It interrupts: the text that is being written ends where it is. */
  readonly endsText?: boolean | undefined;
  /** The user didn't write it: it tells of something that has happened. Nobody waits for an answer, so the next step reads it. */
  readonly isNews?: boolean | undefined;
  /** The agent itself has written it to the user, outside of this reply. It reads it with the next message or step, and nothing waits for that. */
  readonly isOwn?: boolean | undefined;
}

/** A message that waits for the next step of the work, and what the model has said to it already. */
interface WaitingMessage extends MessageIn {
  answered?: string;
}

/** A call that isn't waited for any more. */
export interface CallBeside {
  readonly callId: string;
  readonly toolName: string;
  readonly label: string;
  readonly startedAt: number;
  /** The message of the reply that the call was made in. */
  readonly turnMessageId: string | undefined;
  /** How far it is, with what a command has written in about so many bytes. */
  readonly progress: (bytes: number) => string;
  readonly stop: (why: string) => void;
  /** As it would have stood right after the call. It always comes, also when the call is stopped. */
  readonly result: Promise<ConversationMessage>;
}

/** Most calls end within this time, and then the model needs no second request for their results. In a conversation nobody notices it. */
const SOON_MS = 300;

const quoted = (text: string): string => `"""\n${text.trim()}\n"""`;

const READ_AT_WORK = '[The user wrote this while you were at work. Answer it first, in a sentence or two, and go on with your work in the same answer: '
  + 'your next tool call comes right after your words. What you were asked for before still holds, unless the message says otherwise.]';

const TOLD_AT_WORK = '[This has happened while you were at work. Say first, in a sentence or two, what the user has to know of it, and go on with your work in the same answer: '
  + 'your next tool call comes right after your words. What you were asked for before still holds.]';

const WRITTEN_BY_ITSELF = '[While you were at work you looked at something by yourself, and wrote this to the user:\n';
const ANSWERED_BEFORE = "[The user wrote this while you were at the step before, and you have answered it already. The user has read this answer, so don't say it again:\n";
const GO_ON_AFTER_ANSWER = '\nDo now what is still to be done for the message, and go on with your work. When nothing is left to do or to say, end here without a word.]';

/** What the agent reads of something it has written by itself while it was at work. */
const writtenByItself = (text: string): string =>
  `${WRITTEN_BY_ITSELF}${quoted(text)}\nThe user has it already, so don't say it again. Nobody waits for you to answer it.]`;

const unquoted = (text: string): string => text.replace(/^"""\n/, '').replace(/\n"""$/, '');

/**
 * What a message says that a reply took in, apart from what the model was told with it; and what the model had answered to it
 * by then. What it has written by itself is only an answer.
 */
export function withoutNote(content: string): { readonly words: string; readonly answer?: string } {
  if (content.startsWith(WRITTEN_BY_ITSELF)) return { words: '', answer: unquoted(content.slice(WRITTEN_BY_ITSELF.length, content.lastIndexOf('\n'))) };
  for (const note of [READ_AT_WORK, TOLD_AT_WORK]) {
    const at = content.lastIndexOf(`\n\n${note}`);
    if (at >= 0) return { words: content.slice(0, at) };
  }
  const at = content.lastIndexOf(`\n\n${ANSWERED_BEFORE}`);
  if (at < 0) return { words: content };
  const answer = content.slice(at + 2 + ANSWERED_BEFORE.length, content.endsWith(GO_ON_AFTER_ANSWER) ? -GO_ON_AFTER_ANSWER.length : undefined);
  return { words: content.slice(0, at), answer: unquoted(answer) };
}

/** What a call gave back that went on beside the conversation, without the line that says so. */
export const withoutHeading = (content: string): string =>
  content.replace(/^\[The result of [^]*?, which went on beside the conversation(?: and failed)?:\]\n/, '');

export class WorkBeside implements CallsBeside {
  private messages: WaitingMessage[] = [];
  private results: ConversationMessage[] = [];
  private readonly calls = new Map<string, CallBeside>();
  /** The ids of all there have been, also of those that are over. */
  private readonly known = new Set<string>();
  private bell = Promise.withResolvers<void>();
  private isClosed = false;
  /** Hears of every message at once, while the model is at a step. */
  onMessage: ((message: MessageIn) => void) | undefined;

  constructor(private readonly signal: AbortSignal) {
    signal.addEventListener('abort', this.ring, { once: true });
  }

  private readonly ring = (): void => {
    this.bell.resolve();
    this.bell = Promise.withResolvers();
  };

  /** False when the reply takes nothing in any more. */
  isOpen(): boolean {
    return !this.isClosed && !this.signal.aborted;
  }

  put(message: MessageIn): void {
    this.messages.push(message);
    if (message.isOwn) return;
    this.onMessage?.(message);
    this.ring();
  }

  /** Whether one waits that the model has to say or do something about. */
  get hasMessage(): boolean {
    return this.messages.some(({ isOwn }) => !isOwn);
  }

  /** What of the user the model has not said a word to yet. */
  unanswered(): MessageIn[] {
    return this.messages.filter(({ answered, isNews, isOwn }) => answered === undefined && !isNews && !isOwn);
  }

  /**
   * What the user has written and still waits, with what the model has said to it, for one more answer beside a step, and what
   * the model has written by itself before that. `note` goes with the last.
   */
  conversation(note: string): ConversationMessage[] {
    const newest = this.messages.findLast(({ isNews, isOwn }) => !isNews && !isOwn);
    const written = this.messages.slice(0, newest ? this.messages.indexOf(newest) + 1 : 0).filter(({ isNews }) => !isNews);
    return written.flatMap(({ id, content, attachments, answered, isOwn }): ConversationMessage[] => [
      {
        id,
        role: 'user',
        content: isOwn ? writtenByItself(content) : id === newest?.id ? `${content}\n\n${note}${this.goingOn()}` : content,
        ...(attachments?.length ? { attachments } : {}),
      },
      ...(answered === undefined ? [] : [{ role: 'assistant' as const, content: answered }]),
    ]);
  }

  /** What the model can tell the user of the calls that go on, without having to ask for it. */
  private goingOn(): string {
    const lines = [...this.calls.values()].map(({ callId, toolName, label, startedAt, progress }) => {
      const soFar = progress(1_000);
      return `- ${label} (${toolName}, ${callId}), for ${Math.round((Date.now() - startedAt) / 1000)} s${soFar ? `. So far:\n${quoted(soFar)}` : ''}`;
    });
    return lines.length > 0 ? `\n[This goes on beside you now:\n${lines.join('\n')}]` : '';
  }

  /** The model has answered these beside the step it is at. */
  answer(messages: readonly MessageIn[], text: string): void {
    for (const message of this.messages) {
      if (messages.some(({ id }) => id === message.id)) message.answered = text;
    }
  }

  /** Waits for the next message or result, unless there is one already. */
  async untilNews(): Promise<void> {
    while (!this.signal.aborted && !this.hasMessage && this.results.length === 0 && this.calls.size > 0) await this.bell.promise;
  }

  /** Waits until a message has come in and a call that ends soon has ended. */
  private async untilAsked(): Promise<void> {
    while (!this.hasMessage) {
      if (this.signal.aborted) return new Promise<never>(() => {});
      await this.bell.promise;
    }
    await new Promise((resolve) => setTimeout(resolve, SOON_MS));
  }

  /** Settles with `work`, or as soon as a message has come in: then it goes on beside the conversation. Gives whether it is done. */
  async doneOrAsked(work: Promise<void>): Promise<boolean> {
    return Promise.race([work.then(() => true), this.untilAsked().then(() => false)]);
  }

  /** This call is not waited for any more. */
  add(call: CallBeside): void {
    this.calls.set(call.callId, call);
    this.known.add(call.callId);
    void call.result.then((result) => {
      this.calls.delete(call.callId);
      const { content, isError, images } = result;
      this.results.push({
        role: 'user',
        written: '',
        toolName: call.toolName,
        endsCall: call.callId,
        turnMessageId: call.turnMessageId,
        content: `[The result of ${call.toolName} (${call.label}), which went on beside the conversation${isError ? ' and failed' : ''}:]\n${content}`,
        ...(images ? { images } : {}),
      });
      this.ring();
    });
  }

  /** What stands in the place of its result until then. */
  static placeholder({ callId, toolName }: Pick<CallBeside, 'callId' | 'toolName'>, isAsking: boolean): ConversationMessage {
    return {
      role: 'tool',
      toolCallId: callId,
      toolName,
      goesOn: true,
      content: `[${isAsking ? 'This call waits for its approval' : 'This call is not over yet'}, and a message has come in. So it goes on beside the conversation, and its result comes by itself as soon as it is there. `
        + `Don't wait for it, and don't make the call again. bg_exec gives with the action "output" and the id ${callId} how far it is, and ends it with the action "stop".]`,
    };
  }

  list(): ReturnType<CallsBeside['list']> {
    return [...this.calls.values()];
  }

  knows(callId: string): boolean {
    return this.known.has(callId);
  }

  progress(callId: string, bytes: number): string | undefined {
    return this.calls.get(callId)?.progress(bytes);
  }

  stop(callId: string): boolean {
    const call = this.calls.get(callId);
    call?.stop('The agent stopped it');
    return call !== undefined;
  }

  /** Whether neither a message waits nor a call goes on. */
  get isDone(): boolean {
    return !this.hasMessage && this.results.length === 0 && this.calls.size === 0;
  }

  /** Takes nothing in from now on, unless something is still to be done. Gives whether that is so. */
  close(): boolean {
    this.isClosed ||= this.isDone;
    return this.isClosed;
  }

  /** What the model gets with its next step, or, when the reply `isOver`, with the next message. */
  take(isOver: boolean): {
    readonly results: ConversationMessage[];
    readonly messages: ConversationMessage[];
    /** Those of them that the model has to say or do something about. */
    readonly requests: ConversationMessage[];
  } {
    const { results, messages } = this;
    this.results = [];
    this.messages = [];
    const goingOn = isOver ? '' : this.goingOn();
    const newest = messages.findLastIndex(({ isOwn }) => !isOwn);
    const noteOn = ({ answered, isNews }: WaitingMessage, isNewest: boolean): string[] => {
      if (answered !== undefined) return [`${ANSWERED_BEFORE}${quoted(answered)}${GO_ON_AFTER_ANSWER}`];
      return isOver ? [] : [`${isNews ? TOLD_AT_WORK : READ_AT_WORK}${isNewest ? goingOn : ''}`];
    };
    const taken = messages.map((message, i): ConversationMessage => (message.isOwn
      ? { id: message.id, role: 'user', written: '', content: writtenByItself(message.content), takenIn: 'answered' }
      : {
        id: message.id,
        role: 'user',
        written: message.written,
        content: [message.content, ...noteOn(message, i === newest)].join('\n\n'),
        ...(message.attachments?.length ? { attachments: message.attachments } : {}),
        takenIn: message.answered === undefined ? 'to-answer' : 'answered',
      }));
    return { results, messages: taken, requests: taken.filter((_message, i) => !messages[i]?.isOwn) };
  }

  /** The reply is over: ends what still goes on, and waits until it has. */
  async end(): Promise<void> {
    this.isClosed = true;
    this.signal.removeEventListener('abort', this.ring);
    const running = [...this.calls.values()];
    for (const call of running) call.stop('The reply ended before it was over');
    await Promise.all(running.map(({ result }) => result));
    this.ring();
  }
}
