/**
 * To which repositories on servers GoodVibes signs in for a command of the agent: those that the remotes of the project name, and to
 * read, also the submodules on the same servers and what the command itself says is to be cloned. What the command changes about that
 * while it runs doesn't count. Only the settings of the person can put another address in the place of one of these.
 */
import { statSync } from 'node:fs';
import { join } from 'node:path';
import { hasOsContainmentBackend } from './backends.ts';
import { settingsIn } from './git-identity.ts';
import { askGitWithin, type Shared } from './git-settings.ts';
import { otherNames, personalSetting, whereTo, type OtherName } from './git-remote-config.ts';
import { isPathAtOrInside, realPath } from './paths.ts';
import { placesClosedToCommands } from './project-path-guard.ts';
import { isTrustedFolder, repositoryAround } from './worktree-git.ts';

/** A repository on a server, as the person's Git goes there. */
export interface ServerRepository {
  readonly protocol: 'https' | 'http' | 'ssh';
  /** With the port, if the address has one. */
  readonly host: string;
  /** Over HTTP without a slash at the end, and over SSH just as Git says it to the server. */
  readonly path: string;
  readonly user?: string | undefined;
  /** Some have it in the address. */
  readonly password?: string | undefined;
  /** What stands before the path, as Git has it. Only over HTTP, and never with a password. */
  readonly begins?: string | undefined;
  readonly canPush: boolean;
  /** In whose settings to look for how to get there. */
  readonly folder: string;
  /** It is no repository, but a service for files of Git LFS that has an address of its own. */
  readonly isForFiles?: boolean | undefined;
}

/** Without the user and the password, for whoever is to read it. */
export const addressOf = ({ protocol, host, path }: Pick<ServerRepository, 'protocol' | 'host' | 'path'>): string =>
  (protocol === 'ssh' ? `ssh://${host}/${path.replace(/^\//, '')}` : `${protocol}://${host}${path}`);

export const serverOf = ({ protocol, host }: Pick<ServerRepository, 'protocol' | 'host'>): string => `${protocol}://${host}`;

/**
 * Git LFS goes past every proxy, and so past GoodVibes, to a server that has one of these names, which mean this computer. With a dot
 * at the end a name leads to the same place, and Git LFS doesn't know it.
 */
export const withOtherName = (address: string): string =>
  address.replace(/^(https?:\/\/)(?:[^/@]*@)?(localhost|127(?:\.\d+){3}|\[::1\])(?=[:/]|$)/, (_, scheme: string, name: string) => `${scheme}${name === '[::1]' ? 'ip6-localhost' : name}.`);
