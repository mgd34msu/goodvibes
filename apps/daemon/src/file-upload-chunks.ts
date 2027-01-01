/**
 * Files for a message that are too large to stand in it. They come in pieces, which are added to a file in the session's
 * folder, so that nothing of them stays in memory and a broken connection costs only the piece that was on its way.
 */
import { createHash, randomUUID, type Hash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { appendFile, link, mkdir, open, readdir, rm, stat, statfs } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_ATTACHMENT_BYTES, noRoomFor, standsInMessage, type AttachmentRecord } from '@goodvibes/contracts';
import { STREAM_FILES_CHARS } from '@goodvibes/contracts/chunked-rpc';
import { mediaTypeOf } from '@goodvibes/documents/picture-types';
import { unfinishedPath } from '@goodvibes/documents/atomic-files';
import { freeSpaceIn, realPath } from '@goodvibes/sandbox';
import { beginningOfFile, bytesOfFile, type KeptFile, type ToolFile } from '@goodvibes/tools-core';
import { z } from 'zod';
import { attachmentFilesDir, isPictureOrPdf, placeForCommands } from './attachment-files.ts';
import { withKeyedLock } from './auth-principals.ts';
import { base64Chars, heldFilePath, keepWholeFile, seenFilePath } from './tool-output-files.ts';

const PREFIX = 'arriving-';
/** A file whose rest has not come for so long is given up. Its sender begins anew. */
const GIVEN_UP_AFTER_MS = 7 * 24 * 60 * 60_000;

export const FilePieceSchema = z.object({
  /** The same for all pieces of a file. */
  fileId: z.string().min(1).max(256),
  name: z.string().min(1).max(512),
  sizeBytes: z.number().int().nonnegative(),
  /** Where in the file it belongs. */
  offset: z.number().int().nonnegative(),
  /** Missing when the file is not to be sent after all. What came of it is removed then. */
  dataBase64: z.string().optional(),
});
export type FilePiece = Readonly<z.infer<typeof FilePieceSchema>>;

export interface ArrivedPart {
  /** How much of the file is here. The next piece begins there. */
  readonly received: number;
  /** For `AttachmentRecord`, once all of it is here. */
  readonly storedAs?: string | undefined;
}

const locks = new Map<string, Promise<void>>();

/** The hash of what is there of a file, so that it need not be read once more at the end. */
const hashes = new Map<string, { readonly hash: Hash; readonly sizeBytes: number }>();
/** What became of the files that are here whole, for a client that did not get the last answer, or sends the message later. */
const finished = new Map<string, string>();

const sizeOf = async (path: string): Promise<number> => (await stat(path).catch(() => undefined))?.size ?? 0;

async function hashOf(path: string, sizeBytes: number): Promise<Hash> {
  const known = hashes.get(path);
  if (known?.sizeBytes === sizeBytes) return known.hash;
  const hash = createHash('sha256');
  if (sizeBytes === 0) return hash;
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) hash.update(chunk as Buffer);
  return hash;
}

/** Adds a piece to its file. One that is here already, or comes too early, changes nothing: the answer says where to go on. */
export async function addPiece(dataDir: string, sessionId: string, piece: FilePiece): Promise<ArrivedPart> {
  const { fileId, name, sizeBytes, offset, dataBase64 } = piece;
  const dir = attachmentFilesDir(dataDir, sessionId);
  const path = join(dir, `${PREFIX}${createHash('sha256').update(`${fileId}\n${sizeBytes}`).digest('hex').slice(0, 32)}`);
  return withKeyedLock(locks, path, async () => {
    if (dataBase64 === undefined) {
      hashes.delete(path);
      await rm(path, { force: true });
      return { received: 0 };
    }
    const done = finished.get(path);
    if (done !== undefined && seenFilePath(dataDir, sessionId, done) !== undefined) return { received: sizeBytes, storedAs: done };
    const sent = Buffer.from(dataBase64, 'base64');
    if (offset + sent.length > sizeBytes) throw new Error(`"${name}" is larger than it was said to be.`);
    const before = await sizeOf(path);
    // GoodVibes was killed when all of it was here but not kept yet. Whatever comes again now, nothing is missing.
    const isAllHere = sizeBytes > 0 && before === sizeBytes;
    if (offset !== before && !isAllHere) return { received: before };
    const bytes = isAllHere ? Buffer.alloc(0) : sent;
    const { bavail, bsize } = await statfs(dir);
    const free = bavail * bsize;
    if (sizeBytes - before > free) throw noRoomFor(name, sizeBytes, free);
    const hash = await hashOf(path, before);
    hashes.delete(path);
    await appendFile(path, bytes, { mode: 0o600 });
    hash.update(bytes);
    const received = before + bytes.length;
    if (received < sizeBytes) {
      hashes.set(path, { hash, sizeBytes: received });
      return { received };
    }
    const storedAs = hash.digest('hex');
    keepWholeFile(dataDir, sessionId, path, storedAs);
    finished.set(path, storedAs);
    return { received, storedAs };
  });
}

