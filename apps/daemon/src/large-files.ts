import { LARGE_FILE_CHARS, type AttachmentRecord, type EventEnvelope } from '@goodvibes/contracts';

const isLarge = (file: AttachmentRecord): boolean => (file.dataBase64?.length ?? 0) > LARGE_FILE_CHARS;

const lighten = (file: AttachmentRecord): AttachmentRecord => {
  if (!isLarge(file)) return file;
  const { dataBase64: _large, ...rest } = file;
  return { ...rest, dataLeftOut: true };
};

/** A message, or whatever else has attachments, without the contents of the large ones. `session.file` has those. */
export function withoutLargeFiles<T extends { readonly attachments?: readonly AttachmentRecord[] | undefined }>(item: T): T {
  return item.attachments?.some(isLarge) ? { ...item, attachments: item.attachments.map(lighten) } : item;
}

export function eventWithoutLargeFiles(envelope: EventEnvelope): EventEnvelope {
  const { event } = envelope;
  switch (event.type) {
    case 'message.upserted': {
      const message = withoutLargeFiles(event.message);
      return message === event.message ? envelope : { ...envelope, event: { ...event, message } };
    }
    case 'queue.enqueued': {
      const item = withoutLargeFiles(event.item);
      return item === event.item ? envelope : { ...envelope, event: { ...event, item } };
    }
    case 'turn.tool_result': {
      const light = withoutLargeFiles(event);
      return light === event ? envelope : { ...envelope, event: light };
    }
    default:
      return envelope;
  }
}
