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
 */
export class StreamingDeltaDeduplicator {
  private readonly delivered = new Map<string, number>();

  process(envelope: EventEnvelope): EventEnvelope | null {
    const ev = envelope.event;
    if (ev.type === 'turn.started') {
      this.delivered.set(`turn.delta:${ev.turnId}:${ev.assistantMessageId}`, 0);
      this.delivered.set(`turn.thinking_delta:${ev.turnId}:${ev.assistantMessageId}`, 0);
      this.prune();
      return envelope;
    }
    if (ev.type === 'turn.completed' || ev.type === 'turn.cancelled' || ev.type === 'turn.failed') {
      this.delivered.delete(`turn.delta:${ev.turnId}:${ev.assistantMessageId}`);
      this.delivered.delete(`turn.thinking_delta:${ev.turnId}:${ev.assistantMessageId}`);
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
      // Legacy / synthetic envelope without explicit offset: drop ephemeral duplicates if durable already started,
      // otherwise advance sequentially.
      this.delivered.set(key, already + ev.delta.length);
      this.prune();
      return envelope;
    }

    const end = offset + ev.delta.length;
    if (end <= already) {
      return null;
    }
    if (offset < already) {
      const unseen = ev.delta.slice(already - offset);
      if (!unseen) return null;
      this.delivered.set(key, end);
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
    this.prune();
    return envelope;
  }

  reset(): void {
    this.delivered.clear();
  }

  private prune(): void {
    while (this.delivered.size > MAX_TRACKED_STREAMS) {
      const oldest = this.delivered.keys().next().value;
      if (oldest === undefined) break;
      this.delivered.delete(oldest);
    }
  }
}
