/**
 * What the system says about this user's processes: who started them, when, and with which variables.
 * Read when it is needed, never followed. Linux and macOS only.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { openFileOf } from './mac-orphan-record.ts';
import { lockLimitsOf, NO_LIMIT, numberOf } from './lock-limit.ts';
import { doubtfulOf, familiesOf, isFamilyKnown, noteFollowed } from './mac-process-tree.ts';
import { childrenOnMac, sessionOnMac } from './mac-processes.ts';
import { HELPER } from './mount-helper.ts';
import { openFileIn } from './mac-process-marker.ts';
import { ensurePrivateSafeTmpCwd } from './paths.ts';
import { STUCK_AFTER_MS } from './stall-detection.ts';
import { runContained } from './spawn.ts';

/** Linux counts the start of a process in hundredths of a second. */
const TICK_MS = 10;

export interface SeenProcess {
  readonly pid: number;
  readonly parentPid: number;
  readonly groupId: number;
  readonly sessionId?: number | undefined;
  /** What is typed in its terminal goes to it. A shell puts what it runs behind that with `&`. */
  readonly isInFront: boolean;
  /** With the number, this names one process: a later one that gets the number has another. */
  readonly startTime: string;
  readonly startedAt: number;
  /** The variables it was started with, `NAME=value`; on macOS its command line stands before them. */
  readonly variables: string;
}

export const canReadProcesses = process.platform === 'linux' || process.platform === 'darwin';

/** Not so for one that runs as another user, as with `sudo`: it ends when its input does, or not at all. */
export function mayEnd(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (err) {
    return !(err instanceof Error && 'code' in err && err.code === 'EPERM');
  }
}

/** Whether a process was started with a variable; `value` holds only letters, digits and hyphens. */
export function hasVariable(seen: SeenProcess, name: string, value: string): boolean {
  return new RegExp(`(?:^|[\\0\\s])${name}=${value}(?:[\\0\\s]|$)`).test(seen.variables);
}

/** Those of a list for which `isOwn` holds, with everything that runs below them. */
export function withChildren(seen: readonly SeenProcess[], isOwn: (one: SeenProcess) => boolean): SeenProcess[] {
  const own = new Set(seen.filter(isOwn).map(({ pid }) => pid));
  for (let known = 0; known !== own.size;) {
    known = own.size;
    for (const { pid, parentPid } of seen) if (own.has(parentPid)) own.add(pid);
  }
  return seen.filter(({ pid }) => own.has(pid));
}

/** Nothing when it has ended, or when this kernel doesn't tell. */
function orNone<T>(read: () => readonly T[]): readonly T[] {
  try {
    return read();
  } catch {
    return [];
  }
}

/** A child stands with the thread that has started it. */
const childrenOnLinux = (pid: number): readonly number[] => orNone(() => readdirSync(`/proc/${pid}/task`))
  .flatMap((thread) => orNone(() => readFileSync(`/proc/${pid}/task/${thread}/children`, 'latin1').split(' ').filter(Boolean).map(Number)));

/** The numbers of all that runs below these processes at this moment, without themselves. What was started comes after what started it. */
export function numbersBelow(...pids: readonly number[]): readonly number[] {
  const all = new Set(pids);
  const own = all.size;
  // It grows on the way.
  for (const one of all) for (const child of process.platform === 'darwin' ? childrenOnMac(one) : childrenOnLinux(one)) all.add(child);
  return [...all].slice(own);
}

/**
 * What `ps` or `lsof` of macOS says. Throws when that isn't all of it: whoever asks takes what is missing for ended. A busy computer
 * needs its time for the answer, and `ps` prints the variables of every process of the user.
 */
export async function askMac(argv: readonly string[]): Promise<string> {
  const { stdout, exitCode, timedOut } = await runContained(argv, {
    cwd: ensurePrivateSafeTmpCwd('goodvibes-probe'),
    env: { LC_ALL: 'C', TZ: 'UTC' },
    exactEnv: true,
    isLook: true,
    timeoutMs: STUCK_AFTER_MS,
    maxOutputBytes: Infinity,
  });
  // Both end with 1 when they find nothing.
  if (timedOut || exitCode > 1) throw new Error(`${argv[0]} was ended before it had told about all programs that run`);
  return stdout;
}

