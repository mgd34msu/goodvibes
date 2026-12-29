/*
 * Looks up the names of other computers, for every check of where an address leads.
 *
 * On Linux the system's resolver is asked, which knows every place where names are kept. But each question to it holds a
 * thread, of those that also read files, for as long as a name server is silent. So it gets only a part of them, and when it
 * takes longer than name servers do, those are asked from here as well, which holds no thread.
 */
import { lookup } from 'node:dns/promises';
import { isIP, type LookupFunction } from 'node:net';
import { availableParallelism } from 'node:os';
import { askNameServers, askServers, IPV4_RECORD } from './name-servers.ts';
import { unrefTimer } from './spawn.ts';
import { abortReason, keepRunning, withinLimit } from './within-limit.ts';

export type FoundAddresses = ReadonlyArray<{ readonly address: string }>;

/** Bun has a thread for each processor, and at least two. */
const THREADS = Math.max(2, availableParallelism());
const MOST_THREADS = Math.floor(THREADS / 2);
/** The names of the home network, which only the system knows. No name server is asked for them. */
const ONLY_THE_SYSTEM = /\.(?:local|localhost)\.?$/i;
/** They are found while the name servers of the internet are silent, so they have one more, where another is left for files. */
const MOST_THREADS_AT_HOME = Math.min(MOST_THREADS + 1, THREADS - 1);
/** As long as browsers wait before they try a second way beside the first (RFC 8305). Nothing is given up by it. */
const SECOND_WAY_MS = 250;

interface Question {
  readonly name: string;
  readonly answer: ReturnType<typeof Promise.withResolvers<FoundAddresses>>;
  readonly secondWay: ReturnType<typeof setTimeout>;
  /** Ends the second way when there is an answer, or when nobody waits for one any more. */
  readonly over: AbortController;
  /** Only the system can know it. */
  isAtHome: boolean;
  askers: number;
}

/** The questions that somebody waits for. */
const open = new Map<string, Question>();
/** Those of them that have no thread yet. */
let waiting: Question[] = [];
/** What the system is asked for. A name can be answered the second way, or be wanted by nobody any more, and still hold its thread. */
const withSystem = new Map<string, { readonly answer: Promise<FoundAddresses>; readonly since: number }>();

const isLong = (since: number): boolean => performance.now() - since >= SECOND_WAY_MS;

/** Its errors get the names that Bun's own have. For all that can pass it has a single one, which does not say what it was. */
async function askSystem(name: string): Promise<FoundAddresses> {
  const since = performance.now();
  try {
    return await Bun.dns.lookup(name, { backend: 'libc' });
  } catch (err) {
    if (!(err instanceof Error && 'code' in err && typeof err.code === 'string')) throw err;
    const code = err.code !== 'DNS_ENOTIMP' ? err.code.replace(/^DNS_/, '') : isLong(since) ? 'ETIMEOUT' : 'EAI_AGAIN';
    throw Object.assign(err, { code, message: `getaddrinfo ${code}` });
  }
}

function settle(question: Question, how: () => void): void {
  if (open.get(question.name) !== question) return;
  open.delete(question.name);
  clearTimeout(question.secondWay);
  waiting = waiting.filter((other) => other !== question);
  how();
  question.over.abort();
}

function follow(question: Question, work: Promise<FoundAddresses>, isLast: (err: unknown) => boolean): void {
  work.then(
    (found) => settle(question, () => question.answer.resolve(found)),
    (err: unknown) => { if (isLast(err)) settle(question, () => question.answer.reject(err)); },
  );
}

function nextForSystem(): Question | undefined {
  const atHome = waiting.find(({ isAtHome }) => isAtHome);
  if (atHome && withSystem.size < MOST_THREADS_AT_HOME) return atHome;
  return withSystem.size < MOST_THREADS ? waiting[0] : undefined;
}

function askNext(): void {
  for (let question = nextForSystem(); question; question = nextForSystem()) {
    const { name } = question;
    waiting = waiting.filter((other) => other.name !== name);
    const answer = askSystem(name);
    withSystem.set(name, { answer, since: performance.now() });
    follow(question, answer, () => true);
    const free = (): void => {
      withSystem.delete(name);
      askNext();
    };
    answer.then(free, free);
  }
}

