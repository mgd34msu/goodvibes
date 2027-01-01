import { randomUUID } from 'node:crypto';
import {
  firstChars,
  unrefTimer,
  type EventEnvelope,
  type SessionEvent,
} from '@goodvibes/contracts';
import { endsInHalf } from './surrogate-pair-guard.ts';

export type StreamingDeltaEvent = Extract<SessionEvent, { type: 'turn.delta' | 'turn.thinking_delta' }>;
export type StreamingDeltaKind = StreamingDeltaEvent['type'];
export type DeltaAckKind = 'text' | 'thinking';

/** What an event says of the reply it is about. */
interface Reply {
  readonly sessionId: string;
  readonly turnId: string;
  readonly assistantMessageId: string;
}

export interface PendingStreamingDelta {
  readonly kind: StreamingDeltaKind;
  readonly sessionId: string;
  readonly turnId: string;
  readonly assistantMessageId: string;
  readonly offset: number;
  /** When the first of it came. */
  readonly at: number;
  delta: string;
}

export const LIVE_DELTA_COALESCE_INTERVAL_MS = 16;
export const LIVE_DELTA_COALESCE_MAX_CHARS = 256;
export const DURABLE_DELTA_FLUSH_INTERVAL_MS = 50;
export const DURABLE_DELTA_FLUSH_MAX_CHARS = 512;
const DURABLE_DELTA_FLUSH_SHARE = 16;
/** With each piece the whole message is written, about 16 ms for a million characters. This keeps that to a thirtieth of the time. */
const DURABLE_CHARS_PER_PAUSE_MS = 2_000;

const MAX_TRACKED_DELTA_STREAMS = 1000;
const MAX_CLIENT_LIVE_RANGES = 256;
/** A slow line carries that in a third of a second. */
const PART_CHARS = 32 * 1024;

function makeSinkStreamKey(
  sessionId: string,
  turnId: string,
  assistantMessageId: string,
  kind: StreamingDeltaKind,
): string {
  return `${sessionId}\0${turnId}\0${assistantMessageId}\0${kind}`;
}

function makeClientRangeKey(
  sessionId: string,
  turnId: string,
  assistantMessageId: string,
  deltaKind: DeltaAckKind,
): string {
  return `${sessionId}\0${turnId}\0${assistantMessageId}\0${deltaKind}`;
}

export function deltaKindFromEventType(kind: StreamingDeltaKind): DeltaAckKind {
  return kind === 'turn.delta' ? 'text' : 'thinking';
}

function buildLiveDeltaEnvelope(item: PendingStreamingDelta): EventEnvelope {
  return {
    seq: 0,
    eventId: randomUUID(),
    ts: item.at,
    sessionId: item.sessionId,
    event: item.kind === 'turn.delta'
      ? {
          type: 'turn.delta',
          sessionId: item.sessionId,
          turnId: item.turnId,
          assistantMessageId: item.assistantMessageId,
          delta: item.delta,
          offset: item.offset,
        }
      : {
          type: 'turn.thinking_delta',
          sessionId: item.sessionId,
          turnId: item.turnId,
          assistantMessageId: item.assistantMessageId,
          delta: item.delta,
          offset: item.offset,
        },
  };
}

export function buildDeltaAckEnvelope(envelope: EventEnvelope): EventEnvelope | null {
  const ev = envelope.event;
  if (ev.type !== 'turn.delta' && ev.type !== 'turn.thinking_delta') return null;
  if (typeof ev.offset !== 'number' || !Number.isSafeInteger(ev.offset) || ev.offset < 0) {
    return null;
  }
  return {
    seq: envelope.seq,
    eventId: envelope.eventId,
    ts: envelope.ts,
    ...(envelope.sessionId !== undefined ? { sessionId: envelope.sessionId } : {}),
    event: {
      type: 'turn.delta_ack',
      sessionId: ev.sessionId,
      turnId: ev.turnId,
      assistantMessageId: ev.assistantMessageId,
      deltaKind: deltaKindFromEventType(ev.type),
      offset: ev.offset,
      length: ev.delta.length,
    },
  };
}

export interface CoalescerCallbacks {
  readonly hasLiveSubscribers: () => boolean;
  readonly emitLive: (envelope: EventEnvelope) => void;
  readonly onDurableFlushDue: () => void;
}

/**
 * Coordinates two-tier streaming delta coalescing for `EventSink`:
 * 1. Ephemeral live fanout (`seq: 0`): immediate zero-TTFT flush on the first token
 *    of a stream, then 16ms / 256-char micro-coalescing to cut WS frame overhead.
 * 2. Durable SQLite persistence (`seq > 0`): 50ms / 512-char batching (a sixteenth of the text so far when
 *    that is more) with full text preserved in SQLite for reconnect/gap replay. Texts of over 100,000 characters
 *    are written at longer intervals, the longer the text, and not whenever something of another session is.
 */
