import type { Database } from 'bun:sqlite';
import type { SessionEvent } from '@goodvibes/contracts';

/** A longer text is not stored a second time with the event that brings it, nor with the turn that begins with it. */
export const VERY_LONG_CHARS = 100_000;

type EventWithText = Extract<SessionEvent, { type: 'turn.completed' | 'turn.cancelled' | 'message.upserted' | 'queue.enqueued' | 'queue.edited' }>;

/** The event itself, with an empty text and beside it the message that has the text. */
type EventWithoutText = EventWithText & { readonly textIn: string };

const hasText = (event: SessionEvent): event is EventWithText => event.type === 'turn.completed' || event.type === 'turn.cancelled'
  || event.type === 'message.upserted' || event.type === 'queue.enqueued' || event.type === 'queue.edited';

function textOf(event: EventWithText): string {
  switch (event.type) {
    case 'message.upserted': return event.message.content;
    case 'queue.enqueued': return event.item.content;
    case 'turn.cancelled': return event.partialContent;
    default: return event.content;
  }
}

/** The message with the text, or the one that waits with it. */
function messageOf(event: EventWithText): string {
  switch (event.type) {
    case 'message.upserted': return event.message.id;
    case 'queue.enqueued': return event.item.id;
    case 'queue.edited': return event.itemId;
    default: return event.assistantMessageId;
  }
}

function withText(event: EventWithText, content: string): EventWithText {
  switch (event.type) {
    case 'message.upserted': return { ...event, message: { ...event.message, content } };
    case 'queue.enqueued': return { ...event, item: { ...event.item, content } };
    case 'turn.cancelled': return { ...event, partialContent: content };
    default: return { ...event, content };
  }
}

/** Whether storing what the event brings writes a very long text. */
export const bringsVeryLongText = (event: SessionEvent): boolean => (event.type === 'turn.delta' || event.type === 'turn.thinking_delta'
  ? (event.offset ?? 0) + event.delta.length > VERY_LONG_CHARS
  : hasText(event) && textOf(event).length > VERY_LONG_CHARS);

export const textLengthOf = (event: SessionEvent): number => (hasText(event) ? textOf(event).length : 0);

/** The event for the list of events. */
export function eventToStore(event: SessionEvent): string {
  if (!hasText(event) || textOf(event).length <= VERY_LONG_CHARS) return JSON.stringify(event);
  return JSON.stringify({ ...withText(event, ''), textIn: messageOf(event) } satisfies EventWithoutText);
}

/** A stored event, whole again. A message that waited keeps its id when it is sent. */
export function storedEvent(db: Database, json: string): SessionEvent {
  const stored = JSON.parse(json) as SessionEvent | EventWithoutText;
  if (!('textIn' in stored)) return stored;
  const { textIn, ...event } = stored;
  const statement = db.prepare<{ content: string }, [string]>(
    'SELECT content FROM queued_messages WHERE id = ?1 UNION ALL SELECT content FROM messages WHERE id = ?1 LIMIT 1',
  );
  try {
    return withText(event, statement.get(textIn)?.content ?? '');
  } finally {
    statement.finalize();
  }
}
