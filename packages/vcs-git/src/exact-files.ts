import { createHash } from 'node:crypto';
import { accessSync, chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync, read, readlinkSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { Pace } from '@goodvibes/sandbox';
import { beginIndex, type ChangedFiles, type LastIndex } from './checkpoint-index.ts';
import { listAllGit, listGit, look, nameLine, nameText, placeOf } from './file-names.ts';
import { discoverRepoLayout } from './hardening.ts';
import { execHardenedGit, isGitContained, type GitExecOptions, type VcsContainmentOptions } from './index.ts';
import { indexEntries, PIECE, type HashSize } from './index-file.ts';
import { addToIndex, updateIndex } from './sparse-checkout.ts';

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
}

export const NO_OWN_BYTES: OwnBytes = { raw: '', lfs: [] };

const FILE = '100644';
const EXECUTABLE = '100755';
const LINK = '120000';
const SUBMODULE = 0o160000;
/** Stands behind the contents of a file that Git LFS keeps. */
const IN_LFS = ' lfs';

const algorithmOf = (hashSize: HashSize): 'sha1' | 'sha256' => (hashSize === 32 ? 'sha256' : 'sha1');

/** Which hash a repository uses, by a name in it. */
export const hashSizeOf = (sha: string): HashSize => (sha.length === 64 ? 32 : 20);

/** Whether the settings let Git store files here in another form than they have on disk. */
export async function readConversions(top: string, c: VcsContainmentOptions): Promise<{ readonly contents: boolean; readonly modes: boolean }> {
  const { commonDir, gitDir } = discoverRepoLayout(top);
  const { stdout } = await execHardenedGit(top, ['config', '-z', '--get-regexp', '^(core\\.(autocrlf|filemode|symlinks)|attr\\.tree)$'], c);
  const settings = new Map(stdout.split('\0').filter(Boolean).map((entry) => {
    const [name, value = 'true'] = entry.split('\n', 2) as [string, string?];
    return [name, value];
  }));
  const isOff = (name: string): boolean => /^(?:false|no|off|0|)$/i.test(settings.get(name) ?? 'true');
  return {
    contents: (settings.has('core.autocrlf') && !isOff('core.autocrlf')) || settings.has('attr.tree')
      || look(join(commonDir ?? gitDir ?? join(top, '.git'), 'info', 'attributes')) !== undefined,
    modes: isOff('core.filemode') || isOff('core.symlinks'),
  };
}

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
  const touched = new Set([...gone, ...changed.map(({ name }) => name)]);
  const lfs = before.lfs.filter((name) => !touched.has(name));
  const own = new Map<string, string>();
  const modesDiffer = canDiffer.modes && keepsExecutableBit(tmpDir);
  if (canDiffer.contents || modesDiffer) {
    const files = new Map(changed.flatMap((file) => (file.mode === SUBMODULE ? [] : [[file.name, file] as const])));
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
  if (own.size === 0 && (!before.raw || touched.size === 0)) return { raw: before.raw, lfs };

  const options = optionsFor(worktree, 'own-index');
  if (before.raw) {
    await run(top, ['read-tree', before.raw], options);
    await updateIndex(top, ['--force-remove'], [...touched], options);
  }
  await addToIndex(top, own, options);
  const raw = await run(top, ['write-tree'], options);
  return { raw: raw === createHash(algorithmOf(hashSize)).update('tree 0\0').digest('hex') ? '' : raw, lfs };
}

/** The files of a tree or commit, each with its mode and the name of its contents. `below` is a folder in it. */
export async function listTree(top: string, tree: string, c: VcsContainmentOptions, below = ''): Promise<Map<string, string>> {
  const files = new Map<string, string>();
  await listGit(top, ['--literal-pathspecs', 'ls-tree', '-r', '-z', '--full-tree', tree, ...(below ? [nameText(below)] : [])], c, (entry) => {
    const tab = entry.indexOf('\t');
    const [mode, , sha] = entry.slice(0, tab).split(' ');
    files.set(entry.slice(tab + 1), `${mode} ${sha}`);
  });
  return files;
}

/** The same for how files are on disk, for those that are in `files`. */
async function applyOwnBytes(files: Map<string, string>, { raw, lfs }: OwnBytes, worktree: Worktree): Promise<void> {
  if (raw) {
    for (const [name, content] of await listTree(worktree.top, raw, worktree.containment)) if (files.has(name)) files.set(name, content);
  }
  for (const name of lfs) {
    const content = files.get(name);
    if (content !== undefined) files.set(name, content + IN_LFS);
  }
}

