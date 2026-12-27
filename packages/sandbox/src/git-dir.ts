/* What Git takes for a Git folder. It passes over a `.git` that is none and looks for one further up. */
import { accessSync, constants, existsSync, lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { join, resolve } from 'node:path';

/**
 * The folders in a Git folder, and in the one of a worktree, where Git writes to a file through a link, also what somebody
 * else has put into a commit or the name of a branch. A link that a command puts there would have the person's own Git write
 * to a file that is closed to commands, so none can be made in them.
 */
export const WITHOUT_LINKS: readonly string[] = ['logs', 'info', 'refs', 'rebase-merge', 'rebase-apply', 'sequencer'];
const oneOf = (names: readonly string[]): string => String.raw`^\/(?:${names.join('|').replaceAll('/', String.raw`\/`)})(?:\/|$)`;
/**
 * One of them or what is in one, by its path from the Git folder with a `/` before it. For JavaScript and Perl alike. Where
 * the folders are read-only and a helper makes what comes there, `objects` is left out but for its `info`: it would take
 * Git longer to save anything.
 */
export const IS_WITHOUT_LINKS = oneOf([...WITHOUT_LINKS, 'objects/info']);
/** The same where the kernel itself refuses links and nothing else. */
export const HAS_NO_RIGHT_TO_LINKS = oneOf([...WITHOUT_LINKS, 'objects']);
/** And where there is no helper either: then the folder of a worktree can only be open as a whole. */
export const foldersWithoutLinks = (gitFolder: string): readonly string[] => [...WITHOUT_LINKS, 'objects', 'worktrees'].map((name) => join(gitFolder, name));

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
