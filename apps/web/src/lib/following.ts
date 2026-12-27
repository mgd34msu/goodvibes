/** Reads something again while it is shown, each time it may have changed. */
import { useEffect, useRef } from 'react';

const SECOND_MS = 1000;

/**
 * Runs `read` when `changes` is another one than before, and when the page comes back into view: once at a time and a second
 * apart, so that it is also shown while it goes on changing.
 * @param isShown the first reading, when it is opened, is not done here
 * @param isHeld it stays as it is for now, and is read after that
 */
export function useFollowing(changes: string, { isShown, isHeld = false }: { readonly isShown: boolean; readonly isHeld?: boolean }, read: () => Promise<void>): void {
  const now = useRef({ read, isReady: false, isDue: false, isRunning: false, seen: changes }).current;
  now.read = read;

  const follow = useRef(async (): Promise<void> => {
    now.isDue = true;
    if (now.isRunning) return;
    now.isRunning = true;
    while (now.isDue && now.isReady && !document.hidden) {
      now.isDue = false;
      await now.read().catch(() => {});
      await new Promise((resolve) => { setTimeout(resolve, SECOND_MS); });
    }
    now.isRunning = false;
  }).current;

  useEffect(() => {
    now.isReady = isShown && !isHeld;
    if (!isShown) now.isDue = false;
    else if (changes !== now.seen || now.isDue) void follow();
    now.seen = changes;
    return () => { now.isReady = false; };
  }, [changes, follow, isHeld, isShown, now]);

  useEffect(() => {
    if (!isShown) return undefined;
    const onView = (): void => { if (!document.hidden) void follow(); };
    document.addEventListener('visibilitychange', onView);
    return () => document.removeEventListener('visibilitychange', onView);
  }, [follow, isShown]);
}
