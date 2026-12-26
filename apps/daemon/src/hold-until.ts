import { setTimeout as pause } from 'node:timers/promises';
import { acquireHomeSingleWriterLock, type HeldHomeLock } from '@goodvibes/kernel/home-lock';

const LOOK_MS = 1_000;

/** For a service that can't start yet: has the data folder meanwhile, so that everybody who waits for it is told `why`. */
export async function holdUntil(dataDir: string, why: string, isOver: () => boolean): Promise<void> {
  console.warn(`[goodvibes-daemon] ${why}`);
  let lock: HeldHomeLock | undefined;
  try {
    lock = acquireHomeSingleWriterLock(dataDir, { waitsFor: why });
  } catch {
    // Someone else has it, or there is no room for the lock either. Whoever needs it next says so.
  }
  do await pause(LOOK_MS); while (!isOver());
  lock?.release();
}