/** A short name that no name server knows can be the one of this computer, or of another one at home. */
const isUnknownOutside = (name: string, err: unknown): boolean =>
  !name.includes('.') && err instanceof Error && 'code' in err && err.code === 'ENOTFOUND';

function askSecondWay(question: Question): void {
  if (question.isAtHome) return;
  follow(question, askNameServers(question.name, question.over.signal), (err) => {
    question.isAtHome = waiting.includes(question) && isUnknownOutside(question.name, err);
    askNext();
    // The system may still find what the name servers did not say here.
    return !question.isAtHome && !withSystem.has(question.name);
  });
}

function ask(name: string): Question {
  const question: Question = {
    name,
    answer: Promise.withResolvers<FoundAddresses>(),
    secondWay: setTimeout(() => askSecondWay(question), SECOND_WAY_MS),
    over: new AbortController(),
    isAtHome: ONLY_THE_SYSTEM.test(name),
    askers: 0,
  };
  unrefTimer(question.secondWay);
  open.set(name, question);
  const asked = withSystem.get(name);
  if (asked) follow(question, asked.answer, () => true);
  else waiting.push(question);
  askNext();
  // It is known by now that the first way takes long.
  if (asked ? isLong(asked.since) : waiting.includes(question) && [...withSystem.values()].every(({ since }) => isLong(since))) {
    clearTimeout(question.secondWay);
    askSecondWay(question);
  }
  return question;
}

/** All addresses of a name. Who asks for the same one at the same time gets the same answer. `signal` ends the waiting at once. */
export async function lookUpName(name: string, signal?: AbortSignal): Promise<FoundAddresses> {
  if (signal?.aborted) throw abortReason(signal);
  if (process.platform !== 'linux') return withinLimit(lookup(name, { all: true }), signal);
  const question = open.get(name) ?? ask(name);
  question.askers += 1;
  try {
    return await withinLimit(question.answer.promise, signal);
  } finally {
    question.askers -= 1;
    // Nobody wants to know any more.
    if (question.askers === 0) settle(question, () => {});
  }
}

/**
 * For connections of `net` and `tls` to a name. Without it Bun asks the name servers itself, the ones of the network in which
 * this program was started, and goes in a circle when nothing listens there, see `name-servers.ts`.
 */
export const lookUpForSocket: LookupFunction = (name, { all }, tell) => {
  lookUpName(name).then((found) => {
    const addresses = found.map(({ address }) => ({ address, family: isIP(address) }));
    const [first] = addresses;
    if (!first) tell(Object.assign(new Error('getaddrinfo ENODATA'), { code: 'ENODATA', syscall: 'getaddrinfo' }), '');
    else if (all) tell(null, addresses);
    else tell(null, first.address, first.family);
  }, (err: Error) => tell(err, ''));
};

const ASK_FOR_NEW_NAME_MS = 500;
/** So long each name server of the domain is waited for. */
const NAME_SERVER_MS = 2_000;

/**
 * Waits until the name servers of a domain know a name that was just made there. Whoever asks for it before that is told
 * that there is none, and is not told anything else for up to half an hour. If they can't be asked from here, or not after
 * `mostMs`, nothing more is waited for.
 */
export async function untilNameIsKnown(name: string, nameServers: readonly string[], mostMs: number): Promise<void> {
  const found = await Promise.all(nameServers.map((server) => lookUpName(server).catch((): FoundAddresses => [])));
  const servers = found.flat().map(({ address }) => address);
  if (servers.length === 0) return;
  const timeIsOver = AbortSignal.timeout(mostMs);
  keepRunning(timeIsOver);
  const isUnknown = (addresses: readonly string[]): boolean => addresses.length === 0;
  while (!timeIsOver.aborted && await askServers(servers, name, [IPV4_RECORD], NAME_SERVER_MS, timeIsOver).then(isUnknown, () => false)) {
    await new Promise((resolve) => { setTimeout(resolve, ASK_FOR_NEW_NAME_MS); });
  }
}
