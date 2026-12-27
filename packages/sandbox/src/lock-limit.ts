/**
 * On Linux there is a limit for file locks that the system hands on from each process to all it starts and that nothing
 * heeds since version 2.4.25. So a number in its place stays through a new session, an emptied environment, closed files
 * and a parent that has ended.
 */
import { readFileSync } from 'node:fs';
import { dlopen, FFIType } from 'bun:ffi';
import { LIBRARIES } from './connection-checks.ts';

const RLIMIT_LOCKS = 10;
export const NO_LIMIT = 2n ** 64n - 1n;
/** The numbers of programs go from here to twice that: above any limit someone has set, and below what `markWhatIsStarted` sets. */
const FIRST_NUMBER = 2n ** 48n;
/** The same for the commands of a session. The upper half of a number is the session's own. */
const FIRST_OF_SESSIONS = 2n ** 60n;

export interface LockLimits {
  /** A process may set its own to anything up to `highest`. */
  readonly own: bigint;
  /** Anyone may lower it, but only the administrator may raise it. */
  readonly highest: bigint;
}

type Call = (limit: number, limits: BigUint64Array) => number;

let calls: { readonly getrlimit: Call; readonly setrlimit: Call } | null | undefined;

function limitCalls(): NonNullable<typeof calls> | null {
  if (calls !== undefined) return calls;
  calls = null;
  const call = { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 } as const;
  for (const library of process.platform === 'linux' ? LIBRARIES : []) {
    try {
      calls = dlopen(library, { getrlimit: call, setrlimit: call }).symbols;
      break;
    } catch {
      // Not the library of this system.
    }
  }
  return calls;
}

/** Those of any process. `undefined` when they can't be read. */
export function lockLimitsOf(pid: number): LockLimits | undefined {
  try {
    const [, own, highest] = /^Max file locks +(\S+) +(\S+)/m.exec(readFileSync(`/proc/${pid}/limits`, 'latin1')) ?? [];
    const valueOf = (text: string): bigint => (text === 'unlimited' ? NO_LIMIT : BigInt(text));
    return own === undefined || highest === undefined ? undefined : { own: valueOf(own), highest: valueOf(highest) };
  } catch {
    return undefined;
  }
}

/** Sets those of this process, and with it of all it starts from now on. */
export function setLockLimits({ own, highest }: LockLimits): boolean {
  return limitCalls()?.setrlimit(RLIMIT_LOCKS, new BigUint64Array([own, highest])) === 0;
}

/**
 * What the ids of the commands of a session begin with, by the folder of the session. Its commands may signal what carries it
 * (see "signal-answers.ts"), also when that was started before GoodVibes was.
 */
export const sessionPart = (sessionFolder: string): string => BigInt.asUintN(28, Bun.hash.xxHash64(sessionFolder)).toString(16).padStart(7, '0');

/** The number of a program with this id. No other gets it, also not after a restart: it is as random as the id. */
export function numberOf(id: string): bigint {
  const hash = Bun.hash.xxHash64(id);
  const session = /^[\da-f]{7}(?=-)/.exec(id)?.[0];
  return session === undefined ? FIRST_NUMBER + BigInt.asUintN(48, hash) : FIRST_OF_SESSIONS + (BigInt(`0x${session}`) << 32n) + BigInt.asUintN(32, hash);
}

function limitsNow(): LockLimits {
  const now = new BigUint64Array(2);
  limitCalls()?.getrlimit(RLIMIT_LOCKS, now);
  const [own = 0n, highest = 0n] = now;
  return { own, highest };
}

/** Whether programs can be started with a number. Not so where the limit was set lower, as in some containers. */
export function canGiveNumbers(): boolean {
  const limits = limitsNow();
  return limits.highest >= 2n * FIRST_OF_SESSIONS && setLockLimits(limits);
}

/**
 * Starts a program that carries the number of this id, as all it starts will. The limit holds for this process as a whole,
 * so nothing else may start a program meanwhile: `start` does it at once, and the threads of GoodVibes never do.
 */
export function startWithNumber<T>(id: string, start: () => T): T {
  const before = limitsNow();
  setLockLimits({ own: numberOf(id), highest: before.highest });
  try {
    return start();
  } finally {
    setLockLimits(before);
  }
}
