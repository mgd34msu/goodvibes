import type { EventEnvelope } from '@goodvibes/contracts';
import { hasLongText } from '@goodvibes/contracts/large-json';

/**
 * Clients that are behind read the log each at its own pace. As long as one of them still reads an event with a very long
 * text, it is there once for all of them.
 */
export class LongEvents {
  private readonly bySeq = new Map<number, WeakRef<EventEnvelope>>();

  /** The one that is there already, or this one. */
  shared(envelope: EventEnvelope): EventEnvelope {
    if (!hasLongText(envelope.event)) return envelope;
    const known = this.bySeq.get(envelope.seq)?.deref();
    if (known) return known;
    for (const [seq, event] of this.bySeq) if (!event.deref()) this.bySeq.delete(seq);
    this.bySeq.set(envelope.seq, new WeakRef(envelope));
    return envelope;
  }
}
