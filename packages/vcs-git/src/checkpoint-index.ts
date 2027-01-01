import { createHash } from 'node:crypto';
import {
  closeSync, copyFileSync, existsSync, fstatSync, futimesSync, linkSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync,
  rmSync, writeFileSync,
} from 'node:fs';
import { uptime } from 'node:os';
import { dirname, join } from 'node:path';
import { inDataFolder, Pace, removeTree, writeAllSync } from '@goodvibes/sandbox';
import { z } from 'zod';
import type { StoredNotes } from './checkpoint-notes.ts';
import { OwnBytesSchema, type OwnBytes } from './raw-file-blobs.ts';
import { look } from './file-names.ts';
import { discoverRepoLayout, readHashSize } from './hardening.ts';
import { execHardenedGit, isGitContained, type GitExecOptions, type VcsContainmentOptions } from './index.ts';
import { indexEntries, MARK, markPlace, PIECE, SUBMODULE_MODE, type HashSize, type IndexEntry } from './index-file.ts';
import { canBeSparse } from './sparse-checkout.ts';
import { SUBMODULE, type Differences } from './tree-files.ts';

/** Where an index of a checkpoint is kept, and of which Git folder it is. */
interface Place {
  readonly file: string;
  readonly gitDir: string;
}

/**
 * The index of the last checkpoint is kept, so that the next one reads only the files that have changed since. The user's
 * own can't serve for that: files in there can be marked so that Git keeps quiet about them, or have gone through a filter.
 * It is not in the Git folder, where a command could change it. With the sandbox and without, other filters apply.
 */
function placeOfIndex(cwd: string, c: VcsContainmentOptions): Place | undefined {
  const { gitDir } = discoverRepoLayout(cwd);
  if (gitDir === undefined || canBeSparse(cwd)) return undefined;
  const folder = join(inDataFolder('checkpoint-indexes'), createHash('sha256').update(gitDir).digest('hex').slice(0, 32));
  return { file: join(folder, isGitContained(c) ? 'contained' : 'uncontained'), gitDir };
}

/** In the folder of an index: the path of the Git folder. */
const GIT_FOLDER = 'git-folder';
const cleared = new Set<string>();

/** Makes the folder for an index. Those whose Git folder is gone go as well, once per start of GoodVibes. */
function makePlace({ file, gitDir }: Place): void {
  const folder = dirname(file);
  if (!existsSync(join(folder, GIT_FOLDER))) {
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(join(folder, GIT_FOLDER), gitDir);
  }
  const all = dirname(folder);
  if (cleared.has(all)) return;
  cleared.add(all);
  for (const name of readdirSync(all)) {
    const note = look(join(all, name, GIT_FOLDER)) ? readFileSync(join(all, name, GIT_FOLDER), 'utf8') : '';
    if (!existsSync(note)) void removeTree(join(all, name)).catch(() => {});
  }
}

/** What is known about that index, in a file beside it. */
const KeptSchema = z.object({
  /** The hash at its end, which says that the two belong together. */
  index: z.string().regex(/^[0-9a-f]+$/),
  own: OwnBytesSchema,
  repositories: z.array(z.tuple([z.string(), z.string()])),
  keptAt: z.number(),
  /** When the computer was started, by the clock of that time. */
  upSince: z.number(),
});

/** Both are only known to the second. */
const CLOCK_OFF_MS = 3000;
const upSince = (now: number): number => now - uptime() * 1000;

/**
 * Whether the clock has been set since. A file that changes then can have the very second in which it was read before,
 * which is all that Git compares.
 */
function clockWasSet({ keptAt, upSince: before }: z.infer<typeof KeptSchema>): boolean {
  const now = Date.now();
  const since = upSince(now);
  return now < keptAt || (since < keptAt && Math.abs(since - before) > CLOCK_OFF_MS);
}

