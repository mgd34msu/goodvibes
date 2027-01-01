/**
 * What a Git or a Git LFS in the sandbox asks a server for over HTTP. GoodVibes reads each request, asks the server itself, and signs
 * in where the command may have that. All else goes on as it came.
 */
import { writeFileSync } from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { join } from 'node:path';
import { connect as connectTls, getCACertificates, rootCertificates, type ConnectionOptions } from 'node:tls';
import { brotliDecompressSync, gunzipSync, inflateSync, zstdDecompressSync } from 'node:zlib';
import { ONLY_NAMED, type CommandAccess, type FilesPlace } from './git-access.ts';
import { addressOf, withOtherName, withUsualName, type ServerRepository } from './git-remotes.ts';
import { wayTo, type WayTo } from './git-remote-config.ts';
import { PushReport } from './git-push-report.ts';
import { isNamedIn } from './no-proxy-list.ts';
import { Arriving, LOOK_FOR_CONNECTION_MS, MAX_HEAD_BYTES } from './pinned-http-request.ts';
import { lookUpForSocket } from './dns-lookup.ts';
import {
  BadRequest, CLIENT, headerOf, headText, lengthOfAnswer, lengthOfRequest, OF_ONE_CONNECTION, pausable, readHeaders, sendBody, without, write, type HeaderLines, type Length,
} from './http-passthrough.ts';
import { NoAnswerError } from './ssrf.ts';

/** In place of the addresses that a server gives for files of Git LFS. No server has this name. */
export const FILES_HOST = 'lfs.goodvibes.invalid';

/** Up to here a request can be made a second time, once the server has asked for a sign-in. Git itself asks before it sends more. */
const MOST_KEPT = 4 * 1024 * 1024;

const READS = /^\/(?:HEAD|git-upload-(?:pack|archive)|objects\/(?:info\/(?:packs|alternates|http-alternates)|[0-9a-f]{2}\/[0-9a-f]{38,62}|pack\/pack-[0-9a-f]{40,64}\.(?:pack|idx)))$/;
const PUSH = '/git-receive-pack';
/** Behind the address of a repository, and behind that of a service for the files of Git LFS. Some servers take a "%2F" for a slash. */
const FOR_FILES = /^(?:\.git)?\/info\/lfs\/(?:objects\/batch|locks(?:\/verify|\/[^/%]+\/unlock)?)$/;
const OF_SERVICE = /^\/(?:objects\/batch|locks(?:\/verify|\/[^/%]+\/unlock)?)$/;

/** Another header could have a server do something else with the sign-in. */
const HANDED_ON = new Set([
  'accept', 'accept-encoding', 'accept-language', 'cache-control', 'content-encoding', 'content-type', 'git-protocol', 'pragma', 'range', 'if-range', 'user-agent',
  'tus-resumable', 'upload-offset', 'upload-length',
]);
/** What a server says about signing in is only for whoever does that. */
const NOT_FOR_COMMANDS = ['www-authenticate', 'lfs-authenticate', 'authentication-info', 'authorization', 'set-cookie', 'set-cookie2'];
/** They are said anew for each connection. */
const ANEW = [...OF_ONE_CONNECTION, 'host', 'content-length', 'expect'];

interface Asked {
  readonly method: string;
  readonly url: URL;
  readonly headers: HeaderLines;
  readonly length: Length;
  readonly body: AsyncIterable<Uint8Array>;
}

/** What becomes of a request. */
interface Plan {
  readonly url: URL;
  /** In whose settings the way there is. */
  readonly folder: string;
  /** What the request is about, if GoodVibes knows it. */
  readonly repository?: ServerRepository | undefined;
  /** Only once the server asks for it: everybody can read some repositories. */
  readonly signsIn: boolean;
  /** What the server wants to see for a file of Git LFS. */
  readonly headers?: HeaderLines | undefined;
  /** It asks where files of Git LFS are, or about their locks. */
  readonly isAboutFiles: boolean;
  readonly mayWrite: boolean;
  /** What stands behind the address of the repository. */
  readonly rest?: string | undefined;
}
type Refusal = { readonly why: string; readonly isAboutFiles: boolean };

const isSameServer = ({ protocol, host }: Pick<ServerRepository, 'protocol' | 'host'>, url: URL): boolean => `${protocol}:` === url.protocol && host === url.host;

