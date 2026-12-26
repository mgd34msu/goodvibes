/* The end of a program waits for its threads, and a thread that is in a long call, such as SQLite reading a large database, can't be interrupted. */
import { dlopen, FFIType } from 'bun:ffi';
import { LIBRARIES } from './connection-checks.ts';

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
