import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, mkdirSync, statSync, writeFileSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { openInPlace, Pace } from '@goodvibes/sandbox';
import { z } from 'zod';
import { isAtOrIn } from './checkpoints.ts';
import { hashObjects, OwnBytesSchema, type OwnBytes } from './raw-file-blobs.ts';
import { findNameBytes, folderOf, listAllGit, listGit, look, placeOf, readGit } from './file-names.ts';
import { readFileSettings, type FileSettings } from './file-settings.ts';
import { closedNamesIn, findIgnoreList } from './git-runner.ts';
import { sharedGitFolder } from './hardening.ts';
import { HeldFiles, readAndClose } from './file-handles.ts';
import { execHardenedGit, type GitExecOptions, type VcsContainmentOptions } from './index.ts';
import { entriesOf, isRepositoryDir } from './nested-repositories.ts';
import { addToIndex } from './sparse-checkout.ts';
import { findInTree, FOLDER, SUBMODULE } from './tree-files.ts';
import { whenAllEnded } from './all-settled.ts';
import { storeCommit, storeObject, type Signature } from './native-git-objects.ts';

const NotesSchema = z.object({
  ignored: z.string(),
  ignoreFiles: z.array(z.tuple([z.string(), z.string()])),
  notHeld: z.array(z.string()),
  notThere: z.array(z.string()),
  own: OwnBytesSchema,
});

/**
 * What belongs to a checkpoint besides its files: why a file is not in it, and how files are that Git stores in another
 * form. All paths begin at the top of the repository. Paths and the contents of files are kept byte for byte, each byte
 * as one character.
 */
export interface CheckpointNotes {
  /** The rules that no commit holds: the lines of the user's own ignore file, then those of `.git/info/exclude`. */
  readonly ignored: string;
  /** The `.gitignore` files that are ignored themselves, each with its lines. */
  readonly ignoreFiles: readonly (readonly [path: string, lines: string])[];
  /** Files that could not be read, and repositories inside the project without a commit. */
  readonly notHeld: readonly string[];
  /** Ignored files that were not there and that were written right after, because another checkpoint was restored. */
  readonly notThere: readonly string[];
  readonly own: OwnBytes;
}

/** The rules by which Git passes over files, as far as no commit holds them. */
export interface IgnoreRules extends Pick<CheckpointNotes, 'ignored' | 'ignoreFiles'> {
  /** The files that apply to the whole repository, whether they are there or not. */
  readonly sources: readonly string[];
  /** Whether a `.gitattributes` is ignored. */
  readonly ignoresAttributes: boolean;
}

/** A list of ignored files that applies to the whole repository. */
const readList = (path: string): string | undefined => {
  try {
    const real = findIgnoreList(path);
    return real === undefined ? undefined : readAndClose(openInPlace(real))?.toString('latin1');
  } catch {
    return undefined;
  }
};

