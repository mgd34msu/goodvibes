import { createHash, randomUUID } from 'node:crypto';
import { createReadStream, lstatSync, mkdirSync, realpathSync, rmSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { assertSafeWorkspaceDir, makeWorkFolder, removeTreeSync } from '@goodvibes/sandbox';
import { beginIndex, takeLastIndex } from './checkpoint-index.ts';
import { isReadable } from './checkpoint-notes.ts';
import { hashSizeOf, type Worktree } from './exact-files.ts';
import { listAllGit, listGit, nameText, placeOf, textName } from './file-names.ts';
import { discoverRepoLayout } from './hardening.ts';
import {
  addAllFiles,
  addIgnoredFiles,
  CHECKPOINT_LISTING_MAX_OUTPUT_BYTES,
  createWorktree,
  execHardenedGit,
  listIgnoredTrackedFiles,
  listUntrackedRepositories,
  markProductWorktree,
  removeManagedWorktree,
  restoreHiddenCheckpoint,
  type GitExecOptions,
  type VcsContainmentOptions,
} from './index.ts';
import { addToIndex, keepLeftOutFiles, updateIndex } from './sparse-checkout.ts';

/** Commits that travel when all of the history is too much and nothing says what the other computer has. */
const RECENT_COMMITS = 50;
/** A bundle is smaller than the same objects on the disk; beyond this many times the limit none is tried. */
const DISK_TO_BUNDLE = 4;

const STRICT_SHA_RE = /^[0-9a-f]{40,64}$/i;
const STRICT_SHA256_RE = /^[0-9a-f]{64}$/i;

/** The newest commits of a history that are named to another computer one by one. */
const EACH_COMMIT = 200;
/** From there on, each one is named that lies this many times as far back as the one before. */
const FURTHER_BACK = 1.2;
/** The branches that are named to another computer, those with the newest commits. */
const COMPARED_BRANCHES = 500;

/** The same files at the same time are the same commits, however often they are stored. */
const identityAt = (at: number): Readonly<Record<string, string>> => ({
  GIT_AUTHOR_NAME: 'GoodVibes',
  GIT_AUTHOR_EMAIL: 'handoff@goodvibes.local',
  GIT_AUTHOR_DATE: `@${Math.floor(at / 1000)} +0000`,
  GIT_COMMITTER_NAME: 'GoodVibes',
  GIT_COMMITTER_EMAIL: 'handoff@goodvibes.local',
  GIT_COMMITTER_DATE: `@${Math.floor(at / 1000)} +0000`,
});

export interface HandoffWorktreeSource {
  readonly id: string;
  /** The top of the worktree. */
  readonly worktree: string;
  readonly checkpoints: readonly { readonly id: string; readonly commitSha: string }[];
}

export interface PackedHandoffWorktree {
  readonly id: string;
  /** Missing while the repository has no commit. */
  readonly headSha?: string | undefined;
  /** A commit on top of it that holds the files as they are, new ones included. */
  readonly filesSha: string;
  /** A commit on top of it that holds what is staged, when something is. */
  readonly stagedSha?: string | undefined;
  /** The checkpoints that travel. */
  readonly checkpointIds: readonly string[];
  /** The same for the same files, whenever they were packed. */
  readonly contentKey: string;
}

export interface PackHandoffOptions extends VcsContainmentOptions {
  readonly outFile: string;
  /** For a computer that takes only so much. What is too much for it is left out and named. */
  readonly maxBytes?: number | undefined;
  /** Folders that stay behind wherever they are, as GoodVibes' own data folder. */
  readonly leaveOut?: readonly string[] | undefined;
  /** Commits the other computer has with all that came before them. They are not sent. */
  readonly there?: readonly string[] | undefined;
  /** The time the files are stored under. */
  readonly at?: number | undefined;
}

export interface PackedHandoffRepository {
  readonly worktrees: readonly PackedHandoffWorktree[];
  /** Missing when the other computer has everything already. There is no file then. */
  readonly bundleSha256?: string | undefined;
  readonly bundleByteLength: number;
  /** The commits the other computer has once the file has arrived. */
  readonly commits: readonly string[];
  /** What does not travel, in words. */
  readonly warnings: readonly string[];
}

export interface VerifiedBundleHead {
  readonly sha: string;
  readonly ref: string;
}

export interface VerifyGitBundleOptions extends VcsContainmentOptions {
  readonly expectedSha256?: string | undefined;
}

export interface VerifyGitBundleResult {
  readonly valid: boolean;
  readonly heads: readonly VerifiedBundleHead[];
  readonly bundleSha256: string;
  readonly bundleByteLength: number;
  readonly output: string;
  readonly error?: string | undefined;
}

export interface ImportedBundleRef {
  readonly sourceRef: string;
  readonly targetRef: string;
  readonly sha: string;
}

export interface ImportGitBundleOptions extends VerifyGitBundleOptions {}

export interface ImportGitBundleResult {
  readonly handoffId: string;
  readonly refPrefix: string;
  readonly refs: readonly ImportedBundleRef[];
  readonly bundleSha256: string;
  readonly bundleByteLength: number;
}

async function sha256Of(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const piece of createReadStream(file, { highWaterMark: 1024 * 1024 })) hash.update(piece as Buffer);
  return hash.digest('hex');
}

