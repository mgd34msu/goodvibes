import type { EventEnvelope } from '@goodvibes/contracts';
import type { EventSink } from './event-sink.ts';

export interface EventReader {
  /** It wants the events of this session, and those of none. */
  readonly sessionId?: string | undefined;
  /** Whether it has read nearly all it was given. If not, `readOn` is to be called once it has. */
  readonly hasRoom: () => boolean;
  /**
   * When it is gone, `end` is to be called. Returns false after only a part of a long event went out: then it is given
   * once more for the next part, as soon as there is room.
   */
  readonly give: (envelope: EventEnvelope) => boolean;
  /**
   * Gives it the state as a whole, and returns how far in the log that goes, or undefined when it is gone. `after` is
   * where the log no longer goes on for it.
   */
  readonly giveState: (after: number | undefined) => Promise<number | undefined>;
}

const replyOf = ({ event }: EventEnvelope): string | undefined => ('assistantMessageId' in event ? event.assistantMessageId : undefined);

/**
 * Gives one reader the events, no faster than it takes them. Nothing is kept for one that doesn't read: it gets no more,
 * and what it has missed comes from the log once it reads on.
 */
export class EventFeed {
  /** It has got everything in the log up to here. */
  private seq: number | undefined;
  /** The event of which it has got only some parts. Reading a long one again for each part would take longer than sending it. */
  private begun: EventEnvelope | undefined;
  /** It gets events as they come. Otherwise from the log. */
  private isUpToDate = false;
  private isReading = false;
  private isCalled = false;
  private isOver = false;
  /** Only who comes back may have missed too much. Who reads slowly gets everything. */
  private mostMissed: number | undefined;
  /** Whether the reader is what it waits for. */
  private isBehind = false;
  private readonly waiting = new Set<{ readonly seq: number; readonly goOn: () => void }>();
  /**
   * The running replies of which a piece didn't get to it, each with the event that brings what is missing, once that is
   * stored. Newer pieces of them wait for it: a text would stand before thoughts that came first.
   */
  private readonly missed = new Map<string, number | undefined>();

  /** `after` is what the reader says it has got. */
  constructor(private readonly sink: Pick<EventSink, 'getCurrentSeq' | 'readEventsSinceAsync'>, private readonly reader: EventReader, after?: number) {
    this.seq = after || undefined;
  }

  /** Gives it what it has missed, as far as it has room. The first call begins. */
  async readOn(): Promise<void> {
    this.isCalled = true;
    if (this.isReading) return;
    this.isReading = true;
    try {
      while (!this.isUpToDate && !this.isOver) {
        if (this.reader.hasRoom()) {
          if (!this.begun || this.giveWhole(this.begun)) await this.readNext();
          this.letGoOn();
        } else if (this.isCalled) {
          this.isCalled = false;
        } else {
          this.isBehind = true;
          return;
        }
      }
    } finally {
      this.isReading = false;
    }
  }

  /** An event that was stored just now. */
  stored(envelope: EventEnvelope): void {
    const reply = replyOf(envelope);
    if (reply !== undefined && this.missed.has(reply)) this.missed.set(reply, this.missed.get(reply) ?? envelope.seq);
    // Reading may have been faster
    if (!this.isUpToDate || envelope.seq <= (this.seq ?? 0)) return;
    this.isUpToDate = this.reader.hasRoom();
    this.isBehind = !this.isUpToDate;
    if (this.isBehind || this.giveWhole(envelope)) return;
    // What comes after it is read from the log
    this.isUpToDate = false;
    this.isBehind = !this.isOver;
  }

  /** A piece of a running reply. It may go missing: the log gets it a moment later. */
  live(envelope: EventEnvelope): void {
    const { sessionId, hasRoom, give } = this.reader;
    if (this.isOver || (sessionId !== undefined && envelope.sessionId !== sessionId)) return;
    const reply = replyOf(envelope);
    if (this.isUpToDate && hasRoom() && (reply === undefined || !this.missed.has(reply))) give(envelope);
    else if (reply !== undefined) this.missed.set(reply, undefined);
  }

  /**
   * For what must not get to the reader before the events until now. Undefined when it doesn't have to wait: only a
   * reader that is behind does not have them, or will not have them at once.
   */
  givenAll(): Promise<void> | undefined {
    if (!this.isBehind) return undefined;
    return new Promise((goOn) => { this.waiting.add({ seq: this.sink.getCurrentSeq(), goOn }); });
  }

  /** The reader gets nothing more. */
  end(): void {
    this.isOver = true;
    this.isUpToDate = false;
    this.begun = undefined;
    this.letGoOn();
  }

  /** Gives the event with all its parts, unless there is no more room before the last. */
  private giveWhole(envelope: EventEnvelope): boolean {
    this.seq = envelope.seq;
    this.begun = envelope;
    while (!this.reader.give(envelope)) {
      if (!this.isOver && this.reader.hasRoom()) continue;
      this.seq = envelope.seq - 1;
      return false;
    }
    this.begun = undefined;
    const reply = replyOf(envelope);
    if (reply !== undefined && envelope.seq >= (this.missed.get(reply) ?? Infinity)) this.missed.delete(reply);
    return true;
  }

  private letGoOn(): void {
    if (this.isUpToDate || this.isOver) this.isBehind = false;
    for (const one of this.waiting) {
      if (this.isBehind && one.seq > (this.seq ?? 0)) continue;
      this.waiting.delete(one);
      one.goOn();
    }
  }

  private async readNext(): Promise<void> {
    const { sink, reader } = this;
    const page = this.seq === undefined ? undefined : await sink.readEventsSinceAsync(this.seq, reader.sessionId, this.mostMissed);
    if (this.isOver) return;
    if (!page || page.gap) {
      // The state is newer than all of them
      this.missed.clear();
      const seq = await reader.giveState(page && this.seq);
      if (seq === undefined) this.end();
      this.seq = seq;
    } else {
      for (const envelope of page.events) {
        // What is left of the page is read again
        if (this.isOver || !reader.hasRoom() || !this.giveWhole(envelope)) return;
      }
      this.seq = page.upTo;
    }
    this.mostMissed = Infinity;
    this.isUpToDate = !this.isOver && (this.seq ?? 0) >= sink.getCurrentSeq();
  }
}
