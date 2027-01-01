import type { AttachmentRecord } from './core-records.ts';
import type { EventEnvelope } from './index.ts';

/** How the ids of the files begin that a tool call brought to its reply. A number follows. */
export const filesOfCall = (callId: string): string => `${callId.slice(0, 240)}_file`;

/** A message, or whatever else has attachments. */
export interface HasFiles {
  readonly attachments?: readonly AttachmentRecord[] | undefined;
}

/**
 * A message with the contents of as many of its files as fit into `room` characters. `session.file` has the others, and
 * those that are only kept beside the message.
 */
export function withFilesUpTo<T extends HasFiles>(item: T, room: number): T {
  let left = room;
  let hasAll = true;
  const attachments = item.attachments?.map((file) => {
    const chars = file.dataBase64?.length ?? 0;
    if (chars <= left && !file.keptBeside) {
      left -= chars;
      return file;
    }
    hasAll = false;
    const { dataBase64: _over, storedAs: _here, keptBeside: _beside, ...rest } = file;
    return { ...rest, dataLeftOut: true };
  });
  return hasAll ? item : { ...item, attachments };
}

/** The event with something else in the place of what has its files. */
export function eventWithFiles(envelope: EventEnvelope, as: <T extends HasFiles>(item: T) => T): EventEnvelope {
  const { event } = envelope;
  switch (event.type) {
    case 'message.upserted': {
      const message = as(event.message);
      return message === event.message ? envelope : { ...envelope, event: { ...event, message } };
    }
    case 'queue.enqueued': {
      const item = as(event.item);
      return item === event.item ? envelope : { ...envelope, event: { ...event, item } };
    }
    case 'queue.edited':
    case 'turn.files':
    case 'turn.tool_result': {
      const changed = as(event);
      return changed === event ? envelope : { ...envelope, event: changed };
    }
    default:
      return envelope;
  }
}

export const eventWithFilesUpTo = (envelope: EventEnvelope, room: number): EventEnvelope =>
  eventWithFiles(envelope, (item) => withFilesUpTo(item, room));
