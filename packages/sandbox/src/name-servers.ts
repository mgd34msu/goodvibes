/*
 * Asks the name servers of this computer for the addresses of a name, as the system does it, but without a thread that waits.
 *
 * Bun can ask them as well. But it takes no note of it when nothing listens at a name server: it goes in a circle until the
 * time for this server is over, one round after the other. That keeps a core busy for up to a minute, also when another
 * name server has long answered. A socket of one's own hears of the refusal at once.
 */
import { randomInt } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import { connect, isIP } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';
import { abortReason } from './abortable-wait.ts';

const PORT = 53;
/** The numbers of the records that hold an address of IPv4 and of IPv6. */
export const IPV4_RECORD = 1;
const IPV6_RECORD = 28;

/** As long as Bun waits before it asks once more, and the next name server too. The first one can still answer. */
const ASK_AGAIN_MS = 2_000;

/** They said nothing the last time. The next one is not kept waiting for them, but they are asked, since they can be back. */
const silent = new Set<string>();

/** As the errors of the system's resolver are named in `askSystem`. */
const failed = (code: 'ENOTFOUND' | 'ETIMEOUT' | 'EAI_AGAIN'): Error => Object.assign(new Error(`getaddrinfo ${code}`), { code, syscall: 'getaddrinfo' });

interface Settings {
  readonly servers: readonly string[];
  /** The domains in which a short name is looked for. */
  readonly domains: readonly string[];
  /** From so many dots on, a name is first asked for as it is. */
  readonly dots: number;
  /** How long the system waits for one name server. */
  readonly mostMs: number;
}

/** They change with the network, so they are read each time. */
function readSettings(): Settings {
  let text = '';
  try {
    text = readFileSync('/etc/resolv.conf', 'utf8');
  } catch {
    // Without the file, the system asks this computer.
  }
  const lines = text.split('\n').map((line) => line.trim().split(/\s+/));
  const servers = lines.flatMap(([word, address = '']) => (word === 'nameserver' && isIP(address) ? [address] : []));
  const search = lines.findLast(([word]) => word === 'search' || word === 'domain')?.slice(1) ?? [hostname().split('.').slice(1).join('.')];
  const options = lines.flatMap(([word, ...all]) => (word === 'options' ? all : []));
  const option = (name: string, usual: number): number => {
    const value = options.findLast((one) => one.startsWith(`${name}:`))?.slice(name.length + 1) ?? '';
    return /^\d+$/.test(value) ? Number(value) : usual;
  };
  return {
    servers: servers.length > 0 ? servers : ['127.0.0.1'],
    domains: search.map((domain) => domain.replace(/\.$/, '')).filter((domain) => domain !== ''),
    dots: option('ndots', 1),
    mostMs: Math.max(option('timeout', 5), 1) * Math.max(option('attempts', 2), 1) * 1_000,
  };
}

/** In lower case. It can hold a hundred thousand names, as a list of advertisers does. */
let hostsFile: { readonly changed: number; readonly text: string } | undefined;

