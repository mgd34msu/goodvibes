import { existsSync } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { type ForgeRepository, isBranchName } from '@goodvibes/contracts';
import { walkShellCommand, type ShellWord } from '@goodvibes/policy';
import { assertSafeWorkspaceDir } from '@goodvibes/sandbox';
import {
  findRemoteRepository, findRepository, type ForgeAddresses, listAllGit, listRemotes, nameText, serverAddress, type VcsContainmentOptions,
} from '@goodvibes/vcs-git';
import type { CiForgeKind } from './index.ts';

export interface DetectedCiPush {
  readonly kind: 'push' | 'pr';
  readonly remote?: string | undefined;
  readonly remoteUrl?: string | undefined;
  /** As the remote calls it. The one that is checked out when it isn't named. */
  readonly branch?: string | undefined;
  /** The folder it was pushed from, when that is another one than the command was started in. */
  readonly dir?: string | undefined;
}

/** Where a repository is at its forge. At GitLab `owner` is the whole path of the group. */
export interface RepositoryPlace {
  readonly owner: string;
  readonly repo: string;
}

export interface PushedRepository extends RepositoryPlace {
  readonly forge: CiForgeKind;
}

export interface ResolvedGitPushTarget extends PushedRepository {
  readonly ref: string;
  readonly kind: 'push' | 'pr';
  readonly repoDir: string;
}

/** What the text of a command shows. */
export interface ShownInCommand {
  /** Also when the branch can't be read. */
  readonly isToPush: boolean;
  /** False when none of its programs pushes or starts another one. */
  readonly canPush: boolean;
  readonly pushes: readonly DetectedCiPush[];
  /** Where its programs work when each `cd` succeeds, as far as that can be read. */
  readonly folders: ReadonlySet<string>;
}

const PUSH_FLAG_WITH_VALUE = new Set(['--push-option', '--receive-pack', '--repo', '--exec', '--recurse-submodules']);
const GH_PR_CREATE_FLAG_WITH_VALUE = new Set([
  '--title', '-t',
  '--body', '-b',
  '--base', '-B',
  '--body-file', '-F',
  '--assignee', '-a',
  '--head', '-H',
  '--label', '-l',
  '--milestone', '-m',
  '--project', '-p',
  '--repo', '-R',
  '--reviewer', '-r',
  '--template', '-T',
  '--recover',
]);
const GIT_GLOBAL_WITH_VALUE = new Set(['-c', '--namespace', '--config-env', '--super-prefix', '--attr-source', '--git-dir', '--work-tree']);
const GIT_GLOBAL_ELSEWHERE = /^--(?:git-dir|work-tree)(?:=|$)/;
/** Programs that push nothing. What the last ones start is read as a program of its own. */
const PUSHES_NOTHING = new Set([
  '[', '[[', 'awk', 'basename', 'cat', 'cd', 'chmod', 'cp', 'cut', 'date', 'df', 'diff', 'dirname', 'du', 'echo', 'export', 'false', 'file',
  'grep', 'head', 'jq', 'ls', 'mkdir', 'mv', 'printf', 'ps', 'pwd', 'readlink', 'realpath', 'rg', 'rm', 'rmdir', 'sed', 'set', 'sleep', 'sort',
  'stat', 'tail', 'test', 'touch', 'tr', 'tree', 'true', 'uniq', 'wait', 'wc', 'which',
  'command', 'env', 'eval', 'find', 'nice', 'nohup', 'sudo', 'timeout', 'xargs',
]);
const SHELL = /^(?:ba|da|k|z)?sh$/;
/** The same for what Git does itself, without hooks. */
const GIT_PUSHES_NOTHING = new Set([
  'add', 'blame', 'branch', 'cat-file', 'config', 'describe', 'diff', 'fetch', 'grep', 'log', 'ls-files', 'ls-remote', 'ls-tree', 'merge-base',
  'remote', 'rev-list', 'rev-parse', 'shortlog', 'show', 'status', 'tag',
]);
const SAFE_REMOTE_NAME = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;
const MAX_CI_WATCH_SLUG_LEN = 256;
const isWatchedRef = (ref: string): boolean => ref.length <= MAX_CI_WATCH_SLUG_LEN && isBranchName(ref);

/** Stands for what the shell puts in while the command runs, such as a variable. It can't be in any name. */
const FILLED_IN = '\0';