const readText = (path: string): Promise<string | undefined> => readFile(path, 'latin1').catch(() => undefined);

let bootId: Promise<string | undefined> | undefined;

async function readLinux(pids: readonly number[]): Promise<SeenProcess[]> {
  // A start time counts from when the machine started, so it says nothing without that.
  bootId ??= readText('/proc/sys/kernel/random/boot_id');
  const [boot, uptime] = await Promise.all([bootId, readText('/proc/uptime')]);
  const bootedAt = Date.now() - Number.parseFloat(uptime ?? '') * 1_000;
  // The processes of other users are most of all there are.
  const seen = await Promise.all(pids.filter(mayEnd).map(async (pid): Promise<SeenProcess | undefined> => {
    // Some don't let even their own user read their variables, as one that keeps passwords.
    const [stat, variables = ''] = await Promise.all([readText(`/proc/${pid}/stat`), readText(`/proc/${pid}/environ`)]);
    // The name comes second, in parentheses, and may hold spaces and parentheses itself.
    const fields = stat?.slice(stat.lastIndexOf(')') + 2).split(' ') ?? [];
    const [state, parent, group, session, , inFront] = fields;
    const ticks = fields[19];
    if (ticks === undefined || state === 'Z' || state === 'X') return undefined;
    return {
      pid,
      parentPid: Number(parent),
      groupId: Number(group),
      sessionId: Number(session),
      isInFront: inFront === group,
      startTime: `${boot?.trim()}:${ticks}`,
      startedAt: bootedAt + Number(ticks) * TICK_MS,
      variables,
    };
  }));
  return seen.filter((one) => one !== undefined);
}

/** `ps` of macOS, whose lines are `pid ppid pgid stat Thu Dec 24 13:48:02 2026 command and variables`. */
async function readMac(pids: readonly number[] | undefined, hasVariables = true): Promise<SeenProcess[]> {
  const said = await askMac(
    ['/bin/ps', '-ww', ...(hasVariables ? ['-E'] : []), ...(pids ? ['-p', pids.join(',')] : ['-x']), '-o', 'pid=,ppid=,pgid=,stat=,lstart=,command='],
  );
  return said.split('\n').flatMap((line): SeenProcess[] => {
    const parts = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})(?:\s+(.*))?$/.exec(line);
    if (!parts || parts[4]!.startsWith('Z')) return [];
    const startTime = parts[5]!.replace(/\s+/g, ' ');
    return [{
      pid: Number(parts[1]),
      parentPid: Number(parts[2]),
      groupId: Number(parts[3]),
      sessionId: sessionOnMac(Number(parts[1])),
      isInFront: parts[4]!.includes('+'),
      startTime,
      startedAt: Date.parse(`${startTime} UTC`),
      variables: parts[6] ?? '',
    }];
  });
}

/** Those of the given processes that run. */
export async function lookAt(pids: readonly number[]): Promise<SeenProcess[]> {
  if (!canReadProcesses || pids.length === 0) return [];
  return process.platform === 'linux' ? readLinux(pids) : readMac(pids);
}

/** Every process of this user, this one left out. */
export async function readProcesses(): Promise<SeenProcess[]> {
  if (!canReadProcesses) return [];
  const all = process.platform === 'linux'
    ? await readLinux((await readdir('/proc')).filter((name) => /^\d+$/.test(name)).map(Number))
    : await readMac(undefined);
  return all.filter(({ pid }) => pid !== process.pid);
}

/**
 * The programs of this user of which nobody can say whether the one with this id has started them: macOS hides the variables
 * of its own programs, such as `sleep`, and their parent is gone. `variables` is their command line.
 */
