import { createHash } from 'node:crypto';
import { closeSync, copyFileSync, fstatSync, linkSync, lstatSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { uptime } from 'node:os';
import { join } from 'node:path';
import { Pace } from '@goodvibes/sandbox';
import { z } from 'zod';
import type { OwnBytes } from './exact-files.ts';
import { discoverRepoLayout } from './hardening.ts';
import { execHardenedGit, isGitContained, type GitExecOptions, type VcsContainmentOptions } from './index.ts';
import { indexEntries, PIECE, type HashSize, type IndexEntry } from './index-file.ts';
import { canBeSparse } from './sparse-checkout.ts';

/**
 * The index of the last checkpoint stays in the Git folder of the worktree, so that the next one reads only the files
 * that have changed since. The user's own can't serve for that: files in there can be marked so that Git keeps quiet
 * about them, or have gone through a filter. With the sandbox and without, other filters apply.
 */
function placeOfIndex(cwd: string, c: VcsContainmentOptions): string | undefined {
  const { gitDir } = discoverRepoLayout(cwd);
  return gitDir === undefined || canBeSparse(cwd) ? undefined : join(gitDir, isGitContained(c) ? 'gv-checkpoint-index' : 'gv-checkpoint-index-uncontained');
}

/** What is known about that index, in a file beside it. */
const KeptSchema = z.object({
  /** The hash at its end, which says that the two belong together. */
  index: z.string().regex(/^[0-9a-f]+$/),
  own: z.object({ raw: z.string(), lfs: z.array(z.string()) }),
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

/** The index of the last checkpoint, and which of its files Git has stored in another form. */
export interface LastIndex {
  readonly file: string;
  readonly own: OwnBytes;
}

/** Takes the index of the last checkpoint into `tmpDir`, where it stays as it is. Nothing when there is none that can be trusted. */
export async function takeLastIndex(cwd: string, tmpDir: string, c: VcsContainmentOptions): Promise<LastIndex | undefined> {
  const place = placeOfIndex(cwd, c);
  if (place === undefined) return undefined;
  const file = join(tmpDir, 'last-index');
  try {
    const kept = KeptSchema.parse(JSON.parse(readFileSync(`${place}.json`, 'utf8')));
    linkOrCopy(place, file);
    if (!lstatSync(file).isFile() || readAtEnd(file, kept.index.length / 2) !== kept.index || clockWasSet(kept)) return undefined;
    if (kept.own.raw && !(await execHardenedGit(cwd, ['cat-file', '-e', kept.own.raw], c)).ok) return undefined;
    return { file, own: kept.own };
  } catch {
    // This is the first checkpoint.
    return undefined;
  }
}

/** Git never writes into an index but puts a new one in its place, so a link stays what it is. */
function linkOrCopy(from: string, to: string): void {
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
  readonly changed: readonly { readonly name: string; readonly mode: number; readonly sha: string }[];
  readonly gone: readonly string[];
  /** Whether a `.gitattributes` is among all of its files. */
  readonly hasAttributes: boolean;
  /** Where in the index the files are that can change once more in the second in which they were read. */
  readonly tooNew: readonly number[];
}

/** Disks with FAT keep times to two seconds. */
const TOO_NEW_S = 2;

/** Compares an index with the one of the checkpoint before. `startedAt` is when Git began to read the files. */
export async function compareIndexes(index: string, last: string | undefined, hashSize: HashSize, startedAt: number): Promise<ChangedFiles> {
  const changed: { name: string; mode: number; sha: string }[] = [];
  const gone: string[] = [];
  const tooNew: number[] = [];
  let hasAttributes = false;
  const from = Math.floor(startedAt / 1000) - TOO_NEW_S;
  const before: Iterator<IndexEntry, unknown> = last === undefined ? [][Symbol.iterator]() : indexEntries(last, hashSize);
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
    if (name.endsWith('s') && /(?:^|\/)\.gitattributes$/i.test(name)) hasAttributes = true;
    // An entry begins with the second of its last change.
    if (entry.state.readUInt32BE(0) >= from) tooNew.push(entry.at);
    while (oldName !== undefined && oldName < name) {
      gone.push(oldName);
      nextOld();
    }
    const isSame = oldName === name && entry.state.equals(old!.state);
    if (oldName === name) nextOld();
    if (!isSame) changed.push({ name, mode: entry.mode, sha: entry.sha() });
    if (pace.isDue()) await pace.rest();
  }
  for (; oldName !== undefined; nextOld()) gone.push(oldName);
  return { changed, gone, hasAttributes, tooNew };
}

/**
 * Keeps the index for the next checkpoint. Git tells by the second whether a file has changed. So what it knows of a file
 * that changed in the second in which it was read, or later, is taken out, and the next checkpoint reads that file again.
 */
export function keepIndex(
  cwd: string,
  index: string,
  last: LastIndex | undefined,
  { own, tooNew, hashSize }: { readonly own: OwnBytes; readonly tooNew: readonly number[]; readonly hashSize: HashSize },
  c: VcsContainmentOptions,
): void {
  const place = placeOfIndex(cwd, c);
  if (place === undefined) return;
  try {
    // Nothing at all has changed, and Git has not written it anew.
    if (last && lstatSync(last.file).ino === lstatSync(index).ino) return;
    if (tooNew.length > 0) forgetTimes(index, tooNew, hashSize);
    const now = Date.now();
    const kept: z.infer<typeof KeptSchema> = { index: readAtEnd(index, hashSize), own: { raw: own.raw, lfs: [...own.lfs] }, keptAt: now, upSince: upSince(now) };
    writeFileSync(`${index}.json`, JSON.stringify(kept));
    renameSync(`${index}.json`, `${place}.json`);
    renameSync(index, place);
  } catch {
    // The next checkpoint reads all files again.
  }
}

/** The two times at the start of an entry, four numbers. */
const TIMES_BYTES = 16;

/** `places` are in order. */
function forgetTimes(index: string, places: readonly number[], hashSize: HashSize): void {
  const fd = openSync(index, 'r+');
  try {
    const hash = createHash(hashSize === 32 ? 'sha256' : 'sha1');
    const end = fstatSync(fd).size - hashSize;
    const piece = Buffer.allocUnsafe(PIECE);
    let next = 0;
    for (let at = 0; at < end;) {
      const read = readSync(fd, piece, 0, Math.min(PIECE, end - at), at);
      if (read === 0) throw new Error('The index became shorter');
      let isChanged = false;
      while (next < places.length && places[next]! < at + read) {
        const from = places[next]! - at;
        piece.fill(0, Math.max(0, from), Math.min(read, from + TIMES_BYTES));
        isChanged = true;
        // The rest of them is in the next piece.
        if (from + TIMES_BYTES > read) break;
        next += 1;
      }
      if (isChanged) writeSync(fd, piece, 0, read, at);
      hash.update(piece.subarray(0, read));
      at += read;
    }
    writeSync(fd, hash.digest(), 0, hashSize, end);
  } finally {
    closeSync(fd);
  }
}
