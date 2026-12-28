/* The end of a program waits for its threads, and a thread that is in a long call, such as SQLite reading a large database, can't be interrupted. */
import { dlopen, FFIType } from 'bun:ffi';
import { LIBRARIES } from './connection-checks.ts';

const NUMBERS = { SIGHUP: 1, SIGINT: 2 } as const;
const SIG_IGN = 1n;

/** Whether the program was started so that this signal does nothing to it, as long as nothing listens to it. */
export function ignoresSignal(name: keyof typeof NUMBERS): boolean {
  // `struct sigaction` begins with what is done on the signal, on every system.
  const action = new BigUint64Array(32);
  for (const library of LIBRARIES) {
    try {
      const { symbols } = dlopen(library, { sigaction: { args: [FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 } });
      return symbols.sigaction(NUMBERS[name], null, action) === 0 && action[0] === SIG_IGN;
    } catch {
      // Not the library of this system.
    }
  }
  return false;
}

type EndSignal = 'SIGINT' | 'SIGTERM' | 'SIGHUP';

let signals: readonly EndSignal[] | undefined;

/**
 * What a program that wants to end in order listens to. A closed terminal window sends the last one. A program started with
 * `nohup` goes on without its window: the system ignores that signal for it, but no longer once something listens to it.
 */
export function endSignals(): readonly EndSignal[] {
  signals ??= ignoresSignal('SIGHUP') ? ['SIGINT', 'SIGTERM'] : ['SIGINT', 'SIGTERM', 'SIGHUP'];
  return signals;
}

/** The threads that run, each with whether it is at work. */
const threads = new Map<Worker, () => boolean>();

/**
 * Lets `endProgram` end the program at once although this thread is at work. Only for one that loses nothing by it, so
 * it must not write what is still needed.
 */
export function endWithout(thread: Worker, isAtWork: () => boolean = () => true): void {
  threads.set(thread, isAtWork);
  thread.addEventListener('close', () => threads.delete(thread), { once: true });
}

let isInterrupted = false;

/**
 * This signal is why the program ends. After Ctrl+C `endProgram` ends it as that key does without a listener: a shell goes
 * on with the next step of its script or loop when a program only exits with 130.
 */
export function endAsInterrupted(by: NodeJS.Signals = 'SIGINT'): void {
  isInterrupted ||= by === 'SIGINT';
}

/**
 * Ends the program. `process.exit` alone waits for busy threads, and once a thread has ended, Bun has it leave out the
 * listeners for `exit`, which put the terminal back in order and take away temporary files.
 */
export function endProgram(code: number): never {
  const listeners = process.rawListeners('exit');
  process.removeAllListeners('exit');
  for (const listener of listeners) {
    try {
      listener.call(process, code);
    } catch {
      // The others get their turn.
    }
  }
  if (isInterrupted) {
    process.removeAllListeners('SIGINT');
    process.kill(process.pid, 'SIGINT');
  }
  if ([...threads.values()].some((isAtWork) => isAtWork())) {
    for (const library of LIBRARIES) {
      try {
        dlopen(library, { _exit: { args: [FFIType.i32], returns: FFIType.void } }).symbols._exit(code);
      } catch {
        // Not the library of this system.
      }
    }
  }
  process.exit(code);
}
