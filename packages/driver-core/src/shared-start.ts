import { readdir, realpath, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { orAborted } from './sign-in-flow.ts';

/** The first starts that are under way, by the folder. */
const underWay = new Map<string, Promise<void>>();
/** The programs, each as it was installed last, that have answered in a folder. */
const known = new Set<string>();

interface Place {
  readonly folder: string;
  /** Whether the file with this name in the folder belongs to the program's database. */
  readonly isDatabase: (name: string) => boolean;
}

const timeOf = (path: string, time: 'ctimeMs' | 'mtimeMs'): Promise<number> => stat(path).then((is) => is[time], () => 0);

/** When the database was written in last, 0 without one. */
async function writtenLast({ folder, isDatabase }: Place): Promise<number> {
  const names = await readdir(folder).catch(() => []);
  return Math.max(0, ...await Promise.all(names.filter(isDatabase).map((name) => timeOf(join(folder, name), 'mtimeMs'))));
}

/** To be called once the program answers, and when it has ended. */
export type FirstStart = (hasAnswered: boolean) => void;

/**
 * At its first start in a folder, and after an update, a program makes or changes its database there, and one that starts
 * meanwhile can fail. So the others wait until the first has answered or ended. Gives nothing to a start of a program that
 * has run in the folder as it is installed now.
 */
export async function firstStart(
  { program, ...place }: Place & { readonly program: string },
  signal: AbortSignal | undefined,
): Promise<FirstStart | undefined> {
  const { folder } = place;
  const installed = await timeOf(await realpath(program).catch(() => program), 'ctimeMs');
  const key = JSON.stringify([program, installed, folder]);
  for (let before = underWay.get(folder); before; before = underWay.get(folder)) await orAborted(before, signal);
  if (known.has(key)) return undefined;
  const { promise, resolve } = Promise.withResolvers<void>();
  underWay.set(folder, promise);
  const isDone = (hasAnswered: boolean): void => {
    if (hasAnswered) known.add(key);
    if (underWay.get(folder) === promise) underWay.delete(folder);
    resolve();
  };
  if (await writtenLast(place) <= installed) return isDone;
  isDone(true);
  return undefined;
}
