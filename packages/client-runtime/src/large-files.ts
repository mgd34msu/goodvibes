/** Files that are too large to stand in a message go to the service in pieces, and come back in pieces. */
import type { AttachmentRecord } from '@goodvibes/contracts';
import type { GoodVibesClient } from './client.ts';
import { isUnknownMethod } from './usage-machines.ts';

/** With what goes around it, it fits into one HTTP request. A multiple of three, so that each piece ends where its Base64 does. */
const PIECE_BYTES = 1_500_000;

type Caller = Pick<GoodVibesClient, 'call'>;

/** A file at hand. Sent once more after a stop, it goes on where it was. */
export interface LargeFile extends Pick<AttachmentRecord, 'id' | 'name' | 'mimeType' | 'sizeBytes'> {
  /** The bytes from one place up to another, in Base64. */
  readonly read: (from: number, to: number) => Promise<string>;
}

export interface LargeFileHooks {
  /** How many bytes of the file are there. */
  readonly onBytes?: ((bytes: number) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
}

/** Sends a file to a session, and gives what stands for it in a message. */
export async function sendLargeFile(client: Caller, sessionId: string, file: LargeFile, hooks: LargeFileHooks = {}): Promise<AttachmentRecord> {
  const { id: fileId, name, mimeType, sizeBytes, read } = file;
  for (let offset = 0; ;) {
    hooks.signal?.throwIfAborted();
    const dataBase64 = await read(offset, Math.min(offset + PIECE_BYTES, sizeBytes));
    if (dataBase64 === '') throw new Error(`"${name}" has become smaller since it was attached. Attach it once more.`);
    const { received, storedAs } = await client.call<{ readonly received: number; readonly storedAs?: string }>(
      'session.addFile',
      { sessionId, fileId, name, sizeBytes, offset, dataBase64 },
      { isRepeatable: true, signal: hooks.signal, isShown: true },
    ).catch((err: unknown) => {
      throw isUnknownMethod(err) ? new Error(`GoodVibes on that computer is too old for a file as large as "${name}". Update it there first.`) : err;
    });
    hooks.onBytes?.(received);
    if (storedAs !== undefined) return { id: fileId, name, mimeType, sizeBytes, storedAs };
    offset = received;
  }
}

/** For a file that is not to be sent after all: nothing of it stays with the service. */
export async function dropLargeFile(client: Caller, sessionId: string, { id: fileId, name, sizeBytes }: Pick<LargeFile, 'id' | 'name' | 'sizeBytes'>): Promise<void> {
  await client.call('session.addFile', { sessionId, fileId, name, sizeBytes, offset: 0 });
}

/** Gets a file of a message in pieces, one after the other, in Base64. */
export async function* largeFilePieces(
  client: Caller,
  file: { readonly sessionId: string; readonly messageId: string; readonly fileId: string },
  signal?: AbortSignal,
): AsyncGenerator<string> {
  for (let offset: number | undefined = 0; offset !== undefined;) {
    const piece: { readonly dataBase64: string; readonly nextOffset?: number } = await client.call(
      'session.file',
      { ...file, offset },
      { isRepeatable: true, signal, isShown: true },
    );
    yield piece.dataBase64;
    offset = piece.nextOffset;
  }
}
