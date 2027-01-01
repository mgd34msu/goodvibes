/**
 * Sandboxes that are there before the agent's next commands. To start bubblewrap and Perl, to have the helper read and to mount
 * hundreds of entries takes most of the time a command needs. So that is done while the model writes, as soon as the last command
 * has ended.
 *
 * They know nothing of the next command. That one gets what it may see, where it runs and its variables when it starts, worked out
 * then as for every other. The mounts of the last command are only a guess: the helper takes those of them that are exactly what the
 * list of the new one says, and that nothing has changed since (`get_ready`, `use_ready`). Each needs about 4 MB while it waits, and
 * as many wait as have lately run at the same time. Commands that come when all are in use start as they always did.
 */
import { readFileSync, statSync } from 'node:fs';
import { unrefTimer } from '@goodvibes/contracts';
import { MostAtOnce, NOT_NEEDED_AFTER_MS } from './concurrency-peak.ts';
import { isEnding } from './graceful-shutdown.ts';
import type { EarlyStart } from './mounts.ts';
import type { OutputEnd, WithOutputs } from './output-pipes.ts';

type Sandbox = Bun.Subprocess<'pipe', OutputEnd, OutputEnd>;
export type EarlyProcess = WithOutputs<Sandbox>;

interface Waiting {
  readonly started: EarlyProcess;
  readonly early: EarlyStart;
  /** Every mount of the computer when it started. */
  readonly mounts: string;
  readonly timer: ReturnType<typeof setTimeout>;
}

const waiting = new Set<Waiting>();

/** For those that were started together. The next command comes later, when the model has written it. */
const OTHERS_END_WITHIN_MS = 20;

/** How many commands run that could be in such a sandbox. */
let running = 0;
const most = new MostAtOnce();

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
/** The mounts rarely change. */
let passedOn = { mounts: '', is: false };

/** Bun only says later that a process has ended. */
function isRunning({ proc: { pid, exitCode } }: EarlyProcess): boolean {
  if (exitCode !== null) return false;
  try {
    return !/\) [XZ] /.test(readFileSync(`/proc/${pid}/stat`, 'latin1'));
  } catch {
    return false;
  }
}

const isFor = ({ early }: Waiting, cmd: readonly string[]): boolean => early.cmd.length === cmd.length && early.cmd.every((part, index) => part === cmd[index]);

/** The end of its input ends it. */
function letGo(one: Waiting): void {
  waiting.delete(one);
  clearTimeout(one.timer);
  void Promise.resolve(one.started.proc.stdin.end()).catch(() => {});
}

/** A sandbox that waits, with the command in it from now on, if one fits. For `lastWord` see `EarlyStart`. */
export function useEarlySandbox(early: EarlyStart, cwd: string, env: Readonly<Record<string, string>>, lastWord: string): EarlyProcess | undefined {
  const fitting = [...waiting].filter((one) => isFor(one, early.cmd));
  if (fitting.length === 0) return undefined;
  // Without this folder, the usual start says so.
  if (!statSync(cwd, { throwIfNoEntry: false })?.isDirectory()) return undefined;
  const mounts = mountsNow();
  // Best is one that has the mounts of this command ready.
  for (const one of fitting.sort((a, b) => Number(b.early.list === early.list) - Number(a.early.list === early.list))) {
    const { proc } = one.started;
    const isUsable = mounts === one.mounts && isRunning(one.started);
    if (isUsable) void Promise.resolve(proc.stdin.write(early.tell(env, lastWord))).catch(() => {});
    letGo(one);
    if (!isUsable) continue;
    proc.ref();
    return one.started;
  }
  return undefined;
}

/** For every command that could be in such a sandbox, as soon as it runs. */
export function countCommand(): void {
  running += 1;
  most.note(running);
}

/** For when such a command has ended. `start` starts a program whose input stays open. Without it, nothing is prepared. */
export function prepareEarlySandbox(early: EarlyStart, start: ((cmd: readonly string[]) => EarlyProcess) | undefined): void {
  running -= 1;
  // While GoodVibes itself ends, it waits for everything that it has started.
  if (!start || isEnding()) return;
  // What the command has said goes out first, and what others say that end at about the same time.
  if (running === 0) setImmediate(() => prepare(early, start));
  else unrefTimer(setTimeout(() => prepare(early, start), OTHERS_END_WITHIN_MS));
}

function prepare(early: EarlyStart, start: (cmd: readonly string[]) => EarlyProcess): void {
  if (isEnding()) return;
  for (const one of waiting) if (!isRunning(one.started)) letGo(one);
  if (waiting.size >= most.lately - running) {
    // One without a network, say, is of no use to the commands that have one. Where there are both, about as many wait for each.
    const others = [...waiting].filter((one) => !isFor(one, early.cmd));
    if (!others[0] || others.length <= waiting.size - others.length) return;
    letGo(others[0]);
  }
  try {
    const mounts = mountsNow();
    if (mounts !== passedOn.mounts) passedOn = { mounts, is: isPassedOn(mounts) };
    if (!passedOn.is) return;
    const started = start(early.cmd);
    const { proc } = started;
    void Promise.resolve(proc.stdin.write(early.begin)).catch(() => {});
    void Promise.resolve(proc.stdin.flush()).catch(() => {});
    proc.unref();
    const one: Waiting = { started, early, mounts, timer: setTimeout(() => letGo(one), NOT_NEEDED_AFTER_MS) };
    unrefTimer(one.timer);
    waiting.add(one);
  } catch {
    // The next command starts without it.
  }
}
