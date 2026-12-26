import type { ForgeId, ForgeRepository, ProjectRemotes, RemoteRepository, RepositoryNames } from '@goodvibes/contracts';
import { ensurePrivateSafeTmpCwd, runContained } from '@goodvibes/sandbox';
import { listAllGit, nameText } from './file-names.ts';
import { discoverRepoLayout } from './hardening.ts';
import { isGitContained, type VcsContainmentOptions } from './index.ts';

/** Where the calls of each forge go, for those that were given an address. */
export type ForgeAddresses = { readonly [F in ForgeId]?: string | undefined };

const USUAL_ADDRESSES: ForgeAddresses = {
  github: 'https://api.github.com',
  gitlab: 'https://gitlab.com/api/v4',
  bitbucket: 'https://api.bitbucket.org/2.0',
  'azure-devops': 'https://dev.azure.com',
};
const FORGES: readonly ForgeId[] = ['github', 'gitlab', 'forgejo', 'bitbucket', 'azure-devops'];

/** Names of servers that say which forge it is. */
const SAYS_ITS_FORGE: Readonly<Record<ForgeId, RegExp>> = {
  github: /^github\.|^[^.]+\.ghe\.com$/,
  gitlab: /^gitlab\./,
  forgejo: /^(?:codeberg\.org$|forgejo\.|gitea\.)/,
  bitbucket: /^bitbucket\./,
  'azure-devops': /^dev\.azure\.com$/,
};

/** Other names of the same servers, mostly for SSH where its own port is closed. */
const SAME_SERVER: Readonly<Record<string, string>> = {
  'www.github.com': 'github.com',
  'ssh.github.com': 'github.com',
  'altssh.gitlab.com': 'gitlab.com',
  'altssh.bitbucket.org': 'bitbucket.org',
  'www.bitbucket.org': 'bitbucket.org',
};

interface Address {
  /** As it is written. */
  readonly name: string;
  readonly host: string;
  /** Empty for the usual one. */
  readonly port: string;
  /** Undefined for SSH, which goes to another port than the browser. */
  readonly protocol: string | undefined;
  readonly path: readonly string[];
}

function decoded(part: string): string {
  try {
    return decodeURIComponent(part);
  } catch {
    return '';
  }
}

const IS_IN_NO_ADDRESS = /[\\?#\p{Cc}]/u;

/** Undefined for a folder, and for what no address of a repository looks like. The name and password in it are left out. */
function readAddress(address: string): Address | undefined {
  if (IS_IN_NO_ADDRESS.test(address)) return undefined;
  const [, scheme, urlName, port = '', urlPath] = /^(https?|ssh|git\+ssh|ssh\+git):\/\/(?:[^/]*@)?([^/@:]+|\[[^\]]+\])(?::(\d*))?\/(.*)$/i.exec(address) ?? [];
  const [, shortName, shortPath] = scheme === undefined ? /^(?:[^/@:]+@)?([^/@:]+|\[[^\]]+\]):(?!:|\/\/)(.*)$/.exec(address) ?? [] : [];
  const [name, written] = [urlName ?? shortName, urlPath ?? shortPath];
  if (name === undefined || written === undefined) return undefined;
  const path = written.replace(/^\/+|\/+$/g, '').split('/').map(decoded);
  if (path.some((part) => !part || part === '.' || part === '..' || part.includes('/') || IS_IN_NO_ADDRESS.test(part))) return undefined;
  const isSsh = !/^http/i.test(scheme ?? '');
  const protocol = isSsh ? undefined : scheme?.toLowerCase();
  const isUsual = port === (protocol === 'http' ? '80' : '443');
  const host = name.toLowerCase();
  return asOfToday({ name, host: SAME_SERVER[host] ?? host, port: isSsh || isUsual ? '' : port, protocol, path });
}

/** Azure DevOps had other addresses, which still lead there, and has some of their own for SSH. */
function asOfToday(address: Address): Address {
  const { host, path } = address;
  if (host === 'ssh.dev.azure.com' || host === 'vs-ssh.visualstudio.com') {
    const [version = '', organization = '', project = '', ...rest] = path;
    return /^v\d+$/.test(version) ? { ...address, host: 'dev.azure.com', path: [organization, project, '_git', ...rest] } : address;
  }
  const organization = /^([^.]+)\.visualstudio\.com$/.exec(host)?.[1];
  if (organization === undefined) return address;
  return { ...address, host: 'dev.azure.com', path: [organization, ...path.slice(/^defaultcollection$/i.test(path[0] ?? '') ? 1 : 0)] };
}

const isName = (part: string | undefined): part is string => part !== undefined && /^~?[\w.-]+$/.test(part) && part !== '.' && part !== '..';

const withoutEnding = (path: readonly string[]): readonly string[] => path.map((part, i) => (i === path.length - 1 ? part.replace(/\.git$/i, '') : part));

function ownerAndRepo(path: readonly string[]): { readonly owner: string; readonly repo: string } | undefined {
  const [owner, repo] = withoutEnding(path);
  return path.length === 2 && isName(owner) && isName(repo) ? { owner, repo } : undefined;
}

