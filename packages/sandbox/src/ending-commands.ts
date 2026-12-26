/**
 * How a command ends before it is done. All it has started ends with it, also what has left its process group: a server
 * that puts itself into the background, or something started with `setsid`. In a sandbox of bubblewrap that is so by
 * itself. Everywhere else it is found by a mark in its environment.
 */
import { randomUUID } from 'node:crypto';
import { unrefTimer } from '@goodvibes/contracts';
import { forgetOpenFile, startWithOpenFile } from './open-file.ts';
import { canReadProcesses, hasVariable, numbersBelow, readWithHolders, signalProcesses, withChildren, type SeenProcess } from './processes.ts';
import { endToldPrograms, processesOfGroups, type SayWaiting } from './told-to-end.ts';

/** A process that was started with `detached: true`, so that it leads a process group and a session of its own from the start. */
export interface OwnGroupProcess {
  readonly pid: number;
  readonly exitCode: number | null;
  readonly signalCode: number | NodeJS.Signals | null;
  kill(signal?: number | NodeJS.Signals): void;
}

const MARK = 'GOODVIBES_COMMAND_ID';

/** Goes into the environment of a command, and everything it starts inherits it. */
export type CommandMark = Readonly<Record<string, string>>;

/** Nothing for a sandbox of bubblewrap, which ends what is in it by itself. */
export const markForCommand = ({ sandboxedWithBwrap }: { readonly sandboxedWithBwrap: boolean }): CommandMark =>
  (sandboxedWithBwrap || !canReadProcesses ? {} : { [MARK]: randomUUID() });

/** Starts a command with its mark; `start` gets the descriptors that go to it beside the usual three. */
export const startMarked = <T>(mark: CommandMark, start: (descriptors: readonly number[]) => T): T => startWithOpenFile(mark[MARK], start);

/** Those of which something is still looked for. */
const lookedFor = new Set<string>();

/** For when a command has ended: what it has left behind after a normal end is not looked for. */
export function hasFinished({ [MARK]: id }: CommandMark): void {
  if (id !== undefined && !lookedFor.has(id)) void forgetOpenFile(id);
}

const ENDING_SIGNALS: ReadonlySet<number | NodeJS.Signals> = new Set(['SIGHUP', 'SIGINT', 'SIGQUIT', 'SIGTERM'] as const);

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

const hasEnded = ({ exitCode, signalCode }: Pick<OwnGroupProcess, 'exitCode' | 'signalCode'>): boolean => exitCode !== null || signalCode !== null;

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
  signalGroup(proc.pid, signal);
  if (sandboxedWithBwrap && ENDING_SIGNALS.has(signal)) signalGroup(proc.pid, 'SIGKILL');
  try {
    proc.kill(signal);
  } catch {
    // It has ended.
  }
}

interface StartedCommand {
  readonly pid: number;
  /** What it got from `markForCommand`. */
  readonly mark: CommandMark;
  readonly hasEnded: () => boolean;
}

/**
 * What a command has started and is no longer in its process group. Some are known already, whatever they say of themselves:
 * a program can lose the mark, as when it is started without any variables or writes its name over them.
 */
async function leftGroup({ pid: command, mark, hasEnded: isDone }: StartedCommand, isKnown: (one: SeenProcess) => boolean): Promise<readonly SeenProcess[]> {
  const id = mark[MARK];
  if (id === undefined) return [];
  const { seen, holders } = await readWithHolders(id).catch(() => ({ seen: [], holders: new Set<number>() }));
  // While something is left in the group or the session, no other process gets the number of the one that has ended.
  const own = isDone() && seen.some(({ pid }) => pid === command) ? undefined : command;
  return withChildren(seen, (one) => (own !== undefined && [one.pid, one.groupId, one.sessionId].includes(own))
    || isKnown(one) || holders.has(one.pid) || hasVariable(one, MARK, id)).filter(({ groupId }) => groupId !== own);
}

const LOOK_AGAIN_MS = process.platform === 'linux' ? 10 : 50;
const nameOf = ({ pid, startTime }: SeenProcess): string => `${pid} ${startTime}`;

/** How many times GoodVibes ends in this process: then a command has as long as it works. */
let ends = 0;

/**
 * For when a command is ended, and called just before: ends what it has started outside its process group, by force once
 * `graceIsOver`.
 */
