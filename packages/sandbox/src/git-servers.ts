/**
 * How the Git of a command in the sandbox signs in to a server, although no password, key or SSH agent is in there: it asks GoodVibes,
 * which reaches the server for it. For that, one port of this computer is open while GoodVibes runs, and each command has a word of
 * its own for it, which is forgotten as soon as the command has ended.
 */
import { rmSync, writeFileSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { join } from 'node:path';
import { createServer as createTlsServer } from 'node:tls';
import { ONLY_NAMED, CommandAccess } from './git-access.ts';
import { ONLY_WHERE_TRUSTED } from './git-host-run.ts';
import { inBytes, lineFor } from './git-identity.ts';
import { answerForServer, FILES_HOST } from './git-over-http.ts';
import { answerForSsh, ASKS_BY, joinSsh, sshScript } from './git-over-ssh.ts';
import { readServerAddress, repositoriesFor, serverOf, withOtherName, withUsualName, type CommandRepositories } from './git-remotes.ts';
import { OWN_SSH } from './git-ssh.ts';
import { Arriving, MAX_HEAD_BYTES } from './pinned-http-request.ts';
import { certificateFor, ownAuthority } from './local-certificate.ts';
import { BadRequest, CLIENT, headerOf, headText, pausable, readHeaders, write, type HeaderLines } from './http-passthrough.ts';
import { makeWorkFolder } from './private-folder.ts';
import { quote } from './shell.ts';
import { GIT_SERVERS_AT, type WrappedCommand } from './wrap.ts';

/** What a command may reach with the sign-in of the person. */
export interface GitServersFor {
  /** Those of the project. */
  readonly folders: readonly string[];
  /** Whether the permission check has seen that it pushes, and let it. Only asked when there is something to push to. */
  readonly mayPush: () => boolean;
  /** The addresses that it clones from, as they stand in the command. */
  readonly clones?: readonly string[] | undefined;
  /** Those that it makes submodules of. */
  readonly newSubmodules?: readonly string[] | undefined;
  /** Aliases of the person that its Git has to know: their names, and what they stand for. */
  readonly aliases?: ReadonlyArray<readonly [name: string, text: string]> | undefined;
  /** Git is named in it, and nothing else in it needs the proxies of the environment as they are. */
  readonly namesGit: boolean;
  /** GoodVibes starts it for itself, and not for an agent. */
  readonly isOwn?: boolean | undefined;
  /** It also fetches files of Git LFS, from the server that the settings of the repository name for them or from these, whichever that is. */
  readonly filesAt?: readonly string[] | undefined;
  /**
   * A folder that it doesn't see. There a program of the person that sends or fetches files for Git LFS outside finds what the server has
   * really said about a file, by the number at the end of the address that stands in for the real one.
   */
  readonly actionsAt?: string | undefined;
}

export interface GitServers {
  /** To be shown to the command: `serversFolder` of `wrapContainedCommand`. */
  readonly folder: string | undefined;
  /** Tells every Git of the command where to ask. */
  readonly addTo: (env: Record<string, string>, wrapped: Pick<WrappedCommand, 'sandboxedWithBwrap' | 'containmentStatus'>) => void;
  /** After `addTo`: what a Git that sees `folder` where it is has to start for SSH. */
  readonly ssh: string | undefined;
  /** What is worth telling, after the command has said this. */
  readonly notes: (said: string) => readonly string[];
  /** Why GoodVibes could not do something for it on a server, and what helps. */
  readonly reasons: () => readonly string[];
  /** For when the command has ended, or is to end. */
  readonly end: () => void;
}

/** Somebody who has connected and says nothing. */
const STRANGER_MS = 10_000;

const accesses = new Map<string, CommandAccess>();
/** Whose connections come from these ports of this computer, and where they lead. */
const tunnels = new Map<number, { readonly access: CommandAccess; readonly server: URL }>();
const portOf = (server: Server): number => {
  const address = server.address();
  return typeof address === 'object' && address ? address.port : 0;
};

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      server.on('error', () => {});
      server.unref();
      resolve(portOf(server));
    });
  });
}

