import { isAbsolute, relative } from 'node:path';

/** A path as a tool row shows it: relative when it is inside the working folder. */
export function displayPath(path: string, cwd: string): string {
  if (!isAbsolute(path)) return path;
  const rel = relative(cwd, path);
  return rel && !/^\.\.(?:[\\/]|$)/.test(rel) && !isAbsolute(rel) ? rel : path;
}