export async function readUntold(id: string, startedSince: number): Promise<SeenProcess[]> {
  if (process.platform !== 'darwin' || isFamilyKnown(id)) return [];
  const doubtful = doubtfulOf(id);
  if (doubtful) return doubtful.length > 0 ? readMac(doubtful, false) : [];
  const [shown, bare] = await Promise.all([readMac(undefined), readMac(undefined, false)]);
  const commands = new Map(bare.map(({ pid, variables }) => [pid, variables]));
  return shown.filter(({ pid, parentPid, startedAt, variables }) =>
    // Its start is told in whole seconds
    parentPid === 1 && startedAt >= startedSince - 1_000 && commands.get(pid) === variables
    // What macOS starts by itself is called by its path
    && !/^\/(?:System|Library|usr\/libexec|usr\/sbin)\//.test(variables));
}

/** By the id of a program, who carries its number or has its file open. On macOS, all that is known to be its own. */
type Holders = ReadonlyMap<string, ReadonlySet<number>>;

/** On macOS, who has these empty files of this user open, by the file itself and not only by its name. */
async function holdersOnMac(ids: readonly string[]): Promise<Holders> {
  const files = (await Promise.all(ids.map(async (id) => {
    const path = openFileOf(id);
    const file = await lstat(path).catch(() => undefined);
    return file?.isFile() && file.size === 0 && file.uid === process.getuid?.() ? [{ id, path, file, pids: new Set<number>() }] : [];
  }))).flat();
  if (files.length === 0) return new Map();
  // It asks every disk first. One in the network that doesn't answer is given up after 2 seconds, and not after 15.
  const said = await askMac(['/usr/sbin/lsof', '-S', '2', '-nPw', '-F', 'pDi', '--', ...files.map(({ path }) => path)]);
  let pid = 0;
  let device = 0;
  for (const line of said.split('\n')) {
    const value = Number(line.slice(1));
    if (line.startsWith('p')) pid = value;
    // Its number is signed in one place and not in the other
    if (line.startsWith('D')) device = value | 0;
    if (line.startsWith('i') && pid !== process.pid) files.find(({ file }) => (file.dev | 0) === device && file.ino === value)?.pids.add(pid);
  }
  return new Map(files.map(({ id, pids }) => [id, pids]));
}

export interface SeenWithHolders {
  readonly seen: readonly SeenProcess[];
  readonly holders: Holders;
}

/**
 * Every process of this user, and which of them the programs with these ids have started, also those without their variables.
 * `areEnding`: whether those programs end now, with everything they have started.
 */
export async function readWithHolders(ids: readonly string[], areEnding = true): Promise<SeenWithHolders> {
  if (ids.length === 0) return { seen: await readProcesses(), holders: new Map() };
  if (process.platform === 'darwin') {
    const [seen, holders] = await Promise.all([readProcesses(), holdersOnMac(ids).catch((): Holders => new Map())]);
    await noteFollowed(ids, areEnding);
    const known = (id: string): number[] =>
      seen.filter((one) => holders.get(id)?.has(one.pid) || hasVariable(one, 'GOODVIBES_\\w+_ID', id)).map(({ pid }) => pid);
    return { seen, holders: familiesOf(ids, seen, known) };
  }
  const seen = await readProcesses();
  const holders = new Map(ids.map((id) => [id, new Set<number>()]));
  const byNumber = new Map([...holders].map(([id, pids]) => [numberOf(id), pids]));
  for (const { pid } of seen) (byNumber.get(lockLimitsOf(pid)?.own ?? NO_LIMIT) ?? holders.get(openFileIn(pid, ids) ?? ''))?.add(pid);
  return { seen, holders };
}

/** The processor time a process has used so far, in milliseconds; undefined when that cannot be read. */
export async function processorTime(pid: number): Promise<number | undefined> {
  if (process.platform === 'linux') {
    const stat = await readText(`/proc/${pid}/stat`);
    // From the third field on, as above: `utime` and `stime` are the 14th and 15th.
    const fields = stat?.slice(stat.lastIndexOf(')') + 2).split(' ') ?? [];
    const ticks = Number(fields[11]) + Number(fields[12]);
    return Number.isFinite(ticks) ? ticks * TICK_MS : undefined;
  }
  if (process.platform !== 'darwin') return undefined;
  const said = (await askMac(['/bin/ps', '-o', 'time=', '-p', String(pid)])).trim();
  // Minutes and seconds, `123:45.67`; the hours stand apart in some versions.
  const parts = said.split(':').map(Number);
  const seconds = parts.reduce((sum, part) => sum * 60 + part, 0);
  return said && Number.isFinite(seconds) ? seconds * 1_000 : undefined;
}

/** Throws when the system doesn't say it. */
async function seenAgain(processes: readonly SeenProcess[]): Promise<SeenProcess[]> {
  const now = await lookAt(processes.map(({ pid }) => pid));
  return processes.filter((one) => now.some(({ pid, startTime }) => pid === one.pid && startTime === one.startTime));
}

/** Those that still run, and are not others that got their numbers. All of them when the system doesn't say it. */
export const stillRunning = (processes: readonly SeenProcess[]): Promise<SeenProcess[]> => seenAgain(processes).catch(() => [...processes]);

/** What a process was started with. macOS puts only spaces between its arguments, and the variables after them. */
export async function argumentsOf({ pid, variables }: SeenProcess): Promise<readonly string[]> {
  if (process.platform === 'linux') return ((await readText(`/proc/${pid}/cmdline`)) ?? '').replace(/\0$/, '').split('\0');
  const words = variables.split(' ');
  const end = words.findIndex((word) => /^\w+=/.test(word));
  return end < 0 ? words : words.slice(0, end);
}

/**
 * Whether these are the arguments of a helper of GoodVibes, which stands above a command and does things for it. Any program
 * can have such arguments, so what may end is decided by where a process stands.
 */
export const saysItHelps = (args: readonly string[]): boolean =>
  args.slice(1, 6).some((one) => one.includes(`# ${HELPER}`)) || helpsInBun(args);

/** Whether that helper is one in JavaScript. */
export const helpsInBun = (args: readonly string[]): boolean => args.slice(1, 6).some((one) => one.includes(`/* ${HELPER}`));

/** Signals each of them that is still the one that was seen. When the system doesn't say that, their numbers may be others' by now. */
export async function signalProcesses(processes: readonly SeenProcess[], signal: NodeJS.Signals): Promise<void> {
  for (const { pid } of await seenAgain(processes).catch(() => [])) {
    try {
      process.kill(pid, signal);
    } catch {
      // Gone since, or not ours to end.
    }
  }
}

/** Whether a process belongs to a systemd unit. */
export async function isInUnit(pid: number | 'self', unit: string): Promise<boolean> {
  const groups = await readText(`/proc/${pid}/cgroup`);
  return groups?.split(/[/\n]/).includes(unit) === true;
}

/** Whether one of the processes listens on a TCP port. */
export async function listensOnPort(pids: readonly number[]): Promise<boolean> {
  if (pids.length === 0) return false;
  if (process.platform === 'darwin') {
    return /\d/.test(await askMac(['/usr/sbin/lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-t', '-p', pids.join(',')]));
  }
  const tables = await Promise.all([readText('/proc/net/tcp'), readText('/proc/net/tcp6')]);
  // `0A` is the state of a listening socket; its inode is the tenth field.
  const listening = new Set(tables.flatMap((table) => (table ?? '').split('\n').flatMap((line) => {
    const fields = line.trim().split(/\s+/);
    return fields[3] === '0A' && fields[9] ? [`socket:[${fields[9]}]`] : [];
  })));
  if (listening.size === 0) return false;
  const holds = await Promise.all(pids.map(async (pid) => {
    const open = await readdir(`/proc/${pid}/fd`).catch(() => []);
    const targets = await Promise.all(open.map((fd) => readlink(`/proc/${pid}/fd/${fd}`).catch(() => '')));
    return targets.some((target) => listening.has(target));
  }));
  return holds.includes(true);
}
