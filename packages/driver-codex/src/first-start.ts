import { readdir } from 'node:fs/promises';
import { orAborted } from '@goodvibes/driver-core';

const STATE_FILE = /^state.*\.sqlite$/;

/** The first starts of Codex that are under way, by its folder. */
const underWay = new Map<string, Promise<void>>();

const hasRunIn = (folder: string): Promise<boolean> =>
  readdir(folder).then((names) => names.some((name) => STATE_FILE.test(name)), () => false);

/**
 * At its first start in a folder Codex makes its databases there, and another Codex that starts meanwhile can fail.
 * So the others wait until the first has answered or ended. Gives the first what it has to call then, and
 * nothing to a start in a folder where Codex has run before.
 */
export async function firstStart(folder: string, signal: AbortSignal | undefined): Promise<(() => void) | undefined> {
  for (let before = underWay.get(folder); before; before = underWay.get(folder)) await orAborted(before, signal);
  const { promise, resolve } = Promise.withResolvers<void>();
  underWay.set(folder, promise);
  const isDone = (): void => {
    if (underWay.get(folder) === promise) underWay.delete(folder);
    resolve();
  };
  if (!(await hasRunIn(folder))) return isDone;
  isDone();
  return undefined;
}
