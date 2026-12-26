/** Files that are there whole or not at all, also when the program ends while it writes one. */
import { readdir, rename, rm, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

const PREFIX = 'unfinished-';

/** Where a file is written before it gets its own name. */
export const unfinishedPath = (path: string): string => join(dirname(path), `${PREFIX}${basename(path)}`);

export async function writeWhole(path: string, content: string | Uint8Array): Promise<void> {
  const unfinished = unfinishedPath(path);
  try {
    await writeFile(unfinished, content, { mode: 0o600 });
    await rename(unfinished, path);
  } catch (err) {
    await rm(unfinished, { force: true }).catch(() => {});
    throw err;
  }
}

/** Removes what an earlier start of the program left unfinished in this folder and those in it. */
export async function removeUnfinished(folder: string): Promise<void> {
  const names = await readdir(folder, { recursive: true }).catch(() => []);
  await Promise.all(names.filter((name) => basename(name).startsWith(PREFIX)).map(async (name) => {
    const path = join(folder, name);
    const file = await stat(path).catch(() => undefined);
    if (file && file.mtimeMs < performance.timeOrigin) await rm(path, { force: true });
  }));
}
