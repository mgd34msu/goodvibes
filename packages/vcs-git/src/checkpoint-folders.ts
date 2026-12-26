import { realpathSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { findGitRepoRoot, type VcsContainmentOptions } from './index.ts';

/** A folder a session works in that lies in a repository. */
export interface SessionGitFolder {
  /** The folder as the session names it. */
  readonly dir: string;
  readonly path: string;
  readonly repoRoot: string;
}

function canonical(path: string): string {
  try {
    return realpathSync(resolve(path));
  } catch {
    return resolve(path);
  }
}

function isInside(folder: string, path: string): boolean {
  const rel = relative(folder, path);
  return rel === '' || (rel !== '..' && !rel.startsWith('../') && !isAbsolute(rel));
}

/**
 * The folders of a session that lie in a repository, in the given order. A folder inside another one of the same
 * repository is left out: the outer one covers it. These are what checkpoints stand for and all a rewind may touch,
 * also where the repository is larger than the folder. `onFailed` hears of those whose repository can't be opened.
 */
export async function resolveSessionGitFolders(
  dirs: readonly string[],
  containment?: VcsContainmentOptions,
  onFailed?: (dir: string, error: unknown) => void,
): Promise<readonly SessionGitFolder[]> {
  const found: SessionGitFolder[] = [];
  for (const dir of dirs) {
    try {
      const root = await findGitRepoRoot(dir, containment);
      if (root) found.push({ dir, path: canonical(dir), repoRoot: canonical(root) });
    } catch (err) {
      onFailed?.(dir, err);
    }
  }
  return found.filter((folder, i) => !found.some((other, j) =>
    other.repoRoot === folder.repoRoot
    && isInside(other.path, folder.path)
    && (other.path !== folder.path || j < i)));
}

/**
 * Where a checkpoint of `checkpointPath` is put back: in that folder, as far as the session still works there.
 * Checkpoints made by 4.3.0 and earlier name the whole repository; of those only the session's folders are put back.
 * Empty when the session works in none of it, an error when the repository can't be opened.
 */
export async function resolveCheckpointFolders(
  checkpointPath: string,
  folders: readonly SessionGitFolder[],
  containment?: VcsContainmentOptions,
): Promise<readonly string[]> {
  const root = await findGitRepoRoot(checkpointPath, containment);
  if (!root) return [];
  const path = canonical(checkpointPath);
  const repoRoot = canonical(root);
  const same = folders.filter((folder) => folder.repoRoot === repoRoot);
  if (same.some((folder) => isInside(folder.path, path))) return [path];
  return same.filter((folder) => isInside(path, folder.path)).map((folder) => folder.path);
}