export class StreamingDeltaCoalescer {
  private readonly pendingLive = new Map<string, PendingStreamingDelta>();
  private readonly pendingDurable = new Map<string, PendingStreamingDelta>();
  private readonly deltaOffsets = new Map<string, number>();
  private readonly firstTokenFlushed = new Set<string>();
  private readonly liveDeliveredEnd = new Map<string, number>();
  private liveFlushTimer: ReturnType<typeof setTimeout> | null = null;
  private durableFlushTimer: ReturnType<typeof setTimeout> | null = null;
  /** The sessions with a very long text that waits to be stored. */
  private readonly longFlushTimers = new Map<string, ReturnType<typeof setTimeout>>();

  emit(
    event: StreamingDeltaEvent,
    resolvedSessionId: string,
    callbacks: CoalescerCallbacks,
  ): void {
    const key = makeSinkStreamKey(
      resolvedSessionId,
      event.turnId,
      event.assistantMessageId,
      event.type,
    );
    // Text and thinking keep the order they came in: what is waiting of the one goes out before the other.
    const otherKey = makeSinkStreamKey(
      resolvedSessionId,
      event.turnId,
      event.assistantMessageId,
      event.type === 'turn.delta' ? 'turn.thinking_delta' : 'turn.delta',
    );
    if (this.pendingLive.has(otherKey)) this.flushLive(callbacks.hasLiveSubscribers, callbacks.emitLive);
    // Stored rows are in the order each kind first came, so only going back to the first of the two needs a flush.
    if (this.pendingDurable.has(otherKey) && this.pendingDurable.has(key)) {
      const first = [...this.pendingDurable.keys()].find((k) => k === key || k === otherKey);
      if (first === key) callbacks.onDurableFlushDue();
    }

    const offset = event.offset ?? this.deltaOffsets.get(key) ?? 0;
    if (this.deltaOffsets.size >= MAX_TRACKED_DELTA_STREAMS && !this.deltaOffsets.has(key)) {
      for (const oldKey of this.deltaOffsets.keys()) {
        if (!this.pendingDurable.has(oldKey) && !this.pendingLive.has(oldKey)) {
          this.deltaOffsets.delete(oldKey);
          this.firstTokenFlushed.delete(oldKey);
          this.liveDeliveredEnd.delete(oldKey);
          break;
        }
      }
    }
    const nextEnd = offset + event.delta.length;
    this.deltaOffsets.set(key, nextEnd);
    const at = Date.now();

    const existingDurable = this.pendingDurable.get(key);
    if (existingDurable) {
      existingDurable.delta += event.delta;
    } else {
      this.pendingDurable.set(key, {
        kind: event.type,
        sessionId: resolvedSessionId,
        turnId: event.turnId,
        assistantMessageId: event.assistantMessageId,
        offset,
        at,
        delta: event.delta,
      });
    }

    if (callbacks.hasLiveSubscribers()) {
      if (!this.firstTokenFlushed.has(key)) {
        this.firstTokenFlushed.add(key);
        this.liveDeliveredEnd.set(key, nextEnd);
        callbacks.emitLive(
          buildLiveDeltaEnvelope({
            kind: event.type,
            sessionId: resolvedSessionId,
            turnId: event.turnId,
            assistantMessageId: event.assistantMessageId,
            offset,
            at,
            delta: event.delta,
          }),
        );
      } else {
        const existingLive = this.pendingLive.get(key);
        if (existingLive) {
          existingLive.delta += event.delta;
        } else {
          this.pendingLive.set(key, {
            kind: event.type,
            sessionId: resolvedSessionId,
            turnId: event.turnId,
            assistantMessageId: event.assistantMessageId,
            offset,
            at,
            delta: event.delta,
          });
        }
        const currentLive = this.pendingLive.get(key)!;
        if (currentLive.delta.length >= LIVE_DELTA_COALESCE_MAX_CHARS) {
          this.flushLive(callbacks.hasLiveSubscribers, callbacks.emitLive);
        } else if (!this.liveFlushTimer) {
          this.liveFlushTimer = setTimeout(() => {
            this.liveFlushTimer = null;
            this.flushLive(callbacks.hasLiveSubscribers, callbacks.emitLive);
          }, LIVE_DELTA_COALESCE_INTERVAL_MS);
          unrefTimer(this.liveFlushTimer);
        }
      }
    }

    const flush = (): void => {
      try {
        callbacks.onDurableFlushDue();
      } catch {
        // Retain pendingDurable on transient SQLite errors; next boundary/timer will retry
      }
    };
    // Text and thinking stand in one row.
    const written = nextEnd + (this.deltaOffsets.get(otherKey) ?? 0);
    const pauseMs = written / DURABLE_CHARS_PER_PAUSE_MS;
    if (pauseMs > DURABLE_DELTA_FLUSH_INTERVAL_MS) {
      if (this.longFlushTimers.has(resolvedSessionId)) return;
      const timer = setTimeout(() => {
        this.longFlushTimers.delete(resolvedSessionId);
        flush();
      }, pauseMs);
      this.longFlushTimers.set(resolvedSessionId, timer);
      unrefTimer(timer);
      return;
    }
    const currentDurable = this.pendingDurable.get(key);
    if (
      currentDurable
      && currentDurable.delta.length >= Math.max(DURABLE_DELTA_FLUSH_MAX_CHARS, written / DURABLE_DELTA_FLUSH_SHARE)
    ) {
      callbacks.onDurableFlushDue();
      return;
    }

    if (!this.durableFlushTimer) {
      this.durableFlushTimer = setTimeout(() => {
        this.durableFlushTimer = null;
        flush();
      }, DURABLE_DELTA_FLUSH_INTERVAL_MS);
      unrefTimer(this.durableFlushTimer);
    }
  }