/** By the name of a server: where the commands find what stands in for it. */
const standIns = new Map<string, Promise<number>>();
function standInFor(host: string): Promise<number> {
  let port = standIns.get(host);
  if (!port) {
    port = listen(createTlsServer(certificateFor(host), (socket) => {
      socket.on('error', () => {});
      const tunnel = tunnels.get(socket.remotePort ?? 0);
      if (tunnel) void answerForServer(socket, tunnel.server, tunnel.access);
      else socket.destroy();
    }));
    standIns.set(host, port);
    port.catch(() => standIns.delete(host));
  }
  return port;
}

async function refuse(socket: Socket, status: string, headers: HeaderLines = []): Promise<void> {
  await write(socket, headText(`HTTP/1.1 ${status}`, [...headers, ['content-length', '0'], ['connection', 'close']]));
  socket.end();
}

/** Each side waits until the other one has taken what it said. */
async function passBothWays(client: Socket, arriving: Arriving, there: Socket): Promise<void> {
  const answers = new Arriving(there, CLIENT);
  for (const socket of [client, there]) pausable(socket);
  const pass = async (from: Arriving, to: Socket): Promise<void> => {
    try {
      for await (const part of from.toTheEnd()) await write(to, part);
    } catch {
      // The other one hears of it as well.
    } finally {
      to.end();
    }
  };
  await Promise.all([pass(arriving, there), pass(answers, client)]);
}

/** The command wants to speak to a server over HTTPS. */
async function openTunnel(client: Socket, arriving: Arriving, target: string, access: CommandAccess): Promise<void> {
  if (!URL.canParse(`https://${target}`)) throw new BadRequest();
  const server = new URL(withUsualName(`https://${target}`));
  if (server.host !== FILES_HOST && !access.goesTo(server)) return refuse(client, '403 Not for this server');
  const port = await standInFor(new URL(`https://${target}`).hostname.replace(/^\[|\]$|\.$/g, ''));
  const there = createConnection({ host: '127.0.0.1', port });
  there.on('error', () => {});
  await new Promise<void>((resolve, reject) => {
    there.once('connect', resolve);
    there.once('close', () => reject(new Error('closed')));
  });
  const own = there.localPort ?? 0;
  tunnels.set(own, { access, server });
  const close = (): void => {
    tunnels.delete(own);
    there.destroy();
    client.destroy();
  };
  // When the other side is over, the command still gets what has arrived from there.
  client.once('close', close);
  access.signal.addEventListener('abort', close, { once: true });
  try {
    await write(client, headText('HTTP/1.1 200 Connection established', []));
    await passBothWays(client, arriving, there);
  } finally {
    access.signal.removeEventListener('abort', close);
    tunnels.delete(own);
  }
}

async function answer(socket: Socket, listener: number): Promise<void> {
  const arriving = new Arriving(socket, CLIENT);
  const first = await arriving.line(MAX_HEAD_BYTES);
  const [what, name = '', third = '', fourth = ''] = first.split(' ');
  if (what === 'TO' || what === 'FROM') {
    socket.setTimeout(0);
    pausable(socket);
    return joinSsh(what, name, { socket, arriving });
  }
  if (what === 'SSH' || what === 'IN' || what === 'OUT' || what === 'ERR') {
    const access = accesses.get(name);
    if (!access) return void socket.destroy();
    socket.setTimeout(0);
    pausable(socket);
    if (what !== 'SSH') return joinSsh(what, `${name} ${third}`, { socket, arriving });
    const args: string[] = [];
    for (let left = Number(third); left > 0; left -= 1) args.push(Buffer.from(await arriving.line(MAX_HEAD_BYTES), 'latin1').toString());
    return answerForSsh({ socket, arriving }, args, fourth, access, listener);
  }
  const headers = await readHeaders(arriving);
  const [, word = ''] = /^Basic ([\w+/=]+)$/i.exec(headerOf(headers, 'proxy-authorization') ?? '') ?? [];
  const access = accesses.get(Buffer.from(word, 'base64').toString().replace(/^gv:/, ''));
  if (!access) return refuse(socket, '407 Only for a command of GoodVibes', [['proxy-authenticate', 'Basic realm="GoodVibes"']]);
  socket.setTimeout(0);
  if (what === 'CONNECT') return openTunnel(socket, arriving, name, access);
  return answerForServer(socket, undefined, access, { arriving, first, headers });
}

