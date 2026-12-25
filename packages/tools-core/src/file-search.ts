import { accessSync, constants } from 'node:fs';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';

export function canOpenFolder(dir: string): boolean {
  try {
    accessSync(dir, constants.R_OK | constants.X_OK);
    return true;
  } catch (err) {
    return !isNoAccessError(err);
  }
}

/** The system refused to open a file or folder; everything else can still be searched. */
export function isNoAccessError(err: unknown): boolean {
  const code = err && typeof err === 'object' ? (err as NodeJS.ErrnoException).code : undefined;
  return code === 'EACCES' || code === 'EPERM';
}

/**
 * The files that `Bun.Glob.scan` finds below a folder, for folders in which it gives up because it may not open a part of
 * them. The parts left out are added to `unreadable`.
 */
export async function* scanReadableFiles(
  root: string,
  pattern: string,
  ignoredNames: ReadonlySet<string>,
  unreadable: string[],
): AsyncGenerator<string> {
  const start = /^(?:\.\/+)*/.exec(pattern)?.[0] ?? '';
  const plain = pattern.slice(start.length).replace(/\/{2,}/g, '/');
  const glob = new Bun.Glob(plain);
  const steps = plain.split('/');
  const depth = plain.includes('**') ? Number.POSITIVE_INFINITY : steps.length;
  // `src/api/*.ts` needs no look at anything but `src/api`.
  const firstOpenStep = steps.findIndex((step) => /[*?[\]{}!\\]/.test(step));
  const fixedSteps = steps.slice(0, firstOpenStep >= 0 ? firstOpenStep : steps.length);
  const folders: Array<{ readonly path: string; readonly level: number }> = [{ path: '', level: 1 }];
  for (let folder = folders.pop(); folder; folder = folders.pop()) {
    let entries;
    try {
      entries = await readdir(join(root, folder.path), { withFileTypes: true });
    } catch (err) {
      if (isNoAccessError(err)) unreadable.push(folder.path || '.');
      continue;
    }
    for (const entry of entries) {
      if (entry.name.startsWith('.') || ignoredNames.has(entry.name)) continue;
      if (folder.level <= fixedSteps.length && entry.name !== fixedSteps[folder.level - 1]) continue;
      const path = folder.path ? `${folder.path}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (folder.level < depth) folders.push({ path, level: folder.level + 1 });
      } else if (entry.isFile() && glob.match(path)) {
        yield start + path;
      }
    }
  }
}

/** The files and folders ripgrep could not open, from its messages (`rg: ./a/b: Permission denied (os error 13)`). */
export function unreadableInRipgrepMessages(messages: string): readonly string[] {
  return [...messages.matchAll(/^(?:rg: )?(?:\.\/)?(.+?): .+ \(os error \d+\)$/gm)].map((m) => m[1] ?? '');
}

const MAX_NAMED = 10;

/** What a search says about the places it had to leave out; empty if there are none. */
export function unreadableNote(names: readonly string[]): string {
  if (names.length === 0) return '';
  const more = names.length > MAX_NAMED ? ` and ${names.length - MAX_NAMED} more` : '';
  return `\n[Not searched, no permission to open: ${[...names].sort().slice(0, MAX_NAMED).join(', ')}${more}]`;
}
