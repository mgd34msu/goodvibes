import type { AttachmentRecord } from '@goodvibes/contracts';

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

/** What no text holds: it tells other files apart. */
const NOT_TEXT = /[\0-\x08\x0e-\x1a\x1c-\x1f]/;

/** The text in a file, or `undefined` when it holds something else. */
export function attachedText(dataBase64: string): string | undefined {
  const bytes = Buffer.from(dataBase64, 'base64');
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  try {
    const text = new TextDecoder(encoding, { fatal: true }).decode(bytes);
    return text.includes('\0') ? undefined : text;
  } catch {
    // Older Windows programs write one byte for each letter.
    const text = new TextDecoder('windows-1252').decode(bytes);
    return NOT_TEXT.test(text) ? undefined : text;
  }
}

/** What the model reads about something attached:where it lies, and where its text does when it is a document. */
function attachmentNote({ name, mimeType, path, textPath }: AttachmentRecord): string {
  const kind = mimeType.startsWith('image/') ? 'picture' : 'file';
  if (!path) return `[The user attached the ${kind} "${name}", but it could not be stored.]`;
  return `[The user attached the ${kind} "${name}": ${path}${textPath ? ` – its text alone: ${textPath}` : ''}]`;
}

/** The message with a note about everything attached to it, for what the model does not get itself. */
export function withAttachmentPaths(prompt: string, attachments: readonly AttachmentRecord[] = []): string {
  return [prompt, ...attachments.map(attachmentNote)].filter(Boolean).join('\n\n');
}