let listening: Promise<number> | undefined;

/** Opens the port. */
function start(): Promise<number> {
  if (!listening) {
    const server = createServer((socket) => {
      socket.on('error', () => {});
      socket.setTimeout(STRANGER_MS, () => socket.destroy());
      answer(socket, portOf(server)).catch(() => socket.destroy());
    });
    listening = listen(server);
    listening.catch(() => { listening = undefined; });
  }
  return listening;
}

/** The entries of a list like `NO_PROXY` that don't name any of these servers. */
const withoutServers = (list: string, hosts: readonly string[]): string => list.split(/[\s,]+/).filter((entry) => {
  const name = entry.toLowerCase().replace(/^\*?\./, '').replace(/:\d+$/, '');
  return name !== '*' && !hosts.some((host) => host === name || host.endsWith(`.${name}`));
}).join(',');

const NO_PROXY = ['NO_PROXY', 'no_proxy'];
const PROXIES = ['https_proxy', 'HTTPS_PROXY', 'http_proxy', 'HTTP_PROXY', 'all_proxy', 'ALL_PROXY'];

/**
 * Only the command can read what is in `folder`, which it finds at `at`. The word is in no other place: every program of the person
 * can see the arguments of a process, and on macOS its environment too.
 */
function tellGit(env: Record<string, string>, { known, submodules, names, ownWays, hasOwnSsh }: CommandRepositories, { token, isOwn }: CommandAccess, port: number, folder: string, at: string, { namesGit, aliases = [] }: GitServersFor): void {
  const settings: (readonly [name: string, value: string])[] = aliases.map(([name, value]) => [`alias.${name}`, value]);
  // It would count more than what is said about one server.
  const { GIT_SSL_CAINFO: authority } = env;
  if (authority) settings.push(['http.sslCAInfo', authority]);
  delete env['GIT_SSL_CAINFO'];
  const overHttp = [...known, ...submodules()].filter(({ protocol }) => protocol !== 'ssh');
  const otherFor = (address: string): string => {
    const place = readServerAddress(address);
    return place && ownWays.has(serverOf(place)) ? address : withOtherName(address);
  };
  const withOther = (address: string): readonly string[] => [...new Set([address, otherFor(address)])];
  const servers = overHttp.map(serverOf).flatMap(withOther);
  for (const server of new Set([...servers, `https://${FILES_HOST}`])) {
    settings.push(
      [`http.${server}/.proxy`, `http://gv:${token}@127.0.0.1:${port}`],
      [`http.${server}/.proxyAuthMethod`, 'basic'],
      [`http.${server}/.sslCAInfo`, join(at, 'servers.pem')],
      [`http.${server}/.sslVerify`, 'true'],
    );
  }
  // Once a server has wanted a sign-in, as in a terminal, Git LFS notes that in the repository, and from then on it doesn't ask without one.
  for (const one of overHttp) {
    const { path, isForFiles } = one;
    for (const address of withOther(`${serverOf(one)}${isForFiles ? path : `${path.replace(/\.git$/, '')}.git/info/lfs`}`)) settings.push([`lfs.${address}.access`, 'none']);
  }
  for (const begins of new Set(overHttp.flatMap((one) => one.begins ?? []))) {
    if (otherFor(begins) !== begins) settings.push([`url.${otherFor(begins)}/.insteadOf`, `${begins}/`]);
  }
  // Git would have the programs that keep passwords keep the word of this command too.
  settings.push([`credential.http://127.0.0.1:${port}.helper`, '']);
  for (const { base, prefix, isForPush } of names) settings.push([`url.${otherFor(base.replace(/^(https?:\/\/)[^/@]*@/i, '$1'))}.${isForPush ? 'pushInsteadOf' : 'insteadOf'}`, prefix]);
  if (!hasOwnSsh && known.some(({ protocol }) => protocol === 'ssh')) settings.push(['core.sshCommand', `sh ${quote(join(at, 'ssh'))}`], ['ssh.variant', 'ssh']);
  const text = settings.filter(([name, value]) => !/\0/.test(name + value)).map(([name, value]) => lineFor(inBytes(name), inBytes(value))).join('');
  for (const [name, content] of [['settings', Buffer.from(text, 'latin1')], ['servers.pem', ownAuthority()], ['ssh', sshScript(isOwn)], [ASKS_BY, `${port}\n${token}\n`]] as const) {
    writeFileSync(join(folder, name), content, { flag: 'wx', mode: 0o600 });
  }
  const before = Number(env['GIT_CONFIG_COUNT'] ?? 0) || 0;
  Object.assign(env, { [`GIT_CONFIG_KEY_${before}`]: 'include.path', [`GIT_CONFIG_VALUE_${before}`]: join(at, 'settings'), GIT_CONFIG_COUNT: String(before + 1) });
  env['GIT_TERMINAL_PROMPT'] ??= '0';
  if (!namesGit && PROXIES.some((name) => env[name])) return;
  // What stands there goes before a proxy for one server.
  const hosts = [...servers.map((server) => new URL(server).hostname.replace(/^\[|\]$/g, '')), FILES_HOST];
  for (const name of NO_PROXY) if (env[name] !== undefined) env[name] = withoutServers(env[name], hosts);
}