function readAtEnd(file: string, bytes: number): string {
  const fd = openSync(file, 'r');
  try {
    const end = Buffer.alloc(bytes);
    readSync(fd, end, 0, bytes, Math.max(0, fstatSync(fd).size - bytes));
    return end.toString('hex');
  } finally {
    closeSync(fd);
  }
}

/** The last checkpoint of a worktree. It is remembered as long as GoodVibes runs. */
export interface LastCheckpoint {
  readonly ref: string;
  readonly commit: string;
  readonly tree: string;
  /** The last commit then, empty before the first one. */
  readonly parent: string;
  readonly notes: StoredNotes;
  /** The ignore rules that no commit holds, as one text. */
  readonly rules: string;
  /** Files that Git tracks although they are ignored, and which of them were not there. */
  readonly ignoredFiles: readonly string[];
  readonly absent: readonly string[];
  /** From the last commit. Undefined when the next one can't go on from it, since it holds files that only it was to hold. */
  readonly differences: Differences | undefined;
}

const lastCheckpoints = new Map<string, { readonly gitDir: string; readonly index: string; readonly checkpoint: LastCheckpoint }>();

export function rememberCheckpoint(cwd: string, c: VcsContainmentOptions, index: string, checkpoint: LastCheckpoint): void {
  const place = placeOfIndex(cwd, c);
  if (place === undefined) return;
  const { file, gitDir } = place;
  if (!lastCheckpoints.has(file)) for (const [other, known] of lastCheckpoints) if (!existsSync(known.gitDir)) lastCheckpoints.delete(other);
  lastCheckpoints.set(file, { gitDir, index, checkpoint });
}

/** The index of the last checkpoint, and which of its files Git has stored in another form. */
export interface LastIndex {
  readonly file: string;
  /** What stands at its end, by which it is known. */
  readonly hash: string;
  readonly own: OwnBytes;
  /** Where in it are other repositories, each with its commit. */
  readonly repositories: ReadonlyMap<string, string>;
  readonly checkpoint: LastCheckpoint | undefined;
}

/**
 * Takes the index of the last checkpoint into `tmpDir`, where it stays as it is. Nothing when there is none that can be
 * trusted. With `mayGoOn`, the checkpoint itself comes too, if it is known. Then the caller makes sure that it is still
 * there, and with it all that Git has of its files.
 */
export async function takeLastIndex(cwd: string, tmpDir: string, c: VcsContainmentOptions, mayGoOn = false): Promise<LastIndex | undefined> {
  const place = placeOfIndex(cwd, c);
  if (place === undefined) return undefined;
  const file = join(tmpDir, 'last-index');
  try {
    const kept = KeptSchema.parse(JSON.parse(readFileSync(`${place.file}.json`, 'utf8')));
    // The folder can hold a new repository with other hashes by now.
    if (kept.index.length !== 2 * readHashSize(place.gitDir, discoverRepoLayout(cwd).commonDir)) return undefined;
    linkOrCopy(place.file, file);
    if (!lstatSync(file).isFile() || readAtEnd(file, kept.index.length / 2) !== kept.index || clockWasSet(kept)) return undefined;
    const known = lastCheckpoints.get(place.file);
    const checkpoint = mayGoOn && known?.index === kept.index ? known.checkpoint : undefined;
    if (kept.own.raw && !checkpoint && !(await execHardenedGit(cwd, ['cat-file', '-e', kept.own.raw], c)).ok) return undefined;
    return { file, hash: kept.index, own: kept.own, repositories: new Map(kept.repositories), checkpoint };
  } catch {
    // This is the first checkpoint.
    return undefined;
  }
}

/** Git never writes into an index but puts a new one in its place, so a link stays what it is. */
export function linkOrCopy(from: string, to: string): void {
  try {
    linkSync(from, to);
  } catch {
    copyFileSync(from, to);
  }
}