  flushLive(
    hasLiveSubscribers: () => boolean,
    emitLive: (envelope: EventEnvelope) => void,
  ): number {
    if (this.liveFlushTimer) {
      clearTimeout(this.liveFlushTimer);
      this.liveFlushTimer = null;
    }
    if (this.pendingLive.size === 0) return 0;
    const batch = [...this.pendingLive.entries()];
    this.pendingLive.clear();
    if (!hasLiveSubscribers()) return 0;

    let emitted = 0;
    for (const [key, item] of batch) {
      if (!item.delta) continue;
      this.liveDeliveredEnd.set(key, item.offset + item.delta.length);
      emitLive(buildLiveDeltaEnvelope(item));
      emitted += 1;
    }
    return emitted;
  }

  /** All that waits to be stored; with `sessionIds` without the very long texts of other sessions. */
  collectDurableBatch(sessionIds?: ReadonlyArray<string | undefined>): {
    readonly keys: readonly string[];
    readonly entries: ReadonlyArray<{ readonly event: SessionEvent; readonly sessionId: string; readonly at: number }>;
  } {
    if (this.durableFlushTimer) {
      clearTimeout(this.durableFlushTimer);
      this.durableFlushTimer = null;
    }
    if (this.pendingDurable.size === 0) {
      return { keys: [], entries: [] };
    }
    const keys: string[] = [];
    const entries: Array<{ readonly event: SessionEvent; readonly sessionId: string; readonly at: number }> = [];
    for (const id of this.longFlushTimers.keys()) if (!sessionIds || sessionIds.includes(id)) this.clearLongTimer(id);
    for (const [key, item] of this.pendingDurable.entries()) {
      if (this.longFlushTimers.has(item.sessionId)) continue;
      keys.push(key);
      const delta = endsInHalf(item.delta) ? item.delta.slice(0, -1) : item.delta;
      if (!delta) continue;
      entries.push({
        sessionId: item.sessionId,
        at: item.at,
        event: item.kind === 'turn.delta'
          ? {
              type: 'turn.delta',
              sessionId: item.sessionId,
              turnId: item.turnId,
              assistantMessageId: item.assistantMessageId,
              delta,
              offset: item.offset,
            }
          : {
              type: 'turn.thinking_delta',
              sessionId: item.sessionId,
              turnId: item.turnId,
              assistantMessageId: item.assistantMessageId,
              delta,
              offset: item.offset,
            },
      });
    }
    return { keys, entries };
  }

  /** What of a reply and its thinking is not stored yet, in the order in which it will be. */
  waiting(assistantMessageId: string): readonly PendingStreamingDelta[] {
    return [...this.pendingDurable.values()].filter((item) => item.assistantMessageId === assistantMessageId);
  }

  /** What a very long reply has more than is stored of it, when that is only text. */
  unstoredText({ sessionId, turnId, assistantMessageId }: Reply): PendingStreamingDelta | undefined {
    if (!this.longFlushTimers.has(sessionId)) return undefined;
    if (this.pendingDurable.has(makeSinkStreamKey(sessionId, turnId, assistantMessageId, 'turn.thinking_delta'))) return undefined;
    return this.pendingDurable.get(makeSinkStreamKey(sessionId, turnId, assistantMessageId, 'turn.delta'));
  }

