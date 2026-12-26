/** The files of a folder, for the list that comes up while one is named with `@` in a message. */
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { removeIfUnfinished } from '@goodvibes/sandbox';

const LEFT_OUT = new Set(['.git', 'node_modules', 'dist', 'dist-types', 'target', '.next', '.turbo', 'build']);
const READ_AT_ONCE = 32;

/** The first `most` files with `query` in their path. Those of a folder come before those of the folders in it. */
export async function findFiles(root: string, query: string, most: number): Promise<string[]> {
  const wanted = query.trim().toLowerCase();
  const found: string[] = [];
  for (let folders = ['']; folders.length > 0;) {
    const inside: string[] = [];
    for (let at = 0; at < folders.length; at += READ_AT_ONCE) {
      const together = folders.slice(at, at + READ_AT_ONCE);
      const read = await Promise.all(together.map((folder) => readdir(join(root, folder), { withFileTypes: true }).catch(() => [])));
      for (const [i, entries] of read.entries()) {
        for (const entry of entries) {
          if (LEFT_OUT.has(entry.name)) continue;
          const path = together[i] ? `${together[i]}/${entry.name}` : entry.name;
          if (entry.isDirectory()) inside.push(path);
          else if (entry.isFile() && path.toLowerCase().includes(wanted) && !removeIfUnfinished(join(root, path))) found.push(path);
          if (found.length >= most) return found;
        }
      }
    }
    folders = inside;
  }
  return found;
}
