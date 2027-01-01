/**
 * The pictures and PDFs that tools gave the model of GoodVibes' own agent, for when it opens the conversation again,
 * also when the file they came from has changed or is gone by then, and the attachments that a message only names because
 * they are large (`storedAs`). Each content is there once: every conversation that has it holds a link in its own folder, and
 * what no conversation holds any more is removed.
 */
import { linkSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { copyFile, link, readdir, readFile, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { eventWithFiles, MAX_ATTACHMENT_BASE64_CHARS, type AttachmentRecord, type EventEnvelope, type HasFiles } from '@goodvibes/contracts';
import { STREAM_FILES_CHARS } from '@goodvibes/contracts/chunked-rpc';
import { unfinishedPath } from '@goodvibes/documents/atomic-files';
import type { ReadImage } from '@goodvibes/tools-core';
import { attachmentFilesDir } from './attachment-files.ts';

/** Before the hash, in the folder of a conversation. */
export const SEEN_PREFIX = 'seen-';

const contentsDir = (dataDir: string): string => join(dataDir, 'attachments', 'seen');
const ownPath = (dataDir: string, sessionId: string, hash: string): string => join(attachmentFilesDir(dataDir, sessionId), `${SEEN_PREFIX}${hash}`);

/** The hashes of what is in memory, as a summary keeps the whole conversation anew. */
const hashes = new WeakMap<ReadImage, string>();

/** The hash of an empty file. */
const NOTHING = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';

/** When the power fails right after a file was written, an empty one can be left in its place: that is not the content. */
const isThere = (path: string): boolean => {
  const size = statSync(path, { throwIfNoEntry: false })?.size;
  return size !== undefined && (size > 0 || path.endsWith(NOTHING));
};

/** A link to a file that is there, or can be made there. */
function linked(from: string, to: string): boolean {
  if (isThere(to)) return true;
  if (!isThere(from)) return false;
  try {
    rmSync(to, { force: true });
    linkSync(from, to);
    return true;
  } catch {
    return isThere(to);
  }
}

/** Keeps the content for the conversation, and gives the name to find it by. */
export function keepSeenFile(dataDir: string, sessionId: string, file: ReadImage): string {
  const known = hashes.get(file);
  if (known && isThere(ownPath(dataDir, sessionId, known))) return known;
  const bytes = Buffer.from(file.dataBase64, 'base64');
  const hash = known ?? new Bun.CryptoHasher('sha256').update(bytes).digest('hex');
  hashes.set(file, hash);
  try {
    write(dataDir, ownPath(dataDir, sessionId, hash), hash, bytes);
  } catch (err) {
    // The reply goes on. When the conversation is opened again, the model is told that the picture is gone.
    console.error(`[goodvibes-daemon] A picture or PDF of session ${sessionId} could not be kept: ${err instanceof Error ? err.message : String(err)}`);
  }
  return hash;
}

/** So much of a file is not worth a file of its own, in characters of Base64. */
export const SMALL_FILE_CHARS = 16 * 1024;

/** Attachments as they are kept in a message: beside it when they take more than `room` characters in it. */
export function keepLargeFiles(
  dataDir: string,
  sessionId: string,
  attachments: readonly AttachmentRecord[],
  room = STREAM_FILES_CHARS,
): AttachmentRecord[] {
  let left = room;
  return attachments.map((attachment) => {
    const { dataBase64, ...about } = attachment;
    if (dataBase64 === undefined) return attachment;
    if (dataBase64.length <= left) {
      left -= dataBase64.length;
      return attachment;
    }
    const storedAs = keepSeenFile(dataDir, sessionId, { mimeType: about.mimeType, dataBase64 });
    return { ...about, storedAs, ...(dataBase64.length <= MAX_ATTACHMENT_BASE64_CHARS ? { keptBeside: true } : {}) };
  });
}

function write(dataDir: string, own: string, hash: string, bytes: Uint8Array): void {
  const shared = join(contentsDir(dataDir), hash);
  if (linked(shared, own)) return;
  writeFileSync(unfinishedPath(own), bytes, { mode: 0o600 });
  renameSync(unfinishedPath(own), own);
  mkdirSync(contentsDir(dataDir), { recursive: true, mode: 0o700 });
  linked(own, shared);
}

/** Keeps a finished file of the conversation's own folder in the same way. */
export function keepWholeFile(dataDir: string, sessionId: string, path: string, hash: string): void {
  const own = ownPath(dataDir, sessionId, hash);
  const shared = join(contentsDir(dataDir), hash);
  if (linked(shared, own)) {
    unlinkSync(path);
    return;
  }
  renameSync(path, own);
  mkdirSync(contentsDir(dataDir), { recursive: true, mode: 0o700 });
  linked(own, shared);
}

/** Where the conversation has the content, unless it is gone. */
export function seenFilePath(dataDir: string, sessionId: string, hash: string): string | undefined {
  const own = ownPath(dataDir, sessionId, hash);
  // One that is left empty was the conversation's too, and another conversation can have brought the content back.
  return statSync(own, { throwIfNoEntry: false }) && linked(join(contentsDir(dataDir), hash), own) ? own : undefined;
}

/** The same for a file that another session has, for example the one it was started from. It then holds it too. */
export function heldFilePath(dataDir: string, sessionId: string, hash: string): string | undefined {
  const own = ownPath(dataDir, sessionId, hash);
  return linked(join(contentsDir(dataDir), hash), own) ? own : undefined;
}

/** The conversation holds this content no longer. `removeUnheldFiles` takes away what nobody else holds. */
export function letGoOfFile(dataDir: string, sessionId: string, hash: string): void {
  try {
    unlinkSync(ownPath(dataDir, sessionId, hash));
  } catch {
    // It is gone already.
  }
}

/** The content in Base64, unless it is gone. */
export function readSeenFile(dataDir: string, sessionId: string, hash: string): string | undefined {
  try {
    const path = seenFilePath(dataDir, sessionId, hash);
    return path === undefined ? undefined : readFileSync(path).toString('base64');
  } catch {
    return undefined;
  }
}

const isBeside = (file: AttachmentRecord): boolean => file.keptBeside === true && file.storedAs !== undefined;

/** A file of a message as everybody else knows it: with its content, unless that is gone. */
const asInMessage = ({ storedAs, keptBeside: _own, ...file }: AttachmentRecord, dataBase64?: string): AttachmentRecord =>
  (dataBase64 === undefined ? { ...file, storedAs } : { ...file, dataBase64 });

export async function withContent(dataDir: string, sessionId: string, file: AttachmentRecord): Promise<AttachmentRecord> {
  if (!isBeside(file)) return file;
  const path = heldFilePath(dataDir, sessionId, file.storedAs!);
  return asInMessage(file, path === undefined ? undefined : await readFile(path, 'base64').catch(() => undefined));
}

export const base64Chars = (sizeBytes: number): number => Math.ceil(sizeBytes / 3) * 4;

/** Those that are kept beside their message, as far as they fit into `room` characters with its other files. */
function besideWithin(files: readonly AttachmentRecord[] = [], room: number): ReadonlySet<AttachmentRecord> {
  let left = room;
  return new Set(files.filter((file) => {
    const chars = isBeside(file) ? base64Chars(file.sizeBytes) : file.dataBase64?.length ?? 0;
    if (chars > left) return false;
    left -= chars;
    return isBeside(file);
  }));
}

/** A message with the contents that only the service keeps beside it (`keptBeside`): all, or those that `withFilesUpTo` lets along. */
export async function withContents<T extends HasFiles>(dataDir: string, sessionId: string, item: T, room = Infinity): Promise<T> {
  const wanted = besideWithin(item.attachments, room);
  if (wanted.size === 0) return item;
  const attachments: AttachmentRecord[] = [];
  for (const file of item.attachments!) attachments.push(wanted.has(file) ? await withContent(dataDir, sessionId, file) : file);
  return { ...item, attachments };
}

/** The same without a wait. */
export function withContentsNow<T extends HasFiles>(dataDir: string, sessionId: string, item: T, room = Infinity): T {
  const wanted = besideWithin(item.attachments, room);
  if (wanted.size === 0) return item;
  const attachments = item.attachments!.map((file) => {
    if (!wanted.has(file)) return file;
    return heldFilePath(dataDir, sessionId, file.storedAs!) === undefined ? asInMessage(file) : asInMessage(file, readSeenFile(dataDir, sessionId, file.storedAs!));
  });
  return { ...item, attachments };
}

/** An event on its way out, with these contents. */
export const eventWithContents = (dataDir: string, envelope: EventEnvelope, room?: number): EventEnvelope =>
  eventWithFiles(envelope, (item) => (envelope.sessionId === undefined ? item : withContentsNow(dataDir, envelope.sessionId, item, room)));

async function handOn(from: string, own: string): Promise<void> {
  await link(from, own).catch(async () => {
    // The other one can have begun its next reply and hold it by itself already.
    if (isThere(own)) return;
    // Not every drive has links.
    await copyFile(from, unfinishedPath(own));
    await rename(unfinishedPath(own), own);
  });
}

/** Gives a session a file that another one has; false when that one doesn't have it either. */
export async function handOnFile(dataDir: string, fromSessionId: string, toSessionId: string, hash: string): Promise<boolean> {
  if (heldFilePath(dataDir, toSessionId, hash) !== undefined) return true;
  const from = seenFilePath(dataDir, fromSessionId, hash);
  if (from === undefined) return false;
  await handOn(from, ownPath(dataDir, toSessionId, hash));
  return true;
}

/** Gives a copy of a session what the session has. */
export async function linkSeenFiles(dataDir: string, fromSessionId: string, toSessionId: string): Promise<void> {
  try {
    const from = attachmentFilesDir(dataDir, fromSessionId);
    const names = (await readdir(from)).filter((name) => name.startsWith(SEEN_PREFIX));
    if (names.length === 0) return;
    const to = attachmentFilesDir(dataDir, toSessionId);
    await Promise.all(names.map((name) => handOn(join(from, name), join(to, name))));
  } catch (err) {
    console.error(`[goodvibes-daemon] The pictures and PDFs of session ${fromSessionId} could not all be kept for its copy ${toSessionId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

let lastRemoval: Promise<void> = Promise.resolve();
const nextRemoval = new Map<string, Promise<void>>();

/** Removes what no conversation has any more. When many are deleted at once, one look serves all that came before it. */
export function removeUnheldFiles(dataDir: string): Promise<void> {
  const known = nextRemoval.get(dataDir);
  if (known) return known;
  const removal = lastRemoval.then(() => {
    nextRemoval.delete(dataDir);
    return removeUnheld(dataDir);
  });
  nextRemoval.set(dataDir, removal);
  lastRemoval = removal.catch(() => {});
  return removal;
}

async function removeUnheld(dataDir: string): Promise<void> {
  const dir = contentsDir(dataDir);
  const names = await readdir(dir).catch(() => []);
  await Promise.all(names.map(async (name) => {
    const path = join(dir, name);
    if ((await stat(path)).nlink === 1) await unlink(path);
  }));
}
