import { lstatSync } from 'node:fs';
import { join, relative } from 'node:path';
import { isPathAtOrInside, isPathStrictlyInside } from './paths.ts';

/** `-n`: where another command has just made the link, none is made in the folder it leads to. */
const MAKE_LINKS =
  'while [ "$1" != -- ]; do mkdir -p "${2%/*}" && ln -sn "$1" "$2"; shift 2; done 2>/dev/null; shift; exec "$@"';

const isThere = (path: string): boolean => {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return true;
  }
};

/**
 * What to put before a command that has a home folder of its own, so that it finds there under the same names what it
 * sees of the person's home folder, such as the project and Node.js. These are links, and the command makes the missing
 * ones when it starts: outside its sandbox, something it has put on the way there could lead anywhere.
 */
export function linksInOwnHome(ownHome: string, home: string, shown: readonly string[]): readonly string[] {
  const inHome = [...new Set(shown)].filter((path) => home !== '' && isPathStrictlyInside(path, home));
  const missing = inHome
    .filter((path) => !inHome.some((other) => other !== path && isPathAtOrInside(path, other)))
    .map((path) => [path, join(ownHome, relative(home, path))] as const)
    .filter(([, link]) => !isThere(link));
  return missing.length > 0 ? ['/bin/sh', '-c', MAKE_LINKS, 'sh', ...missing.flat(), '--'] : [];
}
