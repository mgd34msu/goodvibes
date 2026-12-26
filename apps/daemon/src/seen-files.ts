/**
 * The pictures and PDFs that tools gave the model of GoodVibes' own agent, for when it opens the conversation again,
 * also when the file they came from has changed or is gone by then, and the attachments that are too large to stand in
 * a message (`storedAs`). Each content is there once: every conversation that has it holds a link in its own folder, and
 * what no conversation holds any more is removed.
 */
import { linkSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { copyFile, link, readdir, rename, stat, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { MAX_ATTACHMENT_BASE64_CHARS, type AttachmentRecord } from '@goodvibes/contracts';
import { unfinishedPath } from '@goodvibes/documents/whole-files';
import type { ReadImage } from '@goodvibes/tools-core';
import { attachmentFilesDir } from './attachment-files.ts';

/** Before the hash, in the folder of a conversation. */
export const SEEN_PREFIX = 'seen-';

const contentsDir = (dataDir: string): string => join(dataDir, 'attachments', 'seen');
const ownPath = (dataDir: string, sessionId: string, hash: string): string => join(attachmentFilesDir(dataDir, sessionId), `${SEEN_PREFIX}${hash}`);

/** The hashes of what is in memory, as a summary keeps the whole conversation anew. */
const hashes = new WeakMap<ReadImage, string>();

const isThere = (path: string): boolean => statSync(path, { throwIfNoEntry: false }) !== undefined;

/** A link to a file that is there, or can be made there. */
function linked(from: string, to: string): boolean {
  try {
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

/** Attachments as they stand in a message. */
export function keepLargeFiles(dataDir: string, sessionId: string, attachments: readonly AttachmentRecord[]): AttachmentRecord[] {
  return attachments.map((attachment) => {
    const { dataBase64, ...about } = attachment;
    if (dataBase64 === undefined || dataBase64.length <= MAX_ATTACHMENT_BASE64_CHARS) return attachment;
    return { ...about, storedAs: keepSeenFile(dataDir, sessionId, { mimeType: about.mimeType, dataBase64 }) };
  });
}

function write(dataDir: string, own: string, hash: string, bytes: Uint8Array): void {
  const shared = join(contentsDir(dataDir), hash);
  if (isThere(own) || linked(shared, own)) return;
  writeFileSync(unfinishedPath(own), bytes, { mode: 0o600 });
  renameSync(unfinishedPath(own), own);
  mkdirSync(contentsDir(dataDir), { recursive: true, mode: 0o700 });
  linked(own, shared);
}

/** Keeps a finished file of the conversation's own folder in the same way. */
export function keepWholeFile(dataDir: string, sessionId: string, path: string, hash: string): void {
  const own = ownPath(dataDir, sessionId, hash);
  const shared = join(contentsDir(dataDir), hash);
  if (isThere(own) || linked(shared, own)) {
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
  return isThere(own) ? own : undefined;
}

/** The same for a file that another session has, for example the one it was started from. It then holds it too. */
export function heldFilePath(dataDir: string, sessionId: string, hash: string): string | undefined {
  const own = ownPath(dataDir, sessionId, hash);
  return isThere(own) || linked(join(contentsDir(dataDir), hash), own) ? own : undefined;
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
    return readFileSync(ownPath(dataDir, sessionId, hash)).toString('base64');
  } catch {
    return undefined;
  }
}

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
