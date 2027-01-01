/**
 * Every run of Git that GoodVibes makes goes through here. Commands work in the same folders at the same time and can
 * exchange any of them for a link to `~/.ssh` or a script that runs at the next login, and Git goes wherever a path leads.
 * So Git itself has a sandbox, unless the computer has none. A run that changes nothing in the project gets a small one that
 * takes hardly any time. Any other gets the one of the commands, so it can do no more than they can.
 */
import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { unrefTimer } from '@goodvibes/contracts';
import {
  afterAskingGit, assertSafeWorkspaceDir, boxGit, buildSanitizedEnv, canGitWriteInSandbox, endGit, forgetGitSettings, gitFoldersToShow, gitSettings, hasGitBox, hasOsContainmentBackend,
  isGitDir, isInWorkFolder, isOwnPlace, isPathAtOrInside, isSystemGitSettingsBroken, isV4GoodVibesWorktreePath, JOINING, keepGitSettings, leadsElsewhere, makeWorkFolder, matchesForbiddenSystemPath,
  openFolder, openGitServers, planGitFilters, PrivateFolder, readStreamBounded, realPath, removeTreeSync, runContained, spawnContainedProcess, thatStays, type ForGit, type ForLfs,
  type GitFilterPlan, type GitServers, type GitSettings, untilSandboxIsKnown, usesFilters,
} from '@goodvibes/sandbox';
import { closedPlaces, isClosed, isOpenToChanges } from './protected-paths.ts';
import { look, takeIndex, textName, type TakenIndex } from './file-names.ts';
import {
  buildHardenedGitArgs, buildHardenedGitEnv, commandIn, follow, GitHardeningError, leavesSubmodules, readHashSize, valuesFor, waysOfPerson, withoutOwnSignIns, withOwnSignIns,
  type DiscoveredRepoLayout, type PartialRepository, type RepositoryFilters,
} from './hardening.ts';
import { unquoteGitName } from './hunk-patch.ts';
import type { GitExecOptions, VcsContainmentOptions } from './index.ts';
import { clearLeftovers, clearUnfinishedContents } from './temp-cleanup.ts';
import { contentsFor, explainMissing, handOn, lacksContents, needsContents, whyNotFetched, type HandedOn } from './partial-clone-fetch.ts';
import { addressesForLfs, settingsOutside } from './external-filter-settings.ts';
import { explainFilters, explainSignIn, explainSsh, isOverSsh, personFor, signInFor } from './sign-in.ts';
import { readHead } from './submodule-commits.ts';

export interface GitExecResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly truncated: boolean;
}

function isContainmentRequired(opts?: VcsContainmentOptions): boolean {
  return typeof opts?.requireOsContainment === 'function'
    ? Boolean(opts.requireOsContainment())
    : Boolean(opts?.requireOsContainment);
}

/** Whether Git as a whole runs in the sandbox with all it starts, as an agent's commands do. */
export function isGitContained(opts?: VcsContainmentOptions): boolean {
  return isContainmentRequired(opts) || (Boolean(opts?.useBubblewrap) && hasOsContainmentBackend());
}

const NO_REPOSITORY: RepositoryFilters = {
  layout: { configFiles: [], findSubmoduleConfigFiles: () => new Set(), links: [] }, repoFilters: [], repoLfsPrograms: false, files: [], links: [], ways: [],
};

/** The flags that keep the settings of a repository from starting programs, and what else they say. */
function lookAt(cwd: string, args: readonly string[], { submodules, allowHttps, allowHttp }: GitExecOptions): { readonly safetyFlags: readonly string[]; readonly repository: RepositoryFilters } {
  let repository = NO_REPOSITORY;
  const safetyFlags = buildHardenedGitArgs(cwd, [], {
    allowHttpsProtocol: allowHttps,
    allowHttpProtocol: allowHttp,
    submodules: leavesSubmodules(args) ? [] : submodules,
    // From here on it counts where they are now, and nowhere else.
    onRepository: (found) => { repository = { ...found, files: realPathsThere(found.files) }; },
  });
  return { safetyFlags, repository };
}

/**
 * For an index of our own, whatever the user has set for theirs: a file is read again as soon as anything about it has
 * changed, and the index is one file with all entries and a hash. Git loses all that is in a split one when it was
 * written with `index.skipHash`. And line ends that can't be brought back by Git are no reason to refuse a file. The user's own
 * attributes don't count, like those of the computer: nothing in the project would tell what they were.
 */
const OWN_INDEX_FLAGS: readonly string[] = [
  '-c', 'core.ignoreStat=false', '-c', 'core.trustctime=true', '-c', 'core.checkStat=default', '-c', 'core.splitIndex=false',
  '-c', 'index.skipHash=false', '-c', 'index.sparse=false', '-c', 'core.safecrlf=false',
  '-c', 'core.attributesFile=',
];

/** What a run of Git needs that changes nothing in the project. */
interface Needs {
  /** Folders in the Git folder that it writes to. */
  readonly stores: readonly string[];
  /** Whether it stores files of the project, where commands can read them. */
  readonly storesFiles?: boolean;
  /** Whether it takes nothing from the project but the settings, commits and branches. It needs what the person has set about other computers. */
  readonly isAboutRemotes?: boolean;
}

const READS: Needs = { stores: [] };
const STORES: Needs = { stores: ['objects'] };
const STORES_FILES: Needs = { stores: ['objects'], storesFiles: true };
/** Those of GoodVibes itself, which are not noted in `logs`. */
const STORES_OWN_REFS: Needs = { stores: ['refs', 'reftable'] };

const READING = new Set([
  'cat-file', 'check-attr', 'check-ignore', 'count-objects', 'diff', 'diff-files', 'diff-index', 'diff-tree', 'for-each-ref', 'log', 'ls-files', 'ls-tree',
  'merge-base', 'rev-list', 'rev-parse', 'show', 'show-ref', 'status',
]);

