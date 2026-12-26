/**
 * Which files a step of an agent writes to. At Medium that decides whether the user is asked, so a
 * single thing in the report that GoodVibes cannot read is enough to be asked.
 */
import { isAbsolute, resolve } from 'node:path';
import { isPathWithinAnyBindRoot } from '@goodvibes/driver-core';
import { assertLeadsWhereAdded, resolvePathThroughSymlinks } from '@goodvibes/sandbox';
import { asRecord } from './protocol.ts';

export interface WriteTargets {
  readonly paths: ReadonlySet<string>;
  /** False when the step may write to more than `paths`. */
  readonly isComplete: boolean;
}

/** More files than this are not looked up one by one: the user is asked. */
const MOST_PATHS = 256;
const WRITING_OPERATIONS: ReadonlySet<unknown> = new Set(['add', 'modify', 'delete', 'copy', 'move']);

/** A list as sent. Anything else that is there counts as one entry nobody can read. */
function entries(sent: unknown): readonly unknown[] {
  if (Array.isArray(sent)) return sent;
  return sent === undefined || sent === null ? [] : [undefined];
}

/** Whether the agent and GoodVibes take it for the same file: not a home folder, an address or a Windows path. */
function namesOneFile(path: unknown): path is string {
  if (typeof path !== 'string' || !path.trim() || path.includes('\0')) return false;
  return isAbsolute(path) || !/^~|^[a-z][\w+.-]*:|\\/i.test(path);
}

/** Each place where the step names a file it writes to, as sent; `undefined` for a part that names none. */
function* namedTargets(step: Readonly<Record<string, unknown>>): Generator<unknown> {
  for (const place of entries(step['locations'])) yield asRecord(place)?.['path'];
  for (const part of entries(step['content'])) {
    const { type, path, changes } = asRecord(part) ?? {};
    if (type === 'content' || type === 'terminal') continue;
    const listed = type === 'diff' ? entries(changes) : [];
    if (listed.length === 0 || (path ?? undefined) !== undefined) yield type === 'diff' ? path : undefined;
    for (const change of listed) {
      const { operation, path: target, oldPath } = asRecord(change) ?? {};
      yield WRITING_OPERATIONS.has(operation) ? target : undefined;
      if (operation === 'move') yield oldPath;
    }
  }
  const input = asRecord(step['rawInput']);
  for (const key of ['path', 'file_path', 'filePath']) {
    if ((input?.[key] ?? undefined) !== undefined) yield input?.[key];
  }
}

export function writeTargets(step: Readonly<Record<string, unknown>> | null): WriteTargets {
  const named = [...namedTargets(step ?? {})];
  return { paths: new Set(named.filter(namesOneFile)), isComplete: named.every(namesOneFile) };
}

/** What several reports of one step say together. */
export function joinWriteTargets(...reports: ReadonlyArray<WriteTargets | undefined>): WriteTargets {
  const known = reports.filter((report) => report !== undefined);
  return {
    paths: new Set(known.flatMap(({ paths }) => [...paths])),
    isComplete: known.every(({ isComplete }) => isComplete),
  };
}

/** Whether the step surely writes to the session's folders alone, wherever links lead. */
export function writesOnlyInside(
  { paths, isComplete }: WriteTargets,
  folders: { readonly cwd: string; readonly writable: readonly string[]; readonly readOnly: readonly string[] },
): boolean {
  if (!isComplete || paths.size === 0 || paths.size > MOST_PATHS) return false;
  const { cwd, writable, readOnly } = folders;
  try {
    const open = [cwd, ...writable].map((folder) => {
      const real = resolvePathThroughSymlinks(resolve(cwd, folder));
      assertLeadsWhereAdded(resolve(cwd, folder), real, true);
      return real;
    });
    for (const path of paths) {
      // Joined as text: `..` behind a link leaves the folder the link leads to, and `resolve` would drop both.
      const file = resolvePathThroughSymlinks(isAbsolute(path) ? path : `${cwd}/${path}`);
      if (!isPathWithinAnyBindRoot(file, open, cwd) || isPathWithinAnyBindRoot(file, readOnly, cwd)) return false;
    }
    return true;
  } catch {
    return false;
  }
}