export function sanitizeHandoffSlug(handoffId: string): string {
  const trimmed = handoffId.trim();
  if (!trimmed || /[\x00-\x1f\x7f/\\]/.test(trimmed) || trimmed.includes('..')) {
    throw new Error(`Invalid handoffId: "${handoffId}"`);
  }
  const slug = trimmed
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (!slug) {
    throw new Error(`Invalid handoffId (empty after slug normalization): "${handoffId}"`);
  }
  return slug;
}

function assertSafeBundleFilePath(filePath: string, label: string): string {
  const trimmed = filePath.trim();
  if (!trimmed || trimmed.startsWith('-') || /[\x00-\x1f\x7f]/.test(trimmed)) {
    throw new Error(`Invalid ${label}: "${filePath}"`);
  }
  return resolve(trimmed);
}

function assertSafeIsolatedRefLeaf(sourceRef: string): string {
  const trimmed = sourceRef.trim();
  let leaf = trimmed;
  if (leaf === 'HEAD') return 'HEAD';
  if (leaf.startsWith('refs/')) {
    leaf = leaf.slice('refs/'.length);
  }
  if (
    !leaf
    || leaf.startsWith('/')
    || leaf.endsWith('/')
    || leaf.startsWith('.')
    || leaf.endsWith('.')
    || leaf.endsWith('.lock')
    || leaf.includes('//')
    || leaf.includes('..')
    || leaf.includes('@{')
    || /[\x00-\x20\x7f~^:?*[\\]/.test(leaf)
  ) {
    throw new Error(`Unsafe ref name in git bundle: "${sourceRef}"`);
  }
  for (const seg of leaf.split('/')) {
    if (!seg || seg.startsWith('.') || seg.endsWith('.') || seg.endsWith('.lock')) {
      throw new Error(`Unsafe ref segment in git bundle: "${sourceRef}"`);
    }
  }
  return leaf;
}

function containmentOf(opts: VcsContainmentOptions | undefined): VcsContainmentOptions {
  return {
    ...(opts?.requireOsContainment !== undefined ? { requireOsContainment: opts.requireOsContainment } : {}),
    ...(opts?.useBubblewrap !== undefined ? { useBubblewrap: opts.useBubblewrap } : {}),
    ...(opts?.signal !== undefined ? { signal: opts.signal } : {}),
  };
}

const FSCK_FLAGS: readonly string[] = [
  '-c', 'transfer.fsckObjects=true',
  '-c', 'receive.fsckObjects=true',
  '-c', 'fetch.fsckObjects=true',
];

async function runHardenedBundleGit(
  cwd: string,
  args: readonly string[],
  options?: Pick<GitExecOptions, 'extraRwBinds' | 'extraRoBinds'> & VcsContainmentOptions,
): Promise<{ readonly ok: boolean; readonly stdout: string; readonly stderr: string }> {
  return execHardenedGit(cwd, [...FSCK_FLAGS, ...args], {
    maxOutputBytes: CHECKPOINT_LISTING_MAX_OUTPUT_BYTES,
    ...containmentOf(options),
    ...(options?.extraRwBinds !== undefined ? { extraRwBinds: options.extraRwBinds } : {}),
    ...(options?.extraRoBinds !== undefined ? { extraRoBinds: options.extraRoBinds } : {}),
  });
}

/** The output of Git, or an error that says what was being done. */
async function gitOutput(cwd: string, args: readonly string[], doing: string, options: GitExecOptions): Promise<string> {
  const res = await execHardenedGit(cwd, args, {
    maxOutputBytes: CHECKPOINT_LISTING_MAX_OUTPUT_BYTES,
    ...options,
  });
  if (!res.ok || res.truncated) {
    throw new Error(`Git could not ${doing}: ${res.truncated ? 'too much output' : res.stderr.trim() || res.stdout.trim()}`);
  }
  return res.stdout;
}

async function commitNamed(cwd: string, rev: string, c: VcsContainmentOptions): Promise<string | undefined> {
  const res = await execHardenedGit(cwd, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`], c);
  const sha = res.stdout.trim().toLowerCase();
  return res.ok && STRICT_SHA_RE.test(sha) ? sha : undefined;
}

/** Those of these that are commits here. */
export async function commitsAmong(cwd: string, shas: readonly string[], c: VcsContainmentOptions): Promise<string[]> {
  const asked = shas.filter((sha) => STRICT_SHA_RE.test(sha));
  const known: string[] = [];
  if (asked.length === 0) return known;
  await listGit(cwd, ['cat-file', '--batch-check=%(objectname) %(objecttype)'], { ...c, input: Buffer.from(`${asked.join('\n')}\n`) }, (line) => {
    const [sha, type] = line.split(' ');
    if (type === 'commit') known.push(sha!);
  }, '\n');
  return known;
}

/** Gives commits these names in the repository, or takes a name away that comes without one: all of them, or none. */
export async function setCommitNames(
  cwd: string,
  names: Iterable<readonly [name: string, sha: string | undefined]>,
  opts?: VcsContainmentOptions,
): Promise<void> {
  const lines = Array.from(names, ([name, sha]) => (sha ? `update ${name} ${sha}\n` : `delete ${name}\n`));
  if (lines.length === 0) return;
  await gitOutput(cwd, ['update-ref', '--stdin'], 'name what travels', { ...containmentOf(opts), input: Buffer.from(lines.join('')) });
}

function pathBelow(top: string, folder: string): string | undefined {
  let real: string;
  try { real = realpathSync(folder); } catch { return undefined; }
  const rel = relative(top, real);
  return rel && rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel) ? rel : undefined;
}

/**
 * What in the worktree does not travel with it: repositories of their own in it, and GoodVibes' own folders unless the
 * repository tracks them. Folders have their names as `listGit` gives them.
 */
async function foldersLeftBehind(
  worktree: string,
  leaveOut: readonly string[],
  c: VcsContainmentOptions,
): Promise<{ readonly folders: readonly string[]; readonly warnings: readonly string[] }> {
  const top = realpathSync(worktree);
  const ownFolders = async (...which: string[]): Promise<Set<string>> => {
    const folders = new Set<string>();
    await listGit(worktree, ['ls-files', '-z', '--full-name', ...which, '--', ':(top,glob)**/.goodvibes/**'], c, (path) => {
      folders.add(path.slice(0, `/${path}`.indexOf('/.goodvibes/') + '.goodvibes'.length));
    });
    return folders;
  };
  const [nested, tracked, untracked] = await Promise.all([
    listUntrackedRepositories(worktree, c),
    ownFolders(),
    ownFolders('--others', '--exclude-standard'),
  ]);
  const own = [...untracked].filter((folder) => !tracked.has(folder));
  return {
    folders: [...nested, ...own, ...leaveOut.flatMap((folder) => pathBelow(top, folder) ?? []).map(textName)],
    warnings: [
      ...nested.map((folder) => `"${nameText(folder)}" is a repository of its own inside the project and stays behind.`),
      ...own.map((folder) => `"${nameText(folder)}" is not part of the repository and stays behind.`),
    ],
  };
}

/** Reads and changes a list of files that is not the user's own one. */
async function withTemporaryIndex<T>(c: VcsContainmentOptions, use: (options: GitExecOptions, dir: string) => Promise<T>): Promise<T> {
  const dir = makeWorkFolder();
  try {
    return await use({
      ...c,
      env: { GIT_INDEX_FILE: join(dir, 'index') },
      extraRwBinds: [dir],
      exactFiles: true,
    }, dir);
  } finally {
    removeTreeSync(dir);
  }
}

interface StoredFiles {
  readonly sha: string;
  readonly tree: string;
}

/** How the commits that hold the files are made. */
interface Storing {
  readonly c: VcsContainmentOptions;
  /** The time they get. */
  readonly at: number;
}

async function storeTree(worktree: string, tree: string, parent: string | undefined, { c, at }: Storing): Promise<StoredFiles> {
  const args = ['commit-tree', tree, '-m', 'Files handed over', ...(parent ? ['-p', parent] : [])];
  return { tree, sha: (await gitOutput(worktree, args, 'store the files', { ...c, env: identityAt(at) })).trim().toLowerCase() };
}

interface CommittedWorktree {
  readonly source: HandoffWorktreeSource;
  readonly headSha: string | undefined;
  readonly files: StoredFiles;
  readonly staged: StoredFiles | undefined;
}

const quoted = (names: readonly string[]): string => names.map((name) => `"${name}"`).join(', ');

/** Commits the files and what is staged on top of HEAD, without touching the user's branch, list of staged files or files. */
async function commitWorktree(
  source: HandoffWorktreeSource,
  leaveOut: readonly string[],
  storing: Storing,
): Promise<{ readonly committed: CommittedWorktree; readonly warnings: readonly string[] }> {
  const { c } = storing;
  const { worktree } = source;
  const headSha = await commitNamed(worktree, 'HEAD', c);
  const left = await foldersLeftBehind(worktree, leaveOut, c);
  const warnings = [...left.warnings];

  // Staged all the same with `git add -f`: Git passes over them when it adds the files as they are now.
  const ignored = (await listIgnoredTrackedFiles(worktree, c))
    .filter((path) => !left.folders.some((folder) => path.startsWith(`${folder}/`)));
  const files = await withTemporaryIndex(c, async (options, dir) => {
    const top = discoverRepoLayout(worktree).worktreeRoot ?? worktree;
    // Files that are the same as in the last checkpoint are not read again.
    if (headSha) await beginIndex(top, headSha, await takeLastIndex(top, dir, c), join(dir, 'index'), options);
    await keepLeftOutFiles(worktree, c, options, true);
    const hashSize = hashSizeOf(headSha ?? (await gitOutput(worktree, ['hash-object', '-t', 'tree', '/dev/null'], 'store the files', c)).trim());
    const from: Worktree = { top, tmpDir: dir, hashSize, containment: c };
    const unreadable = new Set(await addAllFiles(from, options, left.folders));
    for (const path of ignored) if (!isReadable(placeOf(worktree, path))) unreadable.add(path);
    if (unreadable.size > 0) warnings.push(`Could not be read, so it stays behind: ${quoted([...unreadable].map(nameText))}.`);
    await addIgnoredFiles(from, ignored.filter((path) => !unreadable.has(path)), options);
    return storeTree(worktree, (await gitOutput(worktree, ['write-tree'], 'store the files', options)).trim(), headSha, storing);
  });

  let staged: StoredFiles | undefined;
  if (headSha) {
    const written = await execHardenedGit(worktree, ['write-tree'], c);
    if (written.ok) {
      const headTree = await gitOutput(worktree, ['rev-parse', `${headSha}^{tree}`], 'read the last commit', c);
      if (written.stdout.trim() !== headTree.trim()) staged = await storeTree(worktree, written.stdout.trim(), headSha, storing);
    } else {
      warnings.push('A merge was not finished: its files travel as they are, but not as a merge that goes on.');
    }
    const submodules: string[] = [];
    await listGit(worktree, ['ls-files', '--stage', '-z'], c, (entry) => {
      if (entry.startsWith('160000 ')) submodules.push(nameText(entry.slice(entry.indexOf('\t') + 1)));
    });
    if (submodules.length > 0) warnings.push(`The files of submodules stay behind: ${quoted(submodules)}.`);
  }
  return { committed: { source, headSha, files, staged }, warnings };
}

/** One changed or new file of a commit, with what it was before. The path is as `listGit` gives it. */
interface ChangedFile {
  readonly path: string;
  readonly bytes: number;
  readonly before?: { readonly mode: string; readonly sha: string } | undefined;
}

async function changedFiles(worktree: string, commit: string, parent: string | undefined, c: VcsContainmentOptions): Promise<ChangedFile[]> {
  const sizes = new Map<string, number>();
  await listGit(worktree, ['ls-tree', '-r', '-l', '-z', commit], c, (entry) => {
    const tab = entry.indexOf('\t');
    sizes.set(entry.slice(tab + 1), Number.parseInt(entry.slice(0, tab).split(/\s+/).at(-1) ?? '', 10) || 0);
  });
  if (!parent) return [...sizes].map(([path, bytes]) => ({ path, bytes }));
  const listing = await listAllGit(worktree, ['diff-tree', '-r', '-z', '--no-renames', '--raw', '--full-index', parent, commit], c);
  const changed: ChangedFile[] = [];
  for (let i = 0; i + 1 < listing.length; i += 2) {
    const [oldMode, , oldSha, , status] = listing[i]!.replace(/^:/, '').split(' ');
    const path = listing[i + 1]!;
    if (status === 'D') continue;
    changed.push({ path, bytes: sizes.get(path) ?? 0, ...(status === 'A' ? {} : { before: { mode: oldMode!, sha: oldSha! } }) });
  }
  return changed;
}

async function withoutFiles(
  worktree: string,
  stored: StoredFiles,
  parent: string | undefined,
  paths: ReadonlySet<string>,
  storing: Storing,
): Promise<StoredFiles> {
  const { c } = storing;
  const drop = (await changedFiles(worktree, stored.sha, parent, c)).filter((file) => paths.has(file.path));
  if (drop.length === 0) return stored;
  return withTemporaryIndex(c, async (options) => {
    await gitOutput(worktree, ['read-tree', stored.sha], 'read the files', options);
    await updateIndex(worktree, ['--force-remove'], drop.flatMap(({ path, before }) => (before ? [] : [path])), options);
    await addToIndex(worktree, drop.flatMap(({ path, before }) => (before ? [[path, `${before.mode} ${before.sha}`] as const] : [])), options);
    return storeTree(worktree, (await gitOutput(worktree, ['write-tree'], 'store the files', options)).trim(), parent, storing);
  });
}

/**
 * Ways to send less of the history, each a list of commits the other computer has to have already:
 * from where the default branch was left, from what the branch it follows has, and the latest commits.
 */
async function historyCuts(cwd: string, heads: readonly string[], c: VcsContainmentOptions): Promise<string[][]> {
  const defaultBranch = await execHardenedGit(cwd, ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'], c);
  let left: string | undefined;
  for (const ref of [defaultBranch.stdout.trim(), 'refs/remotes/origin/main', 'refs/remotes/origin/master']) {
    if (ref) left ??= await commitNamed(cwd, ref, c);
  }
  const cuts: string[][] = [];
  for (const start of [left, await commitNamed(cwd, '@{upstream}', c)]) {
    if (!start) continue;
    const bases = new Set<string>();
    for (const head of heads) {
      const base = (await execHardenedGit(cwd, ['merge-base', start, head], c)).stdout.trim();
      if (STRICT_SHA_RE.test(base)) bases.add(base);
    }
    if (bases.size > 0) cuts.push([...bases]);
  }
  const recent = new Set<string>();
  for (const head of heads) {
    const base = await commitNamed(cwd, `${head}~${RECENT_COMMITS}`, c);
    if (base) recent.add(base);
  }
  if (recent.size > 0) cuts.push([...recent]);
  return cuts;
}

/**
 * Commits of a repository that another computer may have as well: where its branches stand, and some of the history of
 * these worktrees, the fewer the older it is.
 */
export async function commitsToCompare(worktrees: readonly string[], opts?: VcsContainmentOptions): Promise<string[]> {
  const c = containmentOf(opts);
  const cwd = assertSafeWorkspaceDir(worktrees[0]!, 'git working directory');
  const commits = new Set<string>();
  const branches = ['for-each-ref', '--format=%(objectname)', '--sort=-committerdate', `--count=${COMPARED_BRANCHES}`, 'refs/heads', 'refs/remotes'];
  await listGit(cwd, branches, c, (sha) => { commits.add(sha); }, '\n');
  const heads = new Set<string>();
  for (const worktree of worktrees) {
    const head = await commitNamed(worktree, 'HEAD', c);
    if (head) heads.add(head);
  }
  if (heads.size === 0) return [];
  let at = 0;
  let next = 0;
  let last = '';
  await listGit(cwd, ['rev-list', ...heads], c, (sha) => {
    last = sha;
    if (at === next) {
      commits.add(sha);
      next = at < EACH_COMMIT ? at + 1 : Math.ceil(at * FURTHER_BACK);
    }
    at += 1;
  }, '\n');
  commits.add(last);
  return [...commits].filter((sha) => STRICT_SHA_RE.test(sha));
}

/** Which of these commits the repository has together with all that came before them. Undefined when it can't say: a shallow clone lacks that. */
export async function commitsHere(repoRoot: string, commits: readonly string[], opts?: VcsContainmentOptions): Promise<string[] | undefined> {
  const c = containmentOf(opts);
  const cwd = assertSafeWorkspaceDir(repoRoot, 'git working directory');
  if ((await execHardenedGit(cwd, ['rev-parse', '--is-shallow-repository'], c)).stdout.trim() !== 'false') return undefined;
  return commitsAmong(cwd, commits, c);
}

/**
 * Pack worktrees of one repository into a bundle: the history, the files as they are, what is staged, and the
 * checkpoints. When there is a limit and all of it is more, the older history goes first, then the checkpoints, then
 * the largest changed files; `warnings` names what does not travel.
 */
export async function packHandoffRepository(
  sources: readonly HandoffWorktreeSource[],
  opts: PackHandoffOptions,
): Promise<PackedHandoffRepository> {
  const c = containmentOf(opts);
  const storing: Storing = { c, at: opts.at ?? Date.now() };
  const maxBytes = opts.maxBytes ?? Infinity;
  const there = new Set(opts.there);
  const cwd = assertSafeWorkspaceDir(sources[0]!.worktree, 'git working directory');
  const outFile = assertSafeBundleFilePath(opts.outFile, 'outFile');
  mkdirSync(dirname(outFile), { recursive: true });

  const warnings = new Set<string>();
  let worktrees: CommittedWorktree[] = [];
  for (const source of sources) {
    const { committed, warnings: about } = await commitWorktree(source, opts.leaveOut ?? [], storing);
    worktrees.push(committed);
    for (const warning of about) warnings.add(warning);
  }
  const saved = sources.flatMap((source) => source.checkpoints);
  const stillHere = new Set(await commitsAmong(cwd, saved.map(({ commitSha }) => commitSha), c));
  const checkpoints = new Map<string, string>();
  for (const { id, commitSha } of saved) {
    if (stillHere.has(commitSha)) checkpoints.set(id, commitSha);
    else warnings.add('Some saved states of the files (checkpoints) no longer exist and do not travel.');
  }

  const heads = [...new Set(worktrees.flatMap(({ headSha }) => headSha ?? []))];
  const shallow = (await execHardenedGit(cwd, ['rev-parse', '--is-shallow-repository'], c)).stdout.trim() === 'true';
  // A shallow clone doesn't have what comes before these commits, so they have to be there already.
  const missingBefore = shallow && heads.length > 0
    ? await listAllGit(cwd, ['rev-list', '--max-parents=0', ...heads], c, '\n')
    : [];
  if (opts.there && missingBefore.some((sha) => !there.has(sha))) throw new MissingCommitsError();

  const refPrefix = `refs/goodvibes/handoff-export/${randomUUID()}`;
  let commits: readonly string[] = [];
  /** The names a bundle needs for those that aren't there yet. */
  let refs = new Map<string, string>();
  const setRefs = async (withCheckpoints: boolean): Promise<void> => {
    const all = worktrees.flatMap(({ headSha, files, staged }, i): [string, string][] => [
      ...(headSha ? [[`${refPrefix}/${i}/head`, headSha] as [string, string]] : []),
      [`${refPrefix}/${i}/files`, files.sha],
      ...(staged ? [[`${refPrefix}/${i}/staged`, staged.sha] as [string, string]] : []),
    ]);
    if (withCheckpoints) [...checkpoints.values()].forEach((sha, i) => all.push([`${refPrefix}/checkpoints/${i}`, sha]));
    commits = all.map(([, sha]) => sha);
    const wanted = new Map(all.filter(([, sha]) => !there.has(sha)));
    const before = refs;
    refs = new Map([...before, ...wanted]);
    await setCommitNames(cwd, [...wanted].filter(([ref, sha]) => before.get(ref) !== sha), c);
    await setCommitNames(cwd, [...before.keys()].flatMap((ref) => (wanted.has(ref) ? [] : [[ref, undefined] as const])), c);
    refs = wanted;
  };

  let isMade = false;
  /** Writes the bundle; false when it is larger than allowed. */
  const write = async (without: readonly string[]): Promise<boolean> => {
    isMade = false;
    rmSync(outFile, { force: true });
    if (refs.size === 0) return true;
    const revs = [...refs.keys(), ...[...missingBefore, ...there, ...without].map((sha) => `^${sha}`)];
    if (there.size > 0 && (await gitOutput(cwd, ['rev-list', '--max-count=1', ...revs], 'read the history', c)).trim() === '') return true;
    if (maxBytes < Infinity) {
      const size = await runHardenedBundleGit(cwd, ['rev-list', '--objects', '--disk-usage', ...revs], c);
      if (size.ok && Number.parseInt(size.stdout.trim(), 10) > DISK_TO_BUNDLE * maxBytes) return false;
    }
    const made = await runHardenedBundleGit(cwd, ['bundle', 'create', '--quiet', outFile, ...revs], { ...c, extraRwBinds: [dirname(outFile)] });
    if (!made.ok) throw new Error(`Git could not pack the session's files: ${made.stderr.trim() || made.stdout.trim()}`);
    isMade = true;
    return lstatSync(outFile).size <= maxBytes;
  };

  try {
    await setRefs(true);
    let withCheckpoints = true;
    let cut: readonly string[] = [];
    let fits = await write(cut);
    for (const next of fits ? [] : await historyCuts(cwd, heads, c)) {
      cut = next;
      fits = await write(cut);
      if (fits) break;
    }
    if (!fits && checkpoints.size > 0) {
      withCheckpoints = false;
      await setRefs(false);
      warnings.add('The saved states of the files (checkpoints) are too large to travel and stay behind.');
      fits = await write(cut);
    }
    if (!fits) {
      const changed = new Map<string, number>();
      for (const { source, files, headSha } of worktrees) {
        for (const { path, bytes } of await changedFiles(source.worktree, files.sha, headSha, c)) {
          changed.set(path, Math.max(bytes, changed.get(path) ?? 0));
        }
      }
      const largest = [...changed].sort((a, b) => b[1] - a[1]).map(([path]) => path);
      const all = worktrees;
      for (let count = 1; !fits && count < 2 * largest.length; count *= 2) {
        const left = new Set(largest.slice(0, count));
        worktrees = [];
        for (const { source, headSha, files, staged } of all) {
          worktrees.push({
            source,
            headSha,
            files: await withoutFiles(source.worktree, files, headSha, left, storing),
            staged: staged && await withoutFiles(source.worktree, staged, headSha, left, storing),
          });
        }
        await setRefs(withCheckpoints);
        fits = await write(cut);
        if (fits) {
          const named = quoted([...left].slice(0, 20).map(nameText));
          warnings.add(`Too large to travel, so what was changed in it stays behind: ${named}${left.size > 20 ? ` and ${left.size - 20} more` : ''}.`);
        }
      }
    }
    if (!fits) throw new Error('The history of the repository is too large to send along.');

    return {
      worktrees: worktrees.map(({ source, headSha, files, staged }) => ({
        id: source.id,
        ...(headSha ? { headSha } : {}),
        filesSha: files.sha,
        ...(staged ? { stagedSha: staged.sha } : {}),
        checkpointIds: withCheckpoints ? source.checkpoints.flatMap(({ id }) => (checkpoints.has(id) ? [id] : [])) : [],
        contentKey: [headSha ?? '', files.tree, staged?.tree ?? ''].join(' '),
      })),
      ...(isMade ? { bundleSha256: await sha256Of(outFile) } : {}),
      bundleByteLength: isMade ? lstatSync(outFile).size : 0,
      commits: [...new Set([...commits, ...missingBefore])],
      warnings: [...warnings],
    };
  } finally {
    // Also after it was stopped.
    await setCommitNames(cwd, [...refs.keys()].map((ref) => [ref, undefined] as const), { ...c, signal: undefined }).catch(() => {});
  }
}

function parseBundleHeads(output: string): VerifiedBundleHead[] {
  const heads: VerifiedBundleHead[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const match = /^([0-9a-f]{40,64})\s+(\S.*)$/i.exec(line);
    if (!match) continue;
    heads.push({ sha: match[1]!.toLowerCase(), ref: match[2]!.trim() });
  }
  return heads;
}

/**
 * Verify a git bundle against `cwd` using `git bundle verify` under strict fsck and
 * `core.hooksPath=/dev/null` + `protocol.file.allow=never`.
 */
export async function verifyGitBundle(
  cwd: string,
  bundlePath: string,
  opts?: VerifyGitBundleOptions,
): Promise<VerifyGitBundleResult> {
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  const resolvedBundle = assertSafeBundleFilePath(bundlePath, 'bundlePath');

  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(resolvedBundle);
  } catch {
    return {
      valid: false,
      heads: [],
      bundleSha256: '',
      bundleByteLength: 0,
      output: '',
      error: `Bundle file not found: "${resolvedBundle}"`,
    };
  }
  if (st.isSymbolicLink() || !st.isFile()) {
    return {
      valid: false,
      heads: [],
      bundleSha256: '',
      bundleByteLength: 0,
      output: '',
      error: `Bundle path must be a regular non-symlink file: "${resolvedBundle}"`,
    };
  }
  if (st.size === 0) {
    return { valid: false, heads: [], bundleSha256: '', bundleByteLength: 0, output: '', error: 'The bundle is empty' };
  }

  const actualSha = await sha256Of(resolvedBundle);
  if (opts?.expectedSha256 !== undefined) {
    if (!STRICT_SHA256_RE.test(opts.expectedSha256) || opts.expectedSha256.toLowerCase() !== actualSha) {
      return {
        valid: false,
        heads: [],
        bundleSha256: actualSha,
        bundleByteLength: st.size,
        output: '',
        error: `Bundle SHA-256 mismatch (expected ${opts.expectedSha256 || '<empty>'}, got ${actualSha})`,
      };
    }
  }

  const bundleRoBinds = [resolvedBundle];
  const verifyRes = await runHardenedBundleGit(
    safeCwd,
    ['bundle', 'verify', '--', resolvedBundle],
    { ...opts, extraRoBinds: bundleRoBinds },
  );
  if (!verifyRes.ok) {
    return {
      valid: false,
      heads: [],
      bundleSha256: actualSha,
      bundleByteLength: st.size,
      output: `${verifyRes.stdout}\n${verifyRes.stderr}`.trim(),
      error: verifyRes.stderr.trim() || verifyRes.stdout.trim() || 'git bundle verify failed',
    };
  }

  const listRes = await runHardenedBundleGit(
    safeCwd,
    ['bundle', 'list-heads', '--', resolvedBundle],
    { ...opts, extraRoBinds: bundleRoBinds },
  );
  const heads = listRes.ok ? parseBundleHeads(listRes.stdout) : [];
  return {
    valid: true,
    heads,
    bundleSha256: actualSha,
    bundleByteLength: st.size,
    output: verifyRes.stdout.trim(),
  };
}