function literal(word: ShellWord): string {
  if (word.built || word.hasUnquotedGlob) return FILLED_IN;
  return /^~(?=\/|$)/.test(word.raw) ? word.value.replace('~', () => homedir()) : word.value;
}

/** What follows the options of `git` itself, and the folder it works in when that can be read. */
function afterGitOptions(words: readonly string[], cwd: string): { readonly folder?: string | undefined; readonly args: readonly string[] } {
  let folder: string | undefined = cwd;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? '';
    if (!word.startsWith('-')) return { folder, args: words.slice(i) };
    if (GIT_GLOBAL_ELSEWHERE.test(word)) folder = undefined;
    if (word === '-C') {
      i += 1;
      const next = words[i] ?? FILLED_IN;
      folder = folder === undefined || next.includes(FILLED_IN) ? undefined : resolve(folder, next);
    } else if (GIT_GLOBAL_WITH_VALUE.has(word)) {
      i += 1;
    }
  }
  return { folder, args: [] };
}

/** The pushes and new pull requests that the text of a command shows, and where it works. */
export function readCommand(command: string, cwd: string, setUp: ForgeAddresses = {}): ShownInCommand {
  const start = resolve(cwd);
  const pushes: DetectedCiPush[] = [];
  const folders = new Set<string>();
  const { programs, unreadReasons, tooDeep } = walkShellCommand(command, { cwd: start, readScripts: false });
  let isToPush = false;
  let canPush = programs.length === 0 || unreadReasons.length > 0 || tooDeep;
  for (const { program, words: [, ...words], cwd: at, cwdOpaque } of programs) {
    let folder: string | undefined = at;
    let found: readonly DetectedCiPush[] = [];
    // `bash -c "ls"` is read as well, a script isn't.
    let isHarmless = PUSHES_NOTHING.has(program) || (SHELL.test(program) && /^-\w*c$/.test(words[0]?.value ?? ''));
    if (program === 'git') {
      const { folder: place, args: [subcommand = '', ...rest] } = afterGitOptions(words.map(literal), at);
      folder = place;
      isHarmless = GIT_PUSHES_NOTHING.has(subcommand);
      if (subcommand === 'push') {
        isToPush = true;
        found = readPushArguments(rest, setUp);
      }
    } else if (program === 'gh' && words[0]?.value === 'pr' && /^(?:create|new)$/.test(words[1]?.value ?? '')) {
      isToPush = true;
      found = readPullRequestArguments(words.slice(2).map(literal), setUp);
    }
    canPush ||= !isHarmless;
    if (folder === undefined) continue;
    const dir = folder;
    folders.add(dir);
    if (!cwdOpaque) pushes.push(...found.map((push) => (dir === start ? push : { ...push, dir })));
  }
  return { isToPush, canPush, pushes, folders };
}

/** The branches that `git push` sends with these words. None for one that only tries it, that deletes, or that sends tags. */
export function readPushArguments(words: readonly string[], setUp: ForgeAddresses = {}): readonly DetectedCiPush[] {
  const named: string[] = [];
  let repository: string | undefined;
  let hasTags = false;
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? '';
    if (word === '--') {
      named.push(...words.slice(i + 1));
      break;
    }
    if (!word.startsWith('-')) {
      named.push(word);
    } else if (word === '--delete' || word === '--dry-run' || /^-[^-o]*[dn]/.test(word)) {
      return [];
    } else if (word === '--tags') {
      hasTags = true;
    } else if (word.startsWith('--repo=')) {
      repository = word.slice('--repo='.length);
    } else if (PUSH_FLAG_WITH_VALUE.has(word) || /^-[^-o]*o$/.test(word)) {
      i += 1;
      if (word === '--repo') repository = words[i] ?? '';
    }
  }
  // The first word goes before what `--repo` says.
  const [target = repository, ...refspecs] = named;
  const remoteUrl = target === undefined ? undefined : toWatch(findRepository(target, setUp))?.address;
  if (target !== undefined && !remoteUrl && (!SAFE_REMOTE_NAME.test(target) || target === '.' || target === '..')) return [];
  const push: DetectedCiPush = {
    kind: 'push',
    ...(remoteUrl ? { remoteUrl } : target === undefined ? {} : { remote: target }),
  };
  if (refspecs.length === 0) return hasTags ? [] : [push];
  const branches = new Set<string | undefined>();
  for (let i = 0; i < refspecs.length; i += 1) {
    // `tag v1.0`
    if (refspecs[i] === 'tag' && i + 1 < refspecs.length) {
      i += 1;
      continue;
    }
    const pushed = branchOf(refspecs[i] ?? '');
    if (pushed) branches.add(pushed.branch);
  }
  return [...branches].map((branch) => (branch === undefined ? push : { ...push, branch }));
}

