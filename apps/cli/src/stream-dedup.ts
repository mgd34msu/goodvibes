import type { EventEnvelope } from '@goodvibes/contracts';

const MAX_TRACKED_STREAMS = 512;

/**
 * Offset-aware streaming delta deduplicator for CLI/TUI/ACP event consumers.
 *
 * `EventSink.emitStreamingDelta` emits both immediate ephemeral envelopes (`seq: 0`)
 * and batched durable envelopes (`seq > 0`) carrying the same character `offset`.
 * This guard tracks the highest delivered character offset per
 * `(eventType, turnId, assistantMessageId)` so no consumer ever duplicates text
 * or thinking deltas even if a transport or replay emits overlapping frames.
 *
 * When the model is lost in the middle of an answer the reply begins anew under the same ids, and all of its text comes once
 * more. A `turn.started` that only comes again after a reconnect is dropped.
 */
export class StreamingDeltaDeduplicator {
  private readonly delivered = new Map<string, number>();
  private readonly lastDurableSeq = new Map<string, number>();
  private readonly begunAt = new Map<string, number>();

  process(envelope: EventEnvelope): EventEnvelope | null {
    const ev = envelope.event;
    if (ev.type === 'turn.started') {
      const deltaKey = `turn.delta:${ev.turnId}:${ev.assistantMessageId}`;
      const thinkKey = `turn.thinking_delta:${ev.turnId}:${ev.assistantMessageId}`;
      const begunAt = this.begunAt.get(deltaKey);
      if (begunAt !== undefined && envelope.seq <= begunAt) return null;
      this.begunAt.set(deltaKey, envelope.seq);
      this.delivered.set(deltaKey, 0);
      this.delivered.set(thinkKey, 0);
      this.lastDurableSeq.delete(deltaKey);
      this.lastDurableSeq.delete(thinkKey);
      this.prune();
      return envelope;
    }
    if (ev.type === 'turn.completed' || ev.type === 'turn.cancelled' || ev.type === 'turn.failed') {
      const deltaKey = `turn.delta:${ev.turnId}:${ev.assistantMessageId}`;
      const thinkKey = `turn.thinking_delta:${ev.turnId}:${ev.assistantMessageId}`;
      this.delivered.delete(deltaKey);
      this.delivered.delete(thinkKey);
      this.lastDurableSeq.delete(deltaKey);
      this.lastDurableSeq.delete(thinkKey);
      return envelope;
    }
    if (ev.type === 'message.upserted') {
      // What follows of a reply that came with text goes on after that text. One without a turn of its own is its own stream.
      const { id, turnId = id, deliveryState, content } = ev.message;
      if (deliveryState === 'streaming') this.delivered.set(`turn.delta:${turnId}:${id}`, content.length);
      return envelope;
    }
    if (ev.type !== 'turn.delta' && ev.type !== 'turn.thinking_delta') {
      return envelope;
    }

    if (!ev.delta) return null;
    const key = `${ev.type}:${ev.turnId}:${ev.assistantMessageId}`;
    const already = this.delivered.get(key) ?? 0;
    const offset = ev.offset;

    if (offset === undefined) {
      // Legacy / synthetic envelope without explicit offset:
      // - Drop duplicate/replayed durable frames (`seq <= lastDurableSeq`).
      // - Drop ephemeral frames (`seq === 0`) once durable delivery has already started for this stream.
      const prevSeq = this.lastDurableSeq.get(key);
      if (envelope.seq > 0) {
        if (prevSeq !== undefined && envelope.seq <= prevSeq) {
          return null;
        }
        this.lastDurableSeq.set(key, envelope.seq);
      } else if (prevSeq !== undefined) {
        return null;
      }
      this.delivered.set(key, already + ev.delta.length);
      this.prune();
      return envelope;
    }

    const end = offset + ev.delta.length;
    if (end <= already) {
      if (envelope.seq > 0) {
        const prevSeq = this.lastDurableSeq.get(key) ?? 0;
        if (envelope.seq > prevSeq) this.lastDurableSeq.set(key, envelope.seq);
      }
      return null;
    }
    if (offset < already) {
      const unseen = ev.delta.slice(already - offset);
      if (!unseen) return null;
      this.delivered.set(key, end);
      if (envelope.seq > 0) {
        const prevSeq = this.lastDurableSeq.get(key) ?? 0;
        if (envelope.seq > prevSeq) this.lastDurableSeq.set(key, envelope.seq);
      }
      this.prune();
      return {
        ...envelope,
        event: {
          ...ev,
          delta: unseen,
          offset: already,
        },
      };
    }
    if (offset > already && envelope.seq === 0) {
      // Out-of-order ephemeral frame ahead of durable cursor: wait for durable fill.
      return null;
    }
    this.delivered.set(key, end);
    if (envelope.seq > 0) {
      const prevSeq = this.lastDurableSeq.get(key) ?? 0;
      if (envelope.seq > prevSeq) this.lastDurableSeq.set(key, envelope.seq);
    }
    this.prune();
    return envelope;
  }

  reset(): void {
    this.delivered.clear();
    this.lastDurableSeq.clear();
    this.begunAt.clear();
  }

  private prune(): void {
    while (this.delivered.size > MAX_TRACKED_STREAMS) {
      const oldest = this.delivered.keys().next().value;
      if (oldest === undefined) break;
      this.delivered.delete(oldest);
      this.lastDurableSeq.delete(oldest);
    }
    while (this.begunAt.size > MAX_TRACKED_STREAMS) {
      const oldest = this.begunAt.keys().next().value;
      if (oldest === undefined) break;
      this.begunAt.delete(oldest);
    }
  }
}