export async function endLeftGroup(command: StartedCommand, graceIsOver: Promise<unknown>): Promise<void> {
  const id = command.mark[MARK];
  // When GoodVibes itself ends, that comes later: see `endRestOfUnit`.
  if (ends > 0 || id === undefined) return;
  lookedFor.add(id);
  await endAllOutside(command, graceIsOver).finally(() => {
    lookedFor.delete(id);
    void forgetOpenFile(id);
  });
}

async function endAllOutside(command: StartedCommand, graceIsOver: Promise<unknown>): Promise<void> {
  // Once the command has ended, these stand below another process.
  const below = command.hasEnded() ? [] : numbersBelow(command.pid);
  const told = await leftGroup(command, ({ pid }) => below.includes(pid));
  await signalProcesses(told, 'SIGTERM');
  await graceIsOver;
  if (ends > 0) return;
  // Something may have been started in answer to that, and be starting others even now.
  for (const [known, killed] = [new Set(told.map(nameOf)), new Set<string>()]; ;) {
    const left = (await leftGroup(command, (one) => known.has(nameOf(one)))).filter((one) => !killed.has(nameOf(one)));
    if (left.length === 0) return;
    await signalProcesses(left, 'SIGKILL');
    for (const one of left) for (const names of [known, killed]) names.add(nameOf(one));
  }
}

/** How long a command has to end by itself. */
const COMMAND_GRACE_MS = 1_500;
/** How long the system may take to clear away a command that was killed. */
const KILLED_MS = 1_000;

interface EndOptions {
  readonly sandboxedWithBwrap: boolean;
  /** What it got from `markForCommand`. */
  readonly mark: CommandMark;
  readonly onForced?: (() => void) | undefined;
}

/** Those that were told to end and were not ended by force yet. */
const endingCommands = new Map<OwnGroupProcess, EndOptions>();

/**
 * Ends a command with everything it has started: gently first, and after 1.5 s by force. Then `onForced` is called, since
 * something that belongs to another user may still hold its output open.
 */
export function endCommand(proc: OwnGroupProcess, options: EndOptions): void {
  const graceIsOver = new Promise<void>((resolve) => {
    unrefTimer(setTimeout(() => {
      if (ends === 0 || !isThere(proc)) endByForce(proc);
      resolve();
    }, COMMAND_GRACE_MS));
  });
  void endLeftGroup({ pid: proc.pid, mark: options.mark, hasEnded: () => hasEnded(proc) }, graceIsOver).catch(() => {});
  signalCommand(proc, 'SIGTERM', options.sandboxedWithBwrap);
  endingCommands.set(proc, options);
}

function endByForce(proc: OwnGroupProcess): void {
  const options = endingCommands.get(proc);
  if (!options) return;
  endingCommands.delete(proc);
  signalCommand(proc, 'SIGKILL', options.sandboxedWithBwrap);
  options.onForced?.();
}

const isThere = (proc: OwnGroupProcess): boolean => (process.platform === 'win32' ? proc.exitCode === null : signalGroup(proc.pid, 0));

/** Commands that were told to end, and have their process group for themselves, are not told again. */
export function endingGroups(): ReadonlySet<number> {
  return new Set([...endingCommands.keys()].map(({ pid }) => pid));
}

/**
 * For when GoodVibes itself ends: from now on a command that is told to end has as long as it goes on working, and one
 * that does nothing is ended by force. The function it returns is called once nothing more is told to end, and settles
 * when all have ended. One that hangs in the system is not waited for.
 */
export function letCommandsFinish(say: SayWaiting): () => Promise<void> {
  ends += 1;
  const allTold = new AbortController();
  const forced: OwnGroupProcess[] = [];
  const ended = endToldPrograms({
    left: async () => {
      const there = [...endingCommands.keys()].filter(isThere);
      return there.length > 0 ? processesOfGroups(there.map(({ pid }) => pid)) : new Map();
    },
    kill: (programs) => {
      for (const proc of [...endingCommands.keys()].filter(({ pid }) => programs.has(pid))) {
        forced.push(proc);
        endByForce(proc);
      }
    },
    say,
    allTold: allTold.signal,
  });
  // Awaited only at the end. Until then, a failure must not end GoodVibes while that still stores what it has.
  ended.catch(() => {});
  return async () => {
    allTold.abort();
    await ended;
    ends -= 1;
    for (const proc of [...endingCommands.keys()].filter((one) => !isThere(one))) endingCommands.delete(proc);
    for (const giveUpAt = Date.now() + KILLED_MS; Date.now() < giveUpAt && forced.some(isThere);) {
      await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN_MS));
    }
  };
}
