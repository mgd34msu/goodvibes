import { randomUUID } from 'node:crypto';
import type { EventEnvelope, MessageRecord, SessionEvent } from '@goodvibes/contracts';
import { TextCleaner, type ExportRedactionContext } from '@goodvibes/redaction';
import { cleanSoFar, type WrittenKind } from './clean-messages.ts';

type Piece = Extract<SessionEvent, { type: 'turn.delta' | 'turn.thinking_delta' }>;
type Acknowledgement = Extract<SessionEvent, { type: 'turn.delta_ack' }>;

/** How far a reply, or its thinking, has gone out: counted as it was written, and as the device has it. */
interface Place {
  readonly messageId: string;
  readonly cleaner: TextCleaner;
  written: number;
  sent: number;
}

const kindOf = ({ type }: Piece): WrittenKind => (type === 'turn.delta' ? 'text' : 'thinking');
const placeOf = (turnId: string, kind: WrittenKind): string => `${turnId}\0${kind}`;
const copyOf = (place: Place): Place => ({ ...place, cleaner: place.cleaner.copy() });

/**
 * The replies that are being written, for one connection of a device with limited rights. What is hidden from it may be cut
 * in two by the pieces a reply comes in, so the end of a piece waits as long as it may be the beginning of that. `offset`
 * counts what the device has.
 */
export class CleanedReplies {
  /** The pieces that go out at once. */
  private readonly live = new Map<string, Place>();
  /** The same text again as the log has it. The device puts both together by their places. */
  private readonly stored = new Map<string, Place>();

  constructor(private readonly replySoFar: (messageId: string) => MessageRecord | undefined) {}

  /** What goes out in place of an event of which the device may know `cleaned`. */
  inPlaceOf(envelope: EventEnvelope, cleaned: EventEnvelope, context: ExportRedactionContext): readonly EventEnvelope[] {
    const { event } = envelope;
    switch (event.type) {
      case 'turn.started':
        this.forget(event.turnId);
        return [cleaned];
      case 'message.upserted':
        this.startFrom(event.message, context);
        return [cleaned];
      case 'turn.delta':
      case 'turn.thinking_delta':
        return this.piece(envelope.seq === 0 ? this.live : this.stored, envelope, event, context);
      case 'turn.delta_ack':
        return [this.acknowledged(envelope, event)];
      case 'turn.completed':
      case 'turn.cancelled':
      case 'turn.failed': {
        const ends = this.ends(envelope, event, context);
        this.forget(event.turnId);
        return [...ends, cleaned];
      }
      default:
        return [cleaned];
    }
  }

  private forget(turnId: string): void {
    for (const places of [this.live, this.stored]) {
      places.delete(placeOf(turnId, 'text'));
      places.delete(placeOf(turnId, 'thinking'));
    }
  }

  /** The device has this of the reply now, in place of what came before. */
  private startFrom(reply: MessageRecord, context: ExportRedactionContext): void {
    if (reply.turnId === undefined || reply.role !== 'assistant') return;
    if (reply.deliveryState !== 'streaming') {
      this.forget(reply.turnId);
      return;
    }
    for (const kind of ['text', 'thinking'] as const) {
      const written = kind === 'text' ? reply.content : reply.thinking;
      if (written === undefined) continue;
      const { cleaner, text } = cleanSoFar(reply, kind, context);
      const place: Place = { messageId: reply.id, cleaner, written: written.length, sent: text.length };
      this.live.set(placeOf(reply.turnId, kind), place);
      this.stored.set(placeOf(reply.turnId, kind), copyOf(place));
    }
  }

  private piece(places: Map<string, Place>, envelope: EventEnvelope, event: Piece, context: ExportRedactionContext): readonly EventEnvelope[] {
    const isStored = places === this.stored;
    const place = this.placeAt(places, event, context);
    if (!place) {
      // What it goes on from is no longer there. The end of the turn brings the whole reply.
      const { offset: _offset, ...rest } = event;
      return isStored ? [{ ...envelope, event: { ...rest, delta: '' } }] : [];
    }
    const delta = place.cleaner.next(event.delta, context);
    const offset = place.sent;
    place.written += event.delta.length;
    place.sent += delta.length;
    // The device also counts the events of the log, so one of those goes out without text as well.
    return delta || isStored ? [{ ...envelope, event: { ...event, delta, offset } }] : [];
  }

  /** Where a piece goes on. When this connection has not had what is in front of it, that is read. */
  private placeAt(places: Map<string, Place>, event: Piece, context: ExportRedactionContext): Place | undefined {
    const kind = kindOf(event);
    const key = placeOf(event.turnId, kind);
    const known = places.get(key);
    const offset = event.offset ?? known?.written ?? 0;
    if (known?.written === offset) return known;
    const other = (places === this.live ? this.stored : this.live).get(key);
    const place = other?.written === offset ? copyOf(other) : this.readUpTo(offset, kind, event, context);
    if (place) places.set(key, place);
    else places.delete(key);
    return place;
  }

  private readUpTo(offset: number, kind: WrittenKind, { assistantMessageId: messageId, delta }: Piece, context: ExportRedactionContext): Place | undefined {
    if (offset === 0) return { messageId, cleaner: new TextCleaner(), written: 0, sent: 0 };
    const reply = this.replySoFar(messageId);
    const written = kind === 'text' ? reply?.content : reply?.thinking;
    if (!reply || !written?.startsWith(delta, offset)) return undefined;
    const { cleaner, text } = cleanSoFar(reply, kind, context, offset);
    return { messageId, cleaner, written: offset, sent: text.length };
  }

  /** The device has the text of a stored piece already. The place is not given as a length, since the end of it may still wait here. */
  private acknowledged(envelope: EventEnvelope, event: Acknowledgement): EventEnvelope {
    const key = placeOf(event.turnId, event.deltaKind);
    const live = this.live.get(key);
    if (live?.written === event.offset + event.length) this.stored.set(key, copyOf(live));
    else this.stored.delete(key);
    return { ...envelope, event: { ...event, offset: live?.sent ?? 0, length: 0 } };
  }

  /** What still waited of a turn, now that nothing follows. */
  private ends(
    { ts, sessionId }: EventEnvelope,
    turn: { readonly sessionId: string; readonly turnId: string },
    context: ExportRedactionContext,
  ): readonly EventEnvelope[] {
    return (['thinking', 'text'] as const).flatMap((kind) => {
      const sent = new Set<number>();
      return [this.live, this.stored].flatMap((places): EventEnvelope[] => {
        const place = places.get(placeOf(turn.turnId, kind));
        const delta = place?.cleaner.rest(context);
        if (!place || !delta) return [];
        const offset = place.sent;
        place.sent += delta.length;
        if (sent.has(offset)) return [];
        sent.add(offset);
        return [{
          seq: 0,
          eventId: randomUUID(),
          ts,
          ...(sessionId !== undefined ? { sessionId } : {}),
          event: {
            type: kind === 'text' ? 'turn.delta' : 'turn.thinking_delta',
            sessionId: turn.sessionId,
            turnId: turn.turnId,
            assistantMessageId: place.messageId,
            delta,
            offset,
          },
        }];
      });
    });
  }
}