/** Makes the index at `index` one of the files of `commit`, with what is known of them from the last checkpoint. */
export async function beginIndex(cwd: string, commit: string, last: LastIndex | undefined, index: string, options: GitExecOptions): Promise<void> {
  if (last) {
    linkOrCopy(last.file, index);
    if ((await execHardenedGit(cwd, ['read-tree', '--reset', commit], options)).ok) return;
    rmSync(index, { force: true });
  }
  const res = await execHardenedGit(cwd, ['read-tree', commit], options);
  if (!res.ok) throw new Error(`Checkpoint read-tree failed: ${res.stderr || res.stdout}`);
}

/** What a checkpoint has that the one before did not have in the same way. All names as `listGit` gives them. */
export interface ChangedFiles {
  /** `before` is how the file was, as `mode sha`, or null. */
  readonly changed: readonly { readonly name: string; readonly mode: number; readonly sha: string; readonly before: string | null }[];
  readonly gone: readonly { readonly name: string; readonly before: string }[];
  /** Whether a `.gitattributes` is among all of its files. */
  readonly hasAttributes: boolean;
  /** Where in the index the files are that can change once more in the second in which they were read. */
  readonly tooNew: readonly number[];
  /** Where the submodules are that have no mark yet, see `addWithoutSubmodules`. */
  readonly toMark: readonly number[];
  /** Which of the files that were asked for are not in the index. */
  readonly absent: readonly string[];
}

/** Disks with FAT keep times to two seconds. */
const TOO_NEW_S = 2;

/** Of an entry in an index, as `mode sha`. */
export const contentOf = (entry: IndexEntry): string => `${entry.mode.toString(8)} ${entry.sha()}`;

/** Compares an index with the one of the checkpoint before. `startedAt` is when Git began to read the files. */
export async function compareIndexes(
  index: string,
  last: LastIndex | undefined,
  hashSize: HashSize,
  startedAt: number,
  asked: readonly string[],
): Promise<ChangedFiles> {
  const changed: { name: string; mode: number; sha: string; before: string | null }[] = [];
  const gone: { name: string; before: string }[] = [];
  const tooNew: number[] = [];
  const toMark: number[] = [];
  const absent = new Set(asked);
  let hasAttributes = false;
  const from = Math.floor(startedAt / 1000) - TOO_NEW_S;
  const before: Iterator<IndexEntry, unknown> = last === undefined ? [][Symbol.iterator]() : indexEntries(last.file, hashSize);
  let old: IndexEntry | undefined;
  let oldName: string | undefined;
  const nextOld = (): void => {
    const step = before.next();
    old = step.done ? undefined : step.value;
    oldName = old?.name();
  };
  nextOld();
  const pace = new Pace();
  for (const entry of indexEntries(index, hashSize)) {
    const name = entry.name();
    if (absent.size > 0) absent.delete(name);
    if (name.endsWith('s') && /(?:^|\/)\.gitattributes$/i.test(name)) hasAttributes = true;
    // An entry begins with the second of its last change.
    if (entry.state.readUInt32BE(0) >= from) tooNew.push(entry.at);
    if (entry.mode === SUBMODULE_MODE && !entry.isMarked()) toMark.push(entry.at);
    while (oldName !== undefined && oldName < name) {
      gone.push({ name: oldName, before: contentOf(old!) });
      nextOld();
    }
    const isKnown = oldName === name;
    if (!isKnown || !entry.state.equals(old!.state)) changed.push({ name, mode: entry.mode, sha: entry.sha(), before: isKnown ? contentOf(old!) : null });
    if (isKnown) nextOld();
    if (pace.isDue()) await pace.rest();
  }
  for (; oldName !== undefined; nextOld()) gone.push({ name: oldName, before: contentOf(old!) });
  return { changed, gone, hasAttributes, tooNew, toMark, absent: [...absent] };
}

