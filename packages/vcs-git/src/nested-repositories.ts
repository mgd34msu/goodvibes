import { lstatSync, readdirSync, readFileSync, statSync, type Dirent } from 'node:fs';
import { join } from 'node:path';

const GIT_POINTER_MAX_BYTES = 8 * 1024;

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isBareRepository(dir: string): boolean {
  try {
    return (
      lstatSync(join(dir, 'HEAD')).isFile()
      && statSync(join(dir, 'objects')).isDirectory()
      && statSync(join(dir, 'refs')).isDirectory()
    );
  } catch {
    return false;
  }
}

/**
 * True when `dir` is the top of a Git repository of its own: a clone, a linked worktree or submodule
 * (`.git` pointer file, also when what it points to is gone) or a bare repository. A link to one is not.
 * A `.git` that cannot be looked at counts as a repository, so that nobody deletes it.
 */
export function isRepositoryDir(dir: string): boolean {
  const dotGit = join(dir, '.git');
  try {
    if (!lstatSync(dir).isDirectory()) return false;
    const st = lstatSync(dotGit);
    if (st.isFile()) {
      return st.size <= GIT_POINTER_MAX_BYTES && readFileSync(dotGit, 'utf8').startsWith('gitdir:');
    }
    lstatSync(join(dotGit, 'HEAD'));
    return true;
  } catch (err) {
    if (!isMissing(err)) return true;
  }
  return isBareRepository(dir);
}

export interface NestedRepositoryLookup {
  /** The outermost repository that `relDir` is, or lies in. */
  readonly at: (relDir: string) => string | undefined;
  /** The outermost repository that holds the file `relPath`. */
  readonly around: (relPath: string) => string | undefined;
}

/** Looks up repositories inside the project at `absRoot` (which itself does not count); every folder is looked at once. */
export function createNestedRepositoryLookup(absRoot: string): NestedRepositoryLookup {
  const known = new Map<string, string | undefined>();
  const at = (relDir: string): string | undefined => {
    if (known.has(relDir)) return known.get(relDir);
    const found = around(relDir) ?? (isRepositoryDir(join(absRoot, relDir)) ? relDir : undefined);
    known.set(relDir, found);
    return found;
  };
  const around = (relPath: string): string | undefined => {
    const slash = relPath.lastIndexOf('/');
    return slash > 0 ? at(relPath.slice(0, slash)) : undefined;
  };
  return { at, around };
}

/** Repositories anywhere below the folder `relDir`, as paths from `absRoot`. */
export function findRepositoriesBelow(absRoot: string, relDir: string): string[] {
  const found: string[] = [];
  const walk = (rel: string): void => {
    let entries: Dirent[];
    try {
      entries = readdirSync(join(absRoot, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const child = `${rel}/${entry.name}`;
      if (isRepositoryDir(join(absRoot, child))) found.push(child);
      else walk(child);
    }
  };
  walk(relDir);
  return found;
}
