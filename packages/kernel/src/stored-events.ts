import type { Database } from 'bun:sqlite';
import type { SessionEvent } from '@goodvibes/contracts';

/** A longer text is not stored a second time with the event that brings it. */
const VERY_LONG_CHARS = 100_000;

type EventWithText = Extract<SessionEvent, { type: 'turn.completed' | 'turn.cancelled' | 'message.upserted' }>;

/** The event itself, with an empty text and beside it the message that has the text. */
type EventWithoutText = EventWithText & { readonly textIn: string };

const hasText = (event: SessionEvent): event is EventWithText =>
  event.type === 'turn.completed' || event.type === 'turn.cancelled' || event.type === 'message.upserted';

function textOf(event: EventWithText): string {
  if (event.type === 'message.upserted') return event.message.content;
  return event.type === 'turn.completed' ? event.content : event.partialContent;
}

function withText(event: EventWithText, content: string): EventWithText {
  if (event.type === 'message.upserted') return { ...event, message: { ...event.message, content } };
  return event.type === 'turn.completed' ? { ...event, content } : { ...event, partialContent: content };
}

/** Whether storing what the event brings writes a very long text. */
export const bringsVeryLongText = (event: SessionEvent): boolean => (event.type === 'turn.delta' || event.type === 'turn.thinking_delta'
  ? (event.offset ?? 0) + event.delta.length > VERY_LONG_CHARS
  : hasText(event) && textOf(event).length > VERY_LONG_CHARS);

export const textLengthOf = (event: SessionEvent): number => (hasText(event) ? textOf(event).length : 0);

/** The event for the list of events. */
export function eventToStore(event: SessionEvent): string {
  if (!hasText(event) || textOf(event).length <= VERY_LONG_CHARS) return JSON.stringify(event);
  const textIn = event.type === 'message.upserted' ? event.message.id : event.assistantMessageId;
  return JSON.stringify({ ...withText(event, ''), textIn } satisfies EventWithoutText);
}

/** A stored event, whole again. */
export function storedEvent(db: Database, json: string): SessionEvent {
  const stored = JSON.parse(json) as SessionEvent | EventWithoutText;
  if (!('textIn' in stored)) return stored;
  const { textIn, ...event } = stored;
  const statement = db.prepare<{ content: string }, [string]>('SELECT content FROM messages WHERE id = ?');
  try {
    return withText(event, statement.get(textIn)?.content ?? '');
  } finally {
    statement.finalize();
  }
}