/** Undefined for a command that changes something in the project, or that nothing is known about. */
function needsOf(args: readonly string[], { env, input }: GitExecOptions): Needs | undefined {
  const [command, ...rest] = commandIn(args);
  if (READING.has(command)) return READS;
  const has = (...options: readonly string[]): boolean => rest.some((arg) => options.includes(arg));
  const readsOnly = (is: boolean): Needs | undefined => (is ? READS : undefined);
  const ownIndex = env?.['GIT_INDEX_FILE'];
  switch (command) {
    case 'branch': return readsOnly(has('--list', '--show-current'));
    case 'bundle': return readsOnly(['create', 'verify', 'list-heads'].includes(rest[0] ?? ''));
    case 'config': return readsOnly(has('--get', '--get-all', '--get-regexp', '--get-urlmatch', '--list', '-l'));
    case 'remote': return rest.length === 0 || rest[0] === '-v' || rest[0] === 'get-url' ? { stores: [], isAboutRemotes: true } : undefined;
    // It notes where the branch there is by now.
    case 'push': return { stores: ['refs', 'reftable', 'logs'], isAboutRemotes: true };
    case 'symbolic-ref': return readsOnly(!has('-d', '--delete', '-m') && rest.filter((arg) => !arg.startsWith('-')).length === 1);
    case 'worktree': return readsOnly(rest[0] === 'list');
    case 'commit-tree': case 'mktree': return STORES;
    case 'hash-object': return has('--stdin') ? STORES : STORES_FILES;
    case 'write-tree': return ownIndex ? STORES : undefined;
    case 'read-tree': return ownIndex && !has('-u') ? STORES : undefined;
    case 'add': case 'update-index': return ownIndex ? STORES_FILES : undefined;
    case 'rm': return ownIndex && has('--cached') ? STORES : undefined;
    case 'checkout-index': {
      const prefix = rest.find((arg) => arg.startsWith('--prefix='))?.slice('--prefix='.length);
      return readsOnly(ownIndex !== undefined && prefix !== undefined && isInWorkFolder(resolve(prefix)));
    }
    case 'update-ref':
      // Those of GoodVibes itself. To delete one, Git needs the Git folder as a whole.
      return has('--stdin') && /^(?:(?:create|update|verify) refs\/goodvibes\/[^\n]*\n)*$/.test(Buffer.from(input ?? []).toString('latin1'))
        ? STORES_OWN_REFS
        : undefined;
    default: return undefined;
  }
}

const WITHOUT_NOTES: readonly string[] = ['-c', 'core.logAllRefUpdates=false'];

/** What Git stores has its content on the disk before it gets its name, see `writeOut`. By itself, Git doesn't see to that. */
const WRITTEN_OUT: readonly string[] = ['-c', 'core.fsync=loose-object,reference', '-c', 'core.fsyncMethod=writeout-only'];
/** Git before 2.36 knows only this, which takes longer. Later ones complain about it. */
const WRITTEN_OUT_BEFORE: readonly string[] = ['-c', 'core.fsyncObjectFiles=true'];

let writtenOut: Promise<readonly string[]> | undefined;

async function findHowToWriteOut(): Promise<readonly string[]> {
  // It is about no project, and `/` is always there.
  const { stdout } = await runContained(['git', '--version'], { cwd: '/', isWorkFolder: true, useBubblewrap: false, boundary: 'host-allowed' });
  const [major = 0, minor = 0] = /^git version (\d+)\.(\d+)/.exec(stdout)?.slice(1).map(Number) ?? [];
  return major === 1 || (major === 2 && minor < 36) ? WRITTEN_OUT_BEFORE : WRITTEN_OUT;
}

/**
 * What commands can't read in this project, such as the file of a KUBECONFIG, or `~/.ssh` when the home folder is one. A
 * command could read there whatever Git stores, so it is only stored when the user stages it. `top` is a real path.
 */
export function closedNamesIn(top: string): readonly string[] {
  // Without a sandbox commands can read everything.
  if (!hasOsContainmentBackend()) return [];
  return outermost(closedPlaces().filter((place) => place !== top && isPathAtOrInside(place, top) && look(place)))
    .map((place) => textName(relative(top, place)));
}

/**
 * Closed files that this project does not have. Where other programs run with Git in the sandbox of commands, something
 * stands in their place so that none of them makes one, and Git takes that for a new file.
 */
export function missingClosedNamesIn(top: string, options: VcsContainmentOptions): readonly string[] {
  if (!isGitContained(options)) return [];
  return closedPlaces().filter((place) => place !== top && isPathAtOrInside(place, top) && !look(place))
    .map((place) => textName(relative(top, place)));
}

/**
 * What keeps a run of Git where it belongs.
 * - `policy`: the sandbox of the commands, and all that Git starts is in there as well.
 * - `commands`: the same sandbox, but filters and hooks run as they do without one, or in one of their own.
 * - `box`: the small sandbox.
 * - `project`: the small one, with all of the project writable, where there is no other for that, and for files that commands
 *   can't read.
 */
type Keeper = 'policy' | 'commands' | 'box' | 'project' | undefined;

function keeperOf(safeCwd: string, options: GitExecOptions, needs: Needs | undefined, { layout, files }: RepositoryFilters): Keeper {
  const hasBox = hasGitBox();
  if (isInWorkFolder(safeCwd)) return hasBox ? 'box' : undefined;
  if (isGitContained(options)) return 'policy';
  if (!hasOsContainmentBackend()) return undefined;
  if (options.takesClosed && hasBox) return 'project';
  const top = layout.worktreeRoot ?? safeCwd;
  const isLight = needs !== undefined && hasBox && (needs.isAboutRemotes
    || (!(needs.storesFiles && closedPlaces().some((place) => isPathAtOrInside(place, top))) && !files.some(isClosed)));
  if (isLight) return 'box';
  return canWriteAsCommands(top) ? 'commands' : hasBox ? 'project' : undefined;
}

/** Commands may not work in a folder of the system at all. */
const canWriteAsCommands = (top: string): boolean => canGitWriteInSandbox() && !matchesForbiddenSystemPath(top);

/** Whether Git can write to a project without getting to anything that commands can't. */
export const canWriteAlone = (top: string): boolean => !hasOsContainmentBackend() || canWriteAsCommands(top);