/** The branch at the remote that a push is for. Undefined for one that is deleted, and for what is no branch. */
function branchOf(refspec: string): { readonly branch?: string | undefined } | undefined {
  const cleaned = refspec.replace(/^\+/, '');
  if (cleaned.startsWith(':')) return undefined;
  const name = cleaned.slice(cleaned.lastIndexOf(':') + 1).trim().replace(/^refs\/heads\//, '');
  if (name === 'HEAD' || name === '@') return {};
  return !name.startsWith('refs/') && isWatchedRef(name) ? { branch: name } : undefined;
}

function readPullRequestArguments(words: readonly string[], setUp: ForgeAddresses): readonly DetectedCiPush[] {
  let push: DetectedCiPush = { kind: 'pr' };
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i] ?? '';
    if (word === '--') break;
    const [, name = '', given] = /^(--[^=]+)(?:=([^]*))?$/.exec(word) ?? /^(-[A-Za-z])(?:=?([^]+))?$/.exec(word) ?? [];
    if (!GH_PR_CREATE_FLAG_WITH_VALUE.has(name)) continue;
    if (given === undefined) i += 1;
    const value = given ?? words[i] ?? '';
    if (name === '--repo' || name === '-R') {
      const remoteUrl = addressOfNamed(value.trim(), setUp);
      if (remoteUrl === undefined) return [];
      push = { ...push, remoteUrl };
    } else if (name === '--head' || name === '-H') {
      const head = branchOf(value);
      if (!head) return [];
      push = { ...push, ...head };
    }
  }
  return [push];
}

/** `--repo` also takes the name without an address, with or without the server in front of it. `gh` only knows GitHub. */
function addressOfNamed(named: string, setUp: ForgeAddresses): string | undefined {
  return [named, `https://${named}`, `${serverAddress('github', setUp)}/${named}`]
    .map((address) => toWatch(findRepository(address, setUp)))
    .find((at) => at?.forge === 'github')?.address;
}

function placeOf(repository: ForgeRepository): PushedRepository | undefined {
  switch (repository.forge) {
    case 'github':
    case 'forgejo': return { forge: repository.forge, owner: repository.owner, repo: repository.repo };
    case 'gitlab': {
      const end = repository.projectPath.lastIndexOf('/');
      return end < 1 ? undefined : { forge: 'gitlab', owner: repository.projectPath.slice(0, end), repo: repository.projectPath.slice(end + 1) };
    }
    default: return undefined;
  }
}

/** A repository at a server where the checks are asked. Undefined for one that is elsewhere, or whose checks nobody watches. */
function toWatch(repository: ForgeRepository | undefined): (PushedRepository & { readonly address: string }) | undefined {
  const at = repository?.isSetUp ? placeOf(repository) : undefined;
  if (!repository || !at || at.owner.length > MAX_CI_WATCH_SLUG_LEN || at.repo.length > MAX_CI_WATCH_SLUG_LEN) return undefined;
  return { ...at, address: `${repository.server}/${at.owner}/${at.repo}` };
}

/** Whether a remote address leads to this repository, on whichever forge. */
export function remoteLeadsTo(remoteUrl: string, owner: string, repo: string): boolean {
  const address = remoteUrl.trim().replace(/\/+$/, '').replace(/\.git$/i, '').toLowerCase();
  const wanted = `${owner}/${repo}`.toLowerCase();
  return address.endsWith(`/${wanted}`) || address.endsWith(`:${wanted}`);
}

/** The lines that Git answers with in this folder. None when it can't. */
async function askGit(folder: string, args: readonly string[], c: VcsContainmentOptions = {}): Promise<readonly string[]> {
  return (await listAllGit(folder, args, c, '\n').catch((): string[] => [])).map(nameText);
}

/** The remote addresses of the repository in a folder; none when there is no repository. */
export async function readRemoteUrls(folder: string): Promise<readonly string[]> {
  return (await listRemotes(resolve(folder)).catch(() => [])).flatMap(({ addresses }) => addresses);
}

