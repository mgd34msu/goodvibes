import { accessSync, constants, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { makeWorkFolder, removeTreeSync } from '@goodvibes/sandbox';
import { isClosed } from './closed-places.ts';
import { copyIndex, joinNames, listAllGit, listGit, look, nameText, placeOf } from './file-names.ts';
import { discoverRepoLayout } from './hardening.ts';
import { execHardenedGit, isGitContained, type GitExecOptions } from './index.ts';

export interface LineCount {
  readonly added: number;
  readonly removed: number;
  /** The name before a rename, as `listGit` gives names. */
  readonly oldName?: string | undefined;
}

/**
 * The number of changed lines of each file, `args` being a `git diff` with `--numstat -z`. Names are as `listGit` gives
 * them. With `counts` they are added to those that are in it already.
 */
export async function countLines(
  cwd: string,
  args: readonly string[],
  options: GitExecOptions,
  counts = new Map<string, LineCount>(),
): Promise<Map<string, LineCount>> {
  let renamed: { readonly added: number; readonly removed: number; oldName?: string } | undefined;
  const count = (name: string, added: number, removed: number, oldName?: string): void => {
    const before = counts.get(name);
    counts.set(name, {
      added: (before?.added ?? 0) + added,
      removed: (before?.removed ?? 0) + removed,
      ...(oldName !== undefined ? { oldName } : before?.oldName !== undefined ? { oldName: before.oldName } : {}),
    });
  };
  await listGit(cwd, args, options, (entry) => {
    if (renamed?.oldName !== undefined) {
      count(entry, renamed.added, renamed.removed, renamed.oldName);
      renamed = undefined;
    } else if (renamed) {
      renamed.oldName = entry;
    } else {
      // "-" stands for a file that has no lines.
      const [, added = '', removed = '', name = ''] = /^([^\t]*)\t([^\t]*)\t([^]*)$/.exec(entry) ?? [];
      const lines = { added: Number.parseInt(added, 10) || 0, removed: Number.parseInt(removed, 10) || 0 };
      // After a rename both names follow, the old one first.
      if (name) count(name, lines.added, lines.removed);
      else renamed = lines;
    }
  });
  return counts;
}

const NEW_LINE = 0x0a;
/** Room for the last line, which counts the files that did not fit in. */
const LAST_LINE_BYTES = 64;

/**
 * The changes that `git diff` writes with `args`, in at most `maxBytes`. A file that is too long for what is left ends
 * at the end of a line and says how many changed lines are missing, so that the files behind it get a place too.
 */
export async function readDiffWithin(
  cwd: string,
  args: readonly string[],
  options: GitExecOptions,
  maxBytes: number,
): Promise<{ readonly text: string; readonly isCut: boolean }> {
  const texts: string[] = [];
  let free = Math.max(0, maxBytes - LAST_LINE_BYTES);
  let isCut = false;
  let filesLeftOut = 0;
  /** What there is of the file that is being read: its first bytes, all of them counted, and its changed lines. */
  let kept: Buffer[] = [];
  let size = 0;
  let changed = 0;
  let isAtLineStart = true;
  const isChange = (byte: number | undefined): boolean => byte === 0x2b || byte === 0x2d;
  const countChanges = (bytes: Buffer): number => {
    let count = isAtLineStart && isChange(bytes[0]) ? 1 : 0;
    for (let i = bytes.indexOf(NEW_LINE); i >= 0; i = bytes.indexOf(NEW_LINE, i + 1)) if (isChange(bytes[i + 1])) count += 1;
    if (bytes.length > 0) isAtLineStart = bytes.at(-1) === NEW_LINE;
    return count;
  };
  const take = (bytes: Buffer): void => {
    if (size <= free) kept.push(bytes.subarray(0, free - size + 1));
    size += bytes.length;
    changed += countChanges(bytes);
  };
  const endFile = (): void => {
    if (size === 0) return;
    const start = Buffer.concat(kept);
    if (size <= free) {
      texts.push(start.toString('utf8'));
      free -= size;
    } else {
      isCut = true;
      const shown = start.subarray(0, start.lastIndexOf(NEW_LINE, Math.floor(free / 2)) + 1);
      isAtLineStart = true;
      const text = `${shown.toString('utf8')}# … ${(changed - countChanges(shown)).toLocaleString('en-US')} more changed lines of this file\n`;
      if (shown.length > 0 && Buffer.byteLength(text) <= free) {
        texts.push(text);
        free -= Buffer.byteLength(text);
      } else {
        filesLeftOut += 1;
      }
    }
    kept = [];
    size = 0;
    changed = 0;
    isAtLineStart = true;
  };
  let rest: Buffer = Buffer.alloc(0);
  // Lines of a file's text begin with a mark or a space, so this one begins the next file.
  const next = '\ndiff --';
  const res = await execHardenedGit(cwd, args, {
    ...options,
    onOutput: (piece) => {
      const bytes = Buffer.concat([rest, piece]);
      let from = 0;
      for (let at = bytes.indexOf(next); at >= 0; at = bytes.indexOf(next, from)) {
        take(bytes.subarray(from, at + 1));
        endFile();
        from = at + 1;
      }
      const end = Math.max(from, bytes.length - next.length + 1);
      take(bytes.subarray(from, end));
      rest = bytes.subarray(end);
    },
  });
  if (!res.ok) throw new Error(res.stderr.trim() || `git ended with ${res.exitCode}`);
  take(rest);
  endFile();
  if (filesLeftOut > 0) texts.push(`# … and ${filesLeftOut.toLocaleString('en-US')} more changed files\n`);
  return { text: texts.join(''), isCut };
}

/** The changed files in the folder that can't be read, by the names that `listGit` gives. In the sandbox of commands, Git can't read what is closed to them. */
async function listUnreadable(cwd: string, options: GitExecOptions): Promise<string[]> {
  const changed = await listAllGit(cwd, ['diff-files', '--relative', '--name-only', '--ignore-submodules=all', '--diff-filter=u', '-z'], options);
  return changed.filter((name) => {
    const path = placeOf(cwd, name);
    if (!look(path)?.isFile()) return false;
    if (isGitContained(options) && isClosed(join(realpathSync(cwd), nameText(name)))) return true;
    try {
      accessSync(path, constants.R_OK);
      return false;
    } catch {
      return true;
    }
  });
}

/**
 * Runs `compare`, which has Git read the changed files in the folder. Git gives up all of it at the first file that
 * can't be read. Then it runs once more without those, and they are named.
 */
export async function compareReadable<T>(
  cwd: string,
  options: GitExecOptions,
  compare: (options: GitExecOptions) => Promise<T>,
): Promise<{ readonly result: T; readonly unreadable: readonly string[] }> {
  try {
    return { result: await compare(options), unreadable: [] };
  } catch (error) {
    options.signal?.throwIfAborted();
    const unreadable = await listUnreadable(cwd, options).catch(() => []);
    if (unreadable.length === 0) throw error;
    const dir = makeWorkFolder();
    try {
      const index = join(dir, 'index');
      const inUse = options.env?.['GIT_INDEX_FILE'] ?? join(discoverRepoLayout(cwd).gitDir ?? '', 'index');
      await copyIndex(inUse, index);
      const without: GitExecOptions = {
        ...options, env: { ...options.env, GIT_INDEX_FILE: index }, extraRwBinds: [...(options.extraRwBinds ?? []), dir],
      };
      const marked = await execHardenedGit(cwd, ['update-index', '--assume-unchanged', '-z', '--stdin'], {
        ...without, input: joinNames(unreadable.map((name) => Buffer.from(name, 'latin1'))),
      });
      if (!marked.ok) throw error;
      return { result: await compare(without), unreadable: unreadable.map(nameText) };
    } finally {
      removeTreeSync(dir);
    }
  }
}
