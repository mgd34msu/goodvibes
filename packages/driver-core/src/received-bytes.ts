/** What a command and everything it has started receive over the network, as far as the system tells. Linux and macOS only. */
import { homedir } from 'node:os';
import { unrefTimer } from '@goodvibes/contracts';
import { canReadProcesses, runContained } from '@goodvibes/sandbox';
import { resolveSafeProbeCwd } from './env.ts';

const LOOK_EVERY_MS = 1_000;
const LOOK_MS = 5_000;
const MAX_LISTING = 4 * 1024 * 1024;

async function ask(argv: readonly string[]): Promise<string> {
  const { stdout } = await runContained(argv, {
    cwd: resolveSafeProbeCwd(homedir()),
    env: { LC_ALL: 'C' },
    exactEnv: true,
    timeoutMs: LOOK_MS,
    maxOutputBytes: MAX_LISTING,
  });
  return stdout;
}

/** A process, all it has started, and what stayed in its group when the one between them ended. */
async function familyOf(pid: number, ps: string): Promise<ReadonlySet<number>> {
  const all = (await ask([ps, '-A', '-o', 'pid=,ppid=,pgid='])).split('\n').map((line) => line.trim().split(/\s+/).map(Number));
  const family = new Set([pid]);
  for (let before = 0; before < family.size;) {
    before = family.size;
    for (const [one = 0, parent = 0, group] of all) if (group === pid || family.has(parent)) family.add(one);
  }
  return family;
}

/** The bytes each open connection of the processes has brought so far. */
async function connectionsOf(program: string, family: ReadonlySet<number>): Promise<Map<string, number>> {
  const found = new Map<string, number>();
  if (process.platform === 'darwin') {
    // One line for each process, `curl.4711,1234,`
    const listing = await ask([program, '-P', '-x', '-L', '1', '-J', 'bytes_in', ...[...family].flatMap((pid) => ['-p', String(pid)])]);
    for (const [, pid, bytes] of listing.matchAll(/\.(\d+),(\d+),/g)) if (family.has(Number(pid))) found.set(pid!, Number(bytes));
    return found;
  }
  // The numbers of a connection stand in a line of their own, behind an indentation.
  for (const line of (await ask([program, '-tinpH'])).replace(/\n\s+/g, ' ').split('\n')) {
    const bytes = /\bbytes_received:(\d+)/.exec(line)?.[1];
    if (!bytes || ![...line.matchAll(/\bpid=(\d+)/g)].some(([, pid]) => family.has(Number(pid)))) continue;
    const [, , , here, there] = line.split(/\s+/);
    found.set(`${here} ${there}`, Number(bytes));
  }
  return found;
}

/** Tells `onReceived` how much has arrived in all, each time it is more. Returns what ends that. */
export function watchReceived(pid: number, onReceived: (bytes: number) => void): () => void {
  const PATH = `${process.env['PATH'] ?? ''}:/usr/bin:/usr/sbin:/bin:/sbin`;
  const ps = canReadProcesses ? Bun.which('ps', { PATH }) : null;
  const program = Bun.which(process.platform === 'darwin' ? 'nettop' : 'ss', { PATH });
  if (!ps || !program) return () => {};
  let timer: ReturnType<typeof setTimeout> | undefined;
  let isOver = false;
  let all = 0;
  let known = new Map<string, number>();
  const look = async (): Promise<void> => {
    const now = await connectionsOf(program, await familyOf(pid, ps));
    let more = 0;
    for (const [connection, bytes] of now) {
      const before = known.get(connection) ?? 0;
      // Another connection has got the same name when it is less
      more += bytes >= before ? bytes - before : bytes;
    }
    known = now;
    if (more === 0 || isOver) return;
    all += more;
    onReceived(all);
  };
  const next = (): void => {
    if (isOver) return;
    timer = setTimeout(() => {
      // A system that doesn't answer has nothing to show, and is not asked again.
      look().then(next, () => {});
    }, LOOK_EVERY_MS);
    unrefTimer(timer);
  };
  next();
  return () => {
    isOver = true;
    clearTimeout(timer);
  };
}
