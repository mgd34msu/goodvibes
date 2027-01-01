import { createHash, randomUUID } from 'node:crypto';
import {
  accessSync, closeSync, constants, fchmodSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, read, rmSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { openFolder, Pace, removeTree, type HeldFolder } from '@goodvibes/sandbox';
import { z } from 'zod';
import type { ChangedFiles } from './checkpoint-index.ts';
import { listGit, look, nameLine, nameText, placeOf } from './file-names.ts';
import { canWriteAlone } from './git-runner.ts';
import { discoverRepoLayout } from './hardening.ts';
import { HeldFiles } from './file-handles.ts';
import { execHardenedGit, isGitContained, type GitExecOptions, type VcsContainmentOptions } from './index.ts';
import { PIECE, type HashSize } from './index-file.ts';
import { addToIndex, updateIndex } from './sparse-checkout.ts';
import { findInTree, FOLDER, listDifferences, SUBMODULE, type Differences } from './tree-files.ts';
import { whenAllEnded } from './all-settled.ts';

/**
 * Git can store a file in another form than it has on disk: with other line ends, in another encoding, through a filter
 * of the user's, or without its executable bit. Commits have it like that, and so do checkpoints. But these also hold how
 * such files are on disk, so that each comes back byte for byte.
 */
export interface OwnBytes {
  /** A tree with those files as they are. Empty when there are none. */
  readonly raw: string;
  /** Files whose contents Git LFS keeps. It has them byte for byte, so they are not stored twice. */
  readonly lfs: readonly string[];
  /** Files that only their owner may read, which Git doesn't know. */
  readonly closed: readonly string[];
}

export const OwnBytesSchema = z.object({ raw: z.string(), lfs: z.array(z.string()), closed: z.array(z.string()) });

export const NO_OWN_BYTES: OwnBytes = { raw: '', lfs: [], closed: [] };

const FILE = '100644';
const EXECUTABLE = '100755';
const LINK = '120000';
/** Stands behind the contents of a file that Git LFS keeps. */
const IN_LFS = ' lfs';

const algorithmOf = (hashSize: HashSize): 'sha1' | 'sha256' => (hashSize === 32 ? 'sha256' : 'sha1');

/** Which hash a repository uses, by a name in it. */
export const hashSizeOf = (sha: string): HashSize => (sha.length === 64 ? 32 : 20);

/** The name that Git gives to contents. */
const blobName = (contents: Uint8Array, hashSize: HashSize): string =>
  createHash(algorithmOf(hashSize)).update(`blob ${contents.byteLength}\0`).update(contents).digest('hex');

async function run(cwd: string, args: readonly string[], options: GitExecOptions): Promise<string> {
  const res = await execHardenedGit(cwd, args, options);
  if (!res.ok) throw new Error(res.stderr.trim() || `git ${args[0]} ended with ${res.exitCode}`);
  return res.stdout.trim();
}

/** The names that Git gives to the contents of these files, or undefined for one that is gone or can't be read. No links. */
export async function hashObjects(top: string, flags: readonly string[], names: readonly string[], options: GitExecOptions): Promise<readonly (string | undefined)[]> {
  const shas: (string | undefined)[] = [];
  while (shas.length < names.length) {
    const input = Buffer.from(names.slice(shas.length).map(nameLine).join(''), 'latin1');
    try {
      await listGit(top, ['hash-object', ...flags, '--stdin-paths'], { ...options, input }, (sha) => shas.push(sha), '\n');
    } catch (err) {
      // Git ends at the first one that it can't read, and has said the ones before.
      const name = names[shas.length];
      if (name === undefined || canRead(placeOf(top, name))) throw err;
      shas.push(undefined);
    }
  }
  return shas;
}

function canRead(path: string | Buffer): boolean {
  try {
    accessSync(path, constants.R_OK);
    return lstatSync(path).isFile();
  } catch {
    return false;
  }
}

const readPiece = promisify(read);

/** The name of what Git has in place of this file when Git LFS keeps its contents. */
async function lfsPointerName(top: string, name: string, hashSize: HashSize): Promise<string | undefined> {
  const hash = createHash('sha256');
  let size = 0;
  const held = new HeldFiles(top);
  const fd = held.open(name);
  held.close();
  if (fd === undefined) return undefined;
  try {
    const piece = Buffer.allocUnsafe(PIECE);
    for (;;) {
      const { bytesRead } = await readPiece(fd, piece, 0, PIECE, size);
      if (bytesRead === 0) break;
      hash.update(piece.subarray(0, bytesRead));
      size += bytesRead;
    }
  } catch {
    return undefined;
  } finally {
    closeSync(fd);
  }
  return blobName(Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${hash.digest('hex')}\nsize ${size}\n`), hashSize);
}

/** What reading and writing the files of one worktree needs. */
export interface Worktree {
  readonly top: string;
  /** Of the caller, for this alone, and writable for Git. */
  readonly tmpDir: string;
  readonly hashSize: HashSize;
  readonly containment: VcsContainmentOptions;
}

/** What the disk of a worktree does with a file: the time by its clock, and whether it keeps the executable bit. Some take every file for executable, or none. */
export function tryDisk({ top, tmpDir }: Pick<Worktree, 'top' | 'tmpDir'>): { readonly now: number; readonly keepsBit: boolean } {
  // `clearLeftovers` knows it.
  const name = `gv-try-${randomUUID()}`;
  let folder: HeldFolder | undefined;
  let fd: number | undefined;
  try {
    const { gitDir } = discoverRepoLayout(top);
    folder = openFolder(gitDir === undefined || lstatSync(tmpDir).dev === lstatSync(top).dev ? tmpDir : gitDir);
    fd = folder.open(name, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL);
    const before = fstatSync(fd);
    fchmodSync(fd, 0o700);
    return { now: before.ctimeMs, keepsBit: (before.mode & 0o100) === 0 && (fstatSync(fd).mode & 0o100) !== 0 };
  } catch {
    return { now: 0, keepsBit: false };
  } finally {
    if (fd !== undefined) {
      closeSync(fd);
      folder?.remove(name);
    }
    folder?.close();
  }
}

const optionsFor = ({ containment, tmpDir }: Worktree, index?: string): GitExecOptions =>
  ({ ...containment, extraRwBinds: [tmpDir], exactFiles: true, ...(index === undefined ? {} : { env: { GIT_INDEX_FILE: join(tmpDir, index) } }) });

/** Mode and name of the contents of each of these files as it is on disk, without those that aren't there. `known` has the names of the contents when they are not to be read. */
async function readOnDisk(worktree: Worktree, names: readonly string[], known?: (name: string) => string): Promise<Map<string, string>> {
  const { top, hashSize } = worktree;
  const found = new Map<string, string>();
  const files: string[] = [];
  const modes: string[] = [];
  const pace = new Pace();
  const held = new HeldFiles(top);
  try {
    for (const name of names) {
      const st = look(placeOf(top, name));
      if (st?.isSymbolicLink()) {
        const target = held.target(name);
        if (target) found.set(name, `${LINK} ${blobName(target, hashSize)}`);
      } else if (st?.isFile()) {
        const mode = (st.mode & 0o100) === 0 ? FILE : EXECUTABLE;
        if (known) {
          found.set(name, `${mode} ${known(name)}`);
        } else {
          files.push(name);
          modes.push(mode);
        }
      }
      if (pace.isDue()) await pace.rest();
    }
  } finally {
    held.close();
  }
  const shas = files.length === 0 ? [] : await hashObjects(top, ['--no-filters'], files, optionsFor(worktree));
  shas.forEach((sha, i) => {
    if (sha !== undefined) found.set(files[i]!, `${modes[i]!} ${sha}`);
  });
  return found;
}

/** The same, but with the names of the contents that Git would store of them. */
export async function readAsStored(worktree: Worktree, names: readonly string[], options: GitExecOptions): Promise<Map<string, string>> {
  const onDisk = await readOnDisk(worktree, names, () => '');
  const regular = [...onDisk].flatMap(([name, content]) => (content.startsWith(LINK) ? [] : [name]));
  const shas = regular.length === 0 ? [] : await hashObjects(worktree.top, [], regular, options);
  regular.forEach((name, i) => onDisk.set(name, `${onDisk.get(name)!}${shas[i] ?? ''}`));
  return onDisk;
}

/** Stores these files as they are on disk. Those that are gone by now are missing in what it returns. */
export async function storeAsTheyAre(worktree: Worktree, names: readonly string[]): Promise<Map<string, string>> {
  const onDisk = await readOnDisk(worktree, names, () => '');
  const files = [...onDisk].flatMap(([name, content]) => (content.startsWith(LINK) ? [] : [name]));
  const shas = files.length === 0 ? [] : await hashObjects(worktree.top, ['-w', '--no-filters'], files, optionsFor(worktree));
  shas.forEach((sha, i) => {
    const name = files[i]!;
    if (sha === undefined) onDisk.delete(name);
    else onDisk.set(name, onDisk.get(name)! + sha);
  });
  const held = new HeldFiles(worktree.top);
  try {
    for (const [name, content] of onDisk) {
      if (!content.startsWith(LINK)) continue;
      const input = held.target(name);
      if (input) onDisk.set(name, `${LINK} ${await run(worktree.top, ['hash-object', '-w', '--stdin'], { ...optionsFor(worktree), input })}`);
      else onDisk.delete(name);
    }
  } finally {
    held.close();
  }
  return onDisk;
}

/**
 * Finds the files that Git has stored in another form than they have, and stores how they are. Only what has changed
 * since the checkpoint before is looked at.
 */
export async function storeOwnBytes(
  worktree: Worktree,
  { changed, gone }: Pick<ChangedFiles, 'changed' | 'gone'>,
  before: OwnBytes,
  canDiffer: { readonly contents: boolean; readonly modes: boolean },
): Promise<OwnBytes> {
  const { top, hashSize, containment } = worktree;
  const pace = new Pace();
  const touched = new Set<string>();
  for (const files of [gone, changed]) {
    for (const { name } of files) {
      touched.add(name);
      if (pace.isDue()) await pace.rest();
    }
  }
  const lfs = before.lfs.filter((name) => !touched.has(name));
  const own = new Map<string, string>();
  const modesDiffer = canDiffer.modes && tryDisk(worktree).keepsBit;
  if (canDiffer.contents || modesDiffer) {
    const files = new Map<string, ChangedFiles['changed'][number]>();
    for (const file of changed) {
      if (file.mode !== 0o160000) files.set(file.name, file);
      if (pace.isDue()) await pace.rest();
    }
    const onDisk = await readOnDisk(worktree, [...files.keys()], canDiffer.contents ? undefined : (name) => files.get(name)!.sha);
    const toStore: string[] = [];
    for (const [name, content] of onDisk) {
      if (pace.isDue()) await pace.rest();
      const { mode, sha } = files.get(name)!;
      const stored = mode.toString(8);
      const [ownMode, ownSha] = content.split(' ') as [string, string];
      const isSameMode = ownMode === stored || (!modesDiffer && ownMode !== LINK && stored !== LINK);
      if (ownSha === sha) {
        if (!isSameMode) own.set(name, content);
      } else if (!isGitContained(containment) && ownMode !== LINK && await lfsPointerName(top, name, hashSize) === sha) {
        lfs.push(name);
        if (!isSameMode) own.set(name, `${ownMode} ${sha}`);
      } else {
        toStore.push(name);
      }
    }
    if (toStore.length > 0) for (const [name, content] of await storeAsTheyAre(worktree, toStore)) own.set(name, content);
  }
  const closed = [...before.closed.filter((name) => !touched.has(name)), ...await findClosed(worktree, changed)];
  if (own.size === 0 && (!before.raw || touched.size === 0)) return { raw: before.raw, lfs, closed };

  const options = optionsFor(worktree, 'own-index');
  if (before.raw) {
    await run(top, ['read-tree', before.raw], options);
    await updateIndex(top, ['--force-remove'], [...touched], options);
  }
  await addToIndex(top, own, options);
  const raw = await run(top, ['write-tree'], options);
  return { raw: raw === createHash(algorithmOf(hashSize)).update('tree 0\0').digest('hex') ? '' : raw, lfs, closed };
}

const FOR_OTHERS = 0o077;

/** Those of the files that only their owner may read. None where every file is made like that. */
async function findClosed(worktree: Worktree, changed: ChangedFiles['changed']): Promise<readonly string[]> {
  if ((process.umask() & FOR_OTHERS) === FOR_OTHERS) return [];
  const closed: string[] = [];
  const pace = new Pace();
  for (const { name } of changed) {
    const st = look(placeOf(worktree.top, name));
    if (st?.isFile() && (st.mode & FOR_OTHERS) === 0) closed.push(name);
    if (pace.isDue()) await pace.rest();
  }
  // Some disks have the same rights for all files.
  return closed.length > 0 && tryDisk(worktree).keepsBit ? closed : [];
}

const isInLfs = (content: string): boolean => content.endsWith(IN_LFS);

/** The two alike for a disk that doesn't keep the executable bit. */
export const comparable = (content: string | null | undefined, keepsBit: boolean): string | null =>
  (keepsBit || !content?.startsWith(EXECUTABLE) ? content ?? null : FILE + content.slice(FILE.length));

/**
 * Finds the files below the folder `below` that are otherwise now than in a checkpoint: `head` is how it has them. Both
 * are how the file is on disk, for `putFilesBack`. Checkpoints of before version 4.5.0 have no `own`: they only know what
 * Git had stored of a file, so only those count of which Git has stored something else now.
 */
export async function compareWithCheckpoint(
  worktree: Worktree,
  checkpoint: { readonly commit: string; readonly own: OwnBytes | undefined },
  now: { readonly tree: string; readonly own: OwnBytes },
  below: string,
): Promise<Differences> {
  const { top, hashSize, containment: c } = worktree;
  const { commit, own } = checkpoint;
  const none = createHash(algorithmOf(hashSize)).update('tree 0\0').digest('hex');
  const [stored, raw] = await whenAllEnded([
    listDifferences(top, ['diff-tree', '-r', commit, now.tree], c, below),
    !own || own.raw === now.own.raw ? new Map() as Differences : listDifferences(top, ['diff-tree', '-r', own.raw || none, now.own.raw || none], c, below),
  ]);
  const [lfsThen, lfsNow] = [new Set(own?.lfs), new Set(now.own.lfs)];
  const names = new Set([...stored.keys(), ...raw.keys()]);
  if (own) {
    for (const name of [...own.lfs, ...now.own.lfs]) if (lfsThen.has(name) !== lfsNow.has(name) && (below === '' || name.startsWith(`${below}/`))) names.add(name);
  }
  // What is no difference in one of the two is the same in both.
  const [storedAlike, rawAlike] = await whenAllEnded([
    findInTree(top, commit, [...names].filter((name) => !stored.has(name)), c),
    findInTree(top, now.own.raw, [...names].filter((name) => !raw.has(name)), c),
  ]);
  const { keepsBit } = tryDisk(worktree);
  // A folder can be there where the other has a file.
  const isFile = (content: string | null | undefined): content is string => typeof content === 'string' && !content.startsWith(FOLDER);
  const contentOf = (itsStored: string | null | undefined, itsRaw: string | null | undefined, isLfs: boolean): string | null => {
    if (!isFile(itsStored)) return null;
    return itsStored.startsWith(SUBMODULE) ? itsStored : `${isFile(itsRaw) ? itsRaw : itsStored}${isLfs ? IN_LFS : ''}`;
  };
  const differences = new Map<string, { head: string | null; now: string | null }>();
  for (const name of names) {
    const [itsStored, itsRaw] = [stored.get(name), raw.get(name)];
    const how = {
      head: contentOf(itsStored ? itsStored.head : storedAlike.get(name), own ? (itsRaw ? itsRaw.head : rawAlike.get(name)) : undefined, lfsThen.has(name)),
      now: contentOf(itsStored ? itsStored.now : storedAlike.get(name), itsRaw ? itsRaw.now : rawAlike.get(name), lfsNow.has(name)),
    };
    if (!own || comparable(how.head, keepsBit) !== comparable(how.now, keepsBit)) differences.set(name, how);
  }
  return differences;
}

/** Those of these files that are not on disk like this. */
export async function findOthers(worktree: Worktree, files: ReadonlyMap<string, string>): Promise<Map<string, string>> {
  const { top, hashSize } = worktree;
  const inLfs = [...files].flatMap(([name, content]) => (isInLfs(content) ? [name] : []));
  const there = await readOnDisk(worktree, [...files].flatMap(([name, content]) => (isInLfs(content) ? [] : [name])));
  for (const [name, content] of await readOnDisk(worktree, inLfs, () => '')) {
    if (!content.startsWith(LINK)) there.set(name, `${content}${await lfsPointerName(top, name, hashSize)}${IN_LFS}`);
  }
  const { keepsBit } = tryDisk(worktree);
  return new Map([...files].filter(([name, content]) => comparable(there.get(name), keepsBit) !== comparable(content, keepsBit)));
}

/**
 * From so many files on, Git writes them where they belong by itself. To put each one into its place from somewhere else takes the
 * drive about as long as to write it, and to start Git for that in the sandbox of the commands as long as some hundred of them.
 */
const MANY_FILES = 500;

/**
 * Writes files as `compareWithCheckpoint` has them. `own` is what is known of them beside what Git had stored: without it,
 * each comes back the way that Git writes it.
 */
export async function putFilesBack(worktree: Worktree, files: ReadonlyMap<string, string>, own: OwnBytes | undefined): Promise<void> {
  const { top, tmpDir, hashSize } = worktree;
  const closed = new Set(own?.closed);
  const { keepsBit } = tryDisk(worktree);
  type Files = readonly (readonly [name: string, content: string])[];
  const pace = new Pace();
  /** From a folder where nothing but Git has written, each of them goes to its place, whole and with its rights. */
  const moveFrom = async (into: string, these: Files): Promise<void> => {
    const [made, held] = [new HeldFiles(into), new HeldFiles(top)];
    try {
      for (const [name, content] of these) {
        const wasMade = await held.putIn(name, made, (mode) => {
          if (!keepsBit) return mode;
          const own = closed.has(name) ? mode & 0o700 : mode;
          return content.startsWith(EXECUTABLE) ? own | ((own & 0o444) >> 2) : own & ~0o111;
        });
        // `A` and `a` can be the same file. Then the last one is there.
        const isOneOfTwo = (): boolean => these.some(([other]) => other !== name && other.toLowerCase() === name.toLowerCase());
        if (!wasMade && !isOneOfTwo()) throw new Error(`"${nameText(name)}" was not written`);
        if (pace.isDue()) await pace.rest();
      }
    } finally {
      made.close();
      held.close();
    }
  };
  /** Has Git write files into a folder, or without one where they belong. */
  type Way = (these: Files, into?: string) => Promise<void>;
  const forGit = (these: Files): Files => these.map(([name, content]) => [name, content.slice(0, 7 + hashSize * 2)]);
  /** Those that Git leaves as they were but for their content. Of others the rights would be lost, or anybody could read them for a moment. */
  const findPlain = async (these: Files): Promise<Files> => {
    const usual = ~process.umask();
    const held = new HeldFiles(top);
    const plain: Files[number][] = [];
    try {
      for (const file of these) {
        const [name, content] = file;
        if (!closed.has(name) && held.isAsNew(name, (content.startsWith(EXECUTABLE) ? 0o777 : 0o666) & usual)) plain.push(file);
        if (pace.isDue()) await pace.rest();
      }
    } finally {
      held.close();
    }
    return plain;
  };
  const write = async (these: Files, how: Way): Promise<void> => {
    const plain = these.length >= MANY_FILES && keepsBit && canWriteAlone(top) ? await findPlain(these) : [];
    if (plain.length < MANY_FILES) return writeApart(these, how);
    try {
      await how(forGit(plain));
    } catch {
      // One after the other it turns out what is in the way of which.
      return writeApart(these, how);
    }
    const done = new Set(plain);
    await writeApart(these.filter((file) => !done.has(file)), how);
  };
  const writeApart = async (these: Files, how: Way): Promise<void> => {
    if (these.length === 0) return;
    const into = mkdtempSync(join(tmpDir, 'files-'));
    try {
      await how(forGit(these), into);
      await moveFrom(into, these);
      return;
    } catch (err) {
      // Until they are moved, all of them take room besides those that are there. Half of them may have enough.
      if (these.length === 1 || !(err instanceof Error) || !/unable to (?:create|write) file/.test(err.message)) throw err;
    } finally {
      await removeTree(into);
    }
    const half = these.length >> 1;
    await writeApart(these.slice(0, half), how);
    await writeApart(these.slice(half), how);
  };
  // `-f` is for a disk on which two of them are the same file as well.
  const checkout = (into: string | undefined): readonly string[] => ['checkout-index', '-a', '-f', ...(into === undefined ? [] : [`--prefix=${into}/`])];
  const asGitWritesIt: Way = async (these, into) => {
    const options = optionsFor(worktree, 'files-index');
    rmSync(join(tmpDir, 'files-index'), { force: true });
    await addToIndex(top, these, options);
    await run(top, checkout(into), options);
  };

  if (!own) {
    const isAttributes = (name: string): boolean => /(?:^|\/)\.gitattributes$/i.test(name);
    const attributes = [...files].filter(([name]) => isAttributes(name));
    let others = [...files].filter(([name]) => !isAttributes(name));
    if (attributes.length > 0) {
      await write(attributes, asGitWritesIt);
      // By what these say now, others can be right already.
      const asStored = await readAsStored(worktree, others.map(([name]) => name), optionsFor(worktree));
      others = others.filter(([name, content]) => comparable(asStored.get(name), keepsBit) !== comparable(content, keepsBit));
    }
    await write(others, asGitWritesIt);
    return;
  }

  await write([...files].filter(([, content]) => !isInLfs(content)), async (these, into) => {
    const { folder, options } = makePlainRepository(worktree);
    await addToIndex(folder, these, options);
    if (into === undefined) await run(top, [`--git-dir=${join(folder, '.git')}`, `--work-tree=${top}`, ...checkout(into)], optionsFor(worktree));
    else await run(folder, checkout(into), options);
  });
  await write([...files].filter(([, content]) => isInLfs(content)), asGitWritesIt);
}

/** An empty repository that uses the contents of the real one, and in which Git writes all files as they are stored. */
function makePlainRepository({ top, tmpDir, hashSize, containment }: Worktree): { readonly folder: string; readonly options: GitExecOptions } {
  const { commonDir, gitDir } = discoverRepoLayout(top);
  const contents = join(commonDir ?? gitDir ?? join(top, '.git'), 'objects');
  const folder = mkdtempSync(join(tmpDir, 'plain-'));
  const git = join(folder, '.git');
  for (const part of [join('objects', 'info'), 'refs', 'info']) mkdirSync(join(git, part), { recursive: true });
  writeFileSync(join(git, 'HEAD'), 'ref: refs/heads/none\n');
  writeFileSync(join(git, 'config'), [
    '[core]', `repositoryformatversion = ${hashSize === 32 ? 1 : 0}`, 'bare = false', 'autocrlf = false', 'symlinks = true', 'filemode = true',
    ...(hashSize === 32 ? ['[extensions]', 'objectformat = sha256'] : []), '',
  ].join('\n'));
  // These lines count more than any `.gitattributes`.
  writeFileSync(join(git, 'info', 'attributes'), '* -text -ident -filter !eol !working-tree-encoding\n');
  writeFileSync(join(git, 'objects', 'info', 'alternates'), nameLine(contents));
  return { folder, options: { ...containment, extraRwBinds: [tmpDir], extraRoBinds: [contents] } };
}