/**
 * Where a list of ignored files really is. Some people have a link there, and Git follows it. A command can put one there as well, so
 * it is only followed to what commands can read themselves.
 */
export function findIgnoreList(path: string): string | undefined {
  try {
    const real = realPath(path);
    return isClosed(real) ? undefined : real;
  } catch {
    return undefined;
  }
}

const isFolderOfObjects = (path: string): boolean => existsSync(join(path, 'info')) && existsSync(join(path, 'pack'));

/**
 * Where a repository finds what others have stored, as it says itself. What commands can't read is not one of them. `links`
 * gets the links on the way.
 */
function alternatesOf(objects: string, links: Set<string>, found = new Set<string>()): ReadonlySet<string> {
  let lines: readonly string[] = [];
  try {
    const list = realPath(join(objects, 'info', 'alternates'));
    if (statSync(list).isFile() && !isClosed(list)) lines = readFileSync(list, 'utf8').split('\n');
  } catch {
    // It names none.
  }
  for (const written of lines) {
    const line = written.startsWith('"') ? unquoteGitName(written)?.toString() : written;
    if (!line || line.startsWith('#')) continue;
    try {
      const path = follow(objects, line, links)?.path;
      // Git goes on without one that is gone as well.
      if (path === undefined || found.has(path) || !isFolderOfObjects(path) || isClosed(path)) continue;
      found.add(path);
      alternatesOf(path, links, found);
    } catch {
      // It can't be followed, by Git neither.
    }
  }
  return found;
}

/** What a repository has in another place, behind a link: people keep its Git folder there or some of what is in it, as `repo` of Android does. */
interface Elsewhere {
  /** The path that Git goes by. */
  readonly named: string;
  readonly real: string;
  /** What has to be open so that Git can change it. Undefined when commands can't change it. */
  readonly open: string | undefined;
}

/** Links in these folders of a Git folder are followed. In `objects`, it is the two that no object is in. */
const WITH_LINKS = ['', 'info', 'logs', 'refs'];
const IN_OBJECTS = ['objects/info', 'objects/pack'];

const linkAt = (path: string): boolean => lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? false;

function linksInGitFolder(folder: string): string[] {
  const names = WITH_LINKS.flatMap((part) => {
    try {
      // Not every file system says in the list of a folder what each entry is.
      return readdirSync(join(folder, part), { withFileTypes: true }).flatMap((entry) => (entry.isFile() || entry.isDirectory() ? [] : [join(part, entry.name)]));
    } catch {
      return [];
    }
  });
  try {
    return [...names, ...IN_OBJECTS].filter((name) => linkAt(join(folder, name)));
  } catch {
    return [];
  }
}

/** Git makes a file anew beside the old one, so the folder has to be open. That is only so for one of Git's own. */
function openFor(real: string, top: string): string | undefined {
  const folder = statSync(real).isDirectory() ? real : dirname(real);
  return (folder === real || isGitDir(folder)) && (isPathAtOrInside(folder, top) || isOpenToChanges(folder)) ? folder : undefined;
}

/** What commands can't read isn't followed: a command can have put the link there. `links` gets the links on the way. */
function findElsewhere({ gitDir, commonDir = gitDir, worktreeRoot }: DiscoveredRepoLayout, links: Set<string>): readonly Elsewhere[] {
  if (gitDir === undefined || commonDir === undefined) return [];
  const folders = [...new Set([gitDir, commonDir])];
  const named = [...(worktreeRoot === undefined ? [] : [[worktreeRoot, '.git']] as const), ...folders.flatMap((folder) => linksInGitFolder(folder).map((name) => [folder, name] as const))];
  return named.flatMap(([folder, name]) => {
    const path = join(folder, name);
    if (name === '.git' && !linkAt(path)) return [];
    const real = follow(folder, name, links)?.path;
    if (real === undefined || isClosed(real) || (name !== '.git' && folders.some((git) => isPathAtOrInside(real, git)))) return [];
    return [{ named: path, real, open: openFor(real, worktreeRoot ?? gitDir) }];
  });
}

/** Where a repository finds what isn't in its own folder. Beside what others have stored, Git LFS finds their files. */
function sharedWith({ gitDir, commonDir = gitDir }: DiscoveredRepoLayout, elsewhere: readonly Elsewhere[]): { readonly folders: readonly string[]; readonly links: readonly string[] } {
  if (commonDir === undefined) return { folders: [], links: [] };
  const links = new Set<string>();
  const others = [...alternatesOf(join(commonDir, 'objects'), links)].flatMap((objects) => [objects, join(dirname(objects), 'lfs')]);
  return { folders: [...elsewhere.map(({ real }) => real), ...realPathsThere(others).filter((path) => !isClosed(path))], links: [...links] };
}

const forLfs = (layout: DiscoveredRepoLayout, settings: GitSettings, elsewhere: readonly Elsewhere[]): ForLfs => ({
  settings,
  shared: () => sharedWith(layout, elsewhere),
  addresses: () => addressesForLfs(layout),
  headCommit: () => (layout.gitDir === undefined ? undefined : readHead(layout.gitDir, readHashSize(layout.gitDir, layout.commonDir))),
  closed: closedPlaces,
});

/** What Git writes to for nearly every change. */
const FOR_CHANGES = ['objects', 'refs', 'reftable', 'logs'];

/** Where a link leads to a place that commands can't change, GoodVibes changes nothing there for them. */
function assertMayChange({ gitDir, commonDir = gitDir }: DiscoveredRepoLayout, elsewhere: readonly Elsewhere[], stores: readonly string[] | undefined): void {
  if (gitDir === undefined || commonDir === undefined || stores?.length === 0) return;
  const needed = [...(stores ?? FOR_CHANGES).map((name) => join(commonDir, name))];
  const shut = elsewhere.find(({ named, real, open }) => open === undefined && (isPathAtOrInside(gitDir, real) || needed.some((path) => isPathAtOrInside(named, path))));
  if (shut) {
    throw new GitHardeningError(`GoodVibes can't change this repository: "${shut.named}" is a link to "${shut.real}", where commands in the sandbox can't change anything. Move that to a folder in your home folder, or put it where the link is.`);
  }
}

