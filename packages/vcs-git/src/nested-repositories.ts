import { lstatSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { folderOf, isDamagedName, look, placeOf, textName } from './file-names.ts';

const GIT_POINTER_MAX_BYTES = 8 * 1024;

function isMissing(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException).code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isBareRepository(dir: string | Buffer): boolean {
  try {
    return (
      lstatSync(placeOf(dir, 'HEAD')).isFile()
      && statSync(placeOf(dir, 'objects')).isDirectory()
      && statSync(placeOf(dir, 'refs')).isDirectory()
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
export function isRepositoryDir(dir: string | Buffer): boolean {
  const dotGit = placeOf(dir, '.git');
  try {
    if (!lstatSync(dir).isDirectory()) return false;
    const st = lstatSync(dotGit);
    if (st.isFile()) {
      return st.size <= GIT_POINTER_MAX_BYTES && readFileSync(dotGit, 'utf8').startsWith('gitdir:');
    }
    lstatSync(placeOf(dotGit, 'HEAD'));
    return true;
  } catch (err) {
    if (!isMissing(err)) return true;
  }
  return isBareRepository(dir);
}

/** Tells whether a folder in `top` is there and is one itself, not reached through a link. Each is looked at once. */
export function createFolderLookup(top: string): (folder: string) => boolean {
  const known = new Map<string, boolean>([['', true]]);
  const isFolder = (folder: string): boolean => {
    let is = known.get(folder);
    if (is === undefined) {
      is = isFolder(folderOf(folder)) && look(placeOf(top, folder))?.isDirectory() === true;
      known.set(folder, is);
    }
    return is;
  };
  return isFolder;
}

export interface NestedRepositoryLookup {
  /** The outermost repository that `relDir` is, or lies in. */
  readonly at: (relDir: string) => string | undefined;
  /** The outermost repository that holds the file `relPath`. */
  readonly around: (relPath: string) => string | undefined;
}

/**
 * Looks up repositories inside the project at `absRoot` (which itself does not count); every folder is looked at once.
 * All names here have each of their bytes as one character, see `listGit`.
 */
export function createNestedRepositoryLookup(absRoot: string): NestedRepositoryLookup {
  const known = new Map<string, string | undefined>();
  const at = (relDir: string): string | undefined => {
    if (known.has(relDir)) return known.get(relDir);
    const found = around(relDir) ?? (isRepositoryDir(placeOf(absRoot, relDir)) ? relDir : undefined);
    known.set(relDir, found);
    return found;
  };
  const around = (relPath: string): string | undefined => {
    const slash = relPath.lastIndexOf('/');
    return slash > 0 ? at(relPath.slice(0, slash)) : undefined;
  };
  return { at, around };
}

/** What is in a folder, each name as `listGit` gives them. Nothing when it can't be read. */
export function entriesOf(folder: string | Buffer): readonly { readonly name: string; readonly isDirectory: boolean }[] {
  try {
    const entries = readdirSync(folder, { withFileTypes: true });
    if (!entries.some((entry) => isDamagedName(entry.name))) {
      return entries.map((entry) => ({ name: textName(entry.name), isDirectory: entry.isDirectory() }));
    }
    // As bytes there are only the names.
    return readdirSync(folder, { encoding: 'buffer' }).flatMap((bytes) => {
      const name = Buffer.from(bytes).toString('latin1');
      const st = lstatSync(placeOf(folder, name), { throwIfNoEntry: false });
      return st ? [{ name, isDirectory: st.isDirectory() }] : [];
    });
  } catch {
    return [];
  }
}

/** Repositories anywhere below the folder `relDir`, as paths from `absRoot`. */
export function findRepositoriesBelow(absRoot: string, relDir: string): string[] {
  const found: string[] = [];
  const walk = (rel: string): void => {
    for (const { name, isDirectory } of entriesOf(placeOf(absRoot, rel))) {
      if (!isDirectory) continue;
      const child = `${rel}/${name}`;
      if (isRepositoryDir(placeOf(absRoot, child))) found.push(child);
      else walk(child);
    }
  };
  walk(relDir);
  return found;
}