/** The repository lacks commits that were left out of the bundle. */
export class MissingCommitsError extends Error {
  constructor() {
    super('The repository lacks commits this work is based on');
    this.name = 'MissingCommitsError';
  }
}

/**
 * Verify, unbundle, and install refs from `bundlePath` exclusively under isolated
 * `refs/goodvibes/handoff/<handoffId>/*` using `git bundle verify` + `git bundle unbundle`
 * + `git update-ref` under `transfer.fsckObjects=true`, `receive.fsckObjects=true`,
 * `core.hooksPath=/dev/null`, and `protocol.file.allow=never`.
 */
export async function importGitBundle(
  cwd: string,
  bundlePath: string,
  handoffId: string,
  opts?: ImportGitBundleOptions,
): Promise<ImportGitBundleResult> {
  const safeCwd = assertSafeWorkspaceDir(cwd, 'git working directory');
  const resolvedBundle = assertSafeBundleFilePath(bundlePath, 'bundlePath');
  const slug = sanitizeHandoffSlug(handoffId);

  const verified = await verifyGitBundle(safeCwd, resolvedBundle, opts);
  if (!verified.valid) {
    if (/lacks these prerequisite commits/i.test(verified.output)) throw new MissingCommitsError();
    throw new Error(`Git bundle verification failed: ${verified.error ?? 'invalid bundle'}`);
  }

  const unbundleRes = await runHardenedBundleGit(
    safeCwd,
    ['bundle', 'unbundle', '--', resolvedBundle],
    { ...opts, extraRoBinds: [resolvedBundle] },
  );
  if (!unbundleRes.ok) {
    throw new Error(`git bundle unbundle failed: ${unbundleRes.stderr || unbundleRes.stdout}`);
  }

  const unbundledHeads = parseBundleHeads(unbundleRes.stdout);
  if (unbundledHeads.length === 0) {
    throw new Error('git bundle unbundle succeeded but produced no refs');
  }

  const refPrefix = `refs/goodvibes/handoff/${slug}`;
  const importedRefs: ImportedBundleRef[] = [];

  for (const entry of unbundledHeads) {
    if (!STRICT_SHA_RE.test(entry.sha)) {
      throw new Error(`Invalid object SHA from bundle unbundle: "${entry.sha}"`);
    }
    const leaf = assertSafeIsolatedRefLeaf(entry.ref);
    importedRefs.push({ sourceRef: entry.ref, targetRef: `${refPrefix}/${leaf}`, sha: entry.sha });
  }
  // Git names nothing that is missing.
  await setCommitNames(safeCwd, new Map(importedRefs.map(({ targetRef, sha }) => [targetRef, sha])), opts);

  return {
    handoffId: slug,
    refPrefix,
    refs: importedRefs,
    bundleSha256: verified.bundleSha256,
    bundleByteLength: verified.bundleByteLength,
  };
}

