/** Files of this computer that the agent's tools change: read as they are, and replaced as a whole while they are still the same. */
import { closeSync, fstatSync, read, type Stats } from 'node:fs';
import { basename, dirname } from 'node:path';
import { promisify } from 'node:util';
import { openOrMakeFolder, saveIn, TO_READ, whenWhole, type HeldFolder } from '@goodvibes/sandbox';
import { inspectWorkspacePath } from './symlink-paths.ts';
import { ChangedMeanwhile, NotChanged, whyTooLarge, type FileToChange } from './atomic-file-edit.ts';
import type { FileChange } from './file-edit-bytes.ts';
import { notFound, openRegularFile, throughLink } from './local-read-files.ts';
import type { ToolExecutionContext } from './index.ts';
import { inspectMultiWorkspacePathNoSymlinks, type MultiWorkspaceContextLike, type PlaceOfFile } from './multi-workspace.ts';
import type { NotedChange } from './edit-undo.ts';

type Bytes = Uint8Array<ArrayBuffer>;

const readPiece = promisify(read);

/** How much is read at once behind the end that the file had when it was opened. */
const NEXT_BYTES = 64 * 1024;

/** All of an opened file. The usual one is read into memory of just its size, which can be handed to a thread. */
async function wholeFile(fd: number, sizeBytes: number): Promise<Bytes> {
  const pieces: Bytes[] = [];
  let at = 0;
  for (let size = sizeBytes; ; size = NEXT_BYTES) {
    const piece = new Uint8Array(size);
    let length = 0;
    for (let count = -1; length < size && count !== 0; length += count) {
      count = (await readPiece(fd, piece, length, size - length, at + length)).bytesRead;
    }
    if (length > 0) pieces.push(length === size ? piece : piece.slice(0, length));
    at += length;
    if (length < size) return pieces.length === 1 ? pieces[0]! : Buffer.concat(pieces);
  }
}

export interface FoundFileToChange {
  readonly stat: Stats;
  /** Undefined when it is too large to be looked at. */
  readonly bytes: Bytes | undefined;
}

/** What a file holds. `mayBeUnseen`: for one that is only replaced, however large it is. Undefined when it is gone. */
export async function readToChange(at: PlaceOfFile, label: string, action: string, mayBeUnseen = false): Promise<FoundFileToChange | undefined> {
  const opened = openRegularFile(at, label, action);
  if (!opened.ok) {
    if (opened.reason === 'missing') return undefined;
    throw new NotChanged(opened.error);
  }
  const { fd } = opened;
  try {
    const stat = await whenWhole(fd, at.realPath);
    const problem = whyTooLarge(label, stat.size);
    if (problem !== undefined && !mayBeUnseen) throw new NotChanged(problem);
    return { stat, bytes: problem === undefined ? await wholeFile(fd, stat.size) : undefined };
  } finally {
    closeSync(fd);
  }
}

/** Whether the file in this folder is still the one that was found, or there is still none. */
function isAsFound(found: Stats | undefined, folder: HeldFolder, name: string): boolean {
  let fd: number;
  try {
    fd = folder.open(name, TO_READ);
  } catch (err) {
    return !found && (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
  try {
    const now = fstatSync(fd);
    // When it has got a second name since, nothing may take its place any more.
    return found !== undefined && now.dev === found.dev && now.ino === found.ino && now.size === found.size && now.mtimeMs === found.mtimeMs
      && now.nlink > 1 === found.nlink > 1;
  } finally {
    closeSync(fd);
  }
}

export interface NewContent {
  readonly bytes: Uint8Array;
  readonly label: string;
  readonly action: string;
  readonly signal: AbortSignal;
  /** What was there when the change began. */
  readonly found: Stats | undefined;
  /** Whatever has come of that since. */
  readonly isAnyway?: boolean | undefined;
}

/** Puts a file of the workspace in its place, with the folders that are missing on the way, and gives its path. */
export async function putFile(ctx: MultiWorkspaceContextLike, path: string, { bytes, label, action, signal, found, isAnyway = false }: NewContent): Promise<string> {
  const target = inspectMultiWorkspacePathNoSymlinks(ctx, path, { displayPath: label, actionLabel: action, requireWritable: true });
  if (!target.ok) throw new NotChanged(target.error);
  let folder: HeldFolder;
  try {
    folder = openOrMakeFolder(dirname(target.fullPath), dirname(target.realPath), target.matchedRoot);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ELOOP') throw new NotChanged(throughLink(label, action));
    throw err;
  }
  try {
    const name = basename(target.realPath);
    await saveIn(folder, name, bytes, () => {
      signal.throwIfAborted();
      if (!isAnyway && !isAsFound(found, folder, name)) throw new ChangedMeanwhile(label);
    });
    return target.fullPath;
  } finally {
    folder.close();
  }
}

/** Notes what was changed so that it can be taken back, and gives what there is to say when it can't. */
export type NoteChange = (path: string, change: NotedChange) => Promise<string | undefined>;

/** Finds the file a tool is to change, and reads it. */
export async function findToChange(ctx: MultiWorkspaceContextLike, { tool, input: { path: label } }: FileChange): Promise<{
  readonly fullPath: string;
  readonly found: FoundFileToChange | undefined;
  readonly bytes: FileToChange['bytes'];
}> {
  const isOverwriting = tool === 'write';
  const action = isOverwriting ? 'write' : 'edit';
  const at = inspectWorkspacePath(ctx, label, { requireExisting: !isOverwriting, requireWritable: true, actionLabel: action });
  if (!at.ok) throw new NotChanged(at.error);
  const found = at.stat ? await readToChange(at, label, action, isOverwriting) : undefined;
  if (!found && !isOverwriting) throw new NotChanged(notFound(label));
  return { fullPath: at.fullPath, found, bytes: found ? found.bytes : new Uint8Array() };
}

/** Opens the file a tool is to change. After the last try, `write` doesn't mind any more what another program does with it. */
export async function openToChange(ctx: ToolExecutionContext, change: FileChange, isLastTry: boolean, note: NoteChange): Promise<FileToChange> {
  const { fullPath, found, bytes: before } = await findToChange(ctx, change);
  const isOverwriting = change.tool === 'write';
  const { path: label } = change.input;
  return {
    bytes: before,
    save: async ({ bytes, kept }) => {
      const path = await putFile(ctx, fullPath, {
        bytes, label, action: isOverwriting ? 'write' : 'edit', signal: ctx.signal, found: found?.stat, isAnyway: isOverwriting && isLastTry,
      });
      return note(path, found ? (found.bytes && kept) ?? 'unseen' : 'made');
    },
  };
}