/** What follows the address of the repository, if this is one of the requests of Git or Git LFS. */
function restOf({ path, isForFiles }: ServerRepository, { pathname, search }: URL): { readonly rest: string; readonly isWrite: boolean; readonly isAboutFiles: boolean } | undefined {
  if (!pathname.startsWith(path)) return undefined;
  const rest = pathname.slice(path.length);
  if (isForFiles) return OF_SERVICE.test(rest) ? { rest, isWrite: false, isAboutFiles: true } : undefined;
  if (rest === '/info/refs') {
    if (!['', '?service=git-upload-pack', '?service=git-receive-pack', '?service=git-upload-archive'].includes(search)) return undefined;
    return { rest, isWrite: search === '?service=git-receive-pack', isAboutFiles: false };
  }
  if (FOR_FILES.test(rest)) return { rest, isWrite: false, isAboutFiles: true };
  return search === '' && (rest === PUSH || READS.test(rest)) ? { rest, isWrite: rest === PUSH, isAboutFiles: false } : undefined;
}

/** To look at the locks is to read, and so is to ask before a push whether somebody else has locked something. */
const changesLocks = (pathname: string, method: string): boolean => (/\/locks$/.test(pathname) && method !== 'GET') || /\/locks\/[^/]+\/unlock$/.test(pathname);

function planFor(access: CommandAccess, { method, url, headers }: Asked): Plan | Refusal {
  if (url.hostname === FILES_HOST) {
    const [, id = '', rest = ''] = /^\/([^/]+)([^]*)$/.exec(url.pathname) ?? [];
    const place = access.files.get(id);
    if (!place || (place.isService ? !OF_SERVICE.test(rest) : rest !== '')) return { why: 'This address was only for another request.', isAboutFiles: true };
    const { repository, mayWrite } = place;
    if (!mayWrite && changesLocks(rest, method)) return { why: access.tell(access.whyNotWritten(repository) ?? ''), isAboutFiles: true };
    const to = new URL(place.url);
    if (place.isService) {
      to.pathname = `${to.pathname.replace(/\/$/, '')}${rest}`;
      to.search = url.search;
    }
    const signsIn = headerOf(place.headers, 'authorization') === undefined && isSameServer(repository, to);
    return { url: to, folder: repository.folder, repository, signsIn, headers: place.headers, isAboutFiles: place.isService, mayWrite };
  }
  // A sign-in of its own counts. Git LFS sends the name that stands in the address of the repository as one without a password.
  const own = headerOf(headers, 'authorization');
  const isOwn = ({ user }: ServerRepository): boolean => own !== undefined && own !== `Basic ${Buffer.from(`${user ?? ''}:`).toString('base64')}`;
  const repository = access.find((one) => isSameServer(one, url) && restOf(one, url) !== undefined && !isOwn(one));
  const found = repository && restOf(repository, url);
  if (!repository || !found) return { url, folder: (access.find((one) => isSameServer(one, url)) ?? access.repositories.known[0])?.folder ?? '/', signsIn: false, isAboutFiles: false, mayWrite: false };
  const whyNot = access.whyNotWritten(repository);
  if (whyNot !== undefined && (found.isWrite || changesLocks(url.pathname, method))) return { why: access.tell(whyNot), isAboutFiles: found.isAboutFiles };
  return { url, folder: repository.folder, repository, signsIn: true, isAboutFiles: found.isAboutFiles, mayWrite: whyNot === undefined, rest: found.rest };
}

const hostOf = (url: URL): string => url.hostname.replace(/^\[|\]$/g, '');
const portOf = (url: URL): number => Number(url.port) || (url.protocol === 'https:' ? 443 : /^socks/.test(url.protocol) ? 1080 : 80);

/** The proxy that the person's Git takes, if any: from its settings or the environment. */
export function proxyFor(url: URL, way?: WayTo): URL | undefined {
  const { env } = process;
  const said = way?.proxy ?? ((url.protocol === 'https:' ? env['https_proxy'] || env['HTTPS_PROXY'] : env['http_proxy']) || env['all_proxy'] || env['ALL_PROXY'] || '');
  if (said === '') return undefined;
  return isNamedIn(env['no_proxy'] || env['NO_PROXY'] || '', url.hostname, portOf(url)) ? undefined : new URL(said.includes('://') ? said : `http://${said}`);
}

const decoded = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};

interface Opened {
  readonly socket: Socket;
  readonly answers: Arriving;
  /** Of a proxy that is told the whole address with each request. */
  readonly forProxy?: HeaderLines | undefined;
}
/** Connections to servers that wait for another request of the same command. */
const idle = new WeakMap<CommandAccess, Map<string, Opened[]>>();
/** A connection with a certificate of the person is signed in itself, and only for what they sign in to. */
const idleName = ({ url, signsIn }: Plan): string => `${url.origin} ${signsIn}`;