  /** These are stored, except for half a character at the end of one, which waits for its other half. */
  deleteDurableKeys(keys: readonly string[]): void {
    for (const key of keys) {
      const item = this.pendingDurable.get(key);
      this.pendingDurable.delete(key);
      if (!item || !endsInHalf(item.delta)) continue;
      const stored = item.delta.length - 1;
      this.pendingDurable.set(key, { ...item, offset: item.offset + stored, delta: item.delta.slice(stored) });
    }
  }

  getLiveDeliveredOffset(
    sessionId: string,
    turnId: string,
    assistantMessageId: string,
    kind: StreamingDeltaKind,
  ): number {
    return this.liveDeliveredEnd.get(
      makeSinkStreamKey(sessionId, turnId, assistantMessageId, kind),
    ) ?? 0;
  }

  private clearLongTimer(sessionId: string): void {
    clearTimeout(this.longFlushTimers.get(sessionId));
    this.longFlushTimers.delete(sessionId);
  }

  clearTurn(sessionId: string, turnId: string, assistantMessageId: string): void {
    this.clearLongTimer(sessionId);
    const textKey = makeSinkStreamKey(sessionId, turnId, assistantMessageId, 'turn.delta');
    const thinkKey = makeSinkStreamKey(sessionId, turnId, assistantMessageId, 'turn.thinking_delta');
    for (const key of [textKey, thinkKey]) {
      this.pendingLive.delete(key);
      this.pendingDurable.delete(key);
      this.deltaOffsets.delete(key);
      this.firstTokenFlushed.delete(key);
      this.liveDeliveredEnd.delete(key);
    }
  }

  purgeSession(sessionId: string): void {
    this.clearLongTimer(sessionId);
    const prefix = `${sessionId}\0`;
    for (const key of [...this.pendingLive.keys()]) {
      if (key.startsWith(prefix)) this.pendingLive.delete(key);
    }
    for (const key of [...this.pendingDurable.keys()]) {
      if (key.startsWith(prefix)) this.pendingDurable.delete(key);
    }
    for (const key of [...this.deltaOffsets.keys()]) {
      if (key.startsWith(prefix)) this.deltaOffsets.delete(key);
    }
    for (const key of [...this.firstTokenFlushed]) {
      if (key.startsWith(prefix)) this.firstTokenFlushed.delete(key);
    }
    for (const key of [...this.liveDeliveredEnd.keys()]) {
      if (key.startsWith(prefix)) this.liveDeliveredEnd.delete(key);
    }
  }

  clearTimers(): void {
    if (this.liveFlushTimer) {
      clearTimeout(this.liveFlushTimer);
      this.liveFlushTimer = null;
    }
    if (this.durableFlushTimer) {
      clearTimeout(this.durableFlushTimer);
      this.durableFlushTimer = null;
    }
    for (const id of this.longFlushTimers.keys()) this.clearLongTimer(id);
  }
}

interface DeliveredRange {
  start: number;
  end: number;
}

/** One for all clients, so that it is made into a text only once. */
const acks = new WeakMap<EventEnvelope, EventEnvelope>();

function ackOf(envelope: EventEnvelope): EventEnvelope {
  const ack = acks.get(envelope) ?? buildDeltaAckEnvelope(envelope) ?? envelope;
  acks.set(envelope, ack);
  return ack;
}

type Piece = readonly [sessionId: string, turnId: string, assistantMessageId: string, deltaKind: DeltaAckKind, offset: number, length: number];

function pieceIn({ event }: EventEnvelope): Piece | undefined {
  if ((event.type !== 'turn.delta' && event.type !== 'turn.thinking_delta') || event.offset === undefined) return undefined;
  return [event.sessionId, event.turnId, event.assistantMessageId, deltaKindFromEventType(event.type), event.offset, event.delta.length];
}

/** What one client was given of the replies that are being written, piece by piece. */
export class ClientLiveDeltaTracker {
  private readonly ranges = new Map<string, DeliveredRange>();
  /** The sessions it has loaded, each with the last event that its answer knew of. */
  private readonly loaded = new Map<string, number>();

  /** The client gets the session as it is after the event `cursor`, with all pieces up to there. */
  loads(sessionId: string, cursor: number): void {
    this.loaded.set(sessionId, cursor);
  }

