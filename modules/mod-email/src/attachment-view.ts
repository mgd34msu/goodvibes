import { fileSizeText, fileText, textPiece } from '@goodvibes/contracts';
import { mediaTypeOf } from '@goodvibes/documents/picture-types';
import type { EmailTransportOptions } from './headers-and-attachments.ts';

export interface OpenedFile {
  readonly filename: string;
  readonly contentType: string;
  readonly bytes: Buffer;
}

/** So much of a text goes into one answer, as with a file of the project. */
const TEXT_PIECE_CHARS = 48 * 1024;
/** The largest picture or PDF a model is given, as with a file of the project. */
const MAX_SHOWN_BYTES = 10 * 1024 * 1024;

/** What a model gets of a file from a mail: its text from `offset` on, or the picture or PDF itself. */
export async function attachmentView(
  { filename, contentType, bytes }: OpenedFile,
  offset: number,
  officeText: EmailTransportOptions['officeText'],
  signal?: AbortSignal,
): Promise<{ readonly output: string; readonly images?: ReadonlyArray<{ readonly mimeType: string; readonly dataBase64: string; readonly path: string }> }> {
  const head = `${filename} (${contentType}, ${fileSizeText(bytes.length)})`;
  const seen = mediaTypeOf(bytes);
  if (seen && bytes.length <= MAX_SHOWN_BYTES) {
    return { output: head, images: [{ mimeType: seen, dataBase64: bytes.toString('base64'), path: filename }] };
  }
  let why = 'This file holds no text that can be shown.';
  const read = seen ? undefined : await officeText?.(filename, bytes, signal).catch((err: unknown) => {
    signal?.throwIfAborted();
    why = `Its text can't be read: ${(err instanceof Error ? err.message : String(err)).replace(/\.?$/, '.')}`;
    return undefined;
  });
  const text = seen ? undefined : read ?? fileText(bytes, contentType);
  if (text === undefined) {
    return { output: `${head}\n[${seen ? 'This file is too large to be shown.' : why} Save it with email_save_attachment to work with it.]` };
  }
  return { output: `${head}\n\n${textPiece(text, offset, TEXT_PIECE_CHARS, (next) => `Go on with offset ${next}, or save the file with email_save_attachment.`)}` };
}