/** These servers have a certificate that only the system knows. */
const knownToSystem = new Set<string>();
const NOT_KNOWN = /CERT|ISSUER|SIGNATURE/;

class ProxyAsks extends Error {
  constructor(readonly challenges: readonly string[]) {
    super('The proxy asks for a sign-in.');
  }
}

/** GoodVibes doesn't go there, and won't when it is asked again. */
class NotHereError extends Error {
  constructor() {
    super('it is on this computer, and there GoodVibes only asks for the repositories that this project or the command names');
  }
}

/** By the repository, and the server that its files of Git LFS are to go to or come from. */
const refusalOf = (repository: ServerRepository, origin: string): string => `${addressOf(repository)} ${origin}`;

/** Opens connections to one server, which end with the command. */
class Way {
  private readonly folder: string;
  private readonly signsIn: boolean;
  /** Also a program of this computer may answer. */
  private readonly mayBeHere: boolean;

  constructor(private readonly access: CommandAccess, private readonly url: URL, private readonly way: WayTo | undefined, { folder, signsIn, repository }: Plan) {
    this.folder = folder;
    this.signsIn = signsIn;
    this.mayBeHere = access.repositories.known.some((one) => one.canPush && isSameServer(one, url))
      || (repository !== undefined && (isSameServer(repository, url) || (repository.canPush && repository.host.replace(/:\d+$/, '') === url.hostname)));
  }