const IS_AZURE_FOLDER = /^_(?:git|ssh)$/i;

const READ_NAME: { readonly [F in ForgeId]: (path: readonly string[]) => RepositoryNames[F] | undefined } = {
  github: ownerAndRepo,
  forgejo: ownerAndRepo,
  gitlab: (path) => {
    const parts = withoutEnding(path);
    return parts.length > 1 && parts.every(isName) ? { projectPath: parts.join('/') } : undefined;
  },
  bitbucket: (path) => {
    // A server of one's own has its repositories in `/scm`.
    const at = ownerAndRepo(path.length === 3 && path[0] === 'scm' ? path.slice(1) : path);
    return at && { workspace: at.owner, repoSlug: at.repo };
  },
  'azure-devops': (path) => {
    const at = path.findIndex((part) => IS_AZURE_FOLDER.test(part));
    const [organization, project, ...more] = path.slice(0, Math.max(at, 0));
    const [repository, ...rest] = path.slice(at + 1).filter((part) => !/^_(?:full|optimized)$/i.test(part));
    if (organization === undefined || repository === undefined || more.length > 0 || rest.length > 0) return undefined;
    // The first repository of a project is called as the project, which is then left out.
    return { organization, project: project ?? repository, repository };
  },
};

interface Server {
  readonly host: string;
  readonly port: string;
  readonly path: readonly string[];
  readonly address: string;
}

