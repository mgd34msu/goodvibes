import { lstatSync } from 'node:fs';
import { join } from 'node:path';
import { openFolder, readProcesses, TO_READ, type HeldFolder } from '@goodvibes/sandbox';
import { readAndClose } from './held-files.ts';

/** What is left when GoodVibes is ended by force. Before version 4.5.0 it had all its temporary files in the Git folder. */
const LEFT = /^(?:gv-git-idx-\w+|gv-hunk-[\w-]+\.patch|gv-(?:index|try)-[\w-]+)$/;
/** A file that was put aside while Git brought an older one back. As long as it has another name too, it is not the only copy. */
const PUT_ASIDE = /^gv-revert-[\w-]+$/;

const LOCK = 'index.lock';

/** Whether it is a lock of GoodVibes itself, and the process that made it is gone. */
function isLockOfNobody(folder: HeldFolder): boolean {
  try {
    const text = readAndClose(folder.open(LOCK, TO_READ))?.toString() ?? '';
    const pid = /^GoodVibes (\d+)\n$/.exec(text)?.[1];
    if (pid !== undefined) process.kill(Number(pid), 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

const looked = new Set<string>();

/** Clears up in a Git folder, once per start of GoodVibes. What a Git still works with stays until the next one. */
export function clearLeftovers(gitDir: string): void {
  if (looked.has(gitDir)) return;
  looked.add(gitDir);
  // Nothing waits for it.
  void clear(gitDir).catch(() => {});
}

async function clear(gitDir: string): Promise<void> {
  const folder = openFolder(gitDir);
  try {
    // Git itself leaves such a lock when it is killed. That one may still be in use, so it stays, and whoever is stopped by it says so.
    if (folder.has(LOCK) && isLockOfNobody(folder)) folder.remove(LOCK);
    const left = (await folder.entries()).map(({ name }) => name).filter((name) => {
      if (!LEFT.test(name) && !PUT_ASIDE.test(name)) return false;
      const { ctimeMs, nlink } = lstatSync(join(gitDir, name));
      return ctimeMs < performance.timeOrigin && (LEFT.test(name) || nlink > 1);
    });
    if (left.length === 0) return;
    // macOS doesn't show with what its own Git works.
    const isGit = /^(?:\S*\/)?git\s/;
    const running = (await readProcesses()).filter(({ startedAt }) => startedAt < performance.timeOrigin).map(({ variables }) => variables);
    for (const name of left) {
      if (!running.some((variables) => variables.includes(name) || (process.platform === 'darwin' && isGit.test(variables)))) await folder.removeAll(name);
    }
  } finally {
    folder.close();
  }
}