/** A file for a message whose conversation may not be there yet. */
export interface LooseFile {
  readonly path: string;
  /** For `AttachmentRecord`, once `keepWholeFile` has given it to the conversation. */
  readonly storedAs: string;
  readonly sizeBytes: number;
  /** What it is by its first bytes, if they say so. */
  readonly mediaType: string | undefined;
}

/**
 * Writes a file as it comes. Whoever asks for it removes what is not kept in the end; the next start does so too.
 * @param knownSize refused at once when there is no room for so much
 */
export async function writeLoose(
  dataDir: string,
  name: string,
  pieces: Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
  knownSize = 0,
): Promise<LooseFile> {
  const dir = join(dataDir, 'attachments');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const assertRoomFor = (needed: number): void => {
    const free = freeSpaceIn(dir) ?? Infinity;
    if (needed > free) throw noRoomFor(name, needed, free);
  };
  assertRoomFor(knownSize);
  const path = unfinishedPath(join(dir, randomUUID()));
  const hash = createHash('sha256');
  let sizeBytes = 0;
  const file = await open(path, 'wx', 0o600);
  try {
    for await (const piece of pieces) {
      sizeBytes += piece.length;
      // One that never ends must not fill the disk: it may only take up as much as it leaves free.
      if (sizeBytes > knownSize) assertRoomFor(sizeBytes);
      hash.update(piece);
      await file.appendFile(piece);
    }
  } catch (err) {
    await rm(path, { force: true });
    throw err;
  } finally {
    await file.close();
  }
  return { path, storedAs: hash.digest('hex'), sizeBytes, mediaType: mediaTypeOf(beginningOfFile(realPath(path)).head) };
}

async function* piecesOfFile(path: string): AsyncGenerator<Uint8Array> {
  for (let at = 0; ;) {
    const piece = await bytesOfFile(path, at, at + PIECE_BYTES);
    if (piece.length === 0) return;
    yield piece;
    at += piece.length;
  }
}

/** Puts the file at this real path into its attachment as the apps do: into the message, or beside it when it is large. */
export async function attachFromDisk(
  dataDir: string,
  sessionId: string,
  file: AttachmentRecord,
  path: string,
  others: readonly AttachmentRecord[],
): Promise<AttachmentRecord> {
  const isInMessage = standsInMessage(file.sizeBytes, others);
  if (isInMessage && charsOf(others) + base64Chars(file.sizeBytes) <= STREAM_FILES_CHARS) {
    const bytes = await bytesOfFile(path, 0, file.sizeBytes);
    return { ...file, sizeBytes: bytes.length, dataBase64: bytes.toString('base64') };
  }
  const { path: loose, storedAs, sizeBytes } = await writeLoose(dataDir, file.name, piecesOfFile(path), file.sizeBytes);
  keepWholeFile(dataDir, sessionId, loose, storedAs);
  return { ...file, sizeBytes, storedAs, ...(isInMessage ? { keptBeside: true } : {}) };
}

const charsOf = (files: readonly AttachmentRecord[]): number => files.reduce((sum, { dataBase64 = '' }) => sum + dataBase64.length, 0);

function* piecesOf(bytes: Uint8Array): Generator<Uint8Array> {
  for (let at = 0; at < bytes.length; at += PIECE_BYTES) yield bytes.subarray(at, at + PIECE_BYTES);
}

/** Keeps what a tool brought with the session, a large file as one that a message names. */
export async function keepToolFile(dataDir: string, sessionId: string, name: string, bytes: Buffer): Promise<KeptFile> {
  if (bytes.length <= MAX_ATTACHMENT_BYTES) return { path: await placeForCommands(dataDir, sessionId, name, bytes) };
  const { path: loose, storedAs } = await writeLoose(dataDir, name, piecesOf(bytes), bytes.length);
  keepWholeFile(dataDir, sessionId, loose, storedAs);
  return { path: await placeForCommands(dataDir, sessionId, name, { storedAs }), storedAs };
}

/** A file on this computer under another name, without a copy of what is in it. Nothing where the drive has no links. */
async function linkedLoose(dataDir: string, from: string): Promise<Omit<LooseFile, 'mediaType'> | undefined> {
  const dir = join(dataDir, 'attachments');
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const path = unfinishedPath(join(dir, randomUUID()));
  if (!await link(from, path).then(() => true, () => false)) return undefined;
  const hash = createHash('sha256');
  let sizeBytes = 0;
  for await (const piece of piecesOfFile(path)) {
    hash.update(piece);
    sizeBytes += piece.length;
  }
  return { path, storedAs: hash.digest('hex'), sizeBytes };
}

/**
 * The same for a file on this computer that nobody writes to any more, such as one that a page in the browser has
 * downloaded. A large one is never in memory as a whole, and is not there twice.
 */