  /**
   * What goes to the client for this event. Of a piece it has already, it only hears that it is stored now. Of one it has
   * the beginning of, a client that `takesRest` gets the rest: it has to notice when something in front of it is missing.
   * Nothing for one that is not stored yet and goes on after something the client has missed: that comes with the stored one.
   */
  inPlaceOf(envelope: EventEnvelope, takesRest = false): EventEnvelope | undefined {
    const piece = pieceIn(envelope);
    const { event } = envelope;
    if (!piece || (event.type !== 'turn.delta' && event.type !== 'turn.thinking_delta')) return envelope;
    const [sessionId, turnId, messageId, kind, offset] = piece;
    const has = this.ranges.get(makeClientRangeKey(sessionId, turnId, messageId, kind));
    if (envelope.seq === 0) return has && offset > has.end ? undefined : envelope;
    if (envelope.seq <= (this.loaded.get(sessionId) ?? 0) || this.coversRange(...piece)) return ackOf(envelope);
    if (!takesRest || !has || offset < has.start || offset >= has.end) return envelope;
    return { ...envelope, event: { ...event, offset: has.end, delta: event.delta.slice(has.end - offset) } };
  }

  /**
   * The same for a client that keeps the texts (`texts=once`). It gets a long piece in parts: each but the last as if the
   * piece were not stored yet, and as long as `isLast` is false the event is to be given once more. So nothing long is on
   * its way that is not wanted any more when the client loads the session.
   */
  partInPlaceOf(envelope: EventEnvelope): { readonly sent: EventEnvelope | undefined; readonly isLast: boolean } {
    const sent = this.inPlaceOf(envelope, true);
    if (!sent || sent.seq === 0) return { sent, isLast: true };
    const { event } = sent;
    if (
      (event.type !== 'turn.delta' && event.type !== 'turn.thinking_delta')
      || event.offset === undefined
      || event.delta.length <= PART_CHARS
    ) return { sent, isLast: true };
    return { sent: { ...sent, seq: 0, event: { ...event, delta: firstChars(event.delta, PART_CHARS) } }, isLast: false };
  }

  /** After the event went to the client. */
  given(envelope: EventEnvelope): void {
    const piece = pieceIn(envelope);
    if (piece) this.recordRange(...piece);
    const { event } = envelope;
    switch (event.type) {
      case 'turn.started':
      case 'turn.completed':
      case 'turn.cancelled':
      case 'turn.failed':
        this.clearTurn(event.sessionId, event.turnId, event.assistantMessageId);
        break;
      case 'session.deleted':
      case 'session.rewound':
        this.clearSession(event.sessionId);
        break;
    }
  }

  recordRange(
    sessionId: string,
    turnId: string,
    assistantMessageId: string,
    deltaKind: DeltaAckKind,
    offset: number,
    length: number,
  ): void {
    if (length <= 0 || !Number.isSafeInteger(offset) || offset < 0) return;
    const key = makeClientRangeKey(sessionId, turnId, assistantMessageId, deltaKind);
    const end = offset + length;
    const existing = this.ranges.get(key);
    if (!existing) {
      if (this.ranges.size >= MAX_CLIENT_LIVE_RANGES) {
        const oldest = this.ranges.keys().next().value;
        if (oldest !== undefined) this.ranges.delete(oldest);
      }
      this.ranges.set(key, { start: offset, end });
      return;
    }
    // Refresh LRU order
    this.ranges.delete(key);
    if (offset <= existing.end && end >= existing.start) {
      existing.start = Math.min(existing.start, offset);
      existing.end = Math.max(existing.end, end);
      this.ranges.set(key, existing);
    } else {
      // Disjoint gap: do not claim contiguous coverage across the missing range
      this.ranges.set(key, { start: offset, end });
    }
  }

  coversRange(
    sessionId: string,
    turnId: string,
    assistantMessageId: string,
    deltaKind: DeltaAckKind,
    offset: number,
    length: number,
  ): boolean {
    if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 0) {
      return false;
    }
    if (length === 0) return true;
    const key = makeClientRangeKey(sessionId, turnId, assistantMessageId, deltaKind);
    const existing = this.ranges.get(key);
    return existing !== undefined && existing.start <= offset && existing.end >= offset + length;
  }

  clearTurn(sessionId: string, turnId: string, assistantMessageId: string): void {
    this.ranges.delete(makeClientRangeKey(sessionId, turnId, assistantMessageId, 'text'));
    this.ranges.delete(makeClientRangeKey(sessionId, turnId, assistantMessageId, 'thinking'));
  }

  clearSession(sessionId: string): void {
    const prefix = `${sessionId}\0`;
    for (const key of [...this.ranges.keys()]) {
      if (key.startsWith(prefix)) this.ranges.delete(key);
    }
  }

  clear(): void {
    this.ranges.clear();
    this.loaded.clear();
  }
}
