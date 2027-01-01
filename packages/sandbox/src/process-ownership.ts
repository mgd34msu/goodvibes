/** A program GoodVibes has started, with everything that program has started. */
import { randomUUID } from 'node:crypto';
import { unrefTimer } from '@goodvibes/contracts';
import { openFileOf } from './mac-orphan-record.ts';
import { canGiveNumbers, numberOf, startWithNumber } from './lock-limit.ts';
import { noteFamily, startFollowed } from './mac-process-tree.ts';
import { forgetOpenFile, startWithOpenFile } from './mac-process-marker.ts';
import {
  argumentsOf, canReadProcesses, hasVariable, helpsInBun, lookAt, numbersBelow, readWithHolders, saysItHelps, withChildren, type SeenProcess,
  type SeenWithHolders,
} from './processes.ts';
import type { WrappedCommand } from './wrap.ts';

/** A process that was started with `detached: true`, so that it leads a process group and a session of its own from the start. */
export interface OwnGroupProcess {
  readonly pid: number;
  readonly exitCode: number | null;
  readonly signalCode: number | NodeJS.Signals | null;
  kill(signal?: number | NodeJS.Signals): void;
}

export const hasEnded = ({ exitCode, signalCode }: Pick<OwnGroupProcess, 'exitCode' | 'signalCode'>): boolean => exitCode !== null || signalCode !== null;

/** Goes into the environment of a program, and everything it starts inherits it. The value also makes its number, or names its open file. */
export type ProgramMark = Readonly<Record<string, string>>;

/** The name of the mark of a command. */
export const COMMAND_ID = 'GOODVIBES_COMMAND_ID';

/** For a command. In a sandbox of bubblewrap it needs none: what is in there ends with it by itself. */
export const markForCommand = ({ sandboxedWithBwrap, id }: Pick<WrappedCommand, 'sandboxedWithBwrap' | 'id'>): ProgramMark =>
  (sandboxedWithBwrap || !canReadProcesses ? {} : { [COMMAND_ID]: id ?? randomUUID() });

const idIn = (mark: ProgramMark): string | undefined => Object.values(mark)[0];

/**
 * Starts a command with its mark, at once; `start` gets the descriptors that go to it beside the others. A program can lose
 * its variables, and on macOS the system hides those of its own programs. So it carries something else too: a number, or
 * where that can't be, an open file. On macOS a sandbox says of all in it whose they are; without one the program is followed.
 */
export function startMarked<T extends { readonly pid: number }>(mark: ProgramMark, isInSandbox: boolean, start: (descriptors: readonly number[]) => T): T {
  const id = idIn(mark);
  if (id === undefined) return start([]);
  if (canGiveNumbers()) return startWithNumber(id, () => start([]));
  const started = startWithOpenFile(id, (descriptors) => (isInSandbox ? start(descriptors) : startFollowed(id, () => start(descriptors))));
  noteFamily(id, [started.pid]);
  return started;
}

/** What a program with this id carries, for a shell that looks for it: its number, or the path of its open file. */
export const carriedWith = (id: string): string => (canGiveNumbers() ? String(numberOf(id)) : openFileOf(id));

/** The marks of those of which something is still looked for. */
const lookedFor = new Set<string>();

export function keepMark(mark: ProgramMark): void {
  for (const id of Object.values(mark)) lookedFor.add(id);
}

/** After the last look for what a program has started. */
export function forgetMark(mark: ProgramMark): void {
  for (const id of Object.values(mark)) {
    lookedFor.delete(id);
    void forgetOpenFile(id);
  }
}

/** For when a command has ended: what it has left behind after a normal end is not looked for. */
export function hasFinished(mark: ProgramMark): void {
  if (!Object.values(mark).some((id) => lookedFor.has(id))) forgetMark(mark);
}

export interface StartedProgram {
  readonly proc: OwnGroupProcess;
  readonly sandboxedWithBwrap: boolean;
  /** As in `WrappedCommand`. */
  readonly processesAbove: number;
  readonly mark: ProgramMark;
}

/** In the order they were started, as far as the numbers go up. */
export const byStart = (a: SeenProcess, b: SeenProcess): number => a.startedAt - b.startedAt || a.pid - b.pid;

/**
 * The processes of the sandbox above a program: bubblewrap, and helpers that end by themselves when nothing runs below them.
 * They are known by where they stand and not by what they say of themselves, which any program can say. So the first of them
 * must still run.
 */
export function sandboxAbove({ proc, processesAbove }: Pick<StartedProgram, 'proc' | 'processesAbove'>, seen: readonly SeenProcess[]): readonly SeenProcess[] {
  const above: SeenProcess[] = [];
  let next = hasEnded(proc) ? undefined : seen.find(({ pid }) => pid === proc.pid);
  while (next && above.length < processesAbove) {
    above.push(next);
    const { pid } = next;
    // What the program has started and left alone comes to one of these too, but only later.
    [next] = seen.filter(({ parentPid }) => parentPid === pid).sort(byStart);
  }
  return above;
}

/** Every process of this user, to find those of these programs. */
export const lookForThose = (programs: readonly StartedProgram[]): Promise<SeenWithHolders> =>
  readWithHolders(programs.flatMap(({ mark }) => Object.values(mark))).catch(() => ({ seen: [], holders: new Map() }));

/** With its number, the time it was started: a later process that gets the number has another. */
export const nameOf = ({ pid, startTime }: SeenProcess): string => `${pid} ${startTime}`;

/**
 * Which of the processes belong to a program. Some are `known` by their names already, whatever they say of themselves: a
 * program can lose the mark, as when it is started without any variables or writes its name over them.
 */