function inHostsFile(name: string): readonly string[] {
  try {
    const { mtimeMs: changed } = statSync('/etc/hosts');
    if (hostsFile?.changed !== changed) hostsFile = { changed, text: readFileSync('/etc/hosts', 'utf8').toLowerCase() };
  } catch {
    return [];
  }
  const { text } = hostsFile;
  const found: string[] = [];
  for (let at = text.indexOf(name), end = 0; at >= 0; at = text.indexOf(name, end)) {
    const lineEnd = text.indexOf('\n', at);
    end = lineEnd < 0 ? text.length : lineEnd;
    const [address = '', ...names] = text.slice(text.lastIndexOf('\n', at) + 1, end).replace(/#.*/, '').trim().split(/\s+/);
    // The system takes none with the name of a network card either.
    if (names.includes(name) && isIP(address) && !address.includes('%')) found.push(address);
  }
  return found;
}

/** Undefined for what can't be the name of a computer. */
function queryFor(name: string, record: number): Uint8Array | undefined {
  const parts = name.split('.');
  if (name.length > 253 || !/^[\x21-\x7e]+$/.test(name) || parts.some(({ length }) => length === 0 || length > 63)) return undefined;
  const id = randomInt(0x10000);
  return Uint8Array.from([
    id >> 8, id & 255, /* look further if it doesn't know */ 1, 0, /* one question */ 0, 1, 0, 0, 0, 0, 0, 0,
    ...parts.flatMap((part) => [part.length, ...Buffer.from(part)]), 0, 0, record, /* of the internet */ 0, 1,
  ]);
}

const HEADER_BYTES = 12;
const lettersOf = (bytes: Uint8Array): string => Buffer.from(bytes).toString('latin1').toLowerCase();

/** Whether this is meant as the answer to `query`, and not to another one, or made up by somebody who didn't get to see it. */
function isAnswerTo(query: Uint8Array, reply: Uint8Array): boolean {
  if (reply.length < HEADER_BYTES || reply[0] !== query[0] || reply[1] !== query[1] || (reply[2]! & 0x80) === 0) return false;
  // Who did not understand the question can leave it out.
  const isWithoutQuestion = reply[4] === 0 && reply[5] === 0;
  return isWithoutQuestion ? (reply[3]! & 15) !== 0 : lettersOf(reply.subarray(HEADER_BYTES, query.length)) === lettersOf(query.subarray(HEADER_BYTES));
}

function addressOf(bytes: Uint8Array): string {
  if (bytes.length === 4) return bytes.join('.');
  if (bytes.subarray(0, 12).every((byte, at) => byte === (at < 10 ? 0 : 0xff))) return `::ffff:${bytes.subarray(12).join('.')}`;
  const parts = Array.from({ length: 8 }, (_, at) => Buffer.from(bytes.subarray(at * 2, at * 2 + 2)).toString('hex'));
  return new URL(`http://[${parts.join(':')}]`).hostname.slice(1, -1);
}

/** None when there is no such name. Undefined when the name server could not say it. */
function addressesIn(query: Uint8Array, reply: Uint8Array): readonly string[] | undefined {
  const outcome = reply[3]! & 15;
  if (outcome === 3) return [];
  if (outcome !== 0) return undefined;
  const view = new DataView(reply.buffer, reply.byteOffset, reply.length);
  const record = query.at(-3);
  const found: string[] = [];
  try {
    let at = query.length;
    for (let left = view.getUint16(6); left > 0; left -= 1) {
      // The name again, in parts, or where it stood before.
      while (view.getUint8(at) !== 0 && view.getUint8(at) < 0xc0) at += 1 + view.getUint8(at);
      at += view.getUint8(at) === 0 ? 1 : 2;
      const [kind, length] = [view.getUint16(at), view.getUint16(at + 8)];
      at += 10;
      const data = reply.subarray(at, at + length);
      if (kind === record && data.length === (kind === IPV4_RECORD ? 4 : 16)) found.push(addressOf(data));
      at += length;
    }
  } catch (err) {
    // It ends before it says all.
    if (err instanceof RangeError) return undefined;
    throw err;
  }
  return found;
}

/** An answer that is too long for a datagram is cut off, and comes whole over a connection. */
async function askOverConnection(server: string, query: Uint8Array, over: AbortSignal): Promise<Uint8Array> {
  const { promise, resolve, reject } = Promise.withResolvers<Uint8Array>();
  const socket = connect({ host: server, port: PORT });
  const stop = (): void => reject(abortReason(over));
  if (over.aborted) stop();
  else over.addEventListener('abort', stop, { once: true });
  let got = Buffer.alloc(0);
  socket.on('connect', () => socket.write(Uint8Array.from([query.length >> 8, query.length & 255, ...query])));
  socket.on('data', (part: Buffer) => {
    got = Buffer.concat([got, part]);
    const end = got.length < 2 ? Infinity : 2 + got.readUInt16BE(0);
    if (got.length >= end) resolve(got.subarray(2, end));
  });
  socket.on('error', reject);
  socket.on('close', () => reject(failed('EAI_AGAIN')));
  try {
    return await promise;
  } finally {
    over.removeEventListener('abort', stop);
    socket.destroy();
  }
}

/**
 * What one name server says to all `queries`. It fails at once when nothing listens there, or when the server can't help,
 * and after `mostMs` when it says nothing. `askNext` is called when it is time to ask another one beside it.
 */
async function askServer(server: string, queries: readonly Uint8Array[], mostMs: number, over: AbortSignal, askNext: () => void): Promise<readonly string[]> {
  const { promise, resolve, reject } = Promise.withResolvers<readonly string[]>();
  const open = new Set(queries);
  const answers: (readonly string[])[] = [];
  let refusals = 0;
  let isNoName = false;
  const cannotHelp = (): void => reject(failed('EAI_AGAIN'));
  const settle = (): void => {
    if (answers.length + refusals < queries.length) return;
    const found = answers.flat();
    if (refusals === 0 || isNoName || found.length > 0) resolve(found);
    else cannotHelp();
  };
  /** Some name servers refuse every question about IPv6, and still know the other address. */
  const refuse = (): void => {
    refusals += 1;
    askNext();
    settle();
  };
  const take = (query: Uint8Array, reply: Uint8Array): void => {
    const found = isAnswerTo(query, reply) ? addressesIn(query, reply) : undefined;
    if (!found) return refuse();
    // A name that isn't there has no other address either. About IPv6, some say that of names they know well.
    isNoName ||= query.at(-3) === IPV4_RECORD && (reply[3]! & 15) === 3;
    answers.push(found);
    settle();
  };
  const socket = await Bun.udpSocket({
    hostname: isIP(server) === 6 ? '::' : '0.0.0.0',
    connect: { hostname: server, port: PORT },
    socket: {
      data: (_socket, reply) => {
        silent.delete(server);
        const query = [...open].find((one) => isAnswerTo(one, reply));
        if (!query) return;
        open.delete(query);
        const isCutOff = (reply[2]! & 2) !== 0;
        if (isCutOff) askOverConnection(server, query, over).then((whole) => take(query, whole), refuse);
        else take(query, reply);
      },
      error: cannotHelp,
    },
  }).catch(() => { throw failed('EAI_AGAIN'); });
  const send = (): void => {
    try {
      for (const query of open) socket.send(query);
    } catch {
      cannotHelp();
    }
  };
  const againMs = Math.min(ASK_AGAIN_MS, mostMs / 2);
  let waitedMs = 0;
  const timer = setInterval(() => {
    waitedMs += againMs;
    if (open.size === queries.length) silent.add(server);
    askNext();
    const found = answers.flat();
    // It was asked twice for the addresses of the other kind, and says nothing to that.
    if ((isNoName || found.length > 0) && waitedMs > againMs) resolve(found);
    else if (waitedMs >= mostMs) reject(failed('ETIMEOUT'));
    else send();
  }, againMs);
  const stop = (): void => reject(abortReason(over));
  if (over.aborted) stop();
  else over.addEventListener('abort', stop, { once: true });
  try {
    send();
    return await promise;
  } finally {
    clearInterval(timer);
    over.removeEventListener('abort', stop);
    socket.close();
  }
}

/**
 * The addresses that `servers` have for a name, and none when there is no such name. They are asked in their order: the next
 * one when the one before it can't help, or has said nothing for a while. The first that knows it counts. Each has `mostMs`.
 */
export async function askServers(servers: readonly string[], name: string, records: readonly number[], mostMs: number, stop: AbortSignal): Promise<readonly string[]> {
  const queries = records.flatMap((record) => queryFor(name, record) ?? []);
  if (queries.length === 0) return [];
  const { promise, resolve, reject } = Promise.withResolvers<readonly string[]>();
  const isAnswered = new AbortController();
  const over = AbortSignal.any([stop, isAnswered.signal]);
  let failures = 0;
  let isSilent = false;
  const askFrom = (nth: number): void => {
    const server = servers[nth];
    if (server === undefined) return;
    let isNextAsked = false;
    const askNext = (): void => {
      if (isNextAsked || over.aborted) return;
      isNextAsked = true;
      askFrom(nth + 1);
    };
    askServer(server, queries, mostMs, over, askNext).then(resolve, (err: Error & { readonly code?: string }) => {
      failures += 1;
      isSilent ||= err.code === 'ETIMEOUT';
      if (stop.aborted) reject(abortReason(stop));
      else if (failures === servers.length) reject(failed(isSilent ? 'ETIMEOUT' : 'EAI_AGAIN'));
      else askNext();
    });
    if (silent.has(server)) askNext();
  };
  askFrom(0);
  try {
    return await promise;
  } finally {
    isAnswered.abort();
  }
}

/** Those of the internet come first in IPv6 where this computer has it, and else those in IPv4, as in the lists of the system. */
function inOrder(addresses: readonly string[]): readonly string[] {
  const isOfInternet = (address: string): boolean => /^[23][0-9a-f]{3}:/i.test(address);
  const hasIt = Object.values(networkInterfaces()).some((all) => all?.some(({ address }) => isOfInternet(address)));
  const rank = (address: string): number => (hasIt && isOfInternet(address) ? 0 : isIP(address) === 4 ? 1 : 2);
  return addresses.toSorted((a, b) => rank(a) - rank(b));
}

/** All addresses of a name, as the settings of this computer have it. `over` ends it when nobody waits for them any more. */
export async function askNameServers(given: string, over: AbortSignal): Promise<readonly { readonly address: string }[]> {
  const name = given.toLowerCase().replace(/\.$/, '');
  const asObjects = (addresses: readonly string[]): readonly { readonly address: string }[] => addresses.map((address) => ({ address }));
  if (isIP(name)) return asObjects([name]);
  if (!queryFor(name, IPV4_RECORD)) throw failed('ENOTFOUND');
  const written = inHostsFile(name);
  if (written.length > 0) return asObjects(inOrder(written));
  if (name === 'localhost') return asObjects(['::1', '127.0.0.1']);
  const { servers, domains, dots, mostMs } = readSettings();
  const longer = given.endsWith('.') ? [] : domains.map((domain) => `${name}.${domain}`);
  let refusal: unknown;
  for (const one of name.split('.').length > dots ? [name, ...longer] : [...longer, name]) {
    try {
      const found = await askServers(servers, one, [IPV4_RECORD, IPV6_RECORD], mostMs, over);
      if (found.length > 0) return asObjects(inOrder(found));
    } catch (err) {
      // They can still know the next one, and the system asks for it too.
      if (!(err instanceof Error && 'code' in err && err.code === 'EAI_AGAIN')) throw err;
      refusal ??= err;
    }
  }
  throw refusal ?? failed('ENOTFOUND');
}
