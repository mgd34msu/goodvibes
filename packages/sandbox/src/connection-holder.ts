import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { dlopen, FFIType } from 'bun:ffi';
import { LIBRARIES } from './connection-checks.ts';
import { darwinOpenFiles, darwinProcess, type LoopbackTcpSocketRecord } from './loopback-peer.ts';

/**
 * Tells the user's own programs from everything the service has started: commands, outside programs, extensions, the agent's
 * browser, and whatever these start.
 *
 * On Linux the service marks itself before it starts anything. There is a limit for file locks that the system hands on from
 * each process to all it starts and that nothing heeds since version 2.4.25. Anyone may lower it, but only the administrator may raise
 * it. So the mark stays through a new session, an emptied environment, a parent that has ended and a restart of the service.
 * On macOS the system itself numbers the jobs it starts, and everything a job starts keeps the number.
 */

const RLIMIT_LOCKS = 10;
/** Far above any limit someone has set, and each folder with data has its own numbers below. */
const HIGHEST_MARK = 2n ** 62n;
const FOLDERS = 2n ** 32n;

/** Programs that let someone in over SSH. What runs below them may have come from a command that connects to this computer itself. */
const SSH_SERVICES = /^(?:sshd|sshd-session|sshd-auth|dropbear)$/;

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
  try {
    const limit = /^Max file locks +\S+ +(\S+)/m.exec(readFileSync(`/proc/${pid}/limits`, 'utf8'))?.[1];
    if (limit === undefined) return undefined;
    return limit === 'unlimited' ? null : BigInt(limit);
  } catch {
    return undefined;
  }
}

function setLockLimit(limit: bigint): void {
  for (const library of LIBRARIES) {
    try {
      const { symbols } = dlopen(library, { setrlimit: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 } });
      symbols.setrlimit(RLIMIT_LOCKS, new BigUint64Array([limit, limit]));
      return;
    } catch {
      // Not the library of this system.
    }
  }
}

/** Marks this process, and with it all it starts from now on. Done again for the same folder it changes nothing. */
export function markWhatIsStarted(dataDir: string): void {
  if (process.platform !== 'linux') return;
  const around = lockLimit(process.pid);
  if (around === undefined) return;
  const place = existsSync(dataDir) ? realpathSync(dataDir) : resolve(dataDir);
  const folder = BigInt(createHash('sha256').update(place).digest().readUInt32LE());
  if (around !== null && around % FOLDERS === folder) {
    // The service before started this one, as after an update.
    marking ??= { around: null };
    return;
  }
  const below = around === null || around > HIGHEST_MARK ? HIGHEST_MARK : around;
  const mark = (below / FOLDERS - 1n) * FOLDERS + folder;
  if (mark < 0n) return;
  setLockLimit(mark);
  if (lockLimit(process.pid) === mark) marking = { around };
}

export interface ProcessFacts {
  readonly name: string;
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
    const nameEnd = stat.lastIndexOf(')');
    const [, parent, , session] = stat.slice(nameEnd + 2).split(' ').map(Number);
    if (!Number.isInteger(parent) || !Number.isInteger(session)) return null;
    return { name: stat.slice(stat.indexOf('(') + 1, nameEnd), parent: parent!, session: session! };
  } catch {
    return null;
  }
}

/** One of `of` parts of all processes. Several threads together go through all of them in a fraction of the time. */
export interface Part {
  readonly at: number;
  readonly of: number;
}

const WHOLE: Part = { at: 0, of: 1 };

const linuxProcesses = (): string[] => readdirSync('/proc').filter((name) => /^\d+$/.test(name));

/**
 * Goes through all that these processes have open. What it can't look into doesn't count. The part goes by the number of the
 * process, so that each belongs to one, whichever moment a thread lists them.
 */
function eachLinuxFile(pids: readonly string[], part: Part, take: (pid: number, target: string) => void): void {
  for (const pid of pids) {
    if (Number(pid) % part.of !== part.at) continue;
    let files: string[];
    try {
      files = readdirSync(`/proc/${pid}/fd`);
    } catch {
      continue;
    }
    for (const file of files) {
      let target: string;
      try {
        target = readlinkSync(`/proc/${pid}/fd/${file}`);
      } catch {
        continue;
      }
      take(Number(pid), target);
    }
  }
}

