import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import { resolve } from 'node:path';
import { lockLimitsOf, NO_LIMIT, setLockLimits } from './lock-limit.ts';
import { darwinProcess, type LoopbackTcpSocketRecord } from './loopback-peer.ts';
import { realPath } from './paths.ts';

/**
 * Tells the user's own programs from everything the service has started: commands, outside programs, extensions, the agent's
 * browser, and whatever these start.
 *
 * On Linux the service marks itself before it starts anything, with the limit for file locks (see "lock-limit.ts") that nobody
 * but the administrator may raise. So the mark also stays through a restart of the service.
 * On macOS the system itself numbers the jobs it starts, and everything a job starts keeps the number.
 */

/** Far above any limit someone has set, and each folder with data has its own numbers below. */
const HIGHEST_MARK = 2n ** 62n;
const FOLDERS = 2n ** 32n;

/** Everything that is started carries the mark. `around` is the mark that this process was itself started with. */
export interface Marking {
  readonly around: bigint | null;
}

let marking: Marking | null = null;

/** `null` while what is started carries no mark. */
export function currentMarking(): Marking | null {
  return marking;
}

/** The limit that a process and all below it can't raise. `null` when there is none, `undefined` when it can't be read. */
function lockLimit(pid: number): bigint | null | undefined {
  const highest = lockLimitsOf(pid)?.highest;
  return highest === NO_LIMIT ? null : highest;
}

/** Marks this process, and with it all it starts from now on. Done again for the same folder it changes nothing. */
export function markWhatIsStarted(dataDir: string): void {
  if (process.platform !== 'linux') return;
  const limits = lockLimitsOf(process.pid);
  if (!limits) return;
  const around = limits.highest === NO_LIMIT ? null : limits.highest;
  const place = existsSync(dataDir) ? realPath(dataDir) : resolve(dataDir);
  const folder = BigInt(createHash('sha256').update(place).digest().readUInt32LE());
  if (around !== null && around % FOLDERS === folder) {
    // The service before started this one, as after an update.
    marking ??= { around: null };
    return;
  }
  const below = around === null || around > HIGHEST_MARK ? HIGHEST_MARK : around;
  const mark = (below / FOLDERS - 1n) * FOLDERS + folder;
  if (mark < 0n) return;
  // What it has as its own may be the number of the command that has started it (see `startWithNumber`).
  setLockLimits({ own: limits.own < mark ? limits.own : mark, highest: mark });
  if (lockLimit(process.pid) === mark) marking = { around };
}

export interface ProcessFacts {
  readonly parent: number;
  /** The process that began its session. */
  readonly session: number;
  /** macOS: the job it belongs to. */
  readonly job?: bigint | undefined;
}

export type ProcessLookup = (pid: number) => ProcessFacts | null;

function linuxProcess(pid: number): ProcessFacts | null {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const [, parent, , session] = stat.slice(stat.lastIndexOf(')') + 2).split(' ').map(Number);
    if (!Number.isInteger(parent) || !Number.isInteger(session)) return null;
    return { parent: parent!, session: session! };
  } catch {
    return null;
  }
}

/** One of `of` parts of all processes. Several threads together go through all of them in a fraction of the time. */
export interface Part {
  readonly at: number;
  readonly of: number;
}

/**
 * For each of the sockets every process of this user that has it open, those it can't look into, and how many processes there are.
 * The part goes by the number of the process, so that each belongs to one, whichever moment a thread lists them.
 */
function linuxHolders(inodes: ReadonlySet<string>, part: Part): {
  readonly holders: ReadonlyMap<string, ReadonlySet<number>>;
  readonly closed: readonly number[];
  readonly processes: number;
} {
  const holders = new Map([...inodes].map((inode) => [inode, new Set<number>()]));
  const closed: number[] = [];
  const pids = readdirSync('/proc').filter((name) => /^\d+$/.test(name));
  for (const pid of holders.size === 0 ? [] : pids) {
    if (Number(pid) % part.of !== part.at) continue;
    let files: string[];
    try {
      files = readdirSync(`/proc/${pid}/fd`);
    } catch {
      closed.push(Number(pid));
      continue;
    }
    for (const file of files) {
      let target: string;
      try {
        target = readlinkSync(`/proc/${pid}/fd/${file}`);
      } catch {
        continue;
      }
      if (target.startsWith('socket:[')) holders.get(target.slice(8, -1))?.add(Number(pid));
    }
  }
  return { holders, closed, processes: pids.length };
}

/** Which of the user's processes don't show what they have open. */
export interface Hidden {
  /** One of the SSH service, through which a browser on another computer comes in. It was the administrator's at first, so the system hides it. */
  readonly isSshThere: boolean;
  /** One that the service has started. */
  readonly isOwnThere: boolean;
}

const NOTHING_HIDDEN: Hidden = { isSshThere: false, isOwnThere: false };
const SSH_SERVICE_RE = /^Name:\t(?:sshd|sshd-session)$/m;