  private track(socket: Socket): Socket {
    const { signal } = this.access;
    const stop = (): void => { socket.destroy(); };
    socket.on('error', () => {});
    socket.on('close', () => signal.removeEventListener('abort', stop));
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted) socket.destroy();
    socket.setKeepAlive(true, LOOK_FOR_CONNECTION_MS);
    socket.setNoDelay(true);
    return socket;
  }

  private async plain(url: URL): Promise<Opened> {
    const socket = this.track(createConnection({ host: hostOf(url), port: portOf(url), lookup: lookUpForSocket }));
    const answers = new Arriving(socket, url);
    await answers.untilOpen();
    return { socket, answers };
  }

  private async secure(url: URL, over: Socket, options: ConnectionOptions): Promise<Opened> {
    const host = hostOf(url);
    const socket = this.track(connectTls({ socket: over, ALPNProtocols: ['http/1.1'], ...(/^[\d.]+$|:/.test(host) ? {} : { servername: host }), ...options }));
    const answers = new Arriving(socket, url);
    await answers.untilOpen(options.rejectUnauthorized === false);
    return { socket, answers };
  }

  /** A connection to the server that goes through a proxy. */
  private async through(proxy: URL, challenges?: readonly string[]): Promise<Socket> {
    const { access, url } = this;
    const { username, password, protocol, host } = proxy;
    const about = {
      protocol: protocol.slice(0, -1), host, path: '', folder: this.folder, ...(username ? { user: decoded(username) } : {}), ...(password ? { password: decoded(password) } : {}),
    };
    const signIn = challenges || username ? await access.signInTo(about, challenges) : await access.knownFor(about);
    if (typeof signIn === 'string') throw new Error(signIn);
    let { socket, answers } = await this.plain(proxy);
    if (protocol === 'https:') {
      answers.letGo();
      ({ socket, answers } = await this.secure(proxy, socket, {}));
    }
    const to = `${url.hostname}:${portOf(url)}`;
    const refused = (what = ''): Error => new Error(`The proxy ${host} did not connect to ${to}${what}.`);
    if (/^socks/.test(protocol)) await this.askSocks(proxy, socket, answers, refused);
    else {
      socket.write(headText(`CONNECT ${to} HTTP/1.1`, [['host', to], ...signIn.map(([, value]) => ['proxy-authorization', value] as const)]));
      const [, status = ''] = /^HTTP\/1\.\d (\d{3})/.exec(await answers.line(MAX_HEAD_BYTES)) ?? [];
      const headers = await readHeaders(answers);
      if (status === '407') {
        socket.destroy();
        if (signIn.length === 0) throw new ProxyAsks(headers.filter(([name]) => name.toLowerCase() === 'proxy-authenticate').map(([, value]) => value));
        await access.wasTaken(about, false);
        throw refused(': it refused the sign-in that this computer\'s Git has for it');
      }
      if (!status.startsWith('2')) throw refused(` (HTTP ${status})`);
      if (signIn.length > 0) await access.wasTaken(about, true);
    }
    answers.letGo();
    return socket;
  }

  private async askSocks(proxy: URL, socket: Socket, answers: Arriving, refused: () => Error): Promise<void> {
    if (!/^socks5h?:$/.test(proxy.protocol)) throw new Error(`GoodVibes can't use the proxy ${proxy.host}: of this kind, it only knows "socks5" and "socks5h".`);
    const take = (count: number): Promise<Buffer> => wholeOf(answers.bytes(count));
    const signsIn = proxy.username !== '';
    socket.write(Buffer.of(5, 1, signsIn ? 2 : 0));
    if ((await take(2))[1] !== (signsIn ? 2 : 0)) throw refused();
    if (signsIn) {
      const [name, secret] = [Buffer.from(decoded(proxy.username)), Buffer.from(decoded(proxy.password))];
      socket.write(Buffer.concat([Buffer.of(1, name.length), name, Buffer.of(secret.length), secret]));
      if ((await take(2))[1] !== 0) throw refused();
    }
    // The proxy looks the name up.
    const [host, port] = [Buffer.from(hostOf(this.url)), portOf(this.url)];
    socket.write(Buffer.concat([Buffer.of(5, 1, 0, 3, host.length), host, Buffer.of(port >> 8, port & 0xff)]));
    const [, code, , kind] = await take(4);
    if (code !== 0) throw refused();
    // Its own address there, and a port.
    await take(kind === 1 ? 6 : kind === 4 ? 18 : (await take(1))[0]! + 2);
  }

  private async toServer(): Promise<Opened> {
    const { url, way } = this;
    const proxy = proxyFor(url, way);
    const isSecure = url.protocol === 'https:';
    let over: Socket;
    if (proxy && (isSecure || /^socks/.test(proxy.protocol))) {
      over = await this.through(proxy).catch((err: unknown) => {
        if (err instanceof ProxyAsks) return this.through(proxy, err.challenges);
        throw err;
      });
      if (!isSecure) return { socket: over, answers: new Arriving(over, url) };
    } else if (proxy) {
      const { username, password } = proxy;
      return { ...await this.plain(proxy), forProxy: username ? [['proxy-authorization', `Basic ${Buffer.from(`${decoded(username)}:${decoded(password)}`).toString('base64')}`]] : [] };
    } else {
      const opened = await this.plain(url);
      const { localAddress, remoteAddress = '' } = opened.socket;
      // What runs on this computer could take GoodVibes for the person, and the command says itself where it clones from.
      const isHere = remoteAddress === localAddress || /^(?:::ffff:)?127\.|^::1$/.test(remoteAddress);
      if (isHere && !this.mayBeHere) {
        opened.socket.destroy();
        throw new NotHereError();
      }
      if (!isSecure) return opened;
      opened.answers.letGo();
      over = opened.socket;
    }
    const { ca, rejectUnauthorized = true } = way?.tls ?? {};
    const { cert, key } = (this.signsIn ? way?.signedIn : undefined) ?? {};
    return this.secure(url, over, {
      rejectUnauthorized,
      ...(ca ? { ca } : knownToSystem.has(url.host) ? { ca: [...rootCertificates, ...getCACertificates('system')] } : {}),
      ...(cert ? { cert, key: key ?? cert } : {}),
    });
  }

  async open(): Promise<Opened> {
    const { host } = this.url;
    try {
      return await this.toServer();
    } catch (err) {
      if (!(err instanceof NoAnswerError) || !NOT_KNOWN.test(err.code) || this.way?.tls.ca || knownToSystem.has(host)) throw err;
      knownToSystem.add(host);
      return this.toServer().catch((again: unknown) => {
        knownToSystem.delete(host);
        throw again;
      });
    }
  }
}

interface Answer {
  readonly status: number;
  readonly headers: HeaderLines;
  readonly body: string;
}

/** Git shows a text that comes with an error, and Git LFS what is in "message". */
const inWords = (status: number, why: string, isAboutFiles: boolean): Answer => ({
  status,
  headers: [['content-type', isAboutFiles ? 'application/vnd.git-lfs+json' : 'text/plain; charset=utf-8']],
  body: isAboutFiles ? JSON.stringify({ message: why }) : `${why}\n`,
});

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);
const headersIn = (value: unknown): HeaderLines =>
  (isRecord(value) ? Object.entries(value).flatMap(([name, text]) => (typeof text === 'string' && /^[\w-]+$/.test(name) && !/[\r\n\0]/.test(text) ? [[name, text] as const] : [])) : []);