/** What of `names` is known to be on disk just as it was when the last checkpoint was made. */
async function readKnown(worktree: Worktree, last: LastIndex, names: ReadonlyMap<string, string>): Promise<Map<string, string>> {
  const known = new Map<string, string>();
  const pace = new Pace();
  for (const entry of indexEntries(last.file, worktree.hashSize)) {
    const name = entry.name();
    if (names.has(name)) known.set(name, `${entry.mode.toString(8)} ${entry.sha()}`);
    if (pace.isDue()) await pace.rest();
  }
  await applyOwnBytes(known, last.own, worktree);
  await listGit(worktree.top, CHANGED_ON_DISK, { ...optionsFor(worktree), env: { GIT_INDEX_FILE: last.file } }, (name) => known.delete(name));
  return known;
}

/** Git says so by the times of a file alone. */
const CHANGED_ON_DISK = ['diff-files', '--no-ext-diff', '--ignore-submodules=all', '--name-only', '-z'] as const;

/**
 * Puts the files of a checkpoint back, as they were, and leaves alone those that are like that already. `files` are
 * the ones to put back, as `listTree` has them for its commit. Checkpoints of before version 4.5.0 have no `own`: then
 * each file that differs from what Git has stored comes back the way that Git writes it.
 */
export async function putFilesBack(
  worktree: Worktree,
  { commit, files, own, last }: { readonly commit: string; readonly files: ReadonlyMap<string, string>; readonly own: OwnBytes | undefined; readonly last: LastIndex | undefined },
): Promise<void> {
  const { top, tmpDir, hashSize } = worktree;
  const keepsBit = keepsExecutableBit(tmpDir);
  const before = new Map<string, number>();
  const write = async (names: readonly string[], how: (these: readonly (readonly [string, string])[]) => Promise<void>, wanted: ReadonlyMap<string, string>): Promise<void> => {
    if (names.length === 0) return;
    for (const name of names) {
      const st = look(placeOf(top, name));
      if (st?.isFile()) before.set(name, st.mode);
    }
    await how(names.map((name) => [name, wanted.get(name)!.slice(0, 7 + hashSize * 2)]));
    for (const name of names) {
      const place = placeOf(top, name);
      const st = look(place);
      if (!st) throw new Error(`"${nameText(name)}" was not written`);
      if (!st.isFile() || !keepsBit) continue;
      // Git makes every file anew. One that only its owner may read stays like that.
      const mode = (before.get(name) ?? st.mode) & 0o777;
      const right = wanted.get(name)!.startsWith(EXECUTABLE) ? mode | ((mode & 0o444) >> 2) : mode & ~0o111;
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
    const options = optionsFor(worktree, 'index');
    await beginIndex(top, commit, last, join(tmpDir, 'index'), options);
    const findDifferent = async (): Promise<readonly string[]> => {
      // This compares the contents of files whose times are other ones. It ends with an error when one differs.
      await execHardenedGit(top, ['update-index', '-q', '--ignore-submodules', '--refresh'], options);
      return (await listAllGit(top, CHANGED_ON_DISK, options)).filter((name) => files.has(name));
    };
    let different = await findDifferent();
    // By what these say, others can be different or not. So they have to be there first.
    const attributes = different.filter((name) => /(?:^|\/)\.gitattributes$/i.test(name));
    if (attributes.length > 0) {
      await write(attributes, asGitWritesIt, files);
      different = await findDifferent();
    }
    await write(different, asGitWritesIt, files);
    return;
  }

  const wanted = new Map(files);
  await applyOwnBytes(wanted, own, worktree);
  const isInLfs = (name: string): boolean => wanted.get(name)!.endsWith(IN_LFS);
  const there = last ? await readKnown(worktree, last, wanted) : new Map<string, string>();
  const unknown = [...wanted.keys()].filter((name) => !there.has(name));
  for (const [name, content] of await readOnDisk(worktree, unknown.filter((name) => !isInLfs(name)))) there.set(name, content);
  for (const [name, content] of await readOnDisk(worktree, unknown.filter(isInLfs), () => '')) {
    if (!content.startsWith(LINK)) there.set(name, `${content}${await lfsPointerName(placeOf(top, name), hashSize)}${IN_LFS}`);
  }
  const comparable = (content: string | undefined): string | undefined => (keepsBit || !content?.startsWith(EXECUTABLE) ? content : FILE + content.slice(FILE.length));
  const different = [...wanted.keys()].filter((name) => comparable(there.get(name)) !== comparable(wanted.get(name)));

  await write(different.filter((name) => !isInLfs(name)), async (these) => {
    const { folder, options } = makePlainRepository(worktree);
    await addToIndex(folder, these, options);
    await run(folder, ['checkout-index', '-a', '-f', `--prefix=${top}/`], options);
  }, wanted);
  await write(different.filter(isInLfs), asGitWritesIt, wanted);
}

/** An empty repository that uses the contents of the real one, and in which Git writes all files as they are stored. */
function makePlainRepository({ top, tmpDir, hashSize, containment }: Worktree): { readonly folder: string; readonly options: GitExecOptions } {
  const { commonDir, gitDir } = discoverRepoLayout(top);
  const contents = join(commonDir ?? gitDir ?? join(top, '.git'), 'objects');
  const folder = join(tmpDir, 'plain');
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