export function processesOf({ proc, mark }: StartedProgram, { seen, holders }: SeenWithHolders, known: ReadonlySet<string>): readonly SeenProcess[] {
  const marks = Object.entries(mark);
  // While something is left in the group or the session, no other process gets the number of the one that has ended.
  const isOwn = !hasEnded(proc) || !seen.some(({ pid }) => pid === proc.pid);
  return withChildren(seen, (one) => (isOwn && [one.pid, one.groupId, one.sessionId].includes(proc.pid)) || known.has(nameOf(one))
    || marks.some(([name, value]) => hasVariable(one, name, value) || holders.get(value)?.has(one.pid)));
}

const ENDING_SIGNALS: ReadonlySet<number | NodeJS.Signals> = new Set(['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM'] as const);

/** Whether anything of the group got it. */
function signalGroup(pid: number, signal: number | NodeJS.Signals): boolean {
  if (process.platform === 'win32' || pid <= 0) return false;
  try {
    return process.kill(-pid, signal);
  } catch {
    return false;
  }
}

function isProcess(pid: number): boolean {
  try {
    return process.kill(pid, 0);
  } catch (err) {
    return !(err instanceof Error && 'code' in err && err.code === 'ESRCH');
  }
}

export function signalEach(processes: readonly SeenProcess[], ...signals: readonly (NodeJS.Signals | number)[]): void {
  for (const { pid } of processes) {
    for (const one of signals) {
      try {
        process.kill(pid, one);
      } catch {
        // It has ended.
      }
    }
  }
}

/** `SIGPWR` on Linux, whose name Bun doesn't know. It tells a helper to wait for everything in the sandbox. */
const WAIT_FOR_ALL = 30;

/**
 * What is left in a sandbox of bubblewrap would end with the command itself. After this, the processes of the sandbox, except
 * `proc` itself, wait for it. `SIGCONT` lets them end.
 */
export async function letSandboxWait(proc: OwnGroupProcess, ofSandbox: readonly SeenProcess[]): Promise<void> {
  for (const each of ofSandbox) {
    if (each.pid === proc.pid) continue;
    const args = await argumentsOf(each);
    // One in Bun ends after the shell below it, and answers the others until then. That signal would stop it: Bun has a use of its own for it.
    if (!helpsInBun(args)) signalEach([each], saysItHelps(args) ? WAIT_FOR_ALL : 'SIGSTOP');
  }
}

const LOOK_AGAIN_MS = 10;

type InSandbox = Pick<StartedProgram, 'proc' | 'processesAbove'>;

/** Bubblewrap would take along at once all that is in its sandbox. So that is told instead, and the sandbox ends after it. */
async function tellInSandbox(program: InSandbox, signal: number | NodeJS.Signals): Promise<void> {
  const { proc, processesAbove } = program;
  const above = new Set<string>();
  const look = async (): Promise<{ readonly inside: readonly SeenProcess[]; readonly ofSandbox: readonly SeenProcess[] }> => {
    const seen = await lookAt([proc.pid, ...numbersBelow(proc.pid)]);
    if (above.size < processesAbove) for (const one of sandboxAbove(program, seen)) above.add(nameOf(one));
    return { inside: seen.filter((one) => !above.has(nameOf(one))), ofSandbox: seen.filter((one) => above.has(nameOf(one))) };
  };
  const first = await look();
  if (first.inside.length === 0) {
    // Nothing of it runs yet, or the system doesn't tell. While bubblewrap still sets up the sandbox, it heeds no other signal.
    if (!hasEnded(proc)) signalGroup(proc.pid, 'SIGKILL');
    return;
  }
  await letSandboxWait(proc, first.ofSandbox);
  // One that was stopped hears it only when it goes on.
  signalEach(first.inside, signal, 'SIGCONT');
  while (!hasEnded(proc)) {
    await new Promise<void>((resolve) => { unrefTimer(setTimeout(resolve, LOOK_AGAIN_MS)); });
    const { inside, ofSandbox } = await look();
    if (inside.length === 0) signalEach(ofSandbox.filter(({ pid }) => pid !== proc.pid), 'SIGCONT');
  }
}

/** On macOS, before some of them end: until then it is known what each has started. */
function noteAllOf({ proc, mark }: Pick<StartedProgram, 'proc' | 'mark'>): void {
  const id = idIn(mark);
  if (id === undefined || process.platform !== 'darwin') return;
  try {
    noteFamily(id, [proc.pid, ...numbersBelow(proc.pid)]);
  } catch {
    // The system doesn't tell.
  }
}

/**
 * Sends a signal to a command and to everything in its process group, or to what is left of the group when the command
 * itself has ended. In a sandbox of bubblewrap, a signal to end goes to everything in there. Only `SIGKILL` ends for sure
 * what doesn't heed that.
 */
export function signalCommand(program: InSandbox & Pick<StartedProgram, 'sandboxedWithBwrap' | 'mark'>, signal: number | NodeJS.Signals): void {
  const { proc, sandboxedWithBwrap } = program;
  if (hasEnded(proc)) {
    // While something is left in the group, no other process gets the number of the one that has ended.
    if (!isProcess(proc.pid)) signalGroup(proc.pid, signal);
    return;
  }
  noteAllOf(program);
  if (sandboxedWithBwrap && ENDING_SIGNALS.has(signal)) {
    void tellInSandbox(program, signal).catch(() => { if (!hasEnded(proc)) signalGroup(proc.pid, 'SIGKILL'); });
    return;
  }
  // It leads the group. Many programs take being told twice as an order to drop everything.
  if (signalGroup(proc.pid, signal)) {
    if (ENDING_SIGNALS.has(signal)) signalGroup(proc.pid, 'SIGCONT');
    return;
  }
  try {
    proc.kill(signal);
  } catch {
    // It has ended.
  }
}
