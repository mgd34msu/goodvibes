import { fileSizeText, fileText, pictureType, textPiece } from '@goodvibes/contracts';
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
): Promise<{ readonly output: string; readonly images?: ReadonlyArray<{ readonly mimeType: string; readonly dataBase64: string; readonly path: string }> }> {
  const head = `${filename} (${contentType}, ${fileSizeText(bytes.length)})`;
  const seen = pictureType(bytes) ?? (bytes.subarray(0, 5).toString('latin1') === '%PDF-' ? 'application/pdf' : undefined);
  if (seen && bytes.length <= MAX_SHOWN_BYTES) {
    return { output: head, images: [{ mimeType: seen, dataBase64: bytes.toString('base64'), path: filename }] };
  }
  const text = seen ? undefined : (await officeText?.(filename, bytes)) ?? fileText(bytes, contentType);
  if (text === undefined) {
    return { output: `${head}\n[${seen ? 'This file is too large to be shown' : 'This file holds no text that can be shown'}. Save it with email_save_attachment to work with it.]` };
  }
  return { output: `${head}\n\n${textPiece(text, offset, TEXT_PIECE_CHARS, (next) => `Go on with offset ${next}, or save the file with email_save_attachment.`)}` };
}
