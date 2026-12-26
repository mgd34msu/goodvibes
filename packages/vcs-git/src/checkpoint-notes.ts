import { createHash } from 'node:crypto';
import { accessSync, constants, lstatSync, mkdirSync, readFileSync, readlinkSync, statSync, writeFileSync, type Stats } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { z } from 'zod';
import { discoverRepoLayout } from './hardening.ts';
import { CHECKPOINT_LISTING_MAX_OUTPUT_BYTES, execHardenedGit, type GitExecOptions, type VcsContainmentOptions } from './index.ts';
import { isRepositoryDir } from './nested-repositories.ts';
import { inCalls } from './sparse-checkout.ts';

const NotesSchema = z.object({
  ignored: z.string(),
  ignoreFiles: z.array(z.tuple([z.string(), z.string()])),
  notHeld: z.array(z.string()),
  notThere: z.array(z.string()),
});

/**
 * What belongs to a checkpoint besides its files: why a file is not in it. All paths begin at the top of the
 * repository. The contents of files are kept byte for byte, each byte as one character.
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
}

/** The rules by which Git passes over files, as far as no commit holds them. */
export interface IgnoreRules extends Pick<CheckpointNotes, 'ignored' | 'ignoreFiles'> {
  /** The files that apply to the whole repository, whether they are there or not. */
  readonly sources: readonly string[];
}

const readBytes = (path: string): string | undefined => {
  try {
    return readFileSync(path).toString('latin1');
  } catch {
    return undefined;
  }
};

