/**
 * The messages that running replies are written in. One goes on in a message of its own below what the user has written into
 * it, and below what was written beside it, such as something urgent from the assistant.
 */
import { isStillEmpty, isWaitRow, type MessageRecord, type ToolActivitySummary } from '@goodvibes/contracts';
import type { EventSink } from './event-sink.ts';

/** What a reply was at when something was written beside it. That is finished above, and its next step stands below. */
interface Step {
  at: 'nothing' | 'words' | 'calls';
  /** The calls that have no result yet. A model can ask for several with one step. */
  readonly open: Set<string>;
}

const stepOf = (reply: MessageRecord): Step => {
  const { tools = [], parts = [] } = reply;
  const last = parts.at(-1);
  const call = last?.kind === 'tool' ? tools.find(({ callId }) => callId === last.callId) : undefined;
  const isAtWords = !last || last.kind === 'text' || last.kind === 'thinking' || (call !== undefined && isWaitRow(call));
  return {
    at: isStillEmpty(reply) ? 'nothing' : isAtWords ? 'words' : 'calls',
    open: new Set(tools.flatMap((tool) => (tool.status === 'running' && !isWaitRow(tool) ? tool.callId : []))),
  };
};

/** One of the messages of a reply that is written in several. */
export interface ReplyPart {
  readonly sessionId: string;
  readonly turnId: string;
  readonly messageId: string;
}

const keyOf = (sessionId: string, turnId: string): string => `${sessionId}\0${turnId}`;

export class ReplyParts {
  /** The message a reply goes on in now, when that isn't the one it began in. */
  private readonly goesOnIn = new Map<string, string>();
  /** The replies that something stands below that was written beside them. */
  private readonly steps = new Map<string, Step>();
  /** For a reply that has gone on below such a message: the first of those that its program takes for the one it writes in. */
  private readonly takenFor = new Map<string, string>();

  constructor(
    private readonly sink: EventSink,
    /** The reply goes on in `messageId`, which has nothing in it yet, below what was written to it or beside it. */
    private readonly onGoesOn: (part: ReplyPart) => void = () => {},
  ) {}

  /** The message that a reply goes on in, which began in `messageId`. */
  now(sessionId: string, turnId: string, messageId: string): string {
    return this.goesOnIn.get(keyOf(sessionId, turnId)) ?? messageId;
  }

  isDivided(sessionId: string, turnId: string): boolean {
    return this.goesOnIn.has(keyOf(sessionId, turnId));
  }

  /** Its program has taken in what was sent since it began. */
  goOnBelow(sessionId: string, turnId: string): MessageRecord | undefined {
    return this.goesOnBelow(sessionId, turnId, this.sink.goOnBelow(sessionId, turnId));
  }

  /** The model gave no answer to what stands at its end, but calls of it go on. */
  goOnAfterFailure(sessionId: string, turnId: string, error: string): MessageRecord | undefined {
    return this.goesOnBelow(sessionId, turnId, this.sink.goOnAfterFailure(sessionId, turnId, error));
  }

  private goesOnBelow(sessionId: string, turnId: string, reply: MessageRecord | undefined): MessageRecord | undefined {
    if (!reply) return undefined;
    const key = keyOf(sessionId, turnId);
    this.goesOnIn.set(key, reply.id);
    this.steps.delete(key);
    this.takenFor.delete(key);
    this.tell(sessionId, turnId, reply.id);
    return reply;
  }

  private tell(sessionId: string, turnId: string, messageId: string): void {
    // The first one has only moved below what was written before it said anything.
    if (this.sink.partsOfReply(sessionId, turnId)[0]?.id !== messageId) this.onGoesOn({ sessionId, turnId, messageId });
  }

  /** Something was written into the chat that is no part of the reply that runs there. */
  wroteBeside(sessionId: string, turnId: string): void {
    const reply = this.sink.replyOfTurn(sessionId, turnId);
    if (reply?.deliveryState === 'streaming') this.steps.set(keyOf(sessionId, turnId), stepOf(reply));
  }

  /** The reply says this. Gives it as it is to be shown: a program puts a blank line before what it says after a call. */
  says(sessionId: string, turnId: string, text: string): string {
    if (this.steps.size === 0) return text;
    const step = this.steps.get(keyOf(sessionId, turnId));
    if (!step || step.at === 'words') return text;
    if (!text.trim()) return '';
    this.divide(sessionId, turnId);
    return text.replace(/^\n+/, '');
  }

  /** The reply shows this call, or something new of it. */
  calls(sessionId: string, turnId: string, tool: ToolActivitySummary): void {
    if (this.steps.size === 0) return;
    const step = this.steps.get(keyOf(sessionId, turnId));
    if (!step) return;
    if (isWaitRow(tool)) {
      if (step.at === 'nothing') step.at = 'words';
      return;
    }
    if (this.sink.turnOfCall(sessionId, tool.callId, turnId) === undefined) {
      if (step.at === 'nothing' || (step.at === 'calls' && step.open.size === 0)) {
        this.divide(sessionId, turnId);
        return;
      }
      step.at = 'calls';
    }
    if (tool.status === 'running') step.open.add(tool.callId);
    else step.open.delete(tool.callId);
  }

  callEnded(sessionId: string, turnId: string, callId: string): void {
    if (this.steps.size > 0) this.steps.get(keyOf(sessionId, turnId))?.open.delete(callId);
  }

  private divide(sessionId: string, turnId: string): void {
    const key = keyOf(sessionId, turnId);
    this.steps.delete(key);
    const above = this.sink.replyOfTurn(sessionId, turnId)?.id;
    const below = this.sink.goOnBelow(sessionId, turnId)?.id;
    // One that has said nothing yet goes there itself.
    if (above === undefined || below === undefined || above === below) return;
    this.goesOnIn.set(key, below);
    if (!this.takenFor.has(key)) this.takenFor.set(key, above);
    this.tell(sessionId, turnId, below);
  }

  /** `content` is what the program says it has written in its message. Gives what of that is new in the one the reply ends in. */
  restOf(sessionId: string, turnId: string, content: string): string {
    const first = this.takenFor.get(keyOf(sessionId, turnId));
    if (first === undefined) return content;
    const parts = this.sink.partsOfReply(sessionId, turnId);
    const written = parts.at(-1)?.content ?? '';
    let rest = content.trim();
    if (written.trim() && rest.endsWith(written.trim())) return written;
    for (const { content: above } of parts.slice(parts.findIndex(({ id }) => id === first), -1)) {
      if (!rest.startsWith(above.trim())) return written;
      rest = rest.slice(above.trim().length).trimStart();
    }
    return rest;
  }

  /** The turn has run. */
  over(sessionId: string, turnId: string): void {
    for (const known of [this.goesOnIn, this.steps, this.takenFor]) known.delete(keyOf(sessionId, turnId));
  }
}
