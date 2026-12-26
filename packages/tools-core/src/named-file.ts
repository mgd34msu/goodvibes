/** The files that somebody names with an `@` in a message. */
import { lstatSync, statSync } from 'node:fs';
import { relative, resolve } from 'node:path';
import { inspectWorkspacePath } from './behind-links.ts';

export interface NamedFile {
  /** Its real path. */
  readonly path: string;
  /** Its path from the project on. */
  readonly place: string;
  readonly size: number;
}

const errorCode = (err: unknown): string | undefined => (err as NodeJS.ErrnoException).code;

export function whyUnreadable(err: unknown): string {
  if (['EACCES', 'EPERM'].includes(errorCode(err) ?? '')) return "GoodVibes isn't allowed to read it";
  return err instanceof Error ? err.message : String(err);
}

function isThere(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (err) {
    return ['EACCES', 'EPERM'].includes(errorCode(err) ?? '');
  }
}

/** The file, or why it can't go along. Undefined when there is nothing with this name, so that the `@` stands for something else. */
export function findNamedFile(folder: string, name: string): NamedFile | string | undefined {
  if (!isThere(resolve(folder, name))) return undefined;
  try {
    const found = inspectWorkspacePath({ workspaceRoot: folder }, name, { requireExisting: true, actionLabel: 'read' });
    if (found.ok) {
      const place = relative(found.matchedRoot, found.fullPath).replaceAll('\\', '/');
      return { path: found.realPath, place, size: statSync(found.realPath).size };
    }
    if (found.reason === 'missing') return undefined;
    if (found.reason === 'symlink') return found.error.replace(`"${name}" `, '').replace(/\.$/, '');
    return found.reason === 'directory' ? 'a folder' : 'not a regular file';
  } catch (err) {
    return err instanceof Error && err.message.includes('escapes ') ? 'outside of the project' : whyUnreadable(err);
  }
}

/** Why a file isn't in the message under a second name. */
export const sameFileAs = (name: string): string => `the same file as ${name}`;