/** The server in a browser that the calls to this address are for. */
function serverOf(forge: ForgeId, callsGoTo: string | undefined): Server | undefined {
  if (!callsGoTo || !URL.canParse(callsGoTo)) return undefined;
  const { protocol, hostname, port, pathname } = new URL(callsGoTo);
  const name = hostname.replace(/^api\.(?=(?:github\.com|bitbucket\.org|[^.]+\.ghe\.com)$)/, '');
  const host = SAME_SERVER[name] ?? name;
  const ofCalls = forge === 'bitbucket' ? /\/(?:2\.0\/*|rest(?:\/.*)?)$/ : /\/api\/v\d+\/*$/;
  const path = pathname.replace(ofCalls, '').split('/').filter(Boolean).map(decoded);
  return { host, port, path, address: [`${protocol}//${host}${port && `:${port}`}`, ...path].join('/') };
}

const setUpServer = (forge: ForgeId, setUp: ForgeAddresses): Server | undefined => serverOf(forge, setUp[forge] || USUAL_ADDRESSES[forge]);

/** Where the repositories of a forge are in a browser: at the server that was entered, or else at the usual one. */
export const serverAddress = (forge: ForgeId, setUp: ForgeAddresses): string | undefined => setUpServer(forge, setUp)?.address;

const startsWith = (path: readonly string[], start: readonly string[]): boolean => start.every((part, i) => part === path[i]);

function repositoryAt(forge: ForgeId, server: string, isSetUp: boolean, path: readonly string[]): ForgeRepository | undefined {
  const name = READ_NAME[forge](path);
  return name && { forge, server, isSetUp, ...name } as ForgeRepository;
}

/** At the servers that are set up. `isElsewhere` when it is at none of them. */
function findSetUp({ host, port, protocol, path }: Address, setUp: ForgeAddresses): { readonly isElsewhere: boolean; readonly found?: ForgeRepository | undefined } {
  const here = FORGES.flatMap((forge) => {
    const server = setUpServer(forge, setUp);
    return server?.host === host ? [{ forge, server }] : [];
  });
  const fitting = here
    .filter(({ server }) => protocol === undefined || (server.port === port && startsWith(path, server.path)))
    .sort((a, b) => b.server.path.length - a.server.path.length);
  const [only, next] = fitting;
  // One forge can be in a folder of another one. But of several on one computer SSH doesn't say which one it is.
  const isUnclear = next !== undefined && (protocol === undefined || next.server.path.length === only?.server.path.length);
  if (!only || isUnclear) return { isElsewhere: here.length === 0 };
  // Over SSH only Azure DevOps has the folder of the forge in its addresses.
  const isWithFolder = (protocol !== undefined || only.forge === 'azure-devops') && startsWith(path, only.server.path);
  const below = isWithFolder ? path.slice(only.server.path.length) : path;
  return { isElsewhere: false, found: repositoryAt(only.forge, only.server.address, true, below) };
}

/** By what the name of the server says, or its address: only Azure DevOps has `_git` in it. */
function findByName({ host, port, protocol, path }: Address): ForgeRepository | undefined {
  const server = `${protocol ?? 'https'}://${host}${port && `:${port}`}`;
  if (path.some((part) => IS_AZURE_FOLDER.test(part))) {
    const isInFolder = path[0]?.toLowerCase() === 'tfs';
    return repositoryAt('azure-devops', isInFolder ? `${server}/${path[0]}` : server, false, isInFolder ? path.slice(1) : path);
  }
  const forge = FORGES.find((one) => SAYS_ITS_FORGE[one].test(host));
  return forge && repositoryAt(forge, server, false, path);
}

/** The repository that an address leads to. Undefined when it belongs to no forge that GoodVibes knows, or can't be told. */
export function findRepository(address: string, setUp: ForgeAddresses = {}): ForgeRepository | undefined {
  const at = readAddress(address);
  if (!at) return undefined;
  const { isElsewhere, found } = findSetUp(at, setUp);
  return isElsewhere ? findByName(at) : found;
}

/** What stands behind a name that the settings of ssh give a server, such as one for each account of the user. */
async function serverBehind(name: string): Promise<string | undefined> {
  if (!/^\w[\w.-]*$/.test(name)) return undefined;
  try {
    const { stdout } = await runContained(['ssh', '-G', '--', name], { cwd: ensurePrivateSafeTmpCwd('goodvibes-ssh') });
    return /^hostname (\S+)$/m.exec(stdout)?.[1]?.toLowerCase();
  } catch {
    return undefined;
  }
}

/** The same, where a name from the settings of ssh can stand for the server. */
export async function findRemoteRepository(address: string, setUp: ForgeAddresses = {}, c: VcsContainmentOptions = {}): Promise<ForgeRepository | undefined> {
  const at = readAddress(address);
  if (!at || at.protocol !== undefined || !findSetUp(at, setUp).isElsewhere || isGitContained(c)) return findRepository(address, setUp);
  const host = await serverBehind(at.name);
  const real = host === undefined || host === at.host ? at : { ...at, host: SAME_SERVER[host] ?? host };
  const { isElsewhere, found } = findSetUp(real, setUp);
  return isElsewhere ? findByName(real) : found;
}

export interface GitRemote {
  readonly name: string;
  /** The one it is fetched from, then those it is pushed to when they are others. The `insteadOf` of the user is in them. */
  readonly addresses: readonly string[];
}

const askGit = async (folder: string, args: readonly string[], c: VcsContainmentOptions): Promise<readonly string[]> =>
  (await listAllGit(folder, args, c, '\n')).map(nameText);

/** The remotes of the repository that a folder is in. */
export async function listRemotes(folder: string, c: VcsContainmentOptions = {}): Promise<readonly GitRemote[]> {
  const remotes = new Map<string, Set<string>>();
  for (const line of await askGit(folder, ['remote', '-v'], c)) {
    const [, name, address] = /^([^\t]+)\t(.+) \((?:fetch|push)\)/.exec(line) ?? [];
    if (name === undefined || address === undefined) continue;
    remotes.set(name, (remotes.get(name) ?? new Set<string>()).add(address));
  }
  return [...remotes].map(([name, addresses]) => ({ name, addresses: [...addresses] }));
}

/** The repositories that the remotes of a project or worktree lead to. Only what Git has noted here is read. */
export async function readProjectRemotes(folder: string, setUp: ForgeAddresses = {}, c: VcsContainmentOptions = {}): Promise<ProjectRemotes> {
  if (!discoverRepoLayout(folder).worktreeRoot) return { repositories: [] };
  const [[head], remotes] = await Promise.all([
    // It fails when a commit is checked out and no branch.
    askGit(folder, ['symbolic-ref', '--quiet', 'HEAD'], c).catch((): readonly string[] => []),
    listRemotes(folder, c),
  ]);
  const branch = head?.replace(/^refs\/heads\//, '');
  if (remotes.length === 0) return { branch, repositories: [] };
  const mainOf = (remote: string): string => `refs/remotes/${remote}/HEAD`;
  const refs = await askGit(folder, [
    'for-each-ref', '--format=%(refname)%09%(symref)%09%(upstream:remotename)', ...(head ? [head] : []), ...remotes.map(({ name }) => mainOf(name)),
  ], c);
  const noted = new Map(refs.map((line) => {
    const [ref = '', leadsTo = '', follows = ''] = line.split('\t');
    return [ref, { leadsTo, follows }];
  }));
  const found = await Promise.all(remotes.map(async ({ name, addresses }): Promise<readonly RemoteRepository[]> => {
    const mainBranch = noted.get(mainOf(name))?.leadsTo.slice(mainOf(name).length - 'HEAD'.length) || undefined;
    const repositories = new Map<string, RemoteRepository>();
    const each = await Promise.all(addresses.map((address) => findRemoteRepository(address, setUp, c)));
    for (const [i, one] of each.entries()) {
      const key = JSON.stringify(one);
      // Git has noted the main branch of the one that it fetches from.
      if (one && !repositories.has(key)) repositories.set(key, { ...one, remote: name, ...(i === 0 ? { mainBranch } : {}) });
    }
    return [...repositories.values()];
  }));
  const follows = head === undefined ? undefined : noted.get(head)?.follows;
  const place = ({ remote }: RemoteRepository): number => (remote === follows ? 0 : remote === 'origin' ? 1 : 2);
  return { branch, repositories: found.flat().sort((a, b) => place(a) - place(b)) };
}
