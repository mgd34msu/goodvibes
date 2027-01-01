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

export interface DetectedCiPush {
  readonly kind: 'push' | 'pr';
  readonly remote?: string | undefined;
  readonly remoteUrl?: string | undefined;
  /** As the remote calls it. The one that is checked out when it isn't named. */
  readonly branch?: string | undefined;
  /** The folder it was pushed from, when that is another one than the command was started in. */
  readonly dir?: string | undefined;
}

/** At GitHub. */
export interface PushedRepository {
  readonly owner: string;
  readonly repo: string;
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
  const remoteUrl = target === undefined ? undefined : atGitHub(findRepository(target, setUp))?.address;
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

/** `--repo` also takes the name without an address, with or without the server in front of it. */
function addressOfNamed(named: string, setUp: ForgeAddresses): string | undefined {
  return [named, `https://${named}`, `${serverAddress('github', setUp)}/${named}`]
    .map((address) => atGitHub(findRepository(address, setUp))?.address)
    .find((address) => address !== undefined);
}

/** A repository at the GitHub where the checks are asked. Undefined for one that is elsewhere. */
function atGitHub(repository: ForgeRepository | undefined): { readonly owner: string; readonly repo: string; readonly address: string } | undefined {
  if (repository?.forge !== 'github' || !repository.isSetUp) return undefined;
  const { server, owner, repo } = repository;
  if (owner.length > MAX_CI_WATCH_SLUG_LEN || repo.length > MAX_CI_WATCH_SLUG_LEN) return undefined;
  return { owner, repo, address: `${server}/${owner}/${repo}` };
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
export const isFolderOf = async (folder: string, { owner, repo }: PushedRepository): Promise<boolean> =>
  (await readRemoteUrls(folder)).some((url) => remoteLeadsTo(url, owner, repo));

async function repositoriesRightBelow(folder: string): Promise<readonly string[]> {
  const entries = await readdir(folder, { withFileTypes: true }).catch(() => []);
  return entries.filter((entry) => entry.isDirectory()).map(({ name }) => join(folder, name)).filter((below) => existsSync(join(below, '.git')));
}

/** The first of these projects that holds a repository: its folder is in it, or else has it right below. */
export async function findProjectWith(repository: PushedRepository, projects: readonly ProjectFolder[]): Promise<string | undefined> {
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

/** The repository at GitHub that a push went to. It has to name its remote and its branch, see `fillInPush`. */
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
  return at ? { ...at, ref: branch, kind, repoDir } : null;
}

/** The repository at GitHub that a remote of this folder or an address leads to. */
export async function findPushedRepository(
  folder: string,
  { remote, remoteUrl }: Pick<DetectedCiPush, 'remote' | 'remoteUrl'>,
  c?: VcsContainmentOptions,
  setUp: ForgeAddresses = {},
): Promise<PushedRepository | undefined> {
  const [address] = remoteUrl !== undefined ? [remoteUrl] : remote === undefined ? [] : await askGit(folder, ['remote', 'get-url', '--push', '--', remote], c);
  const at = address === undefined ? undefined : atGitHub(await findRemoteRepository(address, setUp, c));
  return at && { owner: at.owner, repo: at.repo };
}
