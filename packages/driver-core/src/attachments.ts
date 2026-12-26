import { fileText, type AttachmentRecord } from '@goodvibes/contracts';

export interface AttachedImage {
  readonly name: string;
  readonly mimeType: string;
  readonly dataBase64: string;
  readonly path?: string | undefined;
}

const IMAGE_TYPES: ReadonlySet<string> = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/** The type a picture's bytes say it has: a model refuses one that differs from them. */
function imageTypeOf(dataBase64: string): string | undefined {
  const head = Buffer.from(dataBase64.slice(0, 16), 'base64');
  const hex = head.toString('hex');
  if (hex.startsWith('89504e470d0a1a0a')) return 'image/png';
  if (hex.startsWith('ffd8ff')) return 'image/jpeg';
  const text = head.toString('latin1');
  if (text.startsWith('GIF87a') || text.startsWith('GIF89a')) return 'image/gif';
  return text.startsWith('RIFF') && text.slice(8, 12) === 'WEBP' ? 'image/webp' : undefined;
}

/** The attached pictures a model takes as they are. */
export function attachedImages(attachments: readonly AttachmentRecord[] | undefined): readonly AttachedImage[] {
  return (attachments ?? []).flatMap((a) => {
    const stated = a.mimeType.split(';', 1)[0]!.trim().toLowerCase();
    if (!a.dataBase64 || !IMAGE_TYPES.has(stated)) return [];
    return [{ name: a.name, mimeType: imageTypeOf(a.dataBase64) ?? stated, dataBase64: a.dataBase64, path: a.path }];
  });
}

/** The text in an attached file, or `undefined` when it holds something else. */
export function attachedText(dataBase64: string): string | undefined {
  return fileText(Buffer.from(dataBase64, 'base64'));
}

/** Where the files of a message are from, which is the user's when it has no `role`: those of a reply came from a tool. */
export const whoAttached = (role?: string): string => (role === 'assistant' ? 'A tool gave' : 'The user attached');

/** What the model reads about something attached: where it lies, and where what was made of it does. */
function attachmentNote({ name, mimeType, path, textPath, originalPath, storedAs }: AttachmentRecord, role?: string): string {
  const what = `${whoAttached(role)} the ${mimeType.startsWith('image/') ? 'picture' : 'file'} "${name}"`;
  if (!path) return `[${what}, but it ${storedAs ? 'is not here any more' : 'could not be stored'}.]`;
  if (originalPath) return `[${what}: ${originalPath} – to look at: ${path}]`;
  return `[${what}: ${path}${textPath ? ` – its text alone: ${textPath}` : ''}]`;
}

/** The message with a note about everything attached to it, for what the model does not get itself. */
export function withAttachmentPaths(prompt: string, attachments: readonly AttachmentRecord[] = [], role?: string): string {
  return [prompt, ...attachments.map((a) => attachmentNote(a, role))].filter(Boolean).join('\n\n');
}