/** Without those that lie in another one. */
function outermost(paths: Iterable<string | undefined>): string[] {
  const kept: string[] = [];
  const all = [...new Set(paths)].filter((path) => path !== undefined).sort((a, b) => a.length - b.length);
  for (const path of all) if (!kept.some((other) => isPathAtOrInside(path, other))) kept.push(path);
  return kept;
}

const realPathsThere = (paths: Iterable<string | undefined>): string[] => [...paths].flatMap((path) => (path !== undefined && existsSync(path) ? [realPath(path)] : []));

/**
 * The same for folders of the project, by their real paths of a moment ago. What they lead to by now doesn't matter: when that
 * is somewhere else, the sandbox refuses them.
 */
const thoseThere = (paths: Iterable<string | undefined>): string[] => [...paths].flatMap((path) => (path !== undefined && existsSync(path) ? [path] : []));

interface Places {
  /** Folders of the project and others that the caller names. */
  readonly reads: readonly string[];
  readonly writes: readonly string[];
  /** In the folder of GoodVibes. */
  readonly ownReads: readonly string[];
  readonly ownWrites: readonly string[];
}

/** What the caller wants shown, and what the settings, the hooks and the fetching of contents need. */
function placesOf({ env, extraRoBinds = [], extraRwBinds = [], hookRun, objects = [] }: GitExecOptions, settings: GitSettings, { contents, flagsFolder }: GitFilterPlan, keeper: Keeper): Places {
  const index = env?.['GIT_INDEX_FILE'];
  const reads = realPathsThere([...extraRoBinds, ...objects]);
  const writes = realPathsThere([...extraRwBinds, index === undefined ? undefined : dirname(index)]);
  const hooks = hookRun && keeper === 'policy' ? [hookRun.folder] : [];
  return {
    reads: reads.filter((path) => !isOwnPlace(path)),
    writes: writes.filter((path) => !isOwnPlace(path)),
    ownReads: [
      ...settings.folders, ...reads.filter(isOwnPlace), ...(hookRun && keeper !== 'policy' ? [hookRun.asking.folder] : []), ...(contents ? [contents.programs] : []),
      ...(flagsFolder === undefined ? [] : [flagsFolder]),
    ],
    ownWrites: outermost([...writes.filter(isOwnPlace), ...(hookRun ? [...hooks, hookRun.indexFolder] : [])]),
  };
}

/** The environment of a run of Git, and which of its variables have to be let through although others could misuse them. */
function environmentFor({ env, exactFiles, objects, allowHttps, allowHttp, allowSsh }: GitExecOptions): { readonly env: Record<string, string>; readonly allowed: readonly string[] } {
  // Strip ambient GIT_INDEX_FILE from host process.env while allowing explicit per-call options.env overrides
  // (used by isolated temporary-index checkpoints), and harden the full merged environment with replaceEnv: true
  // so host GIT_DIR / GIT_CONFIG / GIT_SSH_COMMAND / SSH_ASKPASS can never leak back into the child.
  const baseProcessEnv: Record<string, string | undefined> = { ...process.env };
  delete baseProcessEnv['GIT_INDEX_FILE'];
  const hasOwnIndex = env?.['GIT_INDEX_FILE'] !== undefined;
  const gitEnv = buildHardenedGitEnv(
    buildSanitizedEnv(baseProcessEnv, env, [], hasOwnIndex ? ['GIT_INDEX_FILE'] : undefined),
    { allowGitIndexFile: hasOwnIndex, allowHttpsProtocol: allowHttps, allowHttpProtocol: allowHttp, allowSshProtocol: allowSsh },
  );
  // `/etc/gitattributes` could change files as well, and nothing in the project would tell.
  if (exactFiles) gitEnv['GIT_ATTR_NOSYSTEM'] = '1';
  if (objects) gitEnv['GIT_ALTERNATE_OBJECT_DIRECTORIES'] = objects.join(':');
  return { env: gitEnv, allowed: ['GIT_ASKPASS', 'GIT_CONFIG_GLOBAL', 'GIT_INDEX_FILE', ...(objects ? ['GIT_ALTERNATE_OBJECT_DIRECTORIES'] : [])] };
}

/** What one run of Git is started with: safe arguments, and the filters its files have to pass through. */
interface Run {
  /** What Git and all that it starts is known by. */
  readonly id: string;
  readonly hardenedArgs: readonly string[];
  readonly hardenedEnv: Readonly<Record<string, string>>;
  readonly filters: GitFilterPlan;
  readonly safeCwd: string;
  readonly allowed: readonly string[];
  readonly options: GitExecOptions;
  readonly repository: RepositoryFilters;
  readonly elsewhere: readonly Elsewhere[];
  /** All links that Git goes through. */
  readonly links: Set<string>;
  readonly begun: (pid: number) => void;
}

/** For a Git of GoodVibes that goes to a server over SSH: it asks for that as a command of the agent does, and never gets to the keys. */
async function openForSsh(safeCwd: string, mayPush: boolean): Promise<GitServers> {
  const servers = await openGitServers({ folders: [safeCwd], mayPush: () => mayPush, namesGit: true, isOwn: true });
  servers.addTo({}, { sandboxedWithBwrap: false, containmentStatus: 'active' });
  return servers;
}

async function runOverSsh(safeCwd: string, args: readonly string[], options: GitExecOptions): Promise<GitExecResult> {
  forgetGitSettings();
  const servers = await openForSsh(safeCwd, true);
  try {
    const { folder, ssh = 'false' } = servers;
    const res = await runGitOnce(
      safeCwd, args, folder === undefined ? options : { ...options, extraRoBinds: [...options.extraRoBinds ?? [], folder] }, undefined,
      ['-c', 'protocol.ssh.allow=always', '-c', `core.sshCommand=${ssh}`, '-c', 'ssh.variant=ssh'],
    );
    return res.ok ? res : { ...res, stderr: explainSsh(res.stderr, servers.reasons()) };
  } finally {
    servers.end();
  }
}

