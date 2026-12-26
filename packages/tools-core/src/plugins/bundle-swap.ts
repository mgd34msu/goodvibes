/**
 * Installing, updating and removing a plugin puts one folder in the place of another. When that is cut off by force,
 * whoever looks at the plugins next finds the leftovers, and makes it all of the new version or all of the one before.
 */
import { randomBytes } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isLeftBehind, removeTreeSync } from '@goodvibes/sandbox';

export interface SwapNames {
  /** The new folder, until it is whole. */
  readonly stage: string;
  /** The folder before, until all of the new one is in its place. */
  readonly before: string;
  /** The new receipt. It is written when the new folder is whole, and has this name until that is in its place. */
  readonly receipt: string;
}

/** What an installation calls its folders and its file. The plugin has its kind in front of its name. */
export function swapNames(plugin: string): SwapNames {
  const mark = `.tmp.${process.pid}.${randomBytes(6).toString('hex')}`;
  return { stage: `.staging-${plugin}${mark}`, before: `.backup-${plugin}${mark}`, receipt: `${plugin}.json${mark}` };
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

export function finishSwaps(ecosystemDir: string): void {
  const bundles = join(ecosystemDir, 'bundles');
  const receipts = join(ecosystemDir, 'installed');
  forEachIn(receipts, (name) => {
    const [, plugin, mark] = /^(.+)\.json(\.tmp\.\d+\.[0-9a-f]{12})$/.exec(name) ?? [];
    if (!plugin || !isLeftBehind(name)) return;
    if (existsSync(join(bundles, `.staging-${plugin}${mark}`))) rmSync(join(receipts, name), { force: true });
    // The new folder is in its place already.
    else renameSync(join(receipts, name), join(receipts, `${plugin}.json`));
  });
  forEachIn(bundles, (name) => {
    // GoodVibes 4.4.0 and earlier named no process.
    const [, kind, plugin, mark] = /^\.(staging|backup)-(.+?)(\.tmp\.\d+\.[0-9a-f]{12}|-[0-9a-f]{8}-[0-9a-f]{3})$/.exec(name) ?? [];
    if (!plugin || (mark?.startsWith('.tmp.') && !isLeftBehind(name))) return;
    const isMissing = !existsSync(join(bundles, plugin)) && existsSync(join(receipts, `${plugin}.json`));
    if (kind === 'backup' && isMissing) renameSync(join(bundles, name), join(bundles, plugin));
    else removeTreeSync(join(bundles, name));
  });
}
