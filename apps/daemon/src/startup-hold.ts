import { setTimeout as pause } from 'node:timers/promises';
import { acquireHomeSingleWriterLock, type HeldHomeLock } from '@goodvibes/kernel/home-lock';
import { endSignals } from '@goodvibes/sandbox/program-end';

const LOOK_MS = 1_000;
/** After a try that found no room on the disk, the next one comes after so many times as long as that has taken. */
export const REST_AFTER_TRY = 10;

/** For a service that can't start yet: has the data folder meanwhile, so that everybody who waits for it is told `why`. */
export async function holdUntil(dataDir: string, why: string, isOver: () => boolean): Promise<void> {
  console.warn(`[goodvibes-daemon] ${why}`);
  let lock: HeldHomeLock | undefined;
  try {
    lock = acquireHomeSingleWriterLock(dataDir, { waitsFor: why });
  } catch {
    // Someone else has it, or there is no room for the lock either. Whoever needs it next says so.
  }
  const letGo = (): void => {
    for (const signal of endSignals()) process.off(signal, endWithIt);
    lock?.release();
  };
  /** It says why nothing happens, so it must not stay behind. */
  const endWithIt = (signal: NodeJS.Signals): void => {
    letGo();
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  };
  for (const signal of endSignals()) process.on(signal, endWithIt);
  do await pause(LOOK_MS); while (!isOver());
  letGo();
}
