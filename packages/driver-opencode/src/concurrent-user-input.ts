/**
 * What the user writes in OpenCode 1 while a turn of GoodVibes begins. The turn opens a stream of its own, and until
 * that has told of the turn's message, the stream before it is the only one that knows of all that came earlier.
 */
import type { OpenCodeEvent } from './event-stream.ts';
import type { OpenCodeMessage } from './message-pages.ts';
import { MISSED_MESSAGES } from './missed-events.ts';
import { isMarked } from './message-ownership.ts';

type Fields = Readonly<Record<string, unknown>>;

const record = (value: unknown): Fields =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Fields) : {};

const isHalfText = ({ type, time }: Fields): boolean => (type === 'text' || type === 'reasoning') && record(time)['end'] === undefined;

export class TypedMeanwhile {
  /** The user's messages that no turn has shown, and the answers to them. */
  private readonly messages = new Map<string, { readonly info: Fields; readonly parts: Map<unknown, Fields> }>();
  /** The user's messages of which more parts can come, as nothing else has come since. */
  private readonly unfinished = new Set<string>();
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
    const info = record(data['info']);
    const part = record(data['part']);
    const id = String(info['id'] ?? part['messageID']);
    this.finish(id);
    const before = this.messages.get(id);
    if (type === 'message.part.updated') {
      before?.parts.set(part['id'], part);
      // The stream of the turn may have missed a part of the answer.
      if (before && before.info['role'] !== 'user' && !isHalfText(part)) this.show?.(event);
    } else if (type === 'message.updated') {
      const isOfUser = info['role'] === 'user';
      if (before || (isOfUser ? !this.input.isKnown(id) : this.messages.has(String(info['parentID'])))) {
        this.messages.set(id, { info, parts: before?.parts ?? new Map<unknown, Fields>() });
      }
      if (isOfUser && !before && this.messages.has(id)) {
        this.unfinished.add(id);
        this.show?.(event);
      }
    }
    if (isMarked(part, this.input.sessionId)) this.isOver = true;
    this.endIfOver();
  }

  /** The stream of the turn is open. Shows what was noted, and from then on what else the user has written before the turn's message. */
  handOver(show: (event: OpenCodeEvent) => void): void {
    // Also without any: it tells that a text can come of which the stream has not seen the beginning.
    show({ type: MISSED_MESSAGES, data: { messages: this.told((id) => !this.unfinished.has(id)) } });
    this.show = show;
    this.endIfOver();
  }

  /** What was noted, when the turn has ended before its stream was open. */
  get untold(): readonly OpenCodeMessage[] {
    return this.show ? [] : this.told(() => true);
  }

  private told(isWithParts: (id: string) => boolean): readonly OpenCodeMessage[] {
    return [...this.messages].map(([id, { info, parts }]) => ({ info, parts: isWithParts(id) ? [...parts.values()] : [] }));
  }

  /** Shows the parts of a message together: the stream of the turn tells of other things between them. */
  private finish(except?: string): void {
    for (const id of this.unfinished) {
      const parts = this.messages.get(id)?.parts;
      if (id === except || !parts?.size) continue;
      this.unfinished.delete(id);
      for (const part of parts.values()) this.show?.({ type: 'message.part.updated', data: { part } });
    }
  }

  private endIfOver(): void {
    if (!this.isOver || !this.show) return;
    this.finish();
    if (this.unfinished.size === 0) this.input.onOver();
  }
}