/** The other repositories in the project, each with its commit, after what has changed since. */
export function repositoriesAfter(
  before: ReadonlyMap<string, string>,
  { changed, gone }: Pick<ChangedFiles, 'changed' | 'gone'>,
): ReadonlyMap<string, string> {
  const left = [...gone, ...changed].filter(({ before: was }) => was?.startsWith(SUBMODULE));
  const come = changed.filter(({ mode }) => mode === SUBMODULE_MODE);
  if (left.length + come.length === 0) return before;
  const after = new Map(before);
  for (const { name } of left) after.delete(name);
  for (const { name, sha } of come) after.set(name, sha);
  return new Map([...after].sort(([a], [b]) => (a < b ? -1 : 1)));
}

/** Whether Git has not written the index anew that began as the last one: then nothing at all has changed. */
export const isStillLast = (index: string, last: LastIndex | undefined): boolean => last !== undefined && lstatSync(last.file).ino === lstatSync(index).ino;

/**
 * Keeps the index for the next checkpoint, and returns what it is known by. Git tells by the second whether a file has
 * changed. So what it knows of a file that changed in the second in which it was read, or later, is taken out, and the
 * next checkpoint reads that file again.
 */
export function keepIndex(
  cwd: string,
  index: string,
  last: LastIndex | undefined,
  { own, repositories, hashSize, ...places }: Pick<LastIndex, 'own' | 'repositories'> & Pick<ChangedFiles, 'tooNew' | 'toMark'> & { readonly hashSize: HashSize },
  c: VcsContainmentOptions,
): string | undefined {
  const place = placeOfIndex(cwd, c);
  if (place === undefined) return undefined;
  try {
    if (isStillLast(index, last)) return last?.hash;
    if (places.tooNew.length + places.toMark.length > 0) changeEntries(index, places, hashSize);
    const now = Date.now();
    const known = {
      index: readAtEnd(index, hashSize), own, repositories: [...repositories], keptAt: now, upSince: upSince(now),
    };
    makePlace(place);
    writeFileSync(`${index}.json`, JSON.stringify(known));
    renameSync(`${index}.json`, `${place.file}.json`);
    renameSync(index, place.file);
    return known.index;
  } catch {
    // The next checkpoint reads all files again.
    return undefined;
  }
}

/** The two times at the start of an entry, four numbers. */
const TIMES_BYTES = 16;

/**
 * Takes the times out of some entries of an index and puts a mark into others, where it is. The places are in order. The
 * index keeps its own time, by which Git knows what else it has to read again.
 */
export function changeEntries(index: string, { tooNew = [], toMark }: { readonly tooNew?: readonly number[]; readonly toMark: readonly number[] }, hashSize: HashSize): void {
  const fd = openSync(index, 'r+');
  try {
    const time = Math.floor(fstatSync(fd).mtimeMs / 1000);
    const hash = createHash(hashSize === 32 ? 'sha256' : 'sha1');
    const end = fstatSync(fd).size - hashSize;
    const piece = Buffer.allocUnsafe(PIECE);
    let next = 0;
    let nextMark = 0;
    for (let at = 0; at < end;) {
      const read = readSync(fd, piece, 0, Math.min(PIECE, end - at), at);
      if (read === 0) throw new Error('The index became shorter');
      let isChanged = false;
      while (next < tooNew.length && tooNew[next]! < at + read) {
        const from = tooNew[next]! - at;
        piece.fill(0, Math.max(0, from), Math.min(read, from + TIMES_BYTES));
        isChanged = true;
        // The rest of them is in the next piece.
        if (from + TIMES_BYTES > read) break;
        next += 1;
      }
      for (; nextMark < toMark.length && markPlace(toMark[nextMark]!, hashSize) < at + read; nextMark += 1) {
        piece[markPlace(toMark[nextMark]!, hashSize) - at]! |= MARK;
        isChanged = true;
      }
      if (isChanged) writeAllSync(fd, piece.subarray(0, read), at);
      hash.update(piece.subarray(0, read));
      at += read;
    }
    writeAllSync(fd, hash.digest(), end);
    futimesSync(fd, time, time);
  } finally {
    closeSync(fd);
  }
}
