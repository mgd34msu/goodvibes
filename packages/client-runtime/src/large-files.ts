/** Files that are too large for one call go to the service in pieces, and come back in pieces. */
import type { AttachmentRecord } from '@goodvibes/contracts';
import type { GoodVibesClient } from './client.ts';
import type { MailFile } from './mail-writing.ts';
import type { GoodVibesRpcCallOptions } from './rpc-error.ts';
import { isUnknownMethod } from './usage-machines.ts';

/** With what goes around it, it fits into one HTTP request. A multiple of three, so that each piece ends where its Base64 does. */
const PIECE_BYTES = 1_500_000;

type Caller = Pick<GoodVibesClient, 'call'>;

export interface FileAtHand {
  readonly name: string;
  readonly sizeBytes: number;
  /** The bytes from one place up to another, in Base64. */
  readonly read: (from: number, to: number) => Promise<string>;
}

/** A file at hand. Sent once more after a stop, it goes on where it was. */
export interface LargeFile extends FileAtHand, Pick<AttachmentRecord, 'id' | 'mimeType'> {}

export interface LargeFileHooks {
  /** How many bytes of the file are there. */
  readonly onBytes?: ((bytes: number) => void) | undefined;
  readonly signal?: AbortSignal | undefined;
}

interface Arrived {
  /** How much of the file is there. The next piece begins there. */
  readonly received: number;
}

/** Sends one piece after the other, and gives the answer with which the file is there whole. */
async function sendInPieces<Answer extends Arrived>(
  { name, sizeBytes, read }: FileAtHand,
  { onBytes, signal }: LargeFileHooks,
  send: (piece: { readonly offset: number; readonly dataBase64: string }, options: GoodVibesRpcCallOptions) => Promise<Answer>,
  isWhole: (answer: Answer) => boolean,
): Promise<Answer> {
  for (let offset = 0; ;) {
    signal?.throwIfAborted();
    const dataBase64 = await read(offset, Math.min(offset + PIECE_BYTES, sizeBytes));
    if (dataBase64 === '' && sizeBytes > 0) throw new Error(`"${name}" has become smaller since it was attached. Attach it once more.`);
    const answer = await send({ offset, dataBase64 }, { isRepeatable: true, signal, isShown: true });
    onBytes?.(answer.received);
    if (isWhole(answer)) return answer;
    offset = answer.received;
  }
}

/** Sends a file to a session, and gives what stands for it in a message. */
export async function sendLargeFile(client: Caller, sessionId: string, file: LargeFile, hooks: LargeFileHooks = {}): Promise<AttachmentRecord> {
  const { id: fileId, name, mimeType, sizeBytes } = file;
  const { storedAs } = await sendInPieces(
    file,
    hooks,
    (piece, options) => client.call<Arrived & { readonly storedAs?: string }>('session.addFile', { sessionId, fileId, name, sizeBytes, ...piece }, options),
    (answer) => answer.storedAs !== undefined,
  ).catch((err: unknown) => {
    throw isUnknownMethod(err) ? new Error(`GoodVibes on that computer is too old for a file as large as "${name}". Update it there first.`) : err;
  });
  return { id: fileId, name, mimeType, sizeBytes, storedAs };
}

/** For a file that is not to be sent after all: nothing of it stays with the service. */
export async function dropLargeFile(client: Caller, sessionId: string, { id: fileId, name, sizeBytes }: Pick<LargeFile, 'id' | 'name' | 'sizeBytes'>): Promise<void> {
  await client.call('session.addFile', { sessionId, fileId, name, sizeBytes, offset: 0 });
}

const tooOldForMails = (err: unknown): unknown => (
  isUnknownMethod(err) ? new Error('GoodVibes on that computer is too old to change the files of a mail. Update it there first.') : err
);

/** Adds a file to a mail that is still written, whatever its size. The mail then names it when it is sent or saved. */
export async function addMailFile(
  client: Caller,
  file: MailFile & FileAtHand,
  /** The account the mail is to go out from. */
  accountId: string | undefined,
  hooks: LargeFileHooks = {},
): Promise<void> {
  const about = { fileId: file.id, name: file.name, sizeBytes: file.sizeBytes, ...(accountId ? { accountId } : {}) };
  await sendInPieces(
    file,
    hooks,
    (piece, options) => client.call<Arrived & { readonly isWhole: boolean }>('email.files.add', { ...about, ...piece }, options),
    (answer) => answer.isWhole,
  ).catch((err: unknown) => {
    throw tooOldForMails(err);
  });
}

/** Takes a file off a mail that is still written. What a stored draft has attached stays with it until the mail is sent or saved. */
export async function dropMailFile(client: Caller, { id: fileId, name, sizeBytes }: MailFile): Promise<void> {
  await client.call('email.files.add', { fileId, name, sizeBytes, offset: 0 }, { isRepeatable: true, isShown: true }).catch((err: unknown) => {
    throw tooOldForMails(err);
  });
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
