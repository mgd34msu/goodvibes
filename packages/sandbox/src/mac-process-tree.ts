/**
 * Which processes belong to a program on macOS, also when they have left its session, closed its open file and lost their
 * parent. The system tells for each process the number of the one that has started it, as long as it runs. And a command never
 * leaves its sandbox, whose rules hold a name that only this one has. A program without a sandbox is followed from its start.
 */
import { followedProcesses, followProgram, forgetFollowed, isFollowed, prepareToFollow } from './mac-fork-thread.ts';
import { readLeft } from './mac-orphan-record.ts';
import type { FollowedProcess } from './mac-fork-watch.ts';
import { mayLookFor, numbersOnMac, ownOnMac } from './mac-processes.ts';

/** In the rules for a command with this id, as a service it may look for. There is none. */
export const sandboxNameOf = (id: string): string => `goodvibes.sandbox.${id}`;

/**
 * What runs in the sandbox with this id, also when an earlier GoodVibes has started it. `known`: what did so before. As long as any
 * of that is still there, nothing else is looked for.
 */
export function runningIn(id: string, known: readonly number[] = []): readonly number[] {
  const isIn = (pid: number): boolean => !mayLookFor(pid) && mayLookFor(pid, sandboxNameOf(id));
  const still = known.filter(isIn);
  return still.length > 0 ? still : ownOnMac().filter(isIn);
}

/**
 * What runs in any sandbox of the GoodVibes with this `serviceName`. The rules for a command allow it nothing but some names, and this is
 * one of them. The rules for GoodVibes' own Git allow everything but this name.
 */
export const runningFrom = (service: string): readonly number[] => ownOnMac().filter((pid) => mayLookFor(pid) !== mayLookFor(pid, sandboxNameOf(service)));

/** By the id of a program, the numbers of all that has been seen of it. They stay known when a process has ended. */
const families = new Map<string, Set<bigint>>();
/** Those whose sandbox was recognised. Whatever they start is in it. */
const inSandbox = new Set<string>();

/** For when a program is started, and before it is ended. */
export function noteFamily(id: string, pids: readonly number[]): void {
  if (process.platform !== 'darwin') return;
  const family = families.get(id) ?? new Set();
  families.set(id, family);
  for (const pid of pids) {
    const numbers = numbersOnMac(pid);
    if (numbers) family.add(numbers.own);
  }
}

/**
 * Starts a program that has no sandbox. All that it starts is noted at once, since nothing may show later whose it is.
 */
export function startFollowed<T extends { readonly pid: number }>(id: string, start: () => T): T {
  if (process.platform !== 'darwin') return start();
  prepareToFollow(id);
  const started = start();
  followProgram(id, started.pid);
  return started;
}

/** By the id of a program, those that it or something else that goes on has started. */
const doubtful = new Map<string, readonly FollowedProcess[]>();

/**
 * After a look at all processes and before `familiesOf`, so that all those are known which were there at that look. `areEnding`:
 * whether these programs end now, with everything they have started.
 */
export async function noteFollowed(programs: readonly string[], areEnding: boolean): Promise<void> {
  const seen = await followedProcesses(programs, areEnding);
  for (const id of programs) {
    const possible = seen.filter(({ ids }) => ids.includes(id));
    for (const { own, isTheirs } of possible) if (isTheirs) families.get(id)?.add(own);
    doubtful.set(id, possible.filter(({ isTheirs }) => !isTheirs));
  }
}

/** The processes of which nobody can say whether this program has started them, after `familiesOf`. Undefined when that isn't known. */
export function doubtfulOf(id: string): readonly number[] | undefined {
  if (!isFollowed(id)) return undefined;
  const isKnown = (own: bigint): boolean => [...families.values()].some((family) => family.has(own));
  return doubtful.get(id)?.filter(({ own }) => !isKnown(own)).map(({ pid }) => pid);
}

export function forgetFamily(id: string): void {
  families.delete(id);
  inSandbox.delete(id);
  doubtful.delete(id);
  forgetFollowed(id);
}

/** Whether everything this program has started can be told from what others have started. */
export const isFamilyKnown = (id: string): boolean => inSandbox.has(id);

interface OnMac {
  readonly pid: number;
  readonly parentPid: number;
}

/** For each of these programs, all of these processes that are its own. `known` are those that are found in another way. */
export function familiesOf(
  ids: readonly string[],
  seen: readonly OnMac[],
  known: (id: string) => Iterable<number>,
): ReadonlyMap<string, ReadonlySet<number>> {
  const numbers = new Map(seen.map(({ pid }) => [pid, numbersOnMac(pid)]));
  const underRules = seen.filter(({ pid }) => !mayLookFor(pid));
  return new Map(ids.map((id) => {
    // Of a program that an earlier GoodVibes has started, only that is known.
    const family = families.get(id) ?? new Set(readLeft(id));
    const own = new Set<number>();
    const add = (pid: number): void => {
      own.add(pid);
      const number = numbers.get(pid)?.own;
      if (number !== undefined) family.add(number);
    };
    for (const { pid } of underRules) {
      if (!mayLookFor(pid, sandboxNameOf(id))) continue;
      add(pid);
      inSandbox.add(id);
    }
    for (const pid of known(id)) add(pid);
    const isNoted = (pid: number): boolean => {
      const { own: number = 0n, parent = 0n } = numbers.get(pid) ?? {};
      return family.has(number) || family.has(parent);
    };
    for (let count = -1; count !== own.size;) {
      count = own.size;
      for (const { pid, parentPid } of seen) if (!own.has(pid) && (own.has(parentPid) || isNoted(pid))) add(pid);
    }
    return [id, own];
  }));
}