/** For each of the sockets every process of this user that has it open, and how many processes there are. */
function linuxHolders(inodes: ReadonlySet<string>, part: Part): { readonly holders: ReadonlyMap<string, ReadonlySet<number>>; readonly processes: number } {
  const holders = new Map([...inodes].map((inode) => [inode, new Set<number>()]));
  const pids = linuxProcesses();
  eachLinuxFile(holders.size === 0 ? [] : pids, part, (pid, target) => {
    if (target.startsWith('socket:[')) holders.get(target.slice(8, -1))?.add(pid);
  });
  return { holders, processes: pids.length };
}

/** Whether a login over SSH started it, even when its parents have ended: it stays in the group of the login or of the SSH service. */
function isOfSshLogin(pid: number): boolean {
  try {
    const group = readFileSync(`/proc/${pid}/cgroup`, 'utf8');
    if (/[/.](?:sshd?|dropbear)(?:@[^/\n]*)?(?:\.service)?(?:\/|$)/m.test(group)) return true;
    const login = /\/session-(\w+)\.scope/.exec(group)?.[1];
    return login !== undefined && /^SERVICE=(?:sshd|dropbear)$/m.test(readFileSync(`/run/systemd/sessions/${login}`, 'utf8'));
  } catch {
    return false;
  }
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

function isUsersOnLinux(
  pid: number,
  line: ReadonlyMap<number, ProcessFacts>,
  isInTerminal: boolean,
  service: number,
  marking: Marking | null,
): boolean {
  const limit = lockLimit(pid);
  if (!marking || limit === undefined) return false;
  if (isInTerminal) return limit === lockLimit(service);
  if (limit !== null && limit !== marking.around) return false;
  return ![...line.values()].some(({ name }) => SSH_SERVICES.test(name)) && !isOfSshLogin(pid);
}

function isUsersOnDarwin(line: ReadonlyMap<number, ProcessFacts>, isInTerminal: boolean, service: number, about: ProcessLookup): boolean {
  if (isInTerminal) return true;
  if (line.has(service) || [...line.values()].some(({ name }) => SSH_SERVICES.test(name))) return false;
  const [top, facts] = [...line].at(-1)!;
  const servicesLine = [...withParents(service, about)];
  const job = servicesLine[0]?.[1].job;
  if (facts.job === undefined || job === undefined) return false;
  // In the service's own job is what it has started and what has lost its parents, but also the app that started the service.
  return facts.job !== job || servicesLine.at(-1)?.[0] === top;
}

const isOnDarwin = (options: HolderOptions): boolean => options.darwinProcess !== undefined || process.platform === 'darwin';

/** Programs of the user are not the service, nothing it has started, and nothing that came in over SSH. */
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

/** The files with such a name that programs of the user have open. */
export function openInUsersPrograms(pattern: RegExp, terminals: readonly number[], options: HolderOptions): string[] {
  const found: Array<{ readonly pid: number; readonly path: string }> = [];
  if (isOnDarwin(options)) found.push(...darwinOpenFiles(pattern));
  else {
    eachLinuxFile(linuxProcesses(), options.part ?? WHOLE, (pid, path) => {
      if (pattern.test(path)) found.push({ pid, path });
    });
  }
  return [...new Set(found.filter(({ pid }) => isUsersProgram(pid, terminals, options)).map(({ path }) => path))];
}

/**
 * For each connection who holds its other end. It goes through the processes once, however many connections there are.
 * Linux: also how many processes there are.
 */
export function holdersOf(connections: readonly HeldConnection[], options: HolderOptions): { readonly holders: Holder[]; readonly processes: number } {
  const whose = (pids: ReadonlySet<number>, terminals: readonly number[]): Holder => {
    if (pids.size === 0) return 'none';
    return [...pids].every((pid) => isUsersProgram(pid, terminals, options)) ? 'users' : 'others';
  };
  if (isOnDarwin(options)) {
    return { holders: connections.map(({ sockets, terminals }) => whose(new Set(sockets.flatMap(({ ownerPid }) => ownerPid ?? [])), terminals)), processes: 0 };
  }
  const asked = connections.map(({ sockets, terminals }) => ({ inodes: sockets.flatMap(({ inode }) => inode ?? []), terminals }));
  const { holders, processes } = linuxHolders(new Set(asked.flatMap(({ inodes }) => inodes)), options.part ?? WHOLE);
  return {
    holders: asked.map(({ inodes, terminals }) => whose(new Set(inodes.flatMap((inode) => [...holders.get(inode) ?? []])), terminals)),
    processes,
  };
}
