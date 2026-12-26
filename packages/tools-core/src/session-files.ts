import { lstatSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { isPathAtOrInside } from '@goodvibes/sandbox';
import type { WorkspacePathInspection } from './multi-workspace.ts';

/** What is said of a path in there that leads to nothing. */
export const NO_TEMPORARY_FILE = 'is not there: no command of this session has made such a file.';

/**
 * A file in the folder a session has for temporary files, where its commands put what they want. A link in it could lead
 * to a file they have no access to, so none is followed.
 */
export function inspectSessionFile(folder: string, path: string, label: string): WorkspacePathInspection {
  const refused = (reason: 'missing' | 'symlink' | 'directory' | 'not-regular-file', error: string): WorkspacePathInspection =>
    ({ ok: false, reason, error: `"${label}" ${error}` });
  try {
    const root = realpathSync(folder);
    const fullPath = resolve(root, `./${path}`);
    if (!isPathAtOrInside(fullPath, root)) return refused('missing', 'is outside the folder for temporary files.');
    if (realpathSync(fullPath) !== fullPath) return refused('symlink', 'is a symbolic link or lies behind one; refusing to read through symlinks.');
    const stat = lstatSync(fullPath);
    if (stat.isDirectory()) return refused('directory', 'is a directory, not a file.');
    if (!stat.isFile()) return refused('not-regular-file', 'is not a regular file.');
    return { ok: true, fullPath, realPath: fullPath, matchedRoot: root, isReadOnly: true, stat };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return refused('missing', NO_TEMPORARY_FILE);
    throw err;
  }
}
