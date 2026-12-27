import { dlopen, FFIType, type Pointer } from 'bun:ffi';
import { accessSync, constants, lstatSync } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import type { ClosedNames } from './git-steps.ts';

/** What is closed in the folders of a command that can make nothing directly in them. */
export interface FoldersNotToChange {
  readonly held: ReadonlyMap<string, ClosedNames>;
  readonly canList: (folder: string) => boolean;
  /** Where the command starts. */
  readonly cwd: string;
}

/** More names of closed places don't make it any clearer. */
const NAMES = 3;

let refusals: readonly string[] | undefined;
/** How programs say that they weren't allowed to: in English, and in the language of this computer. */
function wordsOfRefusal(): readonly string[] {
  if (refusals) return refusals;
  const words = new Set(['permission denied']);
  try {
    const { newlocale, strerror_l: errorIn } = dlopen(process.platform === 'darwin' ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
      newlocale: { args: [FFIType.i32, FFIType.cstring, FFIType.ptr], returns: FFIType.ptr },
      strerror_l: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.cstring },
    }).symbols;
    // The bit for the language of messages is this one on Linux and on macOS alike. An empty name is what the variables say.
    const own: Pointer | null = newlocale(1 << 5, Buffer.from('\0'), null);
    if (own !== null) words.add(String(errorIn(osConstants.errno.EACCES, own)).toLowerCase());
  } catch {
    // Then it is recognised in English only.
  }
  refusals = [...words];
  return refusals;
}

const isThere = (path: string): boolean => {
  try {
    return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
};

const isOpenToPerson = (path: string): boolean => {
  try {
    accessSync(path, constants.R_OK | constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

const IN_QUOTES = /'([^']+)'|"([^"]+)"|‘([^’]+)’|`([^'`]+)['`]|«\s*([^»]+?)\s*»|»([^«]+)«|[„“]([^“”]+)[“”]/g;

/**
 * The names in a line that says that something was refused: those in quotes, and else what stands before that, as in
 * `bash: line 1: a: Permission denied` and `open a: permission denied`.
 */
function namesIn(line: string): readonly string[] {
  const lower = line.toLowerCase();
  const words = wordsOfRefusal().find((each) => lower.includes(each));
  // `git@example.com: Permission denied (publickey)` is what another computer says.
  if (words === undefined || /^ \((?!os error)/.test(line.slice(lower.indexOf(words) + words.length))) return [];
  const quoted = [...line.matchAll(IN_QUOTES)].map((found) => found.slice(1).find((name) => name !== undefined) ?? '');
  if (quoted.length > 0) return quoted;
  const [, before] = /(?:^|: )([^:]+): $/.exec(line.slice(0, lower.indexOf(words))) ?? [];
  const name = before?.replace(/^(?:cannot create|open|create|createtemp|mkdir|mkdirtemp|rename|link|symlink|remove|unlink|unlinkat) /, '') ?? '';
  // Several words are a sentence, unless they are a path.
  return name === '' || (name.includes(' ') && !/^\.{0,2}\//.test(name)) ? [] : [name];
}

/** The folder in which this could not be made, renamed or deleted because of what else is in it. */
function folderFor(name: string, line: string, { held, canList, cwd }: FoldersNotToChange): string | undefined {
  const path = resolve(cwd, name);
  if (held.has(path) && !canList(path)) return path;
  if (isThere(path)) {
    // A shell says this of a file that can't be started. And what is closed itself is refused for a reason of its own.
    if (/^[\w./-]*sh: /.test(line) || !isOpenToPerson(path) || held.get(dirname(path))?.has(basename(path))) return undefined;
    return held.has(dirname(path)) ? dirname(path) : undefined;
  }
  // Of a longer way, the first folder that is missing had to be made.
  let above = dirname(path);
  while (above !== dirname(above) && !isThere(above)) above = dirname(above);
  return held.has(above) ? above : undefined;
}

/** The places in a folder that are closed. */
function closedIn(folder: string, held: ReadonlyMap<string, ClosedNames>): readonly string[] {
  return [...held.get(folder)?.keys() ?? []].flatMap((name) => {
    const path = join(folder, name);
    return held.has(path) ? closedIn(path, held) : [path];
  });
}

/**
 * What to tell about the output of a command that wanted to make, rename or delete something in a folder in which it can't,
 * because something in there is closed: the system says no more than that it isn't allowed.
 */
export function explainRefusedChanges(folders: FoldersNotToChange, said: string): readonly string[] {
  const found = new Set(said.split('\n').flatMap((line) => namesIn(line).flatMap((name) => folderFor(name, line, folders) ?? [])));
  return [...found].map((folder) => {
    const all = closedIn(folder, folders.held);
    const there = all.filter(isThere);
    const closed = (there.length > 0 ? there : all).map((path) => relative(folder, path));
    const places = closed.length === 1
      ? `${closed[0]} in it is closed to them`
      : `places in it are closed to them, such as ${closed.slice(0, NAMES - 1).join(', ')} and ${closed[Math.min(closed.length, NAMES) - 1]}`;
    return `In this sandbox, commands can't ${folders.canList(folder) ? '' : 'list what is in, or '}make, rename or delete anything directly in ${folder}, because ${places}. `
      + 'In the other folders in it, they can.';
  });
}
