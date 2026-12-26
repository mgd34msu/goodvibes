import { createHash } from 'node:crypto';
import { accessSync, chmodSync, closeSync, constants, lstatSync, mkdirSync, mkdtempSync, openSync, read, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Pace } from '@goodvibes/sandbox';
import { z } from 'zod';
import type { ChangedFiles } from './checkpoint-index.ts';
import { listGit, look, nameLine, nameText, placeOf } from './file-names.ts';
import { discoverRepoLayout } from './hardening.ts';
import { execHardenedGit, isGitContained, type GitExecOptions, type VcsContainmentOptions } from './index.ts';
import { PIECE, type HashSize } from './index-file.ts';
import { addToIndex, updateIndex } from './sparse-checkout.ts';
import { findInTree, FOLDER, listDifferences, SUBMODULE, type Differences } from './tree-files.ts';
import { whenAllEnded } from './when-all-ended.ts';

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
async function lfsPointerName(place: string | Buffer, hashSize: HashSize): Promise<string | undefined> {
  const hash = createHash('sha256');
  let size = 0;
  let fd: number | undefined;
  try {
    fd = openSync(place, 'r');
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
    if (fd !== undefined) closeSync(fd);
  }
  return blobName(Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${hash.digest('hex')}\nsize ${size}\n`), hashSize);
}

/** Whether files here can be made executable. Some disks take every file for that, or none. */
function keepsExecutableBit(folder: string): boolean {
  const file = join(folder, 'executable');
  try {
    writeFileSync(file, '', { mode: 0o600 });
    const before = lstatSync(file).mode;
    chmodSync(file, 0o700);
    const after = lstatSync(file).mode;
    return (before & 0o100) === 0 && (after & 0o100) !== 0;
  } catch {
    return false;
  } finally {
    rmSync(file, { force: true });
  }
}

/** What reading and writing the files of one worktree needs. */
export interface Worktree {
  readonly top: string;
  /** Of the caller, for this alone, and writable for Git. */
  readonly tmpDir: string;
  readonly hashSize: HashSize;
  readonly containment: VcsContainmentOptions;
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
  for (const name of names) {
    const st = look(placeOf(top, name));
    if (st?.isSymbolicLink()) {
      const target = readTarget(placeOf(top, name));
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
  const shas = files.length === 0 ? [] : await hashObjects(top, ['--no-filters'], files, optionsFor(worktree));
  shas.forEach((sha, i) => {
    if (sha !== undefined) found.set(files[i]!, `${modes[i]!} ${sha}`);
  });
  return found;
}

function readTarget(link: string | Buffer): Buffer | undefined {
  try {
    return Buffer.from(readlinkSync(link, 'buffer'));
  } catch {
    return undefined;
  }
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
  for (const [name, content] of onDisk) {
    if (!content.startsWith(LINK)) continue;
    const input = readTarget(placeOf(worktree.top, name));
    if (input) onDisk.set(name, `${LINK} ${await run(worktree.top, ['hash-object', '-w', '--stdin'], { ...optionsFor(worktree), input })}`);
    else onDisk.delete(name);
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
  const { top, tmpDir, hashSize, containment } = worktree;
  const touched = new Set([...gone, ...changed].map(({ name }) => name));
  const lfs = before.lfs.filter((name) => !touched.has(name));
  const own = new Map<string, string>();
  const modesDiffer = canDiffer.modes && keepsExecutableBit(tmpDir);
  if (canDiffer.contents || modesDiffer) {
    const files = new Map(changed.flatMap((file) => (file.mode === 0o160000 ? [] : [[file.name, file] as const])));
    const onDisk = await readOnDisk(worktree, [...files.keys()], canDiffer.contents ? undefined : (name) => files.get(name)!.sha);
    const toStore: string[] = [];
    for (const [name, content] of onDisk) {
      const { mode, sha } = files.get(name)!;
      const stored = mode.toString(8);
      const [ownMode, ownSha] = content.split(' ') as [string, string];
      const isSameMode = ownMode === stored || (!modesDiffer && ownMode !== LINK && stored !== LINK);
      if (ownSha === sha) {
        if (!isSameMode) own.set(name, content);
      } else if (!isGitContained(containment) && ownMode !== LINK && await lfsPointerName(placeOf(top, name), hashSize) === sha) {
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
async function findClosed({ top, tmpDir }: Worktree, changed: ChangedFiles['changed']): Promise<readonly string[]> {
  if ((process.umask() & FOR_OTHERS) === FOR_OTHERS) return [];
  const closed: string[] = [];
  const pace = new Pace();
  for (const { name } of changed) {
    const st = look(placeOf(top, name));
    if (st?.isFile() && (st.mode & FOR_OTHERS) === 0) closed.push(name);
    if (pace.isDue()) await pace.rest();
  }
  // Some disks have the same rights for all files.
  return closed.length > 0 && keepsExecutableBit(tmpDir) ? closed : [];
}

const isInLfs = (content: string): boolean => content.endsWith(IN_LFS);

/** The two alike for a disk that doesn't keep the executable bit. */
const comparable = (content: string | null | undefined, keepsBit: boolean): string | null =>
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
  const { top, tmpDir, hashSize, containment: c } = worktree;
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
  const keepsBit = keepsExecutableBit(tmpDir);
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
  const { top, tmpDir, hashSize } = worktree;
  const inLfs = [...files].flatMap(([name, content]) => (isInLfs(content) ? [name] : []));
  const there = await readOnDisk(worktree, [...files].flatMap(([name, content]) => (isInLfs(content) ? [] : [name])));
  for (const [name, content] of await readOnDisk(worktree, inLfs, () => '')) {
    if (!content.startsWith(LINK)) there.set(name, `${content}${await lfsPointerName(placeOf(top, name), hashSize)}${IN_LFS}`);
  }
  const keepsBit = keepsExecutableBit(tmpDir);
  return new Map([...files].filter(([name, content]) => comparable(there.get(name), keepsBit) !== comparable(content, keepsBit)));
}

/**
 * Writes files as `compareWithCheckpoint` has them. `own` is what is known of them beside what Git had stored: without it,
 * each comes back the way that Git writes it.
 */
export async function putFilesBack(worktree: Worktree, files: ReadonlyMap<string, string>, own: OwnBytes | undefined): Promise<void> {
  const { top, tmpDir, hashSize } = worktree;
  const closed = new Set(own?.closed);
  const keepsBit = keepsExecutableBit(tmpDir);
  const pace = new Pace();
  const write = async (these: readonly (readonly [name: string, content: string])[], how: (these: readonly (readonly [string, string])[]) => Promise<void>): Promise<void> => {
    if (these.length === 0) return;
    const before = new Map<string, number>();
    for (const [name] of these) {
      const st = look(placeOf(top, name));
      if (st?.isFile()) before.set(name, st.mode);
      if (pace.isDue()) await pace.rest();
    }
    await how(these.map(([name, content]) => [name, content.slice(0, 7 + hashSize * 2)]));
    for (const [name, content] of these) {
      const place = placeOf(top, name);
      const st = look(place);
      if (!st) throw new Error(`"${nameText(name)}" was not written`);
      if (pace.isDue()) await pace.rest();
      if (!st.isFile() || !keepsBit) continue;
      // Git makes every file anew. One that only its owner may read stays like that.
      const mode = (before.get(name) ?? st.mode) & (closed.has(name) ? 0o700 : 0o777);
      const right = content.startsWith(EXECUTABLE) ? mode | ((mode & 0o444) >> 2) : mode & ~0o111;
      if (right !== (st.mode & 0o777)) chmodSync(place, right);
    }
  };
  const asGitWritesIt = async (these: readonly (readonly [string, string])[]): Promise<void> => {
    const options = optionsFor(worktree, 'files-index');
    rmSync(join(tmpDir, 'files-index'), { force: true });
    await addToIndex(top, these, options);
    await run(top, ['checkout-index', '-a', '-f'], options);
  };

  if (!own) {
    const isAttributes = (name: string): boolean => /(?:^|\/)\.gitattributes$/i.test(name);
    const attributes = [...files].filter(([name]) => isAttributes(name));
    let others = [...files].filter(([name]) => !isAttributes(name));
    if (attributes.length > 0) {
      await write(attributes, asGitWritesIt);
      // By what these say now, others can be right already.
      const onDisk = await readOnDisk(worktree, others.map(([name]) => name), () => '');
      const regular = [...onDisk].flatMap(([name, content]) => (content.startsWith(LINK) ? [] : [name]));
      const shas = await hashObjects(top, [], regular, optionsFor(worktree));
      const asStored = new Map(regular.map((name, i) => [name, `${onDisk.get(name)!}${shas[i] ?? ''}`]));
      others = others.filter(([name, content]) => comparable(asStored.get(name), keepsBit) !== comparable(content, keepsBit));
    }
    await write(others, asGitWritesIt);
    return;
  }

  await write([...files].filter(([, content]) => !isInLfs(content)), async (these) => {
    const { folder, options } = makePlainRepository(worktree);
    await addToIndex(folder, these, options);
    await run(folder, ['checkout-index', '-a', '-f', `--prefix=${top}/`], options);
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
  return { folder, options: { ...containment, extraRwBinds: [top, tmpDir], extraRoBinds: [contents] } };
}