/** The other way round, wherever such an address stands in a text. */
export const withUsualName = (text: string): string =>
  text.replace(/\b(localhost|127(?:\.\d+){3}|ip6-localhost)\.(?=[:/'])/g, (_, name: string) => (name === 'ip6-localhost' ? '[::1]' : name));

type Place = Pick<ServerRepository, 'protocol' | 'host' | 'path' | 'user' | 'password' | 'begins'>;

const decoded = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

/** What Git makes of an address. Undefined for a folder, and for what GoodVibes signs in to in no case. */
export function readServerAddress(address: string): Place | undefined {
  if (/^https?:\/\//i.test(address)) {
    try {
      const url = new URL(withUsualName(address));
      return {
        protocol: url.protocol === 'https:' ? 'https' : 'http', host: url.host, path: url.pathname.replace(/\/+$/, ''),
        ...(url.username ? { user: decoded(url.username) } : {}),
        ...(url.password ? { password: decoded(url.password) } : { begins: /^[^:]+:\/\/[^/?#]*/.exec(address)?.[0] }),
      };
    } catch {
      return undefined;
    }
  }
  const [, inUrl, way] = /^(?:git\+ssh|ssh\+git|ssh):\/\/([^/]+)(\/[^]*)$/.exec(address) ?? [];
  // A name for a server ends at the first colon, unless there is a slash before that.
  const [, inShort, short] = inUrl === undefined && !address.includes('://') ? /^((?:[^/:[\]]+@)?(?:\[[^\]/]+\]|[^/:[\]]+)):([^]+)$/.exec(address) ?? [] : [];
  const server = inUrl === undefined ? inShort : decoded(inUrl);
  const path = inUrl === undefined ? short : decoded(way ?? '').replace(/^\/(?=~)/, '');
  const [, user, host] = /^(?:([^@]+)@)?([^@]+)$/.exec(server ?? '') ?? [];
  // SSH, or the program on the server, would take it for an option.
  if (!host || !path || [host, user, path].some((part) => part?.startsWith('-'))) return undefined;
  return { protocol: 'ssh', host, path, ...(user ? { user } : {}) };
}

const textOf = (bytes: string): string => Buffer.from(bytes, 'latin1').toString();
const valuesOf = (file: string, name: RegExp): string[] =>
  settingsIn(file).flatMap(({ key, value }) => (value && name.test(key) ? [textOf(value)] : []));

/** Settings that say where the files of Git LFS are. */
const OF_FILES = /^(?:lfs\.(?:push)?url|remote\.[^]+\.lfs(?:push)?url)$/;

/** Whether it is a file, and no link to one that a command can't read. A command can have put that there, and its Git can't read it either. */
function isItsOwn(file: string): boolean {
  try {
    const real = realPath(file);
    return statSync(real).isFile()
      && (real === file || !hasOsContainmentBackend() || !placesClosedToCommands().some((place) => isPathAtOrInside(real, place)));
  } catch {
    return false;
  }
}

/** By the commit, which is always the same. */
const inCommits = new Map<string, readonly string[]>();

/**
 * What `.lfsconfig` says about that, a file of the project. While Git still puts the files there, it can be missing, and only the commit
 * has it. `head` is the one that the repository is at, if that is known.
 */
export function inLfsConfig(worktree: string, gitDir: string, stored: Shared, head: string | undefined): readonly string[] {
  const file = join(worktree, '.lfsconfig');
  if (isItsOwn(file)) return valuesOf(file, OF_FILES);
  const before = head === undefined ? undefined : inCommits.get(head);
  if (before) return before;
  const commit = head ?? 'HEAD';
  const names = askGitWithin(gitDir, stored, 'ls-tree', '--name-only', commit, '.lfsconfig');
  const listed = names ? askGitWithin(gitDir, stored, 'config', '--blob', `${commit}:.lfsconfig`, '-z', '--list') : names;
  const found = (listed ?? '').split('\0').flatMap((entry) => {
    const cut = entry.indexOf('\n');
    return cut > 0 && OF_FILES.test(entry.slice(0, cut)) ? [entry.slice(cut + 1)] : [];
  });
  if (head !== undefined && listed !== null) inCommits.set(head, found);
  return found;
}

/** Whether Git LFS goes to a server for each of these addresses, by what the person says about them. It also takes files out of a folder. */
export function leadToServers(folder: string, addresses: readonly string[]): boolean {
  if (addresses.length === 0) return true;
  const names = otherNames(folder);
  return addresses.every((address) => readServerAddress(whereTo(address, names)) !== undefined && readServerAddress(whereTo(address, names, true)) !== undefined);
}

/** The address of a submodule that begins with `./` or `../` goes on from that of the repository it belongs to. */
function fromParent(parent: string, address: string): string {
  let [base, rest] = [parent.replace(/\/+$/, ''), address];
  for (;;) {
    if (rest.startsWith('./')) rest = rest.slice(2);
    else if (rest.startsWith('../')) {
      rest = rest.slice(3);
      const cut = Math.max(base.lastIndexOf('/'), base.lastIndexOf(':'));
      if (cut < 0) return address;
      base = base[cut] === ':' ? base.slice(0, cut + 1) : base.slice(0, cut);
    } else return `${base}${base.endsWith(':') ? '' : '/'}${rest}`.replace(/\/+$/, '');
  }
}

const nameOfServer = (host: string): string => host.replace(/:\d+$/, '').toLowerCase();
/** The same computer, whichever of the two ways leads there. */
const isSameServer = (one: Place, other: Place): boolean =>
  (one.protocol === other.protocol ? one.host.toLowerCase() === other.host.toLowerCase() : nameOfServer(one.host) === nameOfServer(other.host));

export interface CommandRepositories {
  readonly known: readonly ServerRepository[];
  /** To read, the submodules on the same servers. It is only worth a look when a command wants one that isn't `known`. */
  readonly submodules: () => readonly ServerRepository[];
  /** The other names that the person has for servers. */
  readonly names: readonly OtherName[];
  /** The servers for which the repositories say themselves how to get there. With another name, that would count no more. */
  readonly ownWays: ReadonlySet<string>;
  /** The repository says itself what SSH is to be started with, and the person doesn't say the same. */
  readonly hasOwnSsh: boolean;
}

const goesOnFromParent = (address: string): boolean => /^\.\.?\//.test(address);

/**
 * `folders` are those of the project, `clones` the addresses that the command clones from, and `newSubmodules` those that it makes
 * submodules of. With `filesAt` it is also about files of Git LFS that are on another server than the commits, as the settings of the
 * repository say, or these addresses. Undefined when there is nothing to sign in to.
 */
export function repositoriesFor(
  folders: readonly string[], clones: readonly string[] = [], newSubmodules: readonly string[] = [], filesAt?: readonly string[],
): CommandRepositories | 'not trusted' | undefined {
  const known: ServerRepository[] = [];
  const names: OtherName[] = [];
  const parents: { readonly top: string; readonly addresses: readonly string[]; readonly files: readonly string[] }[] = [];
  const ownWays = new Set<string>();
  let hasOwnSsh = false;
  let trusted: string | undefined;
  for (const folder of new Set(folders)) {
    const repository = repositoryAround(folder);
    if (![folder, repository?.top, repository?.project].some((path) => path !== undefined && isTrustedFolder(path))) continue;
    trusted ??= folder;
    if (names.length === 0) names.push(...otherNames(folder));
    if (!repository) continue;
    const { top, project, own } = repository;
    const files = [join(project, 'config'), join(own, 'config.worktree')].filter(isItsOwn);
    const add = (address: string, forPush: boolean): void => {
      const place = readServerAddress(whereTo(address, names, forPush));
      if (place) known.push({ ...place, canPush: true, folder: top });
    };
    const addresses = files.flatMap((file) => valuesOf(file, /^remote\.[^]+\.url$/));
    for (const address of addresses) {
      add(address, false);
      add(address, true);
    }
    for (const address of files.flatMap((file) => valuesOf(file, /^remote\.[^]+\.pushurl$/))) add(address, false);
    for (const address of files.flatMap((file) => valuesOf(file, OF_FILES))) {
      const place = readServerAddress(whereTo(address, names));
      const canPush = place !== undefined && known.some((one) => one.folder === top && isSameServer(one, place));
      if (place && (canPush || filesAt)) known.push({ ...place, canPush, folder: top, isForFiles: true });
    }
    for (const address of filesAt ?? []) {
      const place = readServerAddress(whereTo(address, names));
      if (place) known.push({ ...place, canPush: false, folder: top, isForFiles: true });
    }
    parents.push({ top, addresses, files });
    for (const { key } of files.flatMap(settingsIn)) {
      const place = readServerAddress(textOf(/^http\.([^]+)\.[^.]+$/.exec(key)?.[1] ?? ''));
      if (place) ownWays.add(serverOf(place));
    }
    const theirs = personalSetting(folder, 'core.sshcommand');
    // The variable counts more for Git than any setting.
    hasOwnSsh ||= !process.env['GIT_SSH_COMMAND'] && files.some((file) => valuesOf(file, /^core\.sshcommand$/).some((value) => value !== theirs));
  }
  if (trusted === undefined) return 'not trusted';
  const added = newSubmodules.flatMap((address) => (goesOnFromParent(address) ? parents.flatMap(({ addresses }) => addresses.map((parent) => fromParent(parent, address))) : [address]));
  for (const address of [...clones, ...added]) {
    const place = readServerAddress(whereTo(address, names));
    if (place) known.push({ ...place, canPush: false, folder: trusted });
  }
  if (known.length === 0) return undefined;
  const submodules = (): readonly ServerRepository[] => {
    const found: ServerRepository[] = [];
    const seen = new Set<string>();
    const look = (top: string, above: readonly string[], own: readonly string[]): void => {
      const list = join(top, '.gitmodules');
      if (seen.has(top) || !isItsOwn(list)) return;
      seen.add(top);
      const all = [...valuesOf(list, /^submodule\.[^]+\.url$/), ...own].flatMap((address) => (goesOnFromParent(address) ? above.map((parent) => fromParent(parent, address)) : [address]));
      for (const address of all) {
        const place = readServerAddress(whereTo(address, names));
        if (place && known.some((one) => one.canPush && isSameServer(one, place))) found.push({ ...place, canPush: false, folder: top });
      }
      // They can have some themselves.
      for (const path of valuesOf(list, /^submodule\.[^]+\.path$/)) if (!path.split('/').includes('..')) look(join(top, path), all, []);
    };
    for (const { top, addresses, files } of parents) look(top, addresses, files.flatMap((file) => valuesOf(file, /^submodule\.[^]+\.url$/)));
    return found;
  };
  return { known, submodules, names, ownWays, hasOwnSsh };
}
