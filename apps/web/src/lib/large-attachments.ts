/** Attached files that are too large to stand in a message. Loaded when there is one. */
import type { GoodVibesClient } from '@goodvibes/client-runtime';
import { largeFilePieces, sendLargeFile } from '@goodvibes/client-runtime/chunked-file-transfer';
import type { AttachmentRecord } from '@goodvibes/contracts';
import { showOnTheWay, type Sending } from './drafts.ts';
import { blobAsBase64, safeBase64UrlToUint8Array } from './file-bytes.ts';

export { dropLargeFile } from '@goodvibes/client-runtime/chunked-file-transfer';

/** Sends the large files of a message, and gives all of its files as they stand in it. Nothing when it was stopped. */
export async function sendFilesOf(client: GoodVibesClient, sessionId: string, sending: Sending): Promise<readonly AttachmentRecord[] | undefined> {
  const stopper = new AbortController();
  const totalBytes = sending.files.reduce((sum, file) => sum + (file.content?.size ?? 0), 0);
  let before = 0;
  const show = (bytes: number): void => {
    if (!stopper.signal.aborted) showOnTheWay(sending, { sentBytes: before + bytes, totalBytes, stop: () => stopper.abort() });
  };
  show(0);
  const files: AttachmentRecord[] = [];
  try {
    for (const { content, ...file } of sending.files) {
      if (!content) {
        files.push(file);
        continue;
      }
      const read = (from: number, to: number): Promise<string> => blobAsBase64(content.slice(from, to), file.name);
      files.push(await sendLargeFile(client, sessionId, { ...file, read }, { onBytes: show, signal: stopper.signal }));
      before += content.size;
    }
  } catch (err) {
    if (stopper.signal.aborted) return undefined;
    throw err;
  }
  return files;
}

/** Gets a file of a message whole, whatever its size: the browser keeps the pieces on the drive when they are many. */
export async function getLargeFile(
  client: GoodVibesClient,
  file: { readonly sessionId: string; readonly messageId: string; readonly fileId: string },
  hooks: { readonly onBytes?: ((bytes: number) => void) | undefined; readonly signal?: AbortSignal | undefined } = {},
): Promise<Blob> {
  const pieces: Blob[] = [];
  let bytes = 0;
  for await (const base64 of largeFilePieces(client, file, hooks.signal)) {
    const piece = new Blob([safeBase64UrlToUint8Array(base64) ?? new Uint8Array(0)]);
    pieces.push(piece);
    bytes += piece.size;
    hooks.onBytes?.(bytes);
  }
  return new Blob(pieces);
}