/**
 * Make the worktree a session that arrived works in, at `<dataDir>/worktrees/handoff-<slug>` on the branch
 * `gv/handoff-<slug>`: on the commit it was on, with its files as they were and the same changes staged.
 */
export async function materializeHandoffWorktree(input: {
  readonly repoRoot: string;
  /** GoodVibes' own data folder, which holds the worktrees it makes. */
  readonly dataDir: string;
  readonly handoffId: string;
  readonly headSha?: string | undefined;
  readonly filesSha: string;
  readonly stagedSha?: string | undefined;
} & VcsContainmentOptions): Promise<{ readonly worktreePath: string; readonly branchName: string }> {
  const c = containmentOf(input);
  const repoRoot = assertSafeWorkspaceDir(input.repoRoot, 'repoRoot');
  const slug = sanitizeHandoffSlug(input.handoffId);
  const branchName = `gv/handoff-${slug}`;
  const worktree = await createWorktree({
    ...c,
    repoRoot,
    branchName,
    worktreePath: join(resolve(input.dataDir), 'worktrees', `handoff-${slug}`),
    // Without a commit there, its files are the first one here.
    baseRef: input.headSha ?? input.filesSha,
    ownership: 'handoff',
  });
  try {
    if (!worktree.markedByProduct && !markProductWorktree(worktree.path, undefined, 'handoff')) {
      throw new Error(`Failed to mark handoff worktree "${worktree.path}" as product-managed`);
    }
    await restoreHiddenCheckpoint({
      ...c,
      cwd: worktree.path,
      checkpoint: { id: slug, sessionId: slug, refName: '', commitSha: input.filesSha, label: '', createdAt: 0 },
      cleanUntracked: true,
      skipSafetyCheckpoint: true,
    });
    if (input.stagedSha) await gitOutput(worktree.path, ['read-tree', input.stagedSha], 'stage what was staged', c);
    // Its exit code only says that files differ, which is what changes are.
    await execHardenedGit(worktree.path, ['update-index', '-q', '--refresh'], c);
    return { worktreePath: worktree.path, branchName };
  } catch (err) {
    await removeManagedWorktree(repoRoot, worktree.path, { ...c, force: true, deleteBranch: true, branchName }).catch(() => {});
    throw err;
  }
}
