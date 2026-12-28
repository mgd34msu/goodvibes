/**
 * One sandbox that is there before the agent's next command. To start bubblewrap and Perl, to have the helper read and to mount
 * hundreds of entries takes most of the time a command needs. So that is done while the model writes, as soon as the last command
 * has ended.
 *
 * It knows nothing of the next command. That one gets what it may see, where it runs and its variables when it starts, worked out
 * then as for every other. The mounts of the last command are only a guess: the helper takes those of them that are exactly what the
 * list of the new one says, and that nothing has changed since (`get_ready`, `use_ready`). It needs about 4 MB while it waits.
 * Commands that come while it is in use start as they always did.
 */
import { readFileSync, statSync } from 'node:fs';
import { unrefTimer } from '@goodvibes/contracts';
import { isEnding } from './let-finish.ts';
import type { EarlyStart } from './mounts.ts';
import type { OutputEnd, WithOutputs } from './output-pipes.ts';

type Sandbox = Bun.Subprocess<'pipe', OutputEnd, OutputEnd>;
export type EarlyProcess = WithOutputs<Sandbox>;

interface Waiting {
  readonly started: EarlyProcess;
  readonly cmd: readonly string[];
  /** Every mount of the computer when it started. */
  readonly mounts: string;
  readonly timer: ReturnType<typeof setTimeout>;
}

let waiting: Waiting | undefined;

/** Then nobody is at work. It takes up some memory, and is there again after the next command. */
const NOT_NEEDED_AFTER_MS = 5 * 60_000;

const mountsNow = (): string => readFileSync('/proc/self/mountinfo', 'latin1');

/**
 * Whether what is unmounted goes away in a sandbox as well. Otherwise one that waits would hold on to a disk that the user has
 * just unmounted to unplug it. The mount below it passes that on, or doesn't. What isn't from a disk or a server has a name
 * without a path.
 */
function isPassedOn(mounts: string): boolean {
  const all = [...mounts.matchAll(/^(\d+) (\d+) (.*?) - \S+ (\S+)/gm)].map(([, id = '', above = '', rest = '', from = '']) => ({ id, above, rest, from }));
  const alone = new Set(all.flatMap(({ id, rest }) => (/ (?:shared|master):/.test(rest) ? [] : [id])));
  return all.length > 0 && !all.some(({ id, above, from }) => id !== above && alone.has(above) && /[/:]/.test(from));
}

/** Bun only says later that a process has ended. */
function isRunning({ proc: { pid, exitCode } }: EarlyProcess): boolean {
  if (exitCode !== null) return false;
  try {
    return !/\) [XZ] /.test(readFileSync(`/proc/${pid}/stat`, 'latin1'));
  } catch {
    return false;
  }
}

const isFor = (one: Waiting, cmd: readonly string[]): boolean => one.cmd.length === cmd.length && one.cmd.every((part, index) => part === cmd[index]);

/** The end of its input ends it. */
function letGo(one: Waiting): void {
  if (waiting === one) waiting = undefined;
  clearTimeout(one.timer);
  void Promise.resolve(one.started.proc.stdin.end()).catch(() => {});
}

/** The sandbox that waits, with the command in it from now on, if it fits. */
export function useEarlySandbox(early: EarlyStart, cwd: string, env: Readonly<Record<string, string>>): EarlyProcess | undefined {
  const one = waiting;
  if (!one || !isFor(one, early.cmd)) return undefined;
  // Without this folder, the usual start says so.
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  if (!isRunning(one.started) || mountsNow() !== one.mounts) {
    letGo(one);
    return undefined;
  }
  const { proc } = one.started;
  void Promise.resolve(proc.stdin.write(early.tell(env))).catch(() => {});
  letGo(one);
  proc.ref();
  return one.started;
}

/** For when this command has ended. `start` starts a program whose input stays open. */
export function prepareEarlySandbox(early: EarlyStart, start: (cmd: readonly string[]) => EarlyProcess): void {
  // While GoodVibes itself ends, it waits for everything that it has started.
  if (isEnding()) return;
  // What the command has said goes out first.
  setImmediate(() => prepare(early, start));
}

function prepare({ cmd, begin }: EarlyStart, start: (cmd: readonly string[]) => EarlyProcess): void {
  if (waiting && isFor(waiting, cmd) && isRunning(waiting.started)) return;
  // One without a network, say, would be of no use to the commands that have one.
  if (waiting) letGo(waiting);
  try {
    const mounts = mountsNow();
    if (!isPassedOn(mounts)) return;
    const started = start(cmd);
    const { proc } = started;
    void Promise.resolve(proc.stdin.write(begin)).catch(() => {});
    void Promise.resolve(proc.stdin.flush()).catch(() => {});
    proc.unref();
    const timer = setTimeout(() => { if (waiting?.started === started) letGo(waiting); }, NOT_NEEDED_AFTER_MS);
    unrefTimer(timer);
    waiting = { started, cmd, mounts, timer };
  } catch {
    // The next command starts without it.
  }
}