/** For a second in all, as Git waits for another one at the branches. */
const TRIES_AT_INDEX = 20;
const BETWEEN_TRIES_MS = 50;

export async function runGit(safeCwd: string, args: readonly string[], options: GitExecOptions = {}): Promise<GitExecResult> {
  if (options.allowSsh && options.signInTo?.some(isOverSsh)) return runOverSsh(safeCwd, args, options);
  for (let tries = 1; ; tries += 1) {
    const res = await runGitOnce(safeCwd, args, options);
    // A Git gives up at the index before it has done anything, also when the other one only looks and is about to let it go.
    if (res.exitCode !== 128 || tries === TRIES_AT_INDEX || !/index\.lock': File exists/.test(res.stderr)) return res;
    await new Promise((done) => { setTimeout(done, BETWEEN_TRIES_MS); });
  }
}

/** `again` when it runs once more because contents were missing. */
async function runGitOnce(
  safeCwd: string, args: readonly string[], options: GitExecOptions, again?: { readonly handed: HandedOn | undefined }, overSsh: readonly string[] = [],
): Promise<GitExecResult> {
  await untilSandboxIsKnown();
  options.signal?.throwIfAborted();
  const { exactFiles, hookRun } = options;
  const { env: plainEnv, allowed } = environmentFor(options);
  const needs = needsOf(args, options);
  // What the person has set for servers counts as it is now.
  if (options.allowHttps || options.allowSsh) {
    forgetGitSettings();
    if (isSystemGitSettingsBroken(safeCwd)) plainEnv['GIT_CONFIG_NOSYSTEM'] = '1';
  }
  const { safetyFlags: strictFlags, repository } = lookAt(safeCwd, args, options);
  const signInTo = options.allowHttps ? options.signInTo?.filter((address) => !isOverSsh(address)) : undefined;
  const signIn = signInTo && signInFor(safeCwd, repository.layout, signInTo);
  const safetyFlags = [...(!signInTo ? strictFlags : signIn ? withOwnSignIns(strictFlags) : withoutOwnSignIns(strictFlags, safeCwd)), ...overSsh];
  const env = { ...plainEnv, ...valuesFor(safetyFlags) };
  const isInWork = isInWorkFolder(safeCwd);
  if (repository.layout.gitDir !== undefined && !isInWork) clearLeftovers(repository.layout.gitDir, repository.layout.commonDir);
  const keeper = keeperOf(safeCwd, options, needs, repository);
  const links = new Set([
    ...repository.layout.links, ...repository.links,
    // The caller can know these by a path with a link in it, and gives Git that.
    ...thoseThere([...options.extraRoBinds ?? [], ...options.extraRwBinds ?? []]).filter((path) => realPath(path) !== path),
  ]);
  const elsewhere = keeper === undefined || isInWork ? [] : findElsewhere(repository.layout, links);
  assertMayChange(repository.layout, elsewhere, needs?.stores);
  const settings = keeper === undefined ? undefined : gitSettings();
  const isApart = keeper !== undefined && keeper !== 'policy';
  const { partial } = repository;
  const when = partial ? needsContents(args, options) : false;
  const handed = again?.handed ?? (when === 'when it says so' && options.onOutput ? handOn(options.onOutput) : undefined);
  const contents = partial && (when === true || (when && again)) ? contentsOf(safeCwd, repository.layout, partial, keeper, elsewhere) : undefined;
  const servers = typeof contents === 'object' ? await openForSsh(safeCwd, false) : undefined;
  if (servers) delete env['GIT_NO_LAZY_FETCH'];
  const flags = [
    ...(hookRun ? (isApart ? hookRun.asking.flags : hookRun.flags) : exactFiles ? OWN_INDEX_FLAGS : []),
    ...(needs?.stores.includes('refs') && !(needs.stores.includes('logs') && existsSync(join(repository.layout.commonDir ?? repository.layout.gitDir ?? '', 'logs'))) ? WITHOUT_NOTES : []),
    ...(needs !== undefined && needs.stores.length > 0 && !needs.isAboutRemotes ? await (writtenOut ??= findHowToWriteOut().catch(() => WRITTEN_OUT)) : []),
  ];
  const filters = await planGitFilters({
    cwd: safeCwd, safetyFlags, args: [...flags, ...args], env, ...repository, worktree: options.filesWorktree, exactFiles, contained: keeper === 'policy',
    ...(isApart && settings ? {
      relay: {
        own: settings.filters ?? undefined, hooks: hookRun?.folder, mergePrograms: settings.mergePrograms,
        // No command works in a folder of the system, so none has put a link there, and there is no sandbox for it either.
        ...(matchesForbiddenSystemPath(repository.layout.worktreeRoot ?? safeCwd) ? {} : { forLfs: forLfs(repository.layout, settings, elsewhere) }),
      },
    } : {}),
    settingsOutside: () => settingsOutside(repository.layout, (settings ?? gitSettings()).lfsStorage),
    // What signs in never sees the repository, so it is no part of what has to stay in the sandbox.
    ...(keeper === 'policy' && signIn ? { relay: { mergePrograms: [] } } : {}),
    ...(typeof contents === 'object' ? { contents: { ...contents, env: { ...contents.env, GIT_SSH_COMMAND: servers?.ssh ?? 'false', GIT_SSH_VARIANT: 'ssh' } } } : {}),
    signIn,
    person: () => personFor(safeCwd, repository.layout),
    signal: options.signal,
  }).catch((err: unknown) => {
    servers?.end();
    throw err;
  });
  const id = randomUUID();
  const run: Run = {
    id, safeCwd, allowed, options: handed ? { ...options, onOutput: handed.take } : options, repository, elsewhere, links, filters,
    hardenedArgs: [...filters.flags, ...flags, ...args],
    hardenedEnv: { ...env, ...filters.env },
    begun: (pid) => {
      options.onStart?.(pid);
      hookRun?.begun(pid, filters.relay, id);
      filters.begun(pid, id);
    },
  };
  let res: GitExecResult | undefined;
  let said: string | undefined;
  const endSettings = settings && keepGitSettings(settings);
  try {
    res = await (!settings ? runAsItIs(run, args, needs)
      : keeper === 'box' || keeper === 'project' ? runInBox(run, settings, keeper === 'box' ? needs ?? READS : undefined)
      : runInSandbox(run, settings, keeper === 'policy', commandIn(args)[0], needs));
    if (!res.ok) {
      said = filters.contents?.failure();
      res = { ...res, stderr: signInTo ? explainSignIn(safeCwd, res.stderr, filters.signIn, repository.ways) : explainFilters(safeCwd, res.stderr, repository, filters.reasons?.()) };
    }
  } finally {
    endSettings?.();
    servers?.end();
    const { commonDir = repository.layout.gitDir } = repository.layout;
    const { contents: fetch } = filters;
    if (fetch && !res?.ok && commonDir !== undefined) await clearUnfinishedContents(commonDir, (name) => name.startsWith(fetch.unfinished)).catch(() => {});
    filters.finish();
  }
  const { stderr } = res;
  if (when === 'when it says so' && !again && lacksContents(stderr) && !options.signal?.aborted) {
    handed?.startAgain();
    return runGitOnce(safeCwd, args, options, { handed }, overSsh);
  }
  if (res.ok && again?.handed?.hasChanged()) return { ...res, ok: false, exitCode: 1, stderr: 'Something changed in the project while Git was reading it. Try it again.' };
  if (res.ok || !partial || contents === undefined) return res;
  const explained = await explainMissing(safeCwd, args, stderr, () => (typeof contents === 'string' ? contents : whyNotFetched(said, stderr, safeCwd, repository.ways, servers?.reasons())), options);
  return explained === undefined ? res : { ...res, stderr: explained };
}

/** Where Git gets what is missing in a partial clone, or why it can't. */
function contentsOf(
  cwd: string, layout: DiscoveredRepoLayout, partial: PartialRepository, keeper: Keeper, elsewhere: readonly Elsewhere[],
): ReturnType<typeof contentsFor> {
  if (keeper === 'policy') return 'By the rules for this computer, GoodVibes\' own Git runs only inside the sandbox, and it gets nothing from a server there.';
  try {
    assertMayChange(layout, elsewhere, ['objects']);
    return contentsFor(cwd, layout, partial);
  } catch (err) {
    return err instanceof Error ? err.message : String(err);
  }
}

async function runHere(argv: readonly string[], { id, safeCwd, options, allowed, filters, begun }: Run, more: Partial<Parameters<typeof runContained>[1]>): Promise<GitExecResult> {
  const res = await runContained(argv, {
    cwd: safeCwd,
    ...(isInWorkFolder(safeCwd) ? { isWorkFolder: true } : { workspaceRoot: safeCwd }),
    signal: options.signal,
    replaceEnv: true,
    boundary: 'host-allowed',
    useBubblewrap: false,
    allowDangerousEnvKeys: allowed,
    ...(options.maxOutputBytes !== undefined ? { maxOutputBytes: options.maxOutputBytes } : {}),
    onOutput: options.onOutput,
    input: options.input,
    onStart: begun,
    id,
    ...more,
  });
  return {
    ok: res.exitCode === 0,
    stdout: res.stdout,
    stderr: res.exitCode === 0 ? res.stderr : filters.explain(res.stderr),
    exitCode: res.exitCode,
    truncated: res.truncated,
  };
}

/** On a computer without a sandbox. A Git that starts no other program takes less time without a shell around it. `needs` is as for `runInBox`. */
function runAsItIs(run: Run, args: readonly string[], needs: Needs | undefined): Promise<GitExecResult> {
  const startsPrograms = needs === undefined || needs.isAboutRemotes === true || usesFilters(args);
  const around = startsPrograms ? thatStays() : undefined;
  return runHere([...around?.start ?? [], 'git', ...run.hardenedArgs], run, { env: run.hardenedEnv, endMark: around?.endMark });
}

/** Whether Git notes in the index what it finds out about the files, for the next time. */
function refreshes(args: readonly string[], { env }: GitExecOptions): boolean {
  const [command, ...rest] = commandIn(args);
  return !args.includes('--no-optional-locks') && env?.['GIT_INDEX_FILE'] === undefined && (command === 'status' || (command === 'diff' && !rest.some((arg) => arg === '--cached' || arg === '--staged')));
}

/** `needs` is undefined when Git may write to all of the project. */
async function runInBox(run: Run, settings: GitSettings, needs: Needs | undefined): Promise<GitExecResult> {
  const { safeCwd, options, hardenedArgs, hardenedEnv, filters, elsewhere, links, repository: { layout, files } } = run;
  const { gitDir, commonDir = gitDir } = layout;
  const top = layout.worktreeRoot ?? gitDir ?? safeCwd;
  const { reads, writes, ownReads, ownWrites } = placesOf(options, settings, filters, 'box');
  const isInWork = isInWorkFolder(safeCwd);
  const own = isInWork ? [top] : [];
  const ofProject = isInWork ? [] : [top, options.filesWorktree, gitDir, commonDir];
  const stores = commonDir === undefined ? [] : [...new Set([...needs?.stores ?? [], ...(filters.contents ? ['objects'] : [])])].map((name) => join(commonDir, name));
  const inGit = [
    ...stores.filter((path) => !elsewhere.some(({ named }) => named === path)),
    ...elsewhere.flatMap(({ named, open }) => (open !== undefined && (!needs || stores.some((path) => isPathAtOrInside(named, path))) ? [open] : [])),
  ];
  let taken: TakenIndex | undefined;
  let workFolder: string | undefined;
  let boxed: ReturnType<typeof boxGit> | undefined;
  try {
    if (needs && gitDir !== undefined && !isInWork && refreshes(hardenedArgs, options) && !hasSharedIndex(gitDir)) {
      workFolder = makeWorkFolder();
      taken = await takeIndex(gitDir, workFolder);
    }
    const parents = needs ? [] : [options.filesWorktree].flatMap((path) => (path === undefined ? [] : [dirname(path)]));
    const seesAll = needs?.isAboutRemotes === true;
    boxed = boxGit(['git', ...hardenedArgs], safeCwd, {
      seesAll,
      reads: seesAll ? [] : outermost([
        ...(needs ? thoseThere(ofProject) : []), ...reads,
        ...(commonDir === undefined ? [] : [...alternatesOf(join(commonDir, 'objects'), links), findIgnoreList(join(commonDir, 'info', 'exclude'))]),
        ...files.filter((path) => !isOwnPlace(path)), ...elsewhere.map(({ real }) => real),
      ]),
      writes: outermost([...thoseThere(needs ? inGit : [...ofProject, ...inGit, ...parents]), ...writes]),
      links: [...links],
      ownReads: [...own, ...ownReads, ...(filters.relay ? [filters.relay.folder] : [])],
      ownWrites: [...ownWrites, ...own, ...(workFolder === undefined ? [] : [workFolder])],
      pipes: filters.relay?.pipes,
    });
    const res = await runHere([...(filters.relay?.start ?? []), ...boxed.cmd], run, {
      env: { ...hardenedEnv, ...boxed.env, ...(seesAll ? {} : { GIT_CONFIG_GLOBAL: settingsFor(filters, settings) }), ...(taken ? { GIT_INDEX_FILE: taken.path } : {}), ...filters.relay?.secrets },
      endMark: filters.relay?.endMark,
    });
    await taken?.putBack();
    return res;
  } finally {
    boxed?.ended();
    if (workFolder !== undefined) removeTreeSync(workFolder);
  }
}

/** The settings of the person that Git gets in a sandbox of its own. Their programs are only of use where something outside starts them. */
const settingsFor = ({ relay }: GitFilterPlan, settings: GitSettings): string => (relay ? settings.file : settings.withoutPrograms);

/** Git makes the second file of such an index only beside the first one. */
const hasSharedIndex = (gitDir: string): boolean => readdirSync(gitDir).some((name) => name.startsWith('sharedindex.'));

/** What has to be shown besides the folder that the sandbox begins in. */
const besides = (sandboxCwd: string, paths: readonly (string | undefined)[]): string[] =>
  outermost(realPathsThere(paths).filter((path) => !isPathAtOrInside(path, sandboxCwd)));

/** Makes a folder in another one. False if there is something with this name already, or it can't be made: Git says why then. */
function makeEmpty(path: string, name: string): boolean {
  try {
    const folder = openFolder(path);
    try {
      if (folder.has(name)) return false;
      folder.folder(name, 'make').close();
      return true;
    } finally {
      folder.close();
    }
  } catch {
    return false;
  }
}

/** Takes it away again when nothing came into it. */
function removeEmpty(path: string, name: string): void {
  try {
    const folder = openFolder(path);
    try {
      folder.removeEmpty(name);
    } finally {
      folder.close();
    }
  } catch {
    // It is in use.
  }
}

/** These only change the index and the commits, as long as nothing else runs with them. */
const LEAVES_FILES: ReadonlySet<string> = new Set(['add', 'commit']);
/** These look for new files. */
const LISTS_FILES: ReadonlySet<string> = new Set(['add', 'ls-files', 'status']);

async function runInSandbox(run: Run, settings: GitSettings, isPolicy: boolean, command: string, needs: Needs | undefined): Promise<GitExecResult> {
  const { safeCwd, options, allowed, hardenedArgs, hardenedEnv, filters, elsewhere, links, repository: { layout, files } } = run;
  const { filesWorktree, hookRun, input, signal } = options;
  const { gitDir, commonDir = gitDir, worktreeRoot } = layout;
  // A worktree in the folder of GoodVibes is only open to a program that starts in it, so Git starts there and goes on from
  // where it belongs with `-C`. The same for a folder in such a worktree, and for one in a repository with something closed in it.
  const own = [filesWorktree, worktreeRoot].find((path) => path !== undefined && isV4GoodVibesWorktreePath(path) && existsSync(path));
  const sandboxCwd = assertSafeWorkspaceDir(own ?? worktreeRoot ?? safeCwd, 'git sandbox working directory');
  for (const path of [safeCwd, worktreeRoot, filesWorktree, gitDir, commonDir]) if (path !== undefined && existsSync(path) && realPath(path) !== path) throw leadsElsewhere(path);
  const { reads, writes, ownReads, ownWrites } = placesOf(options, settings, filters, isPolicy ? 'policy' : 'commands');
  const top = worktreeRoot ?? gitDir;
  const makesNoFiles = needs !== undefined || LEAVES_FILES.has(command);
  // With Landlock alone, Git lists and changes what lies right beside something closed only with the help that commands get.
  const isBesideClosed = isPolicy && (!makesNoFiles || LISTS_FILES.has(command)) && !canGitWriteInSandbox()
    && closedPlaces().some((place) => isPathAtOrInside(place, filesWorktree ?? top ?? safeCwd));
  // With something closed in it, a folder is only shown to a program that starts in it. For a new worktree, Git needs no more of it than `.git`.
  const isOutOfSight = (folder: string | undefined): folder is string =>
    folder !== undefined && !isPathAtOrInside(folder, sandboxCwd) && closedPlaces().some((place) => isPathAtOrInside(place, folder));
  const git = isPolicy || top === undefined || gitDir === undefined
    ? { folders: [commonDir, gitDir], fixed: [] }
    : gitFoldersToShow(top, gitDir, commonDir, top === sandboxCwd || !(isV4GoodVibesWorktreePath(top) || isOutOfSight(top)));
  // What is new in a Git folder can lie elsewhere until the run is over. A filter that runs outside has to find the new worktree before that.
  const isFirstWorktree = !isPolicy && filesWorktree !== undefined && commonDir !== undefined && makeEmpty(commonDir, 'worktrees');
  // Where only a link leads there and commands can't change it, Git can't either.
  const isShut = (path: string | undefined): boolean => path !== undefined && elsewhere.some(({ real, open }) => open === undefined && isPathAtOrInside(path, real));
  const extraRwBinds = besides(sandboxCwd, [
    ...[safeCwd, worktreeRoot, filesWorktree].filter((path) => !isOutOfSight(path)), ...git.folders.filter((path) => !isShut(path)), ...elsewhere.map(({ open }) => open), ...writes,
  ]);
  // What the settings of the repository name is for Git alone, not for a filter or a hook that runs in there with it.
  const ofSettings = isPolicy && (filters.active || hookRun) ? [] : files.filter((path) => !isOwnPlace(path) && !isClosed(path));
  const ofGit = commonDir === undefined ? [] : [...alternatesOf(join(commonDir, 'objects'), links), findIgnoreList(join(commonDir, 'info', 'exclude'))];
  const ways = options.allowHttps || options.allowSsh ? waysOfPerson(safeCwd) : undefined;
  const extraRoBinds = [
    ...besides(sandboxCwd, [...(isOutOfSight(worktreeRoot) ? [join(worktreeRoot, '.git')] : []), ...reads, ...filters.programs, ...(isPolicy ? hookRun?.readable ?? [] : []), ...ofSettings, ...ofGit, ...(ways?.files.filter((file) => !isClosed(file)) ?? []), ...git.folders.filter(isShut), ...elsewhere.map(({ real }) => real)]
      .filter((path) => path === undefined || !extraRwBinds.some((folder) => isPathAtOrInside(path, folder)))),
    ...git.fixed,
  ];
  // Programs of the person that join two versions of a file see what an agent's commands see. Elsewhere they have a sandbox of their own.
  const programs = isPolicy && settings.mergePrograms.length > 0 && JOINING.has(commandIn(hardenedArgs)[0]) ? await PrivateFolder.make('git-filters') : undefined;
  // What Git gets of the person's settings in there leaves out how they reach servers.
  const place = ways?.text ? await PrivateFolder.make('git-filters') : undefined;
  try {
    const usual = isPolicy ? settings.withoutFilters : settingsFor(filters, settings);
    const withWays = place && ways ? join(place.makeShared('settings'), 'config') : undefined;
    if (withWays !== undefined && ways) writeFileSync(withWays, Buffer.concat([readFileSync(usual), Buffer.from(ways.text, 'latin1')]), { flag: 'wx', mode: 0o600 });
    const forGit: ForGit = {
      settings: withWays ?? usual,
      reads: [...ownReads, ...(withWays === undefined ? [] : [dirname(withWays)]), ...(filters.relay ? [filters.relay.folder] : [])],
      writes: ownWrites,
      pipes: filters.relay?.pipes,
      links: [...links],
      makesNoFiles,
    };
    const sessionFolder = isPolicy ? hookRun?.sessionFolder ?? filters.sessionFolder ?? programs?.makeSessionFolder() : undefined;
    // Here what Git starts runs in the same sandbox, and so does what that leaves running.
    const thoseLeft = isPolicy ? hookRun?.ownFolder ?? filters.ownFolder ?? programs : undefined;
    const { start, endMark } = filters.relay ?? thatStays();
    const handle = await afterAskingGit(() => spawnContainedProcess(['git', ...(sandboxCwd !== safeCwd ? ['-C', safeCwd] : []), ...hardenedArgs], {
      cwd: sandboxCwd,
      env: { ...hardenedEnv, ...filters.relay?.secrets },
      allowSecretEnvKeys: Object.keys(filters.relay?.secrets ?? {}),
      allowDangerousEnvKeys: allowed.filter((key) => key !== 'GIT_CONFIG_GLOBAL'),
      stdin: input ? 'pipe' : 'ignore',
      stdout: 'pipe',
      stderr: 'pipe',
      hasOutputsByName: true,
      sandboxPolicy: 'contain',
      boundary: isContainmentRequired(options) ? 'required' : 'host-allowed',
      noOtherPrograms: !isPolicy || !(filters.active || hookRun || programs || isBesideClosed),
      sessionFolder,
      forGit,
      around: start,
      thoseLeft,
      id: run.id,
      ...(extraRwBinds.length > 0 ? { extraRwBinds } : {}),
      ...(extraRoBinds.length > 0 ? { extraRoBinds } : {}),
      ...(filters.closeNetwork ? { isolateNetwork: true } : {}),
    }), signal);
    run.begun(handle.pid);
    programs?.begun(handle.pid, run.id, true);
    place?.begun(handle.pid);

    const maxBytes = options.maxOutputBytes ?? 256 * 1024;
    const readerKillController = new AbortController();
    let killTimer: ReturnType<typeof setTimeout> | undefined;
    const stop = (): void => {
      // Git takes its locks away when it is told itself. The sandbox would take it along at once.
      if (!endGit(handle.pid, filters.relay)) handle.kill('SIGTERM');
      killTimer = setTimeout(() => {
        handle.kill('SIGKILL');
        readerKillController.abort();
      }, 1_500);
      unrefTimer(killTimer);
    };
    try {
      if (signal?.aborted) stop();
      else signal?.addEventListener('abort', stop, { once: true });
      if (input) {
        // When Git ends before it has read all, it says why itself.
        for (const written of [handle.stdin?.write(input), handle.stdin?.end?.()]) void Promise.resolve(written).catch(() => {});
      }
      const [stdoutRes, stderrRes, exitCode] = await Promise.all([
        readStreamBounded(handle.stdout, maxBytes, readerKillController.signal, options.onOutput, endMark),
        readStreamBounded(handle.stderr, maxBytes, readerKillController.signal, undefined, endMark),
        handle.exited,
      ]);
      return {
        ok: exitCode === 0,
        stdout: stdoutRes.text,
        stderr: exitCode === 0 ? stderrRes.text : filters.explain(stderrRes.text),
        exitCode,
        truncated: stdoutRes.truncated || stderrRes.truncated,
      };
    } finally {
      signal?.removeEventListener('abort', stop);
      if (killTimer) clearTimeout(killTimer);
    }
  } finally {
    for (const folder of [programs, place]) folder?.remove();
    if (isFirstWorktree) removeEmpty(commonDir, 'worktrees');
  }
}