export interface ProjectFolder {
  readonly id: string;
  readonly path: string;
}

/** Whether a folder is in this repository. */
export const isFolderOf = async (folder: string, { owner, repo }: RepositoryPlace): Promise<boolean> =>
  (await readRemoteUrls(folder)).some((url) => remoteLeadsTo(url, owner, repo));

async function repositoriesRightBelow(folder: string): Promise<readonly string[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map(({ name }) => join(folder, name)).filter((below) => existsSync(join(below, '.git')));
}

/** The first of these projects that holds a repository: its folder is in it, or else has it right below. */
export async function findProjectWith(repository: RepositoryPlace, projects: readonly ProjectFolder[]): Promise<string | undefined> {
  for (const { id, path } of projects) if (await isFolderOf(path, repository)) return id;
  for (const { id, path } of projects) {
    for (const below of await repositoriesRightBelow(path)) if (await isFolderOf(below, repository)) return id;
  }
  return undefined;
}

/**
 * A push as its words are meant in this folder, with the remote and the branch when it doesn't name them. Undefined for
 * one that sends a tag, which can be named like a branch.
 */
export async function fillInPush(cwd: string, push: DetectedCiPush, c?: VcsContainmentOptions): Promise<DetectedCiPush | undefined> {
  const folder = resolve(cwd, push.dir ?? '.');
  const isNamed = push.remote !== undefined || push.remoteUrl !== undefined;
  const [head = ''] = push.branch !== undefined && isNamed ? [] : await askGit(folder, ['symbolic-ref', '--quiet', 'HEAD'], c);
  const branch = push.branch ?? head.replace(/^refs\/heads\//, '');
  if (!branch) return undefined;
  if (push.branch !== undefined) {
    const known = await askGit(folder, ['for-each-ref', '--format=%(refname)', `refs/heads/${branch}`, `refs/tags/${branch}`], c);
    if (known.includes(`refs/tags/${branch}`) && !known.includes(`refs/heads/${branch}`)) return undefined;
  }
  if (isNamed) return { ...push, branch };
  const [remote] = head ? await askGit(folder, ['for-each-ref', '--format=%(push:remotename)', head], c) : [];
  return { ...push, branch, remote: remote || 'origin' };
}

/** The forge where a repository of this name is, by the remotes of a folder. */
export async function findForge(folder: string, { owner, repo }: RepositoryPlace, setUp: ForgeAddresses = {}): Promise<CiForgeKind | undefined> {
  const wanted = `${owner}/${repo}`.toLowerCase();
  for (const address of await readRemoteUrls(folder)) {
    const at = toWatch(await findRemoteRepository(address, setUp));
    if (at && `${at.owner}/${at.repo}`.toLowerCase() === wanted) return at.forge;
  }
  return undefined;
}

/** The repository that a push went to. It has to name its remote and its branch, see `fillInPush`. */
export async function resolveGitPushTarget(
  cwd: string,
  { kind, remote, remoteUrl, branch, dir }: DetectedCiPush,
  c?: VcsContainmentOptions,
  setUp: ForgeAddresses = {},
): Promise<ResolvedGitPushTarget | null> {
  if (branch === undefined || !isWatchedRef(branch)) return null;
  let repoDir: string;
  try {
    repoDir = assertSafeWorkspaceDir(resolve(cwd, dir ?? '.'));
  } catch {
    return null;
  }
  const at = await findPushedRepository(repoDir, { remote, remoteUrl }, c, setUp);
  // `gh` makes the pull request
  return at && (kind === 'push' || at.forge === 'github') ? { ...at, ref: branch, kind, repoDir } : null;
}

/** The repository whose checks can be watched that a remote of this folder or an address leads to. */
export async function findPushedRepository(
  folder: string,
  { remote, remoteUrl }: Pick<DetectedCiPush, 'remote' | 'remoteUrl'>,
  c?: VcsContainmentOptions,
  setUp: ForgeAddresses = {},
): Promise<PushedRepository | undefined> {
  const [address] = remoteUrl !== undefined ? [remoteUrl] : remote === undefined ? [] : await askGit(folder, ['remote', 'get-url', '--push', '--', remote], c);
  const at = address === undefined ? undefined : toWatch(await findRemoteRepository(address, setUp, c));
  return at && { forge: at.forge, owner: at.owner, repo: at.repo };
}
