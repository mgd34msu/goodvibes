/** The commits that were begun in this browser and have not ended yet, each with its computer and its folder. */
import { safeRemoveLocalStorage } from './safe-browser.ts';

const BEGUN_PREFIX = 'gv_commit:';
export const keysOf = (computer: string): string => `${BEGUN_PREFIX}${encodeURIComponent(computer)}:`;

/** For a sign-out. */
export function forgetBegunCommits(): void {
  try {
    for (const key of Object.keys(window.localStorage)) if (key.startsWith(BEGUN_PREFIX)) safeRemoveLocalStorage(key);
  } catch {
    // No storage, so nothing is kept in it.
  }
}