/** Without empty lines, comments and the mark that some editors put at the start of a file, as Git reads them. */
const rulesIn = (lines: string | undefined): string =>
  (lines ?? '').replace(/^\u00ef\u00bb\u00bf/, '').split('\n').filter((line) => /^[^#\r]/.test(line)).map((line) => `${line}\n`).join('');

/** The rules of now, at the top of a repository. */
export async function readIgnoreRules(top: string, c: VcsContainmentOptions, settings: Promise<FileSettings> = readFileSettings(top, c)): Promise<IgnoreRules> {
  const gitFolder = sharedGitFolder(top) ?? join(top, '.git');
  const [{ excludesFile }, found] = await whenAllEnded([
    settings,
    listAllGit(
      top,
      // With `--directory` Git doesn't look into folders that are ignored as a whole: rules in there change nothing.
      ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z', '--', ':(top,glob)**/.gitignore', ':(top,glob)**/.gitattributes'],
      c,
    ),
  ]);
  const sources = [
    ...(excludesFile === undefined ? [] : [excludesFile]),
    join(gitFolder, 'info', 'exclude'),
  ];
  // Commands can read what is stored of these files, so none of them may be one that they can't.
  const closed = closedNamesIn(top);
  const files = new HeldFiles(top);
  try {
    return {
      ignored: sources.map((path) => rulesIn(readList(path))).join(''),
      ignoreFiles: found.flatMap((path) => {
        const lines = (path === '.gitignore' || path.endsWith('/.gitignore')) && !isAtOrIn(path, closed) ? files.bytes(path)?.toString('latin1') : undefined;
        return lines === undefined ? [] : [[path, lines] as const];
      }),
      sources,
      ignoresAttributes: found.some((path) => path === '.gitattributes' || path.endsWith('/.gitattributes')),
    };
  } finally {
    files.close();
  }
}

/** Whether one of these files can have had other lines at `time`. */
const canHaveChangedSince = (sources: readonly string[], time: number): boolean => sources.some((path) => {
  const isNewer = (...stats: readonly Stats[]): boolean => stats.some(({ mtimeMs, ctimeMs }) => Math.max(mtimeMs, ctimeMs) >= time);
  try {
    const st = statSync(path);
    return st.isFile() && isNewer(st, lstatSync(path));
  } catch {
    // When it was there then, its folder has changed since. A home folder does all the time.
    try {
      return dirname(path) !== homedir() && isNewer(statSync(dirname(path)));
    } catch {
      return false;
    }
  }
});

/** False only for a file or folder that is there and can't be read. */
export function isReadable(path: string | Buffer): boolean {
  try {
    const st = lstatSync(path);
    if (!st.isSymbolicLink()) accessSync(path, st.isDirectory() ? constants.R_OK | constants.X_OK : constants.R_OK);
    return true;
  } catch (err) {
    // With ENOTDIR there is a file where its folder was.
    return ['ENOENT', 'ENOTDIR'].includes((err as NodeJS.ErrnoException).code ?? '');
  }
}

/** Gives the owner the right to read a file, or a folder and what is in it. Returns whether that was missing anywhere and is there now. */
export function makeReadable(top: string, name: string): boolean {
  const held = new HeldFiles(top);
  const open = (at: string): boolean => {
    const path = placeOf(top, at);
    const st = look(path);
    if (!st || (!st.isFile() && !st.isDirectory())) return false;
    let isNew = false;
    const isMissing = st.isDirectory() ? (st.mode & 0o700) !== 0o700 : (st.mode & 0o400) === 0;
    if (isMissing) {
      try {
        held.chmod(at, (st.mode & 0o7777) | (st.isDirectory() ? 0o700 : 0o600));
        isNew = true;
      } catch {
        // It belongs to somebody else.
      }
    }
    if (st.isDirectory() && !isRepositoryDir(path)) {
      for (const entry of entriesOf(path)) isNew = open(`${at}/${entry.name}`) || isNew;
    }
    return isNew;
  };
  try {
    return open(name);
  } finally {
    held.close();
  }
}

/**
 * What `git add -A --ignore-errors` left out, by what it says: files and folders that can't be read, and repositories
 * without a commit. Undefined when it failed for another reason.
 */
export async function findLeftOut(
  top: string,
  { ok, stderr }: { readonly ok: boolean; readonly stderr: string },
  c: VcsContainmentOptions,
): Promise<readonly string[] | undefined> {
  const named = async (what: RegExp): Promise<readonly string[]> => {
    const names = [...stderr.matchAll(what)].map((match) => match[1]!.replace(/\/+$/, ''));
    return (await findNameBytes(top, names, c)).map((name) => name.toString('latin1'));
  };
  const files = await named(/^error: unable to index file '(.+)'/gm);
  const canBeRead = (path: string): boolean => {
    try {
      if (isRepositoryDir(placeOf(top, path))) return false;
      accessSync(placeOf(top, path), constants.R_OK);
      return true;
    } catch {
      return false;
    }
  };
  // With something to leave out in a folder that is ignored, Git ends as if it had been told to add that folder.
  const onlyLeftOut = /^The following paths are ignored by /m.test(stderr) && !/^(?:error|fatal): /m.test(stderr);
  if (!ok && !onlyLeftOut && (files.length === 0 || files.some(canBeRead))) return undefined;
  return [...new Set([...files, ...await named(/^warning: could not open directory '(.+?)'/gm)])];
}

/** The repository at which `git add` ended because it can't open what says where its data is, by what it says. */
export async function findClosedRepository(
  top: string,
  { ok, stderr }: { readonly ok: boolean; readonly stderr: string },
  c: VcsContainmentOptions,
): Promise<string | undefined> {
  const [, folder] = (ok ? null : /^fatal: error opening '(.+)\/\.git': /m.exec(stderr)) ?? [];
  return folder === undefined ? undefined : (await findNameBytes(top, [folder], c))[0]?.toString('latin1');
}

const NOTES_MESSAGE = 'What belongs to checkpoints of GoodVibes besides the files';
/** Always the same, so that all checkpoints with the same notes share one commit. */
const NOTES_SIGNATURE: Signature = { name: 'GoodVibes Checkpoint', email: 'checkpoint@goodvibes.local', at: 946_684_800, ahead: 0 };

/** Stores the notes without Git, if that is possible here. */
function storeNotesHere(gitFolder: string | undefined, text: string, own: OwnBytes): string | undefined {
  const blob = storeObject(gitFolder, 'blob', Buffer.from(text));
  const tree = blob && storeObject(gitFolder, 'tree', Buffer.concat([
    Buffer.from('100644 notes\0'), Buffer.from(blob, 'hex'), ...(own.raw ? [Buffer.from('40000 raw\0'), Buffer.from(own.raw, 'hex')] : []),
  ]));
  return tree && storeCommit(gitFolder, { tree, parents: [], message: NOTES_MESSAGE, author: NOTES_SIGNATURE, committer: NOTES_SIGNATURE });
}

/** Notes as text, and the commit that has them. */
export interface StoredNotes {
  readonly text: string;
  readonly sha: string;
}

/**
 * Stores the notes as a commit, which the commit of the checkpoint names as its last parent. `before` are those of the
 * last checkpoint, if that is certain to be there still.
 */
export async function storeNotes(top: string, notes: CheckpointNotes, before: StoredNotes | undefined, c: VcsContainmentOptions): Promise<StoredNotes> {
  const run = async (args: readonly string[], options: GitExecOptions = c): Promise<string> => {
    const res = await execHardenedGit(top, args, options);
    if (!res.ok) throw new Error(`Checkpoint ${args[0]} failed: ${res.stderr || res.stdout}`);
    return res.stdout.trim();
  };
  const { ignored, ignoreFiles, notHeld, notThere, own } = notes;
  const text = JSON.stringify({ ignored, ignoreFiles, notHeld, notThere, own } satisfies CheckpointNotes);
  if (before?.text === text) return before;
  // As a part of this commit, the tree of `own` stays as long as the checkpoint does.
  const storeWithGit = async (): Promise<string> => {
    const blob = await run(['hash-object', '-w', '--stdin'], { ...c, input: Buffer.from(text, 'utf8') });
    const parts = [`100644 blob ${blob}\tnotes\n`, ...(own.raw ? [`040000 tree ${own.raw}\traw\n`] : [])];
    const tree = await run(['mktree'], { ...c, input: Buffer.from(parts.join('')) });
    const { name, email, at } = NOTES_SIGNATURE;
    const [date, env] = [`@${at} +0000`, { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email }];
    return run(['commit-tree', tree, '-m', NOTES_MESSAGE], { ...c, env: { ...env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } });
  };
  return { text, sha: storeNotesHere(sharedGitFolder(top), text, own) ?? await storeWithGit() };
}

/** What a checkpoint is, apart from the files in it. */
export interface StoredCheckpoint {
  readonly commit: string;
  /** In milliseconds, to the second. */
  readonly madeAt: number;
  /** The commit that was checked out. */
  readonly parent: string | undefined;
  /** Checkpoints before version 4.5.0 have none. */
  readonly notes: CheckpointNotes | undefined;
}

/** Several commits, each with its name, as `git cat-file --batch` gives them. */
function* commitsIn(answer: Buffer): Generator<{ readonly sha: string; readonly text: string }> {
  for (let at = 0; at < answer.length;) {
    const end = answer.indexOf('\n', at);
    const [, sha, size] = /^(\w+) commit (\d+)$/.exec(answer.toString('latin1', at, end)) ?? [];
    at = end + 1;
    // Otherwise there is none with this name.
    if (sha === undefined) continue;
    yield { sha, text: answer.toString('utf8', at, at + Number(size)) };
    at += Number(size) + 1;
  }
}

/** Undefined when there is no such commit. */
export async function readCheckpoint(top: string, name: string, c: VcsContainmentOptions): Promise<StoredCheckpoint | undefined> {
  const read = async (args: readonly string[], options: GitExecOptions = c): Promise<Buffer> => {
    try {
      return await readGit(top, ['cat-file', ...args], options);
    } catch (err) {
      throw new Error(`The checkpoint can't be read: ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  // The checkpoint, and its first two parents. It has no more.
  const [checkpoint, ...around] = commitsIn(await read(['--batch'], { ...c, input: Buffer.from(`${name}^{commit}\n${name}^1\n${name}^2\n`) }));
  if (checkpoint === undefined) return undefined;
  const { sha: commit, text } = checkpoint;
  const head = text.split('\n\n', 1)[0]!;
  const parents = [...head.matchAll(/^parent (\w+)$/gm)].map((match) => match[1]!);
  const madeAt = Number(/^committer .* (\d+) [+-]\d+$/m.exec(head)?.[1] ?? 0) * 1000;
  const last = around.find(({ sha }) => sha === parents.at(-1));
  if (!last?.text.endsWith(`\n\n${NOTES_MESSAGE}\n`)) return { commit, madeAt, parent: parents[0], notes: undefined };
  const notes: unknown = JSON.parse((await read(['blob', `${last.sha}:notes`])).toString('utf8'));
  return { commit, madeAt, parent: parents.length > 1 ? parents[0] : undefined, notes: NotesSchema.parse(notes) };
}

/** The folders a path lies in, the outermost first. */
export function foldersOf(path: string): readonly string[] {
  const folders: string[] = [];
  for (let at = path.indexOf('/'); at > 0; at = path.indexOf('/', at + 1)) folders.push(path.slice(0, at));
  return folders;
}

/** All folders that these files lie in. */
export function foldersOfAll(files: Iterable<string>): readonly string[] {
  const folders = new Set<string>();
  for (const path of files) {
    // With a folder, the ones around it are known.
    for (let folder = folderOf(path); folder !== '' && !folders.has(folder); folder = folderOf(folder)) folders.add(folder);
  }
  return [...folders];
}

/** Which of these files the ignore rules at the commit of a checkpoint pass over. */
async function findIgnored(
  top: string,
  commit: string,
  { ignored, ignoreFiles }: Pick<CheckpointNotes, 'ignored' | 'ignoreFiles'>,
  files: readonly string[],
  { tmpDir, ignoresCase }: { readonly tmpDir: string; readonly ignoresCase: boolean },
  c: VcsContainmentOptions,
): Promise<ReadonlySet<string>> {
  // Git goes by the rules of a repository that has nothing in it but these.
  const rules = join(tmpDir, 'rules');
  for (const folder of ['objects', 'refs', 'info']) mkdirSync(join(rules, '.git', folder), { recursive: true });
  writeFileSync(join(rules, '.git', 'HEAD'), 'ref: refs/heads/none\n');
  writeFileSync(join(rules, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n\tbare = false\n');
  writeFileSync(join(rules, '.git', 'info', 'exclude'), ignored, 'latin1');

  const inUse = new Set(['.gitignore', ...foldersOfAll(files).map((folder) => `${folder}/.gitignore`)]);
  // Git takes no notice of links here.
  const stored = [...await findInTree(top, commit, inUse, c)].filter(([, content]) => content.startsWith('100'));
  if (stored.length > 0) {
    const index: GitExecOptions = { ...c, env: { GIT_INDEX_FILE: join(tmpDir, 'rules-index') }, extraRwBinds: [tmpDir], exactFiles: true };
    await addToIndex(top, stored, index);
    await readGit(top, ['checkout-index', '-a', `--prefix=${rules}/`], index);
  }
  for (const [path, lines] of ignoreFiles) {
    if (!inUse.has(path)) continue;
    mkdirSync(placeOf(rules, path.slice(0, Math.max(0, path.lastIndexOf('/')))), { recursive: true });
    writeFileSync(placeOf(rules, path), lines, 'latin1');
  }

  return askIgnored(rules, ['-c', `core.ignoreCase=${ignoresCase}`, '-c', 'core.excludesFile=/dev/null'], files, c);
}

/** Which of these files the ignore rules of now pass over. None that lies behind a link: Git ends at such a name. */
export async function findIgnoredNow(top: string, files: readonly string[], c: VcsContainmentOptions): Promise<ReadonlySet<string>> {
  const known = new Map<string, boolean>([['', false]]);
  const isBehindLink = (folder: string): boolean => {
    let is = known.get(folder);
    if (is === undefined) {
      is = isBehindLink(folderOf(folder)) || look(placeOf(top, folder))?.isSymbolicLink() === true;
      known.set(folder, is);
    }
    return is;
  };
  const inProject = files.filter((path) => !isBehindLink(folderOf(path)));
  return inProject.length === 0 ? new Set() : askIgnored(top, [], inProject, c);
}

async function askIgnored(cwd: string, settings: readonly string[], files: readonly string[], c: VcsContainmentOptions): Promise<ReadonlySet<string>> {
  const found = new Set<string>();
  let rest = '';
  // This command knows no `--literal-pathspecs`, and a name can begin like a pattern.
  const input = Buffer.from(files.map((path) => `./${path}`).join('\0'), 'latin1');
  const res = await execHardenedGit(cwd, [...settings, 'check-ignore', '--no-index', '-z', '--stdin'], {
    ...c,
    input,
    onOutput: (piece) => {
      const paths = (rest + Buffer.from(piece).toString('latin1')).split('\0');
      rest = paths.pop()!;
      for (const path of paths) found.add(path.slice(2));
    },
  });
  // With 1 it says that no file is ignored.
  if (res.exitCode > 1) throw new Error(`Git could not apply the ignore rules: ${res.stderr.trim()}`);
  return found;
}

/** Of files that have not changed since the checkpoint: those whose contents are not in there under any name. */
async function findUnchangedSince(
  top: string,
  { commit, madeAt }: StoredCheckpoint,
  files: readonly string[],
  options: GitExecOptions,
): Promise<readonly string[]> {
  const contents = new Map<string, string>();
  const toRead: string[] = [];
  const pace = new Pace();
  const held = new HeldFiles(top);
  try {
    for (const path of files) {
      const st = look(placeOf(top, path));
      if (pace.isDue()) await pace.rest();
      if (!st || st.ctimeMs >= madeAt) continue;
      if (st.isFile()) toRead.push(path);
      const target = st.isSymbolicLink() ? held.target(path) : undefined;
      if (target) contents.set(path, createHash(commit.length === 64 ? 'sha256' : 'sha1').update(`blob ${target.length}\0`).update(target).digest('hex'));
    }
  } finally {
    held.close();
  }
  if (toRead.length > 0) (await hashObjects(top, [], toRead, options)).forEach((sha, i) => { if (sha !== undefined) contents.set(toRead[i]!, sha); });
  if (toRead.length === 0 && contents.size === 0) return [];

  const others = new Set(contents.values());
  await listGit(top, ['ls-tree', '-r', '-z', '--full-tree', commit], options, (entry) => others.delete(entry.slice(0, entry.indexOf('\t')).split(' ')[2]!));
  // What can't be read can't be said to be in there.
  return [...toRead.filter((path) => !contents.has(path)), ...[...contents].flatMap(([path, sha]) => (others.has(sha) ? [path] : []))];
}

/**
 * Which of these files a restore must not delete although the checkpoint does not hold them. A file is missing in
 * there because it did not exist, or because Git passed over it: it was ignored, could not be read or belonged to
 * another repository. Where that can't be told apart, the file stays.
 */
export async function findFilesToKeep(input: {
  /** The top of the repository, where all paths begin. */
  readonly top: string;
  readonly checkpoint: StoredCheckpoint;
  readonly files: readonly string[];
  readonly tmpDir: string;
  /** Whether `A` and `a` are the same file for Git. */
  readonly ignoresCase: boolean;
}, c: VcsContainmentOptions): Promise<ReadonlySet<string>> {
  const { top, checkpoint } = input;
  const { commit, madeAt, parent, notes } = checkpoint;
  if (input.files.length === 0) return new Set();

  const notThere = new Set(notes?.notThere);
  const files = input.files.filter((path) => !notThere.has(path));
  const folders = await findInTree(top, commit, foldersOfAll(files), c);
  const notHeld = new Set([...folders].flatMap(([folder, content]) => (content.startsWith(SUBMODULE) ? [folder] : [])));
  for (const path of notes?.notHeld ?? []) notHeld.add(path);
  const stays = new Set(files.filter((path) => notHeld.has(path) || foldersOf(path).some((folder) => notHeld.has(folder))));
  const others = files.filter((path) => !stays.has(path));
  if (others.length === 0) return stays;

  const rules = notes ?? await readIgnoreRules(top, c);
  const canBeIgnored = 'sources' in rules && canHaveChangedSince(rules.sources, madeAt)
    ? others
    : (await whenAllEnded([
        findIgnored(top, commit, rules, others, input, c).then((names) => [...names]),
        findUnchangedSince(top, checkpoint, others, { ...c, exactFiles: true }),
      ])).flat();
  if (canBeIgnored.length === 0) return stays;

  // What was committed is in a checkpoint also when it was ignored, unless it had been deleted.
  const committed = await findInTree(top, parent ?? '', canBeIgnored, c);
  for (const path of canBeIgnored) if (committed.get(path)?.startsWith(FOLDER) ?? true) stays.add(path);
  return stays;
}

/** Names whole folders instead of all the files in them where nothing else is in there that a restore knows of: such folders are `shared`. */
export function nameTogether(files: readonly string[], shared: ReadonlySet<string>): readonly string[] {
  return [...new Set(files.map((path) => foldersOf(path).find((folder) => !shared.has(folder)) ?? path))].sort();
}
