/**
 * When GoodVibes itself ends, each program it has started gets the time to finish what it is doing. All of its processes
 * are told to end, once: many programs take being told twice as an order to drop everything. Not told are the processes of
 * the sandbox: bubblewrap would end all that is in it at once, and a helper of GoodVibes has to go on for the others.
 */
import { basename } from 'node:path';
import { argumentsOf, canReadProcesses, saysItHelps, type SeenProcess, type SeenWithHolders } from './processes.ts';
import {
  byStart, forgetMark, hasEnded, keepMark, lookForThose, nameOf, processesOf, sandboxAbove, signalCommand, type StartedProgram,
} from './started-program.ts';
import { endToldPrograms, SHELLS, type RunningPrograms, type SayWaiting } from './told-to-end.ts';

export interface FinishingProgram extends StartedProgram {
  /** Of a terminal: the shells in it are told last. */
  readonly isTerminal?: boolean | undefined;
  /** Called when nothing of it is left that could be ended. */
  readonly onEnd?: (() => void) | undefined;
}

/** What is known of a program that ends, each process by its name. */
export interface KnownProcesses {
  /** All that have been seen of it. */
  readonly known: Set<string>;
  /** Those of them that belong to its sandbox. */
  readonly above: Set<string>;
}

interface Finishing extends KnownProcesses {
  readonly program: FinishingProgram;
  /** Those that are stopped until the others have finished. */
  held: ReadonlySet<string>;
  told: Promise<void>;
}

const finishing = new Set<Finishing>();
/** How many times GoodVibes ends in this process. */
let ends = 0;

export const isEnding = (): boolean => ends > 0;

function add(program: FinishingProgram): Finishing {
  const one: Finishing = { program, known: new Set(), above: new Set(), held: new Set(), told: Promise.resolve() };
  finishing.add(one);
  keepMark(program.mark);
  return one;
}

function remove(one: Finishing): void {
  finishing.delete(one);
  forgetMark(one.program.mark);
}

/** `SIGPWR` on Linux, whose name Bun doesn't know. It tells a helper to wait for everything in the sandbox. */
const WAIT_FOR_ALL = 30;

const signal = (processes: readonly SeenProcess[], ...signals: readonly (NodeJS.Signals | number)[]): void => {
  for (const { pid } of processes) {
    for (const one of signals) {
      try {
        process.kill(pid, one);
      } catch {
        // It has ended.
      }
    }
  }
};

/** A shell that waits for what is typed, or for what was typed last. One that runs a script has its name as an argument. */
const waitsForPerson = ([shell = '', ...args]: readonly string[]): boolean =>
  SHELLS.has(basename(shell).replace(/^-/, '')) && args.every((one) => one.startsWith('-') && !/^-\w*c/.test(one));

interface Parts {
  readonly work: readonly SeenProcess[];
  /** In a terminal, what the others need to stay in it, and what would go on with the next command when they have ended. */
  readonly waiting: readonly SeenProcess[];
  readonly ofSandbox: readonly SeenProcess[];
}

async function partsOf({ program, known, above }: Finishing, look: SeenWithHolders): Promise<Parts> {
  const { processesAbove, isTerminal } = program;
  if (above.size < processesAbove) for (const one of sandboxAbove(program, look.seen)) above.add(nameOf(one));
  const all = await Promise.all(processesOf(program, look, known).map(async (one) => ({ one, args: await argumentsOf(one) })));
  for (const { one } of all) known.add(nameOf(one));
  const ofSandbox = all.filter(({ one }) => above.has(nameOf(one)));
  const others = all.filter((each) => !ofSandbox.includes(each)).sort((a, b) => byStart(a.one, b.one));
  const shells = isTerminal ? others.filter(({ args }) => waitsForPerson(args)) : [];
  // The first one of a terminal takes that along when it ends.
  const busy = others.filter((each, i) => !shells.includes(each) && !(isTerminal && i === 0));
  const work = busy.length > 0 ? busy : others.filter((each) => !shells.includes(each));
  const waiting = others.filter((each) => !work.includes(each));
  const [first, second, third] = [work, waiting, ofSandbox].map((part) => part.map(({ one }) => one));
  return { work: first!, waiting: second!, ofSandbox: third! };
}

let nextLook: Promise<SeenWithHolders> | undefined;

/** One look for all that are told at this moment. It begins after that, so that nothing of them is missed. */
const lookSoon = (): Promise<SeenWithHolders> => nextLook ??= new Promise((resolve) => { setImmediate(resolve); }).then(() => {
  nextLook = undefined;
  return lookForThose([...finishing].map(({ program }) => program));
});

