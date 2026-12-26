/**
 * Programs that were told to end. One that goes on working, as a database that still writes what it has in memory, gets
 * the time for it. One that does nothing is ended by force.
 */
import { readdir, readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { groupOnMac, programOnMac, workOnMac } from './mac-processes.ts';

/** As long as systemd waits for the end of a service that says nothing about it. */
const WORKING_MS = 90_000;
const IDLE_MS = 5_000;
/** When to look again, at first and at most. */
const LOOK_AGAIN_MS = 10;
const LOOK_AGAIN_MAX_MS = 250;
/** Whoever waits for less than this needs no explanation. */
const SAY_AFTER_MS = 1_000;

const SHELLS: ReadonlySet<string> = new Set(['sh', 'bash', 'dash', 'zsh', 'fish', 'ksh']);

/** Each program by a number that stays its own, with the processes it has now. */
export type RunningPrograms = ReadonlyMap<number, readonly number[]>;
/** Takes a line that says what is waited for, and the number of that program. */
export type SayWaiting = (line: string, program: number) => void;

const readText = (path: string, encoding: BufferEncoding = 'latin1'): Promise<string> => readFile(path, encoding).catch(() => '');

/** What the system says of a process, from its state on. The name before that may hold spaces and parentheses itself. */
async function statOf(pid: number): Promise<readonly string[]> {
  const stat = await readText(`/proc/${pid}/stat`);
  return stat.slice(stat.lastIndexOf(')') + 2).split(' ');
}

/** What changes while a process works: its time on the processor and what it has written. */
async function workOf(pid: number): Promise<string> {
  if (process.platform !== 'linux') return `${pid} ${process.platform === 'darwin' ? workOnMac(pid) : ''}`;
  const [stat, io] = await Promise.all([statOf(pid), readText(`/proc/${pid}/io`)]);
  // One that waits until the disk has everything uses neither. But it wakes up again and again, unlike one that hangs.
  const wakings = stat[0] === 'D' ? /^voluntary_ctxt_switches:.*$/m.exec(await readText(`/proc/${pid}/status`))?.[0] : '';
  return [pid, stat[11], stat[12], ...io.match(/^(?:wchar|write_bytes):.*$/gm) ?? [], wakings].join(' ');
}

/** What people call a program: the script a shell runs, but not the shell a program was started by. */
export async function programName(pids: readonly number[]): Promise<string> {
  const names = await Promise.all(pids.map(async (pid) => {
    if (process.platform === 'darwin') return { pid, name: basename(programOnMac(pid) ?? ''), script: undefined };
    const [comm, args] = await Promise.all([readText(`/proc/${pid}/comm`, 'utf8'), readText(`/proc/${pid}/cmdline`, 'utf8')]);
    const first = args.split('\0')[1];
    return { pid, name: comm.trim(), script: first && !first.startsWith('-') ? basename(first) : undefined };
  }));
  const known = names.filter(({ name }) => name).map(({ pid, name, script }) => ({ pid, name: SHELLS.has(name) ? script : name, shell: name }));
  const shown = known.find(({ name }) => name) ?? known[0];
  return shown ? `${shown.name ?? shown.shell} (process ${shown.pid})` : '';
}

export const waitingFor = (programName: string): string => `Waiting for ${programName} to end…`;

/** These processes by program: one that another of them has started belongs to that. */
export async function byProgram(pids: readonly number[]): Promise<RunningPrograms> {
  const all = new Set(pids);
  const parents = new Map(await Promise.all(pids.map(async (pid) => [pid, Number((await statOf(pid))[1])] as const)));
  const programs = new Map<number, number[]>();
  for (const pid of [...pids].sort((a, b) => a - b)) {
    let first = pid;
    for (let parent = parents.get(first); parent !== undefined && all.has(parent) && parent !== pid; parent = parents.get(first)) first = parent;
    programs.set(first, [...programs.get(first) ?? [], pid]);
  }
  return programs;
}

/** The processes of these process groups. */
export async function processesOfGroups(groups: readonly number[]): Promise<RunningPrograms> {
  if (process.platform === 'win32') return new Map(groups.map((group) => [group, [group]]));
  if (process.platform === 'darwin') return new Map(groups.map((group) => [group, groupOnMac(group)]));
  const found = new Map<number, number[]>(groups.map((group) => [group, []]));
  const pids = (await readdir('/proc')).filter((name) => /^\d+$/.test(name)).map(Number);
  await Promise.all(pids.map(async (pid) => found.get(Number((await statOf(pid))[2]))?.push(pid)));
  for (const members of found.values()) members.sort((a, b) => a - b);
  return found;
}

/** Waits until all of them have ended, and ends those by force that do nothing or take too long. */
export async function endToldPrograms({ left, kill, say, allTold, timeIsUp }: {
  /** Those that are still there. */
  readonly left: () => Promise<RunningPrograms>;
  readonly kill: (programs: RunningPrograms) => void;
  /** Gets a line for each that takes longer. */
  readonly say?: SayWaiting | undefined;
  /** Aborted when no more are told to end. Without it, all have been. */
  readonly allTold?: AbortSignal | undefined;
  /** Aborted when those that are left get no more time, whatever they still do. */
  readonly timeIsUp?: AbortSignal | undefined;
}): Promise<void> {
  const seen = new Map<number, { readonly since: number; work: string; idleSince: number; isNamed: boolean }>();
  /** Processes, since a program may have started others after it was killed. */
  const killed = new Set<number>();
  let waitMs = LOOK_AGAIN_MS;
  while (true) {
    const isLast = allTold?.aborted ?? true;
    const programs = [...await left()].filter(([, pids]) => pids.some((pid) => !killed.has(pid)));
    if (programs.length === 0 && isLast) return;
    const now = Date.now();
    const tooLong = new Map<number, readonly number[]>();
    for (const [program, pids] of programs) {
      const work = (await Promise.all(pids.map(workOf))).join('\n');
      const one = seen.get(program) ?? { since: now, work, idleSince: now, isNamed: false };
      seen.set(program, one);
      if (work !== one.work) {
        one.work = work;
        one.idleSince = now;
      }
      if (timeIsUp?.aborted || now - one.idleSince >= IDLE_MS || now - one.since >= WORKING_MS) {
        tooLong.set(program, pids);
      } else if (say && !one.isNamed && now - one.since >= SAY_AFTER_MS) {
        one.isNamed = true;
        const name = await programName(pids);
        if (name) say(waitingFor(name), program);
      }
    }
    if (tooLong.size > 0) {
      for (const pid of [...tooLong.values()].flat()) killed.add(pid);
      kill(tooLong);
    }
    await new Promise<void>((resolve) => {
      const goOn = (): void => {
        clearTimeout(timer);
        if (!isLast) allTold?.removeEventListener('abort', goOn);
        resolve();
      };
      const timer = setTimeout(goOn, waitMs);
      if (!isLast) allTold?.addEventListener('abort', goOn);
    });
    waitMs = !isLast && allTold?.aborted ? LOOK_AGAIN_MS : Math.min(1.5 * waitMs, LOOK_AGAIN_MAX_MS);
  }
}
