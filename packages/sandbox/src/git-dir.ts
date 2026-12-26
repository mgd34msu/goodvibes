/* What Git takes for a Git folder. It passes over a `.git` that is none and looks for one further up. */
import { accessSync, constants, existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';

/** More than any name of a branch, so that nothing large is read by mistake. */
const LONGEST_HEAD = 8 * 1024;

function headIn(folder: string): string {
  const path = join(folder, 'HEAD');
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return `ref: ${readlinkSync(path)}`;
  return st.isFile() && st.size <= LONGEST_HEAD ? readFileSync(path, 'latin1') : '';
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