/** Without empty lines, comments and the mark that some editors put at the start of a file, as Git reads them. */
const rulesIn = (lines: string | undefined): string =>
  (lines ?? '').replace(/^\u00ef\u00bb\u00bf/, '').split('\n').filter((line) => /^[^#\r]/.test(line)).map((line) => `${line}\n`).join('');

/** The rules of now, at the top of a repository. */
export async function readIgnoreRules(top: string, c: VcsContainmentOptions): Promise<IgnoreRules> {
  const { commonDir, gitDir } = discoverRepoLayout(top);
  const [setting, listing] = await Promise.all([
    execHardenedGit(top, ['config', '-z', '--type=path', '--get', 'core.excludesFile'], c),
    execHardenedGit(
      top,
      // With `--directory` Git doesn't look into folders that are ignored as a whole: rules in there change nothing.
      ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z', '--', ':(top,glob)**/.gitignore'],
      { ...c, maxOutputBytes: CHECKPOINT_LISTING_MAX_OUTPUT_BYTES },
    ),
  ]);
  if (!listing.ok || listing.truncated) throw new Error(`Git could not list the files with its ignore rules: ${listing.truncated ? 'there are too many' : listing.stderr.trim()}`);
  const set = setting.ok ? setting.stdout.replace(/\0$/, '') : undefined;
  const own = set ?? join(process.env['XDG_CONFIG_HOME'] || join(process.env['HOME'] || homedir(), '.config'), 'git', 'ignore');
  const sources = [
    ...(own ? [resolve(top, own)] : []),
    join(commonDir ?? gitDir ?? join(top, '.git'), 'info', 'exclude'),
  ];
  return {
    ignored: sources.map((path) => rulesIn(readBytes(path))).join(''),
    ignoreFiles: listing.stdout.split('\0').flatMap((path) => {
      const lines = path === '.gitignore' || path.endsWith('/.gitignore') ? readBytes(join(top, path)) : undefined;
      return lines === undefined ? [] : [[path, lines] as const];
    }),
    sources,
  };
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

/** False only for a file that is there and can't be read. */
export function isReadable(path: string): boolean {
  try {
    if (lstatSync(path).isFile()) accessSync(path, constants.R_OK);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/**
 * What `git add -A --ignore-errors` left out, by what it says: files and folders that can't be read, and repositories
 * without a commit. Undefined when it failed for another reason.
 */
export function findLeftOut(top: string, { ok, stderr }: { readonly ok: boolean; readonly stderr: string }): readonly string[] | undefined {
  const named = (what: RegExp): readonly string[] => [...stderr.matchAll(what)].map((match) => match[1]!.replace(/\/+$/, ''));
  const files = named(/^error: unable to index file '(.+)'/gm);
  const canBeRead = (path: string): boolean => {
    try {
      if (isRepositoryDir(join(top, path))) return false;
      accessSync(join(top, path), constants.R_OK);
      return true;
    } catch {
      return false;
    }
  };
  if (!ok && (files.length === 0 || files.some(canBeRead))) return undefined;
  return [...new Set([...files, ...named(/^warning: could not open directory '(.+?)'/gm)])];
}

const NOTES_COMMIT = {
  message: 'What belongs to checkpoints of GoodVibes besides the files',
  // Always the same, so that all checkpoints with the same notes share one commit.
  env: {
    GIT_AUTHOR_NAME: 'GoodVibes Checkpoint',
    GIT_AUTHOR_EMAIL: 'checkpoint@goodvibes.local',
    GIT_AUTHOR_DATE: '@946684800 +0000',
    GIT_COMMITTER_NAME: 'GoodVibes Checkpoint',
    GIT_COMMITTER_EMAIL: 'checkpoint@goodvibes.local',
    GIT_COMMITTER_DATE: '@946684800 +0000',
  },
} as const;

const lastNotes = new Map<string, { readonly text: string; readonly sha: string }>();

/** Stores the notes as a commit, which the commit of the checkpoint names as its last parent. */
export async function storeNotes(top: string, notes: CheckpointNotes, c: VcsContainmentOptions): Promise<string> {
  const run = async (args: readonly string[], options: GitExecOptions = c): Promise<string> => {
    const res = await execHardenedGit(top, args, options);
    if (!res.ok) throw new Error(`Checkpoint ${args[0]} failed: ${res.stderr || res.stdout}`);
    return res.stdout.trim();
  };
  const { ignored, ignoreFiles, notHeld, notThere } = notes;
  const text = JSON.stringify({ ignored, ignoreFiles, notHeld, notThere } satisfies CheckpointNotes);
  const { commonDir } = discoverRepoLayout(top);
  const last = commonDir === undefined ? undefined : lastNotes.get(commonDir);
  if (last?.text === text && (await execHardenedGit(top, ['cat-file', '-e', last.sha], c)).ok) return last.sha;
  const blob = await run(['hash-object', '-w', '--stdin'], { ...c, input: Buffer.from(text, 'utf8') });
  const tree = await run(['mktree'], { ...c, input: Buffer.from(`100644 blob ${blob}\tnotes\n`) });
  const sha = await run(['commit-tree', tree, '-m', NOTES_COMMIT.message], { ...c, env: NOTES_COMMIT.env });
  if (commonDir !== undefined) lastNotes.set(commonDir, { text, sha });
  return sha;
}

interface StoredCheckpoint {
  /** In milliseconds, to the second. */
  readonly madeAt: number;
  /** The commit that was checked out. */
  readonly parent: string | undefined;
  /** Checkpoints before version 4.5.0 have none. */
  readonly notes: CheckpointNotes | undefined;
}

async function readCheckpoint(top: string, commit: string, c: VcsContainmentOptions): Promise<StoredCheckpoint> {
  const read = async (args: readonly string[]): Promise<string> => {
    const res = await execHardenedGit(top, ['cat-file', ...args], { ...c, maxOutputBytes: CHECKPOINT_LISTING_MAX_OUTPUT_BYTES });
    if (!res.ok || res.truncated) throw new Error(`The checkpoint can't be read: ${res.stderr.trim()}`);
    return res.stdout;
  };
  const head = (await read(['commit', commit])).split('\n\n', 1)[0]!;
  const parents = [...head.matchAll(/^parent (\w+)$/gm)].map((match) => match[1]!);
  const madeAt = Number(/^committer .* (\d+) [+-]\d+$/m.exec(head)?.[1] ?? 0) * 1000;
  const last = parents.at(-1);
  if (last === undefined || !(await read(['commit', last])).endsWith(`\n\n${NOTES_COMMIT.message}\n`)) return { madeAt, parent: parents[0], notes: undefined };
  const notes: unknown = JSON.parse(await read(['blob', `${last}:notes`]));
  return { madeAt, parent: parents.length > 1 ? parents[0] : undefined, notes: NotesSchema.parse(notes) };
}

/** The folders a path lies in, the outermost first. */
export function foldersOf(path: string): readonly string[] {
  const folders: string[] = [];
  for (let at = path.indexOf('/'); at > 0; at = path.indexOf('/', at + 1)) folders.push(path.slice(0, at));
  return folders;
}

/** Which of these files the ignore rules at the commit of a checkpoint pass over. */
async function findIgnored(
  top: string,
  commit: string,
  { ignored, ignoreFiles }: Pick<CheckpointNotes, 'ignored' | 'ignoreFiles'>,
  files: readonly string[],
  tmpDir: string,
  c: VcsContainmentOptions,
): Promise<ReadonlySet<string>> {
  // Git goes by the rules of a repository that has nothing in it but these.
  const rules = join(tmpDir, 'rules');
  for (const folder of ['objects', 'refs', 'info']) mkdirSync(join(rules, '.git', folder), { recursive: true });
  writeFileSync(join(rules, '.git', 'HEAD'), 'ref: refs/heads/none\n');
  writeFileSync(join(rules, '.git', 'config'), '[core]\n\trepositoryformatversion = 0\n\tbare = false\n');
  writeFileSync(join(rules, '.git', 'info', 'exclude'), ignored, 'latin1');

  const inUse = new Set(['.gitignore', ...files.flatMap((path) => foldersOf(path).map((folder) => `${folder}/.gitignore`))]);
  const index: GitExecOptions = { ...c, env: { GIT_INDEX_FILE: join(tmpDir, 'rules-index') }, extraRwBinds: [tmpDir], exactFiles: true, maxOutputBytes: CHECKPOINT_LISTING_MAX_OUTPUT_BYTES };
  const run = async (args: readonly string[], input?: Uint8Array): Promise<string> => {
    const res = await execHardenedGit(top, args, { ...index, input });
    if (!res.ok || res.truncated) throw new Error(`Git could not read the ignore rules of the checkpoint: ${res.stderr.trim()}`);
    return res.stdout;
  };
  await run(['read-tree', commit]);
  // Git takes no notice of links here.
  const stored = (await run(['ls-files', '--stage', '-z', '--', ':(top,glob)**/.gitignore'])).split('\0')
    .flatMap((entry) => (entry.startsWith('100') ? [entry.slice(entry.indexOf('\t') + 1)] : []))
    .filter((path) => inUse.has(path));
  if (stored.length > 0) {
    await run(['checkout-index', '--ignore-skip-worktree-bits', `--prefix=${rules}/`, '-z', '--stdin'], Buffer.from(stored.join('\0')));
  }
  for (const [path, lines] of ignoreFiles) {
    if (!inUse.has(path)) continue;
    mkdirSync(dirname(join(rules, path)), { recursive: true });
    writeFileSync(join(rules, path), lines, 'latin1');
  }

  const ignoresCase = await execHardenedGit(top, ['config', '--type=bool', '--get', 'core.ignoreCase'], c);
  const res = await execHardenedGit(rules, [
    '-c', `core.ignoreCase=${ignoresCase.stdout.trim() === 'true'}`, '-c', 'core.excludesFile=/dev/null',
    'check-ignore', '--no-index', '-z', '--stdin',
    // This command knows no `--literal-pathspecs`, and a name can begin like a pattern.
  ], { ...c, input: Buffer.from(files.map((path) => `./${path}`).join('\0')), maxOutputBytes: CHECKPOINT_LISTING_MAX_OUTPUT_BYTES });
  if (res.exitCode > 1 || res.truncated) throw new Error(`Git could not apply the ignore rules of the checkpoint: ${res.stderr.trim()}`);
  return new Set(res.stdout.split('\0').filter(Boolean).map((path) => path.slice(2)));
}

/** Of files that have not changed since `time`: those whose contents are not in the checkpoint under any name. */
async function findUnchangedSince(
  top: string,
  time: number,
  contents: ReadonlySet<string>,
  files: readonly string[],
  options: GitExecOptions,
): Promise<readonly string[]> {
  const found: string[] = [];
  const toRead: string[] = [];
  for (const path of files) {
    try {
      const st = lstatSync(join(top, path));
      if (st.ctimeMs >= time) continue;
      if (st.isFile()) {
        toRead.push(path);
      } else if (st.isSymbolicLink()) {
        const target = readlinkSync(join(top, path), 'buffer');
        const hash = createHash([...contents][0]?.length === 64 ? 'sha256' : 'sha1');
        if (!contents.has(hash.update(`blob ${target.length}\0`).update(target).digest('hex'))) found.push(path);
      }
    } catch {
      // Deleted just now.
    }
  }
  for (const names of inCalls(toRead.map((path) => [path]))) {
    const res = await execHardenedGit(top, ['hash-object', '--', ...names], { ...options, maxOutputBytes: CHECKPOINT_LISTING_MAX_OUTPUT_BYTES });
    const shas = res.stdout.split('\n');
    // What can't be read can't be said to be in there.
    names.forEach((path, i) => { if (!res.ok || !contents.has(shas[i]!)) found.push(path); });
  }
  return found;
}

/**
 * Which of these files a restore must not delete although the checkpoint does not hold them. A file is missing in
 * there because it did not exist, or because Git passed over it: it was ignored, could not be read or belonged to
 * another repository. Where that can't be told apart, the file stays.
 */
export async function findFilesToKeep(input: {
  /** The top of the repository, where all paths begin. */
  readonly top: string;
  readonly commit: string;
  readonly files: readonly string[];
  /** Where the checkpoint has another repository. */
  readonly repositories: readonly string[];
  /** The contents of the checkpoint's files, as Git names them. */
  readonly contents: ReadonlySet<string>;
  readonly tmpDir: string;
} & VcsContainmentOptions): Promise<ReadonlySet<string>> {
  const { top, commit, tmpDir } = input;
  if (input.files.length === 0) return new Set();
  const c: VcsContainmentOptions = { requireOsContainment: input.requireOsContainment, useBubblewrap: input.useBubblewrap, signal: input.signal };
  const { madeAt, parent, notes } = await readCheckpoint(top, commit, c);

  const notThere = new Set(notes?.notThere);
  const files = input.files.filter((path) => !notThere.has(path));
  const notHeld = new Set([...input.repositories, ...(notes?.notHeld ?? [])]);
  const stays = new Set(files.filter((path) => notHeld.has(path) || foldersOf(path).some((folder) => notHeld.has(folder))));
  const others = files.filter((path) => !stays.has(path));
  if (others.length === 0) return stays;

  const rules = notes ?? await readIgnoreRules(top, c);
  const canBeIgnored = 'sources' in rules && canHaveChangedSince(rules.sources, madeAt)
    ? others
    : [
        ...await findIgnored(top, commit, rules, others, tmpDir, c),
        ...await findUnchangedSince(top, madeAt, input.contents, others, { ...c, exactFiles: true }),
      ];
  if (canBeIgnored.length === 0) return stays;

  // What was committed is in a checkpoint also when it was ignored, unless it had been deleted.
  const committed = parent === undefined
    ? undefined
    : await execHardenedGit(top, ['ls-tree', '-r', '-z', '--name-only', '--full-tree', parent], { ...c, maxOutputBytes: CHECKPOINT_LISTING_MAX_OUTPUT_BYTES });
  if (committed && (!committed.ok || committed.truncated)) throw new Error(`Git could not list the commit before the checkpoint: ${committed.stderr.trim()}`);
  const wasDeleted = new Set(committed?.stdout.split('\0'));
  for (const path of canBeIgnored) if (!wasDeleted.has(path)) stays.add(path);
  return stays;
}

/** Names whole folders instead of all the files in them where nothing else is in there that a restore knows of. */
export function nameTogether(files: readonly string[], others: readonly string[]): readonly string[] {
  const shared = new Set(others.flatMap(foldersOf));
  return [...new Set(files.map((path) => foldersOf(path).find((folder) => !shared.has(folder)) ?? path))].sort();
}