export async function keepFileAt(dataDir: string, sessionId: string, name: string, path: string): Promise<ToolFile & { readonly path: string }> {
  const place = realPath(path);
  const { head, sizeBytes } = beginningOfFile(place);
  const file = { name, mimeType: mediaTypeOf(head) ?? typeByName(name) };
  if (sizeBytes <= MAX_ATTACHMENT_BYTES) {
    const bytes = await bytesOfFile(place, 0, sizeBytes);
    return { ...file, path: await placeForCommands(dataDir, sessionId, name, bytes), dataBase64: bytes.toString('base64') };
  }
  const { path: loose, storedAs, sizeBytes: written } = await linkedLoose(dataDir, place)
    ?? await writeLoose(dataDir, name, piecesOfFile(place), sizeBytes);
  keepWholeFile(dataDir, sessionId, loose, storedAs);
  return { ...file, path: await placeForCommands(dataDir, sessionId, name, { storedAs }), storedAs, sizeBytes: written };
}

/** What a name says of its file. Of a PDF or a picture the file says it itself, so what is only called that is something else. */
function typeByName(name: string): string {
  const [type = ''] = Bun.file(name.toLowerCase()).type.split(';', 1);
  return type === '' || /^(?:application\/pdf|image\/(?!svg\+xml).*)$/.test(type) ? 'application/octet-stream' : type;
}

/**
 * The files of a message as they are kept: with the size and the kind that those really have which came in pieces, and
 * beside the message what would make it large. A message is written several times, and everybody waits for each of them.
 * @param isFromAnywhere whether a file may be one that only another session has, as when a message is sent again in a branch
 */
export async function storedFiles(
  dataDir: string,
  sessionId: string,
  files: readonly AttachmentRecord[] | undefined,
  isFromAnywhere: boolean,
): Promise<AttachmentRecord[] | undefined> {
  let left = STREAM_FILES_CHARS;
  return files && Promise.all(files.map(async ({ keptBeside, ...file }) => {
    if (file.storedAs === undefined) {
      const { dataBase64, ...about } = file;
      if (dataBase64 === undefined) return file;
      if (dataBase64.length <= left) {
        left -= dataBase64.length;
        return file;
      }
      const bytes = Buffer.from(dataBase64, 'base64');
      const { path: loose, storedAs } = await writeLoose(dataDir, file.name, piecesOf(bytes), bytes.length);
      keepWholeFile(dataDir, sessionId, loose, storedAs);
      return { ...about, storedAs, keptBeside: true };
    }
    const path = (isFromAnywhere ? heldFilePath : seenFilePath)(dataDir, sessionId, file.storedAs);
    if (path === undefined) throw new Error(`"${file.name}" is not here any more. Attach it once more.`);
    const { dataBase64: _none, ...rest } = file;
    const { head, sizeBytes } = beginningOfFile(realPath(path));
    // From an earlier message that is sent again
    if (keptBeside && sizeBytes <= MAX_ATTACHMENT_BYTES) return { ...rest, keptBeside };
    const kind = mediaTypeOf(head) ?? (/\.pdf$/i.test(file.name) && head.includes('%PDF-') ? 'application/pdf' : undefined);
    return { ...rest, sizeBytes, mimeType: kind ?? (isPictureOrPdf(file) ? 'application/octet-stream' : file.mimeType) };
  }));
}

/** A multiple of three, so that the base64 of the pieces is that of the file when they are put together. */
const PIECE_BYTES = 1536 * 1024;

export interface FilePart {
  readonly dataBase64: string;
  /** Where the next piece begins; missing after the last one. */
  readonly nextOffset?: number | undefined;
}

/** A piece of a file that came in pieces, for a client. */
export async function readPiece(dataDir: string, sessionId: string, file: AttachmentRecord, offset: number): Promise<FilePart> {
  const path = file.storedAs === undefined ? undefined : seenFilePath(dataDir, sessionId, file.storedAs);
  if (path === undefined) throw new Error(`"${file.name}" is not here any more.`);
  return readPieceAt(path, offset);
}

export async function readPieceAt(path: string, offset: number): Promise<FilePart> {
  const opened = await open(path, 'r');
  try {
    const { size } = await opened.stat();
    const length = Math.min(PIECE_BYTES, Math.max(0, size - offset));
    const { buffer, bytesRead } = await opened.read(Buffer.allocUnsafe(length), 0, length, offset);
    const next = offset + bytesRead;
    return { dataBase64: buffer.toString('base64', 0, bytesRead), ...(bytesRead > 0 && next < size ? { nextOffset: next } : {}) };
  } finally {
    await opened.close();
  }
}

/** Removes the files that never arrived whole. */
export async function removeGivenUpFiles(dataDir: string): Promise<void> {
  const all = join(dataDir, 'attachments');
  for (const folder of await readdir(all).catch(() => [])) {
    if (!folder.startsWith('s-')) continue;
    for (const name of await readdir(join(all, folder)).catch(() => [])) {
      if (!name.startsWith(PREFIX)) continue;
      const path = join(all, folder, name);
      const touched = (await stat(path).catch(() => undefined))?.mtimeMs;
      if (touched !== undefined && Date.now() - touched > GIVEN_UP_AFTER_MS) await rm(path, { force: true });
    }
  }
}
