import { randomUUID } from 'node:crypto';
import type { EventEnvelope, MessageRecord, ReplyDivision, SessionEvent } from '@goodvibes/contracts';
import { TextCleaner, type CleanedPlace, type ExportRedactionContext } from '@goodvibes/redaction';
import { cleanShownMessage, cleanSoFar, type WrittenKind } from './export-redaction.ts';

type Piece = Extract<SessionEvent, { type: 'turn.delta' | 'turn.thinking_delta' }>;
type Acknowledgement = Extract<SessionEvent, { type: 'turn.delta_ack' }>;

/** How far a reply, or its thinking, has gone out: counted as it was written, and as the device has it. */
interface Place {
  readonly sessionId: string;
  readonly messageId: string;
  readonly kind: WrittenKind;
  readonly cleaner: TextCleaner;
  written: number;
  sent: number;
  /** Where the reply went on with something else while the end of this waited here. */
  cut?: CleanedPlace | undefined;
}

const KINDS = ['thinking', 'text'] as const;
const kindOf = ({ type }: Piece): WrittenKind => (type === 'turn.delta' ? 'text' : 'thinking');
const placeOf = (turnId: string, kind: WrittenKind): string => `${turnId}\0${kind}`;
const copyOf = (place: Place): Place => ({ ...place, cleaner: place.cleaner.copy() });

/** A reply with what it wrote while it ran. Its last content may be another text, and then its parts have what they had. */
function asWritten(reply: MessageRecord): MessageRecord {
  const { parts = [] } = reply;
  const texts = parts.flatMap((part) => (part.kind === 'text' ? [part] : []));
  if (!texts.some(({ text }) => text !== undefined)) return reply;
  return {
    ...reply,
    // Only blanks belong to no part
    content: ' '.repeat(texts[0]!.at) + texts.map(({ text }) => text ?? '').join(''),
    parts: parts.map((part) => (part.kind === 'text' ? { kind: 'text', at: part.at } : part)),
  };
}