/** Git has asked for a sign-in, and nobody was there. It speaks many languages, but only there it names a server without what follows. */
const ASKED = /^[^\n:]+: [^\n]*'(https?:\/\/)(?:[^@'/\n]*@)?([^'/\n]+)':/m;
/** SSH only speaks English. */
const SSH_FAILED = /^(?:fatal: Could not read from remote repository\.|Host key verification failed\.|Bad owner or permissions on |[^\n]+: Permission denied \()/m;

/** For one command, before it starts. Its Git gets nowhere with a sign-in when that fails. */
export async function openGitServers(what: GitServersFor): Promise<GitServers> {
  const { folders, mayPush, clones, newSubmodules, namesGit, filesAt } = what;
  let access: CommandAccess | undefined;
  let found: ReturnType<typeof repositoriesFor>;
  let port = 0;
  let folder: string | undefined;
  try {
    found = repositoriesFor(folders, clones, newSubmodules, filesAt);
    if (typeof found === 'object') {
      port = await start();
      const pushes = mayPush();
      folder = makeWorkFolder();
      access = new CommandAccess(found, pushes, what.isOwn, what.actionsAt);
      accesses.set(access.token, access);
    }
  } catch {
    // Git itself says what is wrong with its settings.
  }
  const end = (): void => {
    if (!access || !accesses.delete(access.token)) return;
    access.end();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  };
  return {
    folder,
    ssh: folder === undefined ? undefined : `sh ${quote(join(folder, 'ssh'))}`,
    addTo: (env, { sandboxedWithBwrap, containmentStatus }) => {
      if (!access || folder === undefined || typeof found !== 'object') return;
      if (containmentStatus === 'active') tellGit(env, found, access, port, folder, sandboxedWithBwrap ? GIT_SERVERS_AT : folder, what);
      else end();
    },
    notes: (shown) => {
      const said = withUsualName(shown);
      const notes = access?.notes(said) ?? [];
      const [, protocol, host] = ASKED.exec(said) ?? [];
      if (notes.length > 0 || (host === undefined && !(namesGit && SSH_FAILED.test(said)))) return notes;
      if (found === 'not trusted') return [ONLY_WHERE_TRUSTED];
      if (typeof found !== 'object') return host === undefined ? [] : [`${ONLY_NAMED} That leaves out ${protocol}${host}.`];
      if (host === undefined) {
        return found.hasOwnSsh ? [OWN_SSH] : [];
      }
      return found.known.some((one) => `${one.protocol}://${one.host}` === `${protocol}${host}`)
        ? [`GoodVibes could not sign in to ${protocol}${host} for this command: the settings of this repository, or the command itself, send Git there by another way.`]
        : [`${ONLY_NAMED} That leaves out ${protocol}${host}.`];
    },
    reasons: () => [...access?.said ?? []],
    end,
  };
}
