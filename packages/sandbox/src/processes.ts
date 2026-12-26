/**
 * What the system says about this user's processes: who started them, when, and with which variables.
 * Read when it is needed, never followed. Linux and macOS only.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { lstat, readdir, readFile, readlink } from 'node:fs/promises';
import { childrenOnMac } from './mac-processes.ts';
import { HELPER } from './mount-helper.ts';
import { openFileOf } from './open-file.ts';
import { ensurePrivateSafeTmpCwd } from './paths.ts';
import { runContained } from './spawn.ts';

const LOOK_MS = 5_000;
/** `ps` prints the environment of every process of the user. */
const MAX_LISTING = 32 * 1024 * 1024;
/** Linux counts the start of a process in hundredths of a second. */
const TICK_MS = 10;

export interface SeenProcess {
  readonly pid: number;
  readonly parentPid: number;
  readonly groupId: number;
  /** The `ps` of macOS doesn't tell it. */
  readonly sessionId?: number | undefined;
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

/** The numbers of all that runs below a process at this moment. */
export function numbersBelow(pid: number): readonly number[] {
  const below = [pid];
  // It grows on the way.
  for (const one of below) below.push(...(process.platform === 'darwin' ? childrenOnMac(one) : childrenOnLinux(one)));
  return below.slice(1);
}

/** For the programs that are asked here, which need no other. */
const probeFolder = (): string => ensurePrivateSafeTmpCwd('goodvibes-probe');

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
    const [state, parent, group, session] = fields;
    const ticks = fields[19];
    if (ticks === undefined || state === 'Z' || state === 'X') return undefined;
    return {
      pid,
      parentPid: Number(parent),
      groupId: Number(group),
      sessionId: Number(session),
      startTime: `${boot?.trim()}:${ticks}`,
      startedAt: bootedAt + Number(ticks) * TICK_MS,
      variables,
    };
  }));
  return seen.filter((one) => one !== undefined);
}

/** `ps` of macOS, whose lines are `pid ppid pgid stat Thu Dec 24 13:48:02 2026 command and variables`. */
async function readMac(pids: readonly number[] | undefined, hasVariables = true): Promise<SeenProcess[]> {
  const { stdout } = await runContained(
    ['/bin/ps', '-ww', ...(hasVariables ? ['-E'] : []), ...(pids ? ['-p', pids.join(',')] : ['-x']), '-o', 'pid=,ppid=,pgid=,stat=,lstart=,command='],
    {
      cwd: probeFolder(),
      env: { LC_ALL: 'C', TZ: 'UTC' },
      exactEnv: true,
      timeoutMs: LOOK_MS,
      maxOutputBytes: MAX_LISTING,
    },
  );
  return stdout.split('\n').flatMap((line): SeenProcess[] => {
    const parts = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+[\d:]+\s+\d{4})(?:\s+(.*))?$/.exec(line);
    if (!parts || parts[4]!.startsWith('Z')) return [];
    const startTime = parts[5]!.replace(/\s+/g, ' ');
    return [{
      pid: Number(parts[1]),
      parentPid: Number(parts[2]),
      groupId: Number(parts[3]),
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
 * The programs of this user that nobody can say who started: macOS hides the variables of its own programs, such as
 * `sleep`, and their parent is gone. `variables` is their command line.
 */
export async function readUntold(startedSince: number): Promise<SeenProcess[]> {
  if (process.platform !== 'darwin') return [];
  const [shown, bare] = await Promise.all([readMac(undefined), readMac(undefined, false)]);
  const commands = new Map(bare.map(({ pid, variables }) => [pid, variables]));
  return shown.filter(({ pid, parentPid, startedAt, variables }) =>
    // Its start is told in whole seconds
    parentPid === 1 && startedAt >= startedSince - 1_000 && commands.get(pid) === variables
    // What macOS starts by itself is called by its path
    && !/^\/(?:System|Library|usr\/libexec|usr\/sbin)\//.test(variables));
}

/**
 * Who has an empty file of this user open, by the file itself and not only by its name. Only on macOS, which hides the
 * variables of its own programs but not this.
 */
async function whoKeepsOpen(path: string): Promise<ReadonlySet<number>> {
  const found = new Set<number>();
  const file = await lstat(path).catch(() => undefined);
  if (!file?.isFile() || file.size > 0 || file.uid !== process.getuid?.()) return found;
  const { stdout } = await runContained(
    ['/usr/sbin/lsof', '-nPw', '-F', 'pDi', '--', path],
    { cwd: probeFolder(), env: { LC_ALL: 'C' }, exactEnv: true, timeoutMs: LOOK_MS },
  );
  let pid = 0;
  let isOnDevice = false;
  for (const line of stdout.split('\n')) {
    const value = line.slice(1);
    if (line.startsWith('p')) pid = Number(value);
    // Its number is signed in one place and not in the other
    if (line.startsWith('D')) isOnDevice = (Number(value) | 0) === (file.dev | 0);
    if (line.startsWith('i') && isOnDevice && Number(value) === file.ino) found.add(pid);
  }
  found.delete(process.pid);
  return found;
}

/** Every process of this user, and which of them have the file of the program with this id open. */
export async function readWithHolders(id: string): Promise<{ readonly seen: readonly SeenProcess[]; readonly holders: ReadonlySet<number> }> {
  const file = openFileOf(id);
  const none = new Set<number>();
  const [seen, holders] = await Promise.all([readProcesses(), file ? whoKeepsOpen(file).catch(() => none) : none]);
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
  const { stdout } = await runContained(
    ['/bin/ps', '-o', 'time=', '-p', String(pid)],
    { cwd: probeFolder(), env: { LC_ALL: 'C' }, exactEnv: true, timeoutMs: LOOK_MS },
  );
  // Minutes and seconds, `123:45.67`; the hours stand apart in some versions.
  const parts = stdout.trim().split(':').map(Number);
  const seconds = parts.reduce((sum, part) => sum * 60 + part, 0);
  return stdout.trim() && Number.isFinite(seconds) ? seconds * 1_000 : undefined;
}

/** Those that still run, and are not others that got their numbers. */
export async function stillRunning(processes: readonly SeenProcess[]): Promise<SeenProcess[]> {
  const now = await lookAt(processes.map(({ pid }) => pid));
  return processes.filter((one) => now.some(({ pid, startTime }) => pid === one.pid && startTime === one.startTime));
}

/**
 * Signals each of them that is still the one that was seen. A helper of GoodVibes is left alone: it ends by itself as soon
 * as nothing runs below it, and puts things in order then.
 */
export async function signalProcesses(processes: readonly SeenProcess[], signal: NodeJS.Signals): Promise<void> {
  for (const { pid } of await stillRunning(processes)) {
    if (process.platform === 'linux' && (await readText(`/proc/${pid}/cmdline`))?.slice(0, 500).includes(HELPER)) continue;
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
    const { stdout } = await runContained(
      ['/usr/sbin/lsof', '-nP', '-iTCP', '-sTCP:LISTEN', '-a', '-t', '-p', pids.join(',')],
      { cwd: probeFolder(), env: { LC_ALL: 'C' }, exactEnv: true, timeoutMs: LOOK_MS },
    );
    return /\d/.test(stdout);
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
