/* What Git takes for a Git folder. It passes over a `.git` that is none and looks for one further up. */
import { accessSync, closeSync, constants, existsSync, lstatSync, openSync, readFileSync, readlinkSync, readSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** So much of `HEAD` Git looks at here, however long it is. */
const START_OF_HEAD = 255;

function headIn(folder: string): string {
  const path = join(folder, 'HEAD');
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return `ref: ${readlinkSync(path)}`;
  if (!st.isFile()) return '';
  const file = openSync(path, 'r');
  try {
    const start = Buffer.alloc(START_OF_HEAD);
    return start.toString('latin1', 0, readSync(file, start));
  } finally {
    closeSync(file);
  }
}

/** Decides as Git does itself: `HEAD` names a branch or a commit, and `objects` and `refs` are there and open. */
export function isGitDir(folder: string): boolean {
  try {
    if (!/^(?:ref:[ \t\r\n]*refs\/|[0-9a-fA-F]{40})/.test(headIn(folder))) return false;
    const common = join(folder, 'commondir');
    const shared = existsSync(common) ? resolve(folder, readFileSync(common, 'utf8').replace(/[\r\n]+$/, '')) : folder;
    for (const name of ['objects', 'refs']) accessSync(join(shared, name), constants.X_OK);
    return true;
  } catch {
    return false;
  }
}
