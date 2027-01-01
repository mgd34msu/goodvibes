/**
 * Installing, updating and removing a plugin puts one folder in the place of another. When that is cut off by force,
 * whoever looks at the plugins next finds the leftovers, and makes it all of the new version or all of the one before.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { isLeftBehind, removeTree } from '@goodvibes/sandbox';

export interface SwapNames {
  /** The new folder, until it is whole. */
  readonly stage: string;
  /** The folder before, until all of the new one is in its place. One that is kept has the name of `keptName` in front. */
  readonly before: string;
  /** The new receipt. It is written when the new folder is whole, and has this name until that is in its place. */
  readonly receipt: string;
}

/** The folder with the files of the version that ran last, until a newer one has started (`last-run-version.ts`). */
export const keptName = (plugin: string): string => `.ran-last-${plugin}`;

/** The folders this process is in the middle of writing or deleting, by their names. */
export const beingWritten = new Set<string>();

const deletions = new Set<Promise<void>>();

/** For a program that is about to end or that needs the room on the disk. */
export async function deletionsEnded(): Promise<void> {
  await Promise.all(deletions);
}

/**
 * Deletes a folder that isn't needed any more, while everything else goes on. It gets the name of one that never comes
 * back, and `finishSwaps` deletes what is left when this is cut off.
 */
export function deleteAside(folder: string, plugin: string): void {
  const isAside = basename(folder).startsWith('.staging-');
  const gone = isAside ? folder : join(dirname(folder), swapNames(plugin).stage);
  if (!isAside) renameSync(folder, gone);
  beingWritten.add(basename(gone));
  const deletion = removeTree(gone).catch(() => { /* See above. */ }).finally(() => {
    beingWritten.delete(basename(gone));
    deletions.delete(deletion);
  });
  deletions.add(deletion);
}

/** What an installation calls its folders and its file. The plugin has its kind in front of its name. */
export function swapNames(plugin: string, isKept = false): SwapNames {
  const mark = `.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  return { stage: `.staging-${plugin}${mark}`, before: `${isKept ? keptName(plugin) : `.backup-${plugin}`}${mark}`, receipt: `${plugin}.json${mark}` };
}

/** Each of what is in a folder. One that can't be put right is tried again the next time. */
function forEachIn(folder: string, putRight: (name: string) => void): void {
  let names: readonly string[] = [];
  try {
    if (lstatSync(folder).isDirectory()) names = readdirSync(folder);
  } catch {
    // Nothing was installed yet.
  }
  for (const name of names) {
    try {
      putRight(name);
    } catch {
      // See above.
    }
  }
}

const writtenAt = (file: string): number => lstatSync(file, { throwIfNoEntry: false })?.mtimeMs ?? 0;

export function finishSwaps(ecosystemDir: string): void {
  const bundles = join(ecosystemDir, 'bundles');
  const receipts = join(ecosystemDir, 'installed');
  forEachIn(receipts, (name) => {
    const [, plugin, mark, isOld] = /^(.+)\.json(\.tmp\.\d+\.[0-9a-f]+(-[0-9a-f-]+)?)$/.exec(name) ?? [];
    const left = join(receipts, name);
    if (!plugin || !isLeftBehind(left)) return;
    const receipt = join(receipts, `${plugin}.json`);
    // The names of GoodVibes 4.4.0 and earlier don't tell which folder a receipt is for. It was written after all that is in it.
    const inPlace = writtenAt(join(bundles, plugin, 'goodvibes-bundle.json'));
    const isInPlace = isOld ? inPlace > writtenAt(receipt) && inPlace <= writtenAt(left) : !existsSync(join(bundles, `.staging-${plugin}${mark}`));
    if (isInPlace) renameSync(left, receipt);
    else rmSync(left, { force: true });
  });
  forEachIn(bundles, (name) => {
    const left = join(bundles, name);
    // The same versions named no process.
    const [, kind, plugin, mark] = /^\.(staging|backup)-(.+?)(\.tmp\.\d+\.[0-9a-f]{12}|-[0-9a-f]{8}-[0-9a-f]{3})$/.exec(name)
      ?? /^\.(ran-last)-(.+?)(\.tmp\.\d+\.[0-9a-f]{12})?$/.exec(name) ?? [];
    if (!plugin || beingWritten.has(name) || (mark?.startsWith('.tmp.') && !isLeftBehind(left))) return;
    const isInstalled = existsSync(join(receipts, `${plugin}.json`));
    if (kind !== 'staging' && mark && isInstalled && !existsSync(join(bundles, plugin))) {
      renameSync(left, join(bundles, plugin));
    } else if (kind === 'ran-last' && isInstalled) {
      if (!mark) return;
      if (existsSync(join(bundles, keptName(plugin)))) deleteAside(left, plugin);
      else renameSync(left, join(bundles, keptName(plugin)));
    } else {
      deleteAside(left, plugin);
    }
  });
}
