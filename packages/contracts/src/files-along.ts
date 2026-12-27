import type { AttachmentRecord } from './core-records.ts';
import type { EventEnvelope } from './index.ts';

/** How the ids of the files begin that a tool call brought to its reply. A number follows. */
export const filesOfCall = (callId: string): string => `${callId.slice(0, 240)}_file`;

/**
 * A message, or whatever else has attachments, with the contents of as many of its files as fit into `room` characters.
 * `session.file` has the others.
 */
export function withFilesUpTo<T extends { readonly attachments?: readonly AttachmentRecord[] | undefined }>(item: T, room: number): T {
  let left = room;
  let hasAll = true;
  const attachments = item.attachments?.map((file) => {
    const chars = file.dataBase64?.length ?? 0;
    if (chars <= left) {
      left -= chars;
      return file;
    }
    hasAll = false;
    const { dataBase64: _over, ...rest } = file;
    return { ...rest, dataLeftOut: true };
  });
  return hasAll ? item : { ...item, attachments };
}

export function eventWithFilesUpTo(envelope: EventEnvelope, room: number): EventEnvelope {
  const { event } = envelope;
  switch (event.type) {
    case 'message.upserted': {
      const message = withFilesUpTo(event.message, room);
      return message === event.message ? envelope : { ...envelope, event: { ...event, message } };
    }
    case 'queue.enqueued': {
      const item = withFilesUpTo(event.item, room);
      return item === event.item ? envelope : { ...envelope, event: { ...event, item } };
    }
    case 'queue.edited':
    case 'turn.files':
    case 'turn.tool_result': {
      const light = withFilesUpTo(event, room);
      return light === event ? envelope : { ...envelope, event: light };
    }
    default:
      return envelope;
  }
}
