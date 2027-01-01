/**
 * The files of chats that come from another computer, before there is a session they belong to. They are found by their
 * hash, so that a move that broke off goes on where it was, and what this computer has already need not come again.
 */
import { chmod, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { zstdDecompress, type ZstdOptions } from 'node:zlib';
import { piecesOfBody } from '@goodvibes/sandbox';
import { addPiece, writeLoose } from './file-upload-chunks.ts';
import { attachmentFilesDir } from './attachment-files.ts';
import type { FileOfChat } from './handoff-folders.ts';
import { handOnFile, heldFilePath, keepWholeFile, letGoOfFile, removeUnheldFiles, SEEN_PREFIX } from './tool-output-files.ts';

/** In the place of a session. */
const ON_THE_WAY = 'on-the-way';
/** What nobody has asked for again after so long belongs to a move that was given up. */
const GIVEN_UP_AFTER_MS = 7 * 24 * 60 * 60_000;
/** No piece is larger than this. A few bytes can be packed so that they fill the memory. */
const MAX_UNPACKED_BYTES = 16 * 1024 * 1024;

const unpack: (bytes: Uint8Array, options: ZstdOptions) => Promise<Buffer> = promisify(zstdDecompress);

const isHash = (file: string): boolean => /^[0-9a-f]{64}$/.test(file);

/** Where the file is, if it is here whole. */
export const pathOnTheWay = (dataDir: string, sha256: string): string | undefined => heldFilePath(dataDir, ON_THE_WAY, sha256);

/** Gives the file to a session of the chat; false when it didn't come. */
export const giveToSession = (dataDir: string, sessionId: string, sha256: string): Promise<boolean> => handOnFile(dataDir, ON_THE_WAY, sessionId, sha256);

export interface PieceOnTheWay {
  /** The hash of the whole file, or another name for one whose hash the sender doesn't know. */
  readonly file: string;
  /** What the person calls it. */
  readonly name?: string | undefined;
  readonly sizeBytes: number;
  readonly offset: number;
  /** Missing when only the answer is wanted. */
  readonly dataBase64?: string | undefined;
  /** It was made smaller with zstd. */
  readonly isPacked?: boolean | undefined;
}

export interface PartOnTheWay {
  /** How much of the file is here. The next piece begins there. */
  readonly received: number;
  /** Once all of it is here. */
  readonly sha256?: string | undefined;
}

export async function addOnTheWay(
  dataDir: string,
  { file, name = 'A file of the chat', sizeBytes, offset, dataBase64: sent = '', isPacked }: PieceOnTheWay,
): Promise<PartOnTheWay> {
  const here = isHash(file) ? pathOnTheWay(dataDir, file) : undefined;
  if (here !== undefined) {
    // It is asked for, so its move goes on: this renews `ctime`, and leaves alone when its content was written.
    await chmod(here, 0o600).catch(() => {});
    return { received: sizeBytes, sha256: file };
  }
  const dataBase64 = isPacked ? (await unpack(Buffer.from(sent, 'base64'), { maxOutputLength: MAX_UNPACKED_BYTES })).toString('base64') : sent;
  const { received, storedAs } = await addPiece(dataDir, ON_THE_WAY, { fileId: file, name, sizeBytes, offset, dataBase64 });
  if (storedAs === undefined) return { received };
  if (isHash(file) && storedAs !== file) {
    letGoOfFile(dataDir, ON_THE_WAY, storedAs);
    throw new Error(`"${name}" was damaged on the way.`);
  }
  return { received, sha256: storedAs };
}

/** A file that came whole. */
export async function putOnTheWay(dataDir: string, dataBase64: string): Promise<FileOfChat> {
  const sizeBytes = Buffer.byteLength(dataBase64, 'base64');
  const sha256 = new Bun.CryptoHasher('sha256').update(Buffer.from(dataBase64, 'base64')).digest('hex');
  await addOnTheWay(dataDir, { file: sha256, sizeBytes, offset: 0, dataBase64 });
  return { sha256, sizeBytes };
}

/** The same for one that comes in one long request. Gives its hash. */
export async function putStreamOnTheWay(dataDir: string, body: ReadableStream<Uint8Array>): Promise<string> {
  const { path, storedAs } = await writeLoose(dataDir, 'The chat', piecesOfBody(body));
  keepWholeFile(dataDir, ON_THE_WAY, path, storedAs);
  return storedAs;
}

/** The chat they came for is here, and holds what it needs of them. */
export async function dropOnTheWay(dataDir: string, files: Iterable<string>): Promise<void> {
  for (const sha256 of files) letGoOfFile(dataDir, ON_THE_WAY, sha256);
  await removeUnheldFiles(dataDir);
}

/** Removes the files whose chat never came. */
export async function removeGivenUpChats(dataDir: string): Promise<void> {
  const dir = attachmentFilesDir(dataDir, ON_THE_WAY);
  const old: string[] = [];
  for (const name of await readdir(dir).catch(() => [])) {
    if (!name.startsWith(SEEN_PREFIX)) continue;
    const touched = (await stat(join(dir, name)).catch(() => undefined))?.ctimeMs;
    if (touched !== undefined && Date.now() - touched > GIVEN_UP_AFTER_MS) old.push(name.slice(SEEN_PREFIX.length));
  }
  if (old.length > 0) await dropOnTheWay(dataDir, old);
}
