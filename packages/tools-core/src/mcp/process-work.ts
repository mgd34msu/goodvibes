import { readdir, readFile } from 'node:fs/promises';

/** A process that only waits still uses some processor time, but far less than this share of the time that passes. */
const WORKING_SHARE = 0.01;

const LINUX_TICK_MS = 10;

const readText = (path: string): Promise<string> => readFile(path, 'utf8').catch(() => '');

async function linuxCpuMs(pid: number): Promise<number | undefined> {
  const stat = await readText(`/proc/${pid}/stat`);
  if (!stat) return undefined;
  // The name before the last bracket can hold anything; own time and that of ended children are fields 14 to 17.
  const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ').slice(11, 15).map(Number);
  const threads = await readdir(`/proc/${pid}/task`).catch(() => []);
  const children = (await Promise.all(threads.map((thread) => readText(`/proc/${pid}/task/${thread}/children`))))
    .flatMap((list) => list.split(/\s+/).filter(Boolean).map(Number));
  const ofChildren = await Promise.all(children.map(linuxCpuMs));
  return ticks.reduce((sum, value) => sum + value, 0) * LINUX_TICK_MS
    + ofChildren.reduce<number>((sum, value) => sum + (value ?? 0), 0);
}

/** `[[dd-]hh:]mm:ss.hh`, as `ps` writes a time. */
function clockMs(text: string): number {
  const [clock = '', days = '0'] = text.split('-').reverse();
  return (Number(days) * 86_400 + clock.split(':').reduce((sum, part) => sum * 60 + Number(part), 0)) * 1_000;
}

function macCpuMs(pid: number, list: string): number | undefined {
  const rows = list.split('\n').flatMap((line) => {
    const [own, parent, time] = line.trim().split(/\s+/);
    return time ? [{ pid: Number(own), parent: Number(parent), ms: clockMs(time) }] : [];
  });
  const isKnown = rows.some((row) => row.pid === pid);
  const sum = (of: number): number => rows.reduce(
    (total, row) => total + (row.pid === of ? row.ms : 0) + (row.parent === of && row.pid !== of ? sum(row.pid) : 0), 0,
  );
  return isKnown ? sum(pid) : undefined;
}

/** How much a program and everything it started has computed so far; undefined where the system does not say. */
export async function cpuTimeOfTree(pid: number, run: (argv: readonly string[]) => Promise<string>): Promise<number | undefined> {
  if (process.platform === 'linux') return linuxCpuMs(pid);
  if (process.platform === 'darwin') return macCpuMs(pid, await run(['/bin/ps', '-axo', 'pid=,ppid=,time=']));
  return undefined;
}

/** Whether it has computed in the `passedMs` between two answers of `cpuTimeOfTree`. A child that has ended can take its time away. */
export function hasWorkedBetween(before: number | undefined, after: number | undefined, passedMs: number): boolean {
  return before !== undefined && after !== undefined && Math.abs(after - before) > passedMs * WORKING_SHARE;
}
