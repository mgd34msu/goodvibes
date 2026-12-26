/* The end of a program waits for its threads, and a thread that is in a long call, such as SQLite reading a large database, can't be interrupted. */
import { dlopen, FFIType } from 'bun:ffi';
import { LIBRARIES } from './connection-checks.ts';

let busy = 0;

function leave(code: number): void {
  // Those that were added later would not get their turn any more.
  const listeners = process.rawListeners('exit');
  for (const listener of listeners.slice(listeners.indexOf(leave) + 1)) {
    try {
      listener.call(process, code);
    } catch {
      // The others get theirs.
    }
  }
  for (const library of LIBRARIES) {
    try {
      dlopen(library, { _exit: { args: [FFIType.i32], returns: FFIType.void } }).symbols._exit(code);
    } catch {
      // Not the library of this system.
    }
  }
}

/**
 * Lets the program end at once although this thread is at work. Only for one that loses nothing by it, so it must not
 * write what is still needed.
 */
export function endWithout(thread: Worker): void {
  if (busy === 0) process.on('exit', leave);
  busy += 1;
  thread.addEventListener('close', () => {
    busy -= 1;
    if (busy === 0) process.off('exit', leave);
  }, { once: true });
}