function readRecord(text: string): Record<string, unknown> | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

let lastNumber = 0;

/** Keeps an address and what has to be sent there, and gives back one for the command. */
export function standInFor(access: CommandAccess, href: string, header: unknown, place: Pick<FilesPlace, 'isService' | 'mayWrite' | 'repository'>): string {
  const id = String(lastNumber += 1);
  const url = new URL(href);
  const { username, password } = url;
  const said = headersIn(header);
  const headers = username || password ? [...without(said, ['authorization']), ['authorization', `Basic ${Buffer.from(`${decoded(username)}:${decoded(password)}`).toString('base64')}`] as const] : said;
  [url.username, url.password] = ['', ''];
  for (const [name, value] of headers) if (!/^(?:accept|content-type|transfer-encoding|host)$/i.test(name)) access.keepSecret(value, value.replace(/^\w+ /, ''));
  access.files.set(id, { url, headers, ...place });
  return `https://${FILES_HOST}/${id}`;
}

/**
 * What a server says about the files of Git LFS, with addresses that only the command can use, and only while it runs. Git LFS asks for a
 * file up to eight times, for half a minute, whatever the answer is. But before each time it asks here, and takes a no for an answer.
 */
function withoutSignIns(access: CommandAccess, text: string, { repository, mayWrite }: Plan): string {
  const answer = readRecord(text);
  if (!repository || !Array.isArray(answer?.['objects'])) return text;
  for (const object of answer['objects']) {
    if (!isRecord(object)) continue;
    const key = object['actions'] ? 'actions' : '_links';
    const actions = object[key];
    if (!isRecord(actions)) continue;
    for (const [what, action] of Object.entries(actions)) {
      if (!isRecord(action) || typeof action['href'] !== 'string' || !/^https?:\/\//i.test(action['href']) || !URL.canParse(action['href'])) continue;
      if (what !== 'download' && !mayWrite) {
        delete actions[what];
        continue;
      }
      const { origin } = new URL(action['href']);
      if (access.refusals.has(refusalOf(repository, origin))) {
        delete object[key];
        // Git LFS says it twice for each file. The reason comes with the end of the command.
        object['error'] = { code: 403, message: `GoodVibes doesn't go to ${origin}` };
        break;
      }
      const standIn = standInFor(access, action['href'], action['header'], { isService: false, mayWrite, repository });
      if (access.actionsAt !== undefined && answer['transfer'] !== undefined && answer['transfer'] !== 'basic') {
        writeFileSync(join(access.actionsAt, standIn.slice(standIn.lastIndexOf('/') + 1)), JSON.stringify(action), { flag: 'wx', mode: 0o600 });
      }
      action['href'] = standIn;
      // Git LFS sends the file as this says.
      action['header'] = Object.fromEntries(headersIn(action['header']).filter(([name]) => /^(?:transfer-encoding|content-type)$/i.test(name)));
    }
  }
  return JSON.stringify(answer);
}

const wholeOf = async (parts: AsyncIterable<Uint8Array>): Promise<Buffer> => {
  const all: Uint8Array[] = [];
  for await (const part of parts) all.push(part);
  return Buffer.concat(all);
};

/** Reads what stands behind the last piece as well: the next answer comes after it. */
async function *chunksOf(arriving: Arriving): AsyncGenerator<Uint8Array> {
  yield* arriving.chunks();
  while (await arriving.line(MAX_HEAD_BYTES) !== '');
}

const UNPACK: Readonly<Record<string, (bytes: Uint8Array) => Buffer>> = { gzip: gunzipSync, 'x-gzip': gunzipSync, deflate: inflateSync, br: brotliDecompressSync, zstd: zstdDecompressSync };

interface Begun {
  readonly status: number;
  readonly reason: string;
  readonly headers: HeaderLines;
  readonly opened: Opened;
  readonly sending: Promise<void>;
  readonly isSent: () => boolean;
}

/** A request of which the head was read already. */
interface Head {
  readonly arriving: Arriving;
  readonly first: string;
  readonly headers: HeaderLines;
}

/** The requests of one connection of the command, one after the other. */
class Asking {
  private readonly arriving: Arriving;
  /** Where the request that is worked on goes. */
  private there: Socket | undefined;
  /** The command has got the beginning of an answer. */
  private hasBegun = false;

  /** Without a `server`, each request says itself where it is to go. */
  constructor(private readonly client: Socket, private readonly server: URL | undefined, private readonly access: CommandAccess, private head: Head | undefined) {
    this.arriving = head?.arriving ?? new Arriving(client, CLIENT);
    client.setNoDelay(true);
    const leave = (): void => { this.there?.destroy(); };
    client.on('end', leave);
    client.on('close', leave);
  }

  /** Says whether another request may follow. */
  async answerNext(): Promise<boolean> {
    const { head } = this;
    this.head = undefined;
    const first = head?.first ?? (await this.arriving.line(MAX_HEAD_BYTES) || await this.arriving.line(MAX_HEAD_BYTES));
    const [, method, target, minor] = /^([A-Z]+) (\S+) HTTP\/1\.([01])$/.exec(first) ?? [];
    if (method === undefined || target === undefined || !URL.canParse(target, this.server)) throw new BadRequest();
    const headers = head?.headers ?? await readHeaders(this.arriving);
    const url = this.server ? new URL(target, this.server) : new URL(withUsualName(target));
    const isThere = this.server ? url.origin === this.server.origin : url.protocol === 'http:' && this.access.goesTo(url);
    if (!isThere) throw new BadRequest();
    const length = lengthOfRequest(headers);
    const asked: Asked = { method, url, headers, length, body: length === 'chunked' ? chunksOf(this.arriving) : this.arriving.bytes(length ?? 0) };
    const mayStay = minor === '1' && !/\bclose\b/i.test(headerOf(headers, 'connection') ?? '');
    if (/^100-continue$/i.test(headerOf(headers, 'expect') ?? '')) await write(this.client, headText('HTTP/1.1 100 Continue', []));
    this.hasBegun = false;
    const plan = planFor(this.access, asked);
    if ('why' in plan) {
      for await (const part of asked.body) void part;
      return this.answerHere(inWords(403, plan.why, plan.isAboutFiles), method, mayStay);
    }
    try {
      return await this.passOn(asked, plan, mayStay);
    } catch (err) {
      if (this.hasBegun || this.client.destroyed || this.access.signal.aborted || err instanceof BadRequest) throw err;
      const why = this.access.hide(`GoodVibes could not reach ${plan.url.origin} for this command: ${err instanceof Error ? err.message : String(err)}`);
      const isRefused = err instanceof NotHereError;
      if (isRefused && plan.repository) this.access.refusals.add(refusalOf(plan.repository, plan.url.origin));
      return this.answerHere(inWords(isRefused ? 403 : 502, this.access.tell(why), plan.isAboutFiles), method, false);
    }
  }

  private async answerHere({ status, headers, body }: Answer, method: string, stays: boolean): Promise<boolean> {
    const bytes = Buffer.from(body);
    const head = headText(`HTTP/1.1 ${status} ${status < 400 ? 'OK' : 'Error'}`, [...headers, ['content-length', String(bytes.byteLength)], ...(stays ? [] : [['connection', 'close'] as const])]);
    await write(this.client, method === 'HEAD' ? head : Buffer.concat([Buffer.from(head), bytes]));
    return stays;
  }

  private async passOn(asked: Asked, plan: Plan, mayStay: boolean): Promise<boolean> {
    const { access } = this;
    const { method, length } = asked;
    const { url, repository, isAboutFiles } = plan;
    let kept = isAboutFiles || length === undefined || (typeof length === 'number' && length <= MOST_KEPT) ? await wholeOf(asked.body) : undefined;
    if (repository && isAboutFiles && url.pathname.endsWith('/objects/batch')) {
      // Servers read a name that comes twice, or in other letters, in different ways.
      const { operation, transfers, ref, objects, hash_algo } = readRecord(kept?.toString() ?? '') ?? {};
      kept = Buffer.from(JSON.stringify({ operation, transfers, ref, objects, hash_algo }));
      if (!plan.mayWrite && operation !== 'download') return this.answerHere(inWords(403, access.tell(access.whyNotWritten(repository) ?? ''), true), method, mayStay);
    }
    const way = wayTo(plan.folder, url);
    const signer = plan.signsIn ? repository : undefined;
    for (const [, value] of signer ? way.signedIn.headers : []) access.keepSecret(value.replace(/^\w+ /, ''));
    // One that stands in the address goes there at once, as Git does it.
    const known = signer && (signer.password === undefined ? await access.knownFor(signer) : await access.signInTo(signer));
    for (let signIn = typeof known === 'string' ? [] : known ?? []; ;) {
      const answer = await this.ask(asked, plan, kept, way, signIn);
      if (answer.status !== 401 || !signer) {
        if (signer && signIn.length > 0 && answer.status < 400) await access.wasTaken(signer, true);
        if (!repository && [401, 403, 404].includes(answer.status)) {
          access.tell(`${ONLY_NAMED} That leaves out ${url.origin}${url.pathname.replace(/(?:\.git)?\/(?:info\/(?:refs|lfs\/[^]*)|git-(?:upload|receive)-(?:pack|archive))$/, '')}.`);
        }
        const isForFiles = plan.headers !== undefined && !signer && headerOf(plan.headers, 'authorization') === undefined;
        if (repository && isForFiles && [401, 403].includes(answer.status)) {
          access.tell(`The files of Git LFS for ${addressOf(repository)} are to go to ${url.origin}, which wants a sign-in of its own. GoodVibes signs in for a command only to the server of the repository. Do this in a terminal of your own.`);
        }
        return this.handOn(asked, plan, answer, mayStay);
      }
      answer.opened.socket.destroy();
      if (signIn.length > 0) await access.wasTaken(signer, false);
      const found = await access.signInTo(signer, answer.headers.filter(([name]) => /^(?:www|lfs)-authenticate$/i.test(name)).map(([, value]) => value));
      if (typeof found !== 'string' && signIn.length === 0 && kept) {
        signIn = found;
        continue;
      }
      await answer.sending.catch(() => {});
      return this.answerHere(inWords(403, access.tell(typeof found === 'string' ? found : `${url.origin} asks for a sign-in only now. Try it again.`), isAboutFiles), method, mayStay && kept !== undefined);
    }
  }

  /** Sends the request, and reads how the answer begins. */
  private async ask(asked: Asked, plan: Plan, kept: Buffer | undefined, way: WayTo, signIn: HeaderLines): Promise<Begun> {
    const { access } = this;
    const { url, repository, signsIn } = plan;
    const own = without(plan.headers ?? [], ANEW);
    const { length } = asked;
    // `PushReport` reads the answer to a push as it is.
    const isPush = repository !== undefined && plan.rest === PUSH;
    const headers: HeaderLines = [
      ['host', url.host],
      ...without(repository ? asked.headers.filter(([name]) => HANDED_ON.has(name.toLowerCase())) : asked.headers, [...ANEW, ...(isPush ? ['accept-encoding'] : []), ...own.map(([name]) => name.toLowerCase())]),
      ...(isPush ? [['accept-encoding', 'identity'] as const] : []),
      ...own,
      ...(signsIn ? [...way.signedIn.headers, ...signIn] : []),
      ...(length === 'chunked' && !kept ? [['transfer-encoding', 'chunked'] as const] : length === undefined ? [] : [['content-length', String(kept?.length ?? length)] as const]),
      ['connection', 'keep-alive'],
    ];
    for (;;) {
      // The server may close it just now, and then all has to be sent once more.
      const waiting = kept && idle.get(access)?.get(idleName(plan))?.pop();
      const isUsed = waiting?.socket.readyState === 'open';
      const opened = isUsed ? waiting : await new Way(access, url, way, plan).open();
      this.there = opened.socket;
      try {
        return await this.begin(asked, opened, headers, url, kept);
      } catch (err) {
        opened.socket.destroy();
        if (!isUsed || this.client.destroyed) throw err;
      }
    }
  }

  private async begin({ method, length, body }: Asked, opened: Opened, headers: HeaderLines, url: URL, kept: Buffer | undefined): Promise<Begun> {
    const { socket, answers, forProxy } = opened;
    pausable(socket);
    if (!kept) pausable(this.client);
    await write(socket, headText(`${method} ${forProxy ? url.origin : ''}${url.pathname}${url.search} HTTP/1.1`, [...headers, ...(forProxy ?? [])]));
    // An answer may come before the whole request was sent.
    let isSent = false;
    const sending = (kept ? write(socket, kept) : sendBody(body, length === 'chunked', socket)).then(() => { isSent = true; });
    sending.catch(() => {});
    for (;;) {
      const [, status, reason = ''] = /^HTTP\/1\.\d (\d{3})(?: (.*))?$/.exec(await answers.line(MAX_HEAD_BYTES)) ?? [];
      if (status === undefined) throw answers.notHttp();
      const answered = await readHeaders(answers);
      if (!status.startsWith('1')) return { status: Number(status), reason, headers: answered, opened, sending, isSent: () => isSent };
    }
  }

  private async handOn({ method }: Asked, plan: Plan, { status, reason, headers, opened, sending, isSent }: Begun, mayStay: boolean): Promise<boolean> {
    const { access, client } = this;
    const { repository, url, rest } = plan;
    const { socket, answers } = opened;
    const isEmpty = method === 'HEAD' || status === 204 || status === 304;
    const size = lengthOfAnswer(headers);
    const coming = isEmpty ? answers.bytes(0) : size === 'chunked' ? chunksOf(answers) : size === undefined ? answers.toTheEnd() : answers.bytes(size);
    const parts = repository && rest === PUSH && status < 300 ? new PushReport({ afterList: false }, () => access.hasPushedTo(repository)).of(coming) : coming;
    const encoding = headerOf(headers, 'content-encoding')?.toLowerCase();
    // Whatever repeats what it was asked with is read before it is handed on.
    const isRead = repository !== undefined && !isEmpty && (plan.isAboutFiles || status >= 400) && (encoding === undefined || encoding in UNPACK);
    let kept = without(headers, [...OF_ONE_CONNECTION, 'content-length', ...(repository ? NOT_FOR_COMMANDS : []), ...(isRead ? ['content-encoding'] : [])]);
    const to = headerOf(headers, 'location');
    if (to !== undefined && URL.canParse(to, url)) {
      const there = new URL(to, url);
      if (/^https?:$/.test(there.protocol)) access.leadsTo(there);
      if (repository) {
        [there.username, there.password] = ['', ''];
        // The same one, only that nobody can listen any more.
        const isSecureNow = repository.protocol === 'http' && there.protocol === 'https:' && url.hostname === there.hostname;
        if ((isSameServer(repository, there) || isSecureNow) && rest !== undefined && there.pathname.endsWith(rest)) {
          access.hasMoved(repository, { protocol: isSecureNow ? 'https' : repository.protocol, host: there.host, path: there.pathname.slice(0, -rest.length) });
        }
        kept = [...without(kept, ['location']), ['location', withOtherName(there.href)]];
      }
    }
    if (repository) kept = kept.map(([name, value]) => [name, access.hide(value)]);
    const stays = mayStay && isSent();
    const begin = (more: HeaderLines): Promise<void> => {
      this.hasBegun = true;
      return write(client, headText(`HTTP/1.1 ${status} ${reason}`, [...kept, ...more, ...(stays ? [] : [['connection', 'close'] as const])]));
    };
    if (isRead) {
      const bytes = await wholeOf(parts);
      const text = (encoding === undefined ? bytes : UNPACK[encoding]!(bytes)).toString();
      const said = Buffer.from(access.hide(plan.isAboutFiles && status < 300 ? withoutSignIns(access, text, plan) : text));
      await begin([['content-length', String(said.length)]]);
      await write(client, said);
    } else {
      const inChunks = !isEmpty && typeof size !== 'number';
      await begin(inChunks ? [['transfer-encoding', 'chunked']] : typeof size === 'number' ? [['content-length', String(size)]] : []);
      if (!isEmpty) await sendBody(parts, inChunks, client);
    }
    this.there = undefined;
    if (isSent() && !client.destroyed && (isEmpty || size !== undefined) && !/\bclose\b/i.test(headerOf(headers, 'connection') ?? '')) {
      const waiting = idle.get(access) ?? new Map<string, Opened[]>();
      idle.set(access, waiting.set(idleName(plan), [...waiting.get(idleName(plan)) ?? [], opened]));
    } else socket.destroy();
    // Who has answered may not want the rest of the request.
    await sending.catch(() => {});
    return stays;
  }
}

/** Answers what the command asks this server for on one connection. */
export async function answerForServer(client: Socket, server: URL | undefined, access: CommandAccess, head?: Head): Promise<void> {
  const asking = new Asking(client, server, access, head);
  const stop = (): void => { client.destroy(); };
  access.signal.addEventListener('abort', stop, { once: true });
  client.on('close', () => access.signal.removeEventListener('abort', stop));
  try {
    while (await asking.answerNext());
    client.end();
  } catch (err) {
    if (err instanceof BadRequest && !client.destroyed) {
      await write(client, headText('HTTP/1.1 400 Error', [['content-length', '0'], ['connection', 'close']]));
      client.end();
    } else {
      client.destroy();
    }
  }
}
