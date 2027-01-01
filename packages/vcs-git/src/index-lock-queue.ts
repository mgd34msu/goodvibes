import { withinLimit } from '@goodvibes/sandbox';
import { discoverRepoLayout } from './hardening.ts';

/** When all that was begun at an index so far has ended, by the Git folder it lies in. */
const ends = new Map<string, Promise<unknown>>();

/**
 * Work that changes what is staged goes one after the other in each worktree: a Git that finds another one at the index doesn't
 * wait for it, it gives up. `letGo` lets the next one begin before the work has ended. None of it may ask for a turn again before
 * that. With `signal` only the waiting is ended, the work has to look at it itself.
 */
export async function inTurn<T>(cwd: string, work: (letGo: () => void) => Promise<T>, signal?: AbortSignal | undefined): Promise<T> {
  const { gitDir } = discoverRepoLayout(cwd);
  if (gitDir === undefined) return work(() => {});
  const before = ends.get(gitDir);
  let letGo = (): void => {};
  const own = new Promise<void>((done) => { letGo = done; });
  const end: Promise<void> = Promise.all([before, own]).then(() => {
    if (ends.get(gitDir) === end) ends.delete(gitDir);
  });
  ends.set(gitDir, end);
  try {
    if (before) await withinLimit(before, signal);
    return await work(letGo);
  } finally {
    letGo();
  }
}
