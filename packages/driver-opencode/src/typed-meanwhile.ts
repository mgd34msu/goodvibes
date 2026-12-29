/**
 * What the user writes in OpenCode 1 while a turn of GoodVibes begins. The turn opens a stream of its own, and until
 * that has told of the turn's message, the stream before it is the only one that knows of all that came earlier.
 */
import type { OpenCodeEvent } from './event-stream.ts';
import { MISSED_MESSAGES } from './missed.ts';
import { isMarked } from './own-messages.ts';

type Fields = Readonly<Record<string, unknown>>;

const record = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};

export class TypedMeanwhile {
  /** The user's messages that no turn has shown, and the answers to them. */
  private readonly messages = new Map<string, { readonly info: Fields; readonly parts: Map<unknown, Fields> }>();
  private show: ((event: OpenCodeEvent) => void) | undefined;
  private isOver = false;

  constructor(private readonly input: {
    readonly sessionId: string;
    readonly isKnown: (messageId: string) => boolean;
    /** The stream has told of the turn's own message, and so of everything before it. */
    readonly onOver: () => void;
  }) {}

  /** Takes an event of the conversation. The pieces of a text are left out: it comes once more as a whole. */
  note(event: OpenCodeEvent): void {
    const { type, data } = event;
    if (type !== 'message.updated' && type !== 'message.part.updated') return;
    const info = record(data['info']);
    const part = record(data['part']);
    const id = String(info['id'] ?? part['messageID']);
    const before = this.messages.get(id);
    if (type === 'message.part.updated') {
      before?.parts.set(part['id'], part);
    } else if (before || (info['role'] === 'user' ? !this.input.isKnown(id) : this.messages.has(String(info['parentID'])))) {
      this.messages.set(id, { info, parts: before?.parts ?? new Map<unknown, Fields>() });
    }
    // The answers come over the turn's own stream by now.
    if (this.messages.get(id)?.info['role'] === 'user') this.show?.(event);
    if (!isMarked(part, this.input.sessionId)) return;
    this.isOver = true;
    if (this.show) this.input.onOver();
  }

  /** The stream of the turn is open. Shows what was noted, and from then on what else the user has written before the turn's message. */
  handOver(show: (event: OpenCodeEvent) => void): void {
    const messages = [...this.messages.values()].map(({ info, parts }) => ({ info, parts: [...parts.values()] }));
    if (messages.length > 0) show({ type: MISSED_MESSAGES, data: { messages } });
    this.show = show;
    if (this.isOver) this.input.onOver();
  }
}
