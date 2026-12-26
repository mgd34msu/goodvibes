/** A program GoodVibes has started, with everything that program has started. */
import { randomUUID } from 'node:crypto';
import { canGiveNumbers, numberOf, startWithNumber } from './lock-limit.ts';
import { forgetOpenFile, openFileOf, startWithOpenFile } from './open-file.ts';
import { canReadProcesses, hasVariable, readWithHolders, withChildren, type SeenProcess, type SeenWithHolders } from './processes.ts';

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

/** For a command. In a sandbox of bubblewrap it needs none: what is in there ends with it by itself. */
export const markForCommand = ({ sandboxedWithBwrap }: { readonly sandboxedWithBwrap: boolean }): ProgramMark =>
  (sandboxedWithBwrap || !canReadProcesses ? {} : { GOODVIBES_COMMAND_ID: randomUUID() });

/**
 * Starts a command with its mark, at once; `start` gets the descriptors that go to it beside the others. A program can lose
 * its variables, and on macOS the system hides those of its own programs. So it carries something else too: a number, or
 * where that can't be, an open file.
 */
export function startMarked<T>(mark: ProgramMark, start: (descriptors: readonly number[]) => T): T {
  const id = Object.values(mark)[0];
  if (id === undefined) return start([]);
  return canGiveNumbers() ? startWithNumber(id, () => start([])) : startWithOpenFile(id, start);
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
export function sandboxAbove({ proc, processesAbove }: StartedProgram, seen: readonly SeenProcess[]): readonly SeenProcess[] {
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

/**
 * Sends a signal to a command and to everything in its process group, or to what is left of the group when the command
 * itself has ended. A sandbox of bubblewrap has always ended at once with bubblewrap itself. While it is still being set
 * up it can't do that yet and ignores every signal but SIGKILL, so it gets that one too.
 */
export function signalCommand(proc: OwnGroupProcess, signal: number | NodeJS.Signals, sandboxedWithBwrap: boolean): void {
  if (hasEnded(proc)) {
    // While something is left in the group, no other process gets the number of the one that has ended.
    if (!isProcess(proc.pid)) signalGroup(proc.pid, signal);
    return;
  }
  const isTold = signalGroup(proc.pid, signal);
  if (sandboxedWithBwrap && ENDING_SIGNALS.has(signal)) signalGroup(proc.pid, 'SIGKILL');
  // It leads the group. Many programs take being told twice as an order to drop everything.
  if (isTold) return;
  try {
    proc.kill(signal);
  } catch {
    // It has ended.
  }
}
