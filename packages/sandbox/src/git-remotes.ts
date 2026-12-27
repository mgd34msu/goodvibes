/**
 * To which repositories on servers GoodVibes signs in for a command of the agent: those that the remotes of the project name, and to
 * read, also the submodules on the same servers and what the command itself says is to be cloned. What the command changes about that
 * while it runs doesn't count. Only the settings of the person can put another address in the place of one of these.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { settingsIn } from './git-identity.ts';
import { otherNames, personalSetting, whereTo, type OtherName } from './git-ways.ts';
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
  readonly canPush: boolean;
  /** In whose settings to look for how to get there. */
  readonly folder: string;
  /** It is no repository, but a service for files of Git LFS that has an address of its own. */
  readonly isForFiles?: boolean | undefined;
}

/** Without the user and the password, for whoever is to read it. */
export const addressOf = ({ protocol, host, path }: Pick<ServerRepository, 'protocol' | 'host' | 'path'>): string =>
  (protocol === 'ssh' ? `ssh://${host}/${path.replace(/^\//, '')}` : `${protocol}://${host}${path}`);

type Place = Pick<ServerRepository, 'protocol' | 'host' | 'path' | 'user' | 'password'>;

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
      const url = new URL(address);
      return {
        protocol: url.protocol === 'https:' ? 'https' : 'http', host: url.host, path: url.pathname.replace(/\/+$/, ''),
        ...(url.username ? { user: decoded(url.username) } : {}), ...(url.password ? { password: decoded(url.password) } : {}),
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
  /** The repository says itself what SSH is to be started with, and the person doesn't say the same. */
  readonly hasOwnSsh: boolean;
}

const goesOnFromParent = (address: string): boolean => /^\.\.?\//.test(address);

/**
 * `folders` are those of the project, `clones` the addresses that the command clones from, and `newSubmodules` those that it makes
 * submodules of. Undefined when there is nothing to sign in to.
 */
export function repositoriesFor(folders: readonly string[], clones: readonly string[] = [], newSubmodules: readonly string[] = []): CommandRepositories | 'not trusted' | undefined {
  const known: ServerRepository[] = [];
  const names: OtherName[] = [];
  const parents: { readonly top: string; readonly addresses: readonly string[]; readonly files: readonly string[] }[] = [];
  let hasOwnSsh = false;
  let trusted: string | undefined;
  for (const folder of new Set(folders)) {
    const repository = repositoryAround(folder);
    if (![folder, repository?.top, repository?.project].some((path) => path !== undefined && isTrustedFolder(path))) continue;
    trusted ??= folder;
    if (names.length === 0) names.push(...otherNames(folder));
    if (!repository) continue;
    const { top, project, own } = repository;
    const files = [join(project, 'config'), join(own, 'config.worktree')].filter((file) => existsSync(file));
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
    for (const address of files.flatMap((file) => valuesOf(file, /^(?:lfs\.(?:push)?url|remote\.[^]+\.lfs(?:push)?url)$/))) {
      const place = readServerAddress(whereTo(address, names));
      if (place && known.some((one) => one.folder === top && isSameServer(one, place))) known.push({ ...place, canPush: true, folder: top, isForFiles: true });
    }
    parents.push({ top, addresses, files });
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
      if (seen.has(top) || !existsSync(list)) return;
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
  return { known, submodules, names, hasOwnSsh };
}