function hiddenAmong(closed: readonly number[], isUsers: (pid: number) => boolean): Hidden {
  const usersRe = new RegExp(`^Uid:.*\\t${process.getuid?.() ?? -1}(?:\\t|$)`, 'm');
  let { isSshThere, isOwnThere } = NOTHING_HIDDEN;
  for (const pid of closed) {
    let status: string;
    try {
      status = readFileSync(`/proc/${pid}/status`, 'utf8');
    } catch {
      continue;
    }
    if (!usersRe.test(status)) continue;
    if (!isUsers(pid)) isOwnThere = true;
    else if (SSH_SERVICE_RE.test(status)) isSshThere = true;
  }
  return { isSshThere, isOwnThere };
}

/** The process and those above it, as far as the system shows them. */
function withParents(pid: number, about: ProcessLookup): Map<number, ProcessFacts> {
  const line = new Map<number, ProcessFacts>();
  let at = pid;
  while (at > 1 && !line.has(at)) {
    const facts = about(at);
    if (!facts) break;
    line.set(at, facts);
    at = facts.parent;
  }
  return line;
}

export interface HeldConnection {
  /** What the system shows of the other end. */
  readonly sockets: readonly LoopbackTcpSocketRecord[];
  /** The first process of every terminal that the user has open in GoodVibes. */
  readonly terminals: readonly number[];
}

/** Who holds the other end of a connection: only programs of the user, also or only others, or nobody that could be found. */
export type Holder = 'users' | 'others' | 'none';

export interface HolderOptions {
  readonly marking: Marking | null;
  /** The processes to go through, if not all. */
  readonly part?: Part | undefined;
  /** The process of the service. */
  readonly service?: number | undefined;
  /** Stands in for macOS in tests. */
  readonly darwinProcess?: ProcessLookup | undefined;
}

function isUsersOnLinux(pid: number, line: ReadonlyMap<number, ProcessFacts>, isInTerminal: boolean, service: number, marking: Marking | null): boolean {
  // Where nothing can be marked, as in some containers, only the parents tell.
  if (!marking) return isInTerminal || !line.has(service);
  const limit = lockLimit(pid);
  if (limit === undefined) return false;
  if (isInTerminal) return limit === lockLimit(service);
  return limit === null || limit === marking.around;
}

function isUsersOnDarwin(line: ReadonlyMap<number, ProcessFacts>, isInTerminal: boolean, service: number, about: ProcessLookup): boolean {
  if (isInTerminal) return true;
  if (line.has(service)) return false;
  const [top, facts] = [...line].at(-1)!;
  const servicesLine = [...withParents(service, about)];
  const job = servicesLine[0]?.[1].job;
  if (facts.job === undefined || job === undefined) return true;
  // In the service's own job is what it has started and what has lost its parents, but also the app that started the service.
  return facts.job !== job || servicesLine.at(-1)?.[0] === top;
}

const isOnDarwin = (options: HolderOptions): boolean => options.darwinProcess !== undefined || process.platform === 'darwin';

/** Programs of the user are not the service, and nothing it has started. */
function isUsersProgram(pid: number, terminals: readonly number[], options: HolderOptions): boolean {
  const service = options.service ?? process.pid;
  if (pid === service) return false;
  const isDarwin = isOnDarwin(options);
  const about = isDarwin ? options.darwinProcess ?? darwinProcess : linuxProcess;
  const line = withParents(pid, about);
  if (line.size === 0) return false;
  const isInTerminal = [...line].some(([at, { session }]) => terminals.includes(at) || terminals.includes(session));
  return isDarwin ? isUsersOnDarwin(line, isInTerminal, service, about) : isUsersOnLinux(pid, line, isInTerminal, service, options.marking);
}

/**
 * For each connection who holds its other end. It goes through the processes once, however many connections there are.
 * Linux: also how many processes there are, and which can't be looked into when nobody was found for one of the connections.
 */
export function holdersOf(connections: readonly HeldConnection[], options: HolderOptions): {
  readonly holders: Holder[];
  readonly processes: number;
  readonly hidden: Hidden;
} {
  const whose = (pids: ReadonlySet<number>, terminals: readonly number[]): Holder => {
    if (pids.size === 0) return 'none';
    return [...pids].every((pid) => isUsersProgram(pid, terminals, options)) ? 'users' : 'others';
  };
  if (isOnDarwin(options)) {
    const holders = connections.map(({ sockets, terminals }) => whose(new Set(sockets.flatMap(({ ownerPid }) => ownerPid ?? [])), terminals));
    return { holders, processes: 0, hidden: NOTHING_HIDDEN };
  }
  const asked = connections.map(({ sockets, terminals }) => ({ inodes: sockets.flatMap(({ inode }) => inode ?? []), terminals }));
  const { holders: pids, closed, processes } = linuxHolders(new Set(asked.flatMap(({ inodes }) => inodes)), options.part ?? { at: 0, of: 1 });
  const holders = asked.map(({ inodes, terminals }) => whose(new Set(inodes.flatMap((inode) => [...pids.get(inode) ?? []])), terminals));
  const unfound = asked.find(({ inodes }, i) => inodes.length > 0 && holders[i] === 'none');
  return { holders, processes, hidden: unfound ? hiddenAmong(closed, (pid) => isUsersProgram(pid, unfound.terminals, options)) : NOTHING_HIDDEN };
}