async function tell(one: Finishing): Promise<void> {
  const { proc, sandboxedWithBwrap } = one.program;
  const look = await lookSoon();
  const { work, waiting, ofSandbox } = await partsOf(one, look);
  if (work.length + waiting.length === 0) {
    // Nothing of it runs yet. Or the system doesn't tell about it, and then it is told as at any other time.
    signalCommand(proc, ofSandbox.length > 0 ? 'SIGKILL' : 'SIGTERM', sandboxedWithBwrap);
    return;
  }
  if (sandboxedWithBwrap) {
    // What is left in the sandbox would end with the command itself, but these wait for it now.
    for (const each of ofSandbox) if (each.pid !== proc.pid) signal([each], saysItHelps(await argumentsOf(each)) ? WAIT_FOR_ALL : 'SIGSTOP');
  }
  if (work.length > 0) {
    signal(waiting, 'SIGSTOP');
    one.held = new Set(waiting.map(nameOf));
    // One that was stopped hears it only when it goes on.
    signal(work, 'SIGTERM', 'SIGCONT');
  } else {
    letShellsEnd(waiting);
  }
}

/** A shell that waits for the person pays no attention to the first of these. */
const letShellsEnd = (shells: readonly SeenProcess[]): void => signal(shells, 'SIGTERM', 'SIGHUP', 'SIGCONT');

/** Those that have not finished yet. What has nothing more to do ends on the way. */
async function lookAtAll(): Promise<RunningPrograms> {
  if (finishing.size === 0) return new Map();
  await Promise.all([...finishing].map(({ told }) => told));
  const look = canReadProcesses ? await lookForThose([...finishing].map(({ program }) => program)) : { seen: [], holders: new Map() };
  const left = new Map<number, readonly number[]>();
  for (const one of [...finishing]) {
    const { proc } = one.program;
    const { work, waiting, ofSandbox } = await partsOf(one, look);
    if (one.held.size > 0 && work.every((each) => one.held.has(nameOf(each)))) {
      one.held = new Set();
      signal(work, 'SIGTERM', 'SIGCONT');
      letShellsEnd(waiting);
    }
    if (work.length + waiting.length === 0) signal(ofSandbox.filter(({ pid }) => pid !== proc.pid), 'SIGCONT');
    const those = [work, waiting, ofSandbox].find((some) => some.length > 0);
    if (those) {
      left.set(proc.pid, those.map(({ pid }) => pid));
    } else if (!hasEnded(proc)) {
      left.set(proc.pid, [proc.pid]);
    } else {
      end(one);
    }
  }
  return left;
}

function end(one: Finishing): void {
  remove(one);
  one.program.onEnd?.();
}

/**
 * For a program that has been told to end and is ended by force after a moment. When GoodVibes itself ends before that, it
 * gets its time as well. Whoever ends it adds what they see of it, and calls `forget` when it has ended.
 */
export function noteTold(program: FinishingProgram): KnownProcesses & { readonly forget: () => void } {
  const one = add(program);
  return { known: one.known, above: one.above, forget: () => remove(one) };
}

/**
 * Tells a program to end when GoodVibes itself is ending, and settles when it has been told. It then has as long as it goes
 * on working. Undefined at any other time.
 */
export function letFinish(program: FinishingProgram): Promise<void> | undefined {
  if (!isEnding()) return undefined;
  const one = add(program);
  one.told = (canReadProcesses ? tell(one) : Promise.resolve(program.proc.kill())).catch(() => {});
  return one.told;
}

/** All processes of the programs that were told to end and have not finished. */
export async function finishingProcesses(): Promise<ReadonlySet<number>> {
  if (finishing.size === 0) return new Set();
  await Promise.all([...finishing].map(({ told }) => told));
  const look = await lookForThose([...finishing].map(({ program }) => program));
  return new Set([...finishing].flatMap(({ program, known }) => processesOf(program, look, known)).map(({ pid }) => pid));
}

/** How long the system may take to clear away what was killed. */
const KILLED_MS = 1_000;
const LOOK_AGAIN_MS = process.platform === 'linux' ? 10 : 50;

/**
 * For when GoodVibes itself ends: from now on what is told to end has as long as it goes on working, and what does nothing
 * is ended by force. The function it returns is called once nothing more is told to end, and settles when all have ended.
 * One that hangs in the system is not waited for.
 */
export function letCommandsFinish(say: SayWaiting): () => Promise<void> {
  ends += 1;
  const allTold = new AbortController();
  const ended = endToldPrograms({
    left: lookAtAll,
    kill: (programs) => {
      for (const { program: { proc, sandboxedWithBwrap } } of finishing) {
        const pids = programs.get(proc.pid);
        if (!pids) continue;
        // These first: at the end of a terminal's first process, the system tells the others in it once more to end.
        for (const pid of pids) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // It has ended.
          }
        }
        signalCommand(proc, 'SIGKILL', sandboxedWithBwrap);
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
    for (const giveUpAt = Date.now() + KILLED_MS; Date.now() < giveUpAt && (await lookAtAll()).size > 0;) {
      await new Promise((resolve) => setTimeout(resolve, LOOK_AGAIN_MS));
    }
    for (const one of [...finishing]) end(one);
    ends -= 1;
  };
}