/** A reply as it was when `writtenOf` its text and its thinking was there: the log may be read long after that. */
function upToHere(reply: MessageRecord, writtenOf: (kind: WrittenKind) => number | undefined): MessageRecord {
  const { content, thinking = '', parts = [] } = reply;
  const whole = { text: content, thinking };
  const here = { text: writtenOf('text') ?? content.length, thinking: writtenOf('thinking') ?? thinking.length };
  const end = { text: content.length, thinking: thinking.length };
  let count = parts.length;
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i]!;
    if (part.kind !== 'text' && part.kind !== 'thinking') continue;
    // What comes after a part that still goes on was not there yet. Blanks alone may have come after that.
    if (whole[part.kind].slice(here[part.kind], end[part.kind]).trim()) count = i + 1;
    end[part.kind] = part.at;
  }
  for (const part of parts.slice(count)) {
    if (part.kind === 'text' || part.kind === 'thinking') here[part.kind] = Math.min(here[part.kind], part.at);
  }
  return {
    ...reply,
    deliveryState: 'streaming',
    content: content.slice(0, here.text),
    ...(reply.thinking !== undefined ? { thinking: thinking.slice(0, here.thinking) } : {}),
    parts: parts.slice(0, count),
  };
}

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
  /** The calls, agents and workflows that began while a reply was written. */
  private readonly begun = new Set<string>();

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
      case 'turn.thinking_delta': {
        const places = envelope.seq === 0 ? this.live : this.stored;
        if (event.delta.trim()) this.goesOn([places], event.sessionId, kindOf(event));
        return this.piece(places, envelope, event, context);
      }
      case 'turn.delta_ack':
        return [this.acknowledged(envelope, event, context)];
      case 'turn.tool_call':
        this.begins(event.sessionId, event.tool.callId);
        return [cleaned];
      case 'workflow.updated':
        this.begins(event.sessionId, event.run.runId);
        return [cleaned];
      case 'session.created':
        if (event.agent && !event.isAside && event.session.parentSessionId) this.begins(event.session.parentSessionId, event.session.id);
        return [cleaned];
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
      for (const kind of KINDS) places.delete(placeOf(turnId, kind));
    }
    if (this.live.size + this.stored.size === 0) this.begun.clear();
  }

  /** The reply of a session goes on with a call, an agent or a workflow. The same event also tells what has changed in one. */
  private begins(sessionId: string, id: string): void {
    if (this.begun.has(id)) return;
    this.begun.add(id);
    this.goesOn([this.live, this.stored], sessionId);
  }

  /** The reply of a session goes on with something that is not of this `kind`. */
  private goesOn(seen: readonly ReadonlyMap<string, Place>[], sessionId: string, kind?: WrittenKind): void {
    for (const places of seen) {
      for (const place of places.values()) {
        if (place.sessionId !== sessionId || place.kind === kind) continue;
        const cut = place.cleaner.placeHere();
        if (cut.at === undefined) place.cut = cut;
      }
    }
  }

  /**
   * How a reply is divided so far, when what waited at the end of a part went out after the next had begun. The device
   * would take it for the beginning of that.
   */
  private division(place: Place, context: ExportRedactionContext, places?: ReadonlyMap<string, Place>): { readonly division?: ReplyDivision } {
    if (place.cut?.at === undefined) return {};
    place.cut = undefined;
    const reply = this.replySoFar(place.messageId);
    if (!reply) return {};
    const whole = asWritten(reply);
    const known = places ? upToHere(whole, (kind) => places.get(placeOf(reply.turnId ?? '', kind))?.written) : whole;
    const { tools: _tools, attachments: _attachments, ...written } = known;
    const { parts, content, thinking = '' } = cleanShownMessage(written, context);
    return parts ? { division: { parts, text: content.length, thinking: thinking.length } } : {};
  }

  /** The device has this of the reply now, in place of what came before. */
  private startFrom(reply: MessageRecord, context: ExportRedactionContext): void {
    if (reply.turnId === undefined || reply.role !== 'assistant') return;
    if (reply.deliveryState !== 'streaming') {
      this.forget(reply.turnId);
      return;
    }
    for (const kind of KINDS) {
      const written = kind === 'text' ? reply.content : reply.thinking;
      if (written === undefined) continue;
      const { cleaner, text, cut } = cleanSoFar(reply, kind, context);
      const place: Place = { sessionId: reply.sessionId, messageId: reply.id, kind, cleaner, written: written.length, sent: text.length, cut };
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
    if (isStored) return [{ ...envelope, event: { ...event, delta, offset, ...this.division(place, context, places) } }];
    return delta ? [{ ...envelope, event: { ...event, delta, offset } }] : [];
  }

  /** Where a piece goes on. When this connection has not had what is in front of it, that is read. */
  private placeAt(places: Map<string, Place>, event: Piece, context: ExportRedactionContext): Place | undefined {
    const kind = kindOf(event);
    const key = placeOf(event.turnId, kind);
    const known = places.get(key);
    const isIn = (place: Place | undefined): place is Place => place?.messageId === event.assistantMessageId;
    const offset = event.offset ?? (isIn(known) ? known.written : 0);
    if (isIn(known) && known.written === offset) return known;
    const other = (places === this.live ? this.stored : this.live).get(key);
    const place = isIn(other) && other.written === offset ? copyOf(other) : this.readUpTo(offset, kind, event, context);
    if (place) places.set(key, place);
    else places.delete(key);
    return place;
  }

  private readUpTo(
    offset: number,
    kind: WrittenKind,
    { sessionId, assistantMessageId: messageId, delta }: Piece,
    context: ExportRedactionContext,
  ): Place | undefined {
    if (offset === 0) return { sessionId, messageId, kind, cleaner: new TextCleaner(), written: 0, sent: 0 };
    const reply = this.replySoFar(messageId);
    const written = kind === 'text' ? reply?.content : reply?.thinking;
    if (!reply || !written?.startsWith(delta, offset)) return undefined;
    const { cleaner, text, cut } = cleanSoFar(reply, kind, context, offset);
    return { sessionId, messageId, kind, cleaner, written: offset, sent: text.length, cut };
  }

  /** The device has the text of a stored piece already. The place is not given as a length, since the end of it may still wait here. */
  private acknowledged(envelope: EventEnvelope, event: Acknowledgement, context: ExportRedactionContext): EventEnvelope {
    const key = placeOf(event.turnId, event.deltaKind);
    const live = this.live.get(key);
    const division = live ? this.division(live, context, this.live) : {};
    if (live?.written === event.offset + event.length) this.stored.set(key, copyOf(live));
    else this.stored.delete(key);
    return { ...envelope, event: { ...event, offset: live?.sent ?? 0, length: 0, ...division } };
  }

  /** How far a device has a reply that it has loaded while it ran, if nothing of it has come since. */
  private loadedPlace(messageId: string, kind: WrittenKind, context: ExportRedactionContext): Place | undefined {
    const stored = this.replySoFar(messageId);
    if (!stored) return undefined;
    const reply = asWritten(stored);
    const written = kind === 'text' ? reply.content : reply.thinking;
    if (!written) return undefined;
    const { cleaner, text, cut } = cleanSoFar(reply, kind, context);
    return { sessionId: reply.sessionId, messageId, kind, cleaner, written: written.length, sent: text.length, cut };
  }

  /** What still waited of a turn, now that nothing follows. */
  private ends(
    { ts, sessionId }: EventEnvelope,
    turn: { readonly sessionId: string; readonly turnId: string; readonly assistantMessageId: string },
    context: ExportRedactionContext,
  ): readonly EventEnvelope[] {
    return KINDS.flatMap((kind) => {
      const sent = new Set<number>();
      const key = placeOf(turn.turnId, kind);
      const known = [this.live.get(key), this.stored.get(key)];
      const places = known.some(Boolean) ? known : [this.loadedPlace(turn.assistantMessageId, kind, context)];
      return places.flatMap((place): EventEnvelope[] => {
        if (!place) return [];
        const delta = place.cleaner.rest(context);
        const offset = place.sent;
        if ((!delta && !place.cut) || sent.has(offset)) return [];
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
            ...this.division(place, context),
          },
        }];
      });
    });
  }
}
