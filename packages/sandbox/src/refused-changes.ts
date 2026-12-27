import { dlopen, FFIType, type Pointer } from 'bun:ffi';
import { accessSync, constants, lstatSync, realpathSync, type Stats } from 'node:fs';
import { constants as osConstants } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { ClosedNames } from './git-steps.ts';
import { remembered } from './paths.ts';

/** What is closed in the folders of a command that can make nothing directly in them. */
export interface FoldersNotToChange {
  readonly held: ReadonlyMap<string, ClosedNames>;
  readonly canList: (folder: string) => boolean;
  /** Where the command starts. */
  readonly cwd: string;
  /** The home folder, as `~` stands for it. */
  readonly home: string;
}

/** More names of closed places don't make it any clearer. */
const NAMES = 3;
/** Linux takes no longer one, and says something else of it. */
const LONGEST_PATH = 4096;

let refusals: readonly string[] | undefined;
/** How programs say that they weren't allowed to: in English, and in the language of this computer. */
function wordsOfRefusal(): readonly string[] {
  if (refusals) return refusals;
  const isMac = process.platform === 'darwin';
  // The sandbox of macOS says the second one.
  const words = new Set(['permission denied', ...(isMac ? ['operation not permitted'] : [])]);
  try {
    const { newlocale, strerror_l: errorIn } = dlopen(isMac ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
      newlocale: { args: [FFIType.i32, FFIType.cstring, FFIType.ptr], returns: FFIType.ptr },
      strerror_l: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.cstring },
    }).symbols;
    // The bit for the language of messages is this one on Linux and on macOS alike. An empty name is what the variables say.
    const own = newlocale(1 << 5, Buffer.from('\0'), null);
    const { EACCES, EPERM } = osConstants.errno;
    if (own !== null) for (const number of isMac ? [EACCES, EPERM] : [EACCES]) words.add(String(errorIn(number, own as Pointer)).toLowerCase());
  } catch {
    // Then it is recognised in English only.
  }
  refusals = [...words];
  return refusals;
}

const entryAt = (path: string): Stats | undefined => {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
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

/** Where paths lead, the way the system goes there: after a link, `..` is above what that leads to. Nothing for what isn't there. */
function realPaths(): (path: string) => string | undefined {
  const realOf = remembered((path): string | undefined => {
    if (path === '/') return path;
    if (path.length >= LONGEST_PATH) return undefined;
    const [above, name] = [realOf(dirname(path)), basename(path)];
    if (above === undefined || name === '.') return above;
    if (name === '..') return dirname(above);
    const at = join(above, name);
    const entry = entryAt(at);
    try {
      return entry?.isSymbolicLink() ? realpathSync(at) : entry && at;
    } catch {
      return undefined;
    }
  });
  return realOf;
}

const OF_SHELL = /^[\w./-]*sh: /;
/** From programs that make nothing themselves: they say it of a file that they couldn't start. */
const OF_STARTER = /^(?:[^\s:]*\/)?(?:env|make(?:\[\d+\])?|nice|nohup|stdbuf|timeout|xargs): /;

/** Not from the middle of a word, as in "can't open file 'a'". Python writes `b'a'`. */
const IN_QUOTES = /(?:^|\W|\bb)'([^']+)'|"([^"]+)"|‘([^‘’]+)’|`([^'`]+)['`]|«([^«»]+)»|»([^«»]+)«|[„“]([^„“”]+)[“”]/g;

/**
 * The names in a line that says that something was refused: those in quotes, and else what stands before that, as in
 * `bash: line 1: a: Permission denied` and `open a: permission denied`.
 */
function namesIn(line: string): readonly string[] {
  const lower = line.toLowerCase();
  const words = wordsOfRefusal().find((each) => lower.includes(each));
  // `git@example.com: Permission denied (publickey)` is what another computer says.
  if (words === undefined || /^ \((?!os error)/.test(line.slice(lower.indexOf(words) + words.length)) || OF_STARTER.test(line)) return [];
  const quoted = [...line.matchAll(IN_QUOTES)].flatMap((found) => found.slice(1).find((name) => name?.trim())?.trim() ?? []);
  if (quoted.length > 0) return quoted;
  const found = /(?:^|: )([^:]+): $/.exec(line.slice(0, lower.indexOf(words)));
  const before = found?.[1] ?? '';
  const name = before.replace(/^(?:cannot create|open|create|createtemp|mkdir|mkdirtemp|rename|link|symlink|remove|unlink|unlinkat) /, '');
  // Several words are a sentence, unless they are a path. And a line begins with the program that says it: `docker: permission denied`.
  const isPath = /^\.{0,2}\//.test(name);
  return name === '' || (!isPath && (name.includes(' ') || (found?.index === 0 && name === before))) ? [] : [name];
}

/** Programs that do everything in the folder they are started in, and say a name as they were given it. */
const STAYING = new Set((
  'touch mkdir rmdir rm mv cp ln install mktemp mkfifo truncate tee dd chmod ls find cat head tail grep rg wc sort uniq cut tr diff '
  + 'echo printf true pwd sleep date test ['
).split(' '));

/** What separates the words of a command, or belongs to its quotes. */
const BETWEEN_WORDS = /[\s'"<>=;&|()]+/g;

/**
 * Says of a name that isn't a full path whether it certainly means something seen from where the command started. After a `cd`,
 * and of a script, `make` or `git`, nobody knows in which folder it was by then. And a name that isn't in the command itself
 * can come from a file that it shows.
 */
function whetherFromStart(text: string): (name: string) => boolean {
  // Quotes are not looked at: at worst, a word in them is taken for a program that isn't known.
  const programs = text.replace(/[<>]&|&>/g, ' ').split(/[;&|(){}`\n]/).flatMap((part) => part.trim().split(/\s/, 1)).filter((word) => word !== '');
  if (!programs.every((word) => STAYING.has(word)) || /\s-(?:exec|ok)/.test(text)) return () => false;
  const words = ` ${text.replace(BETWEEN_WORDS, ' ')} `;
  const each = new Set(words.split(' '));
  return (name) => {
    if (each.has(name === '.' ? 'ls' : name)) return true;
    let given = name.replace(BETWEEN_WORDS, ' ');
    // `mkdir -p a/b` says `a`, and `mv x a` says `a/x`.
    if (words.includes(` ${given}/`)) return true;
    while (!words.includes(` ${given} `) && !words.includes(` ${given}/ `)) {
      const end = given.lastIndexOf('/');
      if (end <= 0) return false;
      given = given.slice(0, end);
    }
    return true;
  };
}

/** Where a command goes, as in `cd a` and `git -C a`. */
const GOES_TO = /(?:^|[\s'"`;&|(){}])(?:cd|pushd|-C)(?=[\s;&|)]|$)(?:[ \t]+['"]?([^\s'"`;&|(){}<>]+))?/g;

/** The folders with something closed in them that a command goes to. In which one it is when something is refused isn't known. */
function foldersGoneTo(text: string, { held, cwd, home }: FoldersNotToChange, realOf: (path: string) => string | undefined): readonly string[] {
  const ways = new Set([...text.matchAll(GOES_TO)].map(([, to = '~']) => to.replace(/^(?:~|\$HOME)(?=\/|$)/, () => home)));
  return [...ways].flatMap((way) => realOf(isAbsolute(way) ? way : `${cwd}/${way}`) ?? []).filter((folder) => held.has(folder));
}

/** Whether this path, or a folder it lies in, is closed. */
function isClosed(path: string, held: FoldersNotToChange['held']): boolean {
  for (let on = path; on !== dirname(on); on = dirname(on)) if (held.get(dirname(on))?.has(basename(on))) return !held.has(on);
  return false;
}

/**
 * The folder in which this could not be made, renamed or deleted because of what else is in it, or which could not be listed
 * for that. Null when it is a link and that can be the folder of the link as well as what the link leads to.
 */
function folderFor(name: string, line: string, { held, canList, cwd }: FoldersNotToChange, realOf: (path: string) => string | undefined): string | null | undefined {
  const path = isAbsolute(name) ? name : `${cwd}/${name}`;
  if (path.length >= LONGEST_PATH) return undefined;
  const target = realOf(path);
  if (target === undefined) {
    if (entryAt(path)) return undefined;
    // Of a longer way, the first folder that is missing had to be made.
    let above = dirname(path);
    while (realOf(above) === undefined) above = dirname(above);
    const folder = realOf(above) ?? '/';
    return held.has(folder) ? folder : undefined;
  }
  const isLink = entryAt(path)?.isSymbolicLink() === true;
  const listed = held.has(target) && !canList(target) ? target : undefined;
  if (listed !== undefined && !isLink) return listed;
  // A shell says this of a file that can't be started. And what is closed itself is refused for a reason of its own.
  if (OF_SHELL.test(line) || !isOpenToPerson(path)) return undefined;
  const entry = isLink ? join(realOf(dirname(path)) ?? '', basename(path)) : target;
  const folder = dirname(entry);
  if (!held.has(folder) || held.get(folder)?.has(basename(entry))) return listed;
  return isLink && (listed !== undefined || isClosed(target, held)) ? null : folder;
}

/** Bun says this of a file whose folder it can't list, and of the folder that it works in. */
const OF_BUN = /^error(?:: Module not found (['"])(\/.+)\1| loading current directory)$/;

/** The folder that Bun couldn't list. Where `bun-lists.ts` can't help it, it says no more than that it finds nothing there. */
function folderForBun([, , path]: RegExpExecArray, text: string, folders: FoldersNotToChange, realOf: (path: string) => string | undefined): string | undefined {
  const gone = path === undefined ? foldersGoneTo(text, folders, realOf) : [];
  const target = path === undefined ? undefined : realOf(path);
  const folder = path === undefined ? gone[0] ?? folders.cwd : target && dirname(target);
  return folder !== undefined && gone.length < 2 && folders.held.has(folder) && !folders.canList(folder) ? folder : undefined;
}

/** The places in a folder that are closed. */
function closedIn(folder: string, held: ReadonlyMap<string, ClosedNames>): readonly string[] {
  return [...held.get(folder)?.keys() ?? []].flatMap((name) => {
    const path = join(folder, name);
    return held.has(path) ? closedIn(path, held) : [path];
  });
}

/**
 * What to tell when a program couldn't write to the settings of a repository itself, where only the `git` that stands first on
 * `PATH` can save something in them: `files`.
 */
export function explainRefusedSettings(files: readonly string[], cwd: string, said: string): readonly string[] {
  const named = new Set(said.split('\n').flatMap(namesIn).map((name) => resolve(cwd, name).replace(/\.lock$/, '')));
  return files.filter((file) => named.has(file)).map((file) => `${file} is closed to commands. Which remote branch belongs to a branch `
    + 'can be saved there, but only by a Git that is called by its name, as in `git branch --set-upstream-to`.');
}

/**
 * What to tell about the output of a command that wanted to make, rename or delete something in a folder in which it can't,
 * because something in there is closed: the system says no more than that it isn't allowed. The folder is named only when it
 * is sure to be that one.
 */
export function explainRefusedChanges(folders: FoldersNotToChange, command: readonly string[], said: string): readonly string[] {
  const found = new Set<string>();
  let isUnsure = false;
  const [shell = '', flag, script = ''] = command;
  const text = command.length === 3 && flag === '-c' && /(?:^|\/)(?:ba|da|k|z)?sh$/.test(shell) ? script : command.join(' ');
  let isFromStart: ((name: string) => boolean) | undefined;
  let goneTo: readonly string[] | undefined;
  const realOf = realPaths();
  for (const line of said.split('\n')) {
    const ofBun = OF_BUN.exec(line);
    const unlisted = ofBun && folderForBun(ofBun, text, folders, realOf);
    if (unlisted) found.add(unlisted);
    const names = new Set(namesIn(line));
    if (names.size === 0) continue;
    const isMeantHere = [...names].some((name) => !isAbsolute(name) && (isFromStart ??= whetherFromStart(text))(name));
    for (const name of names) {
      const isKnown = isMeantHere || isAbsolute(name);
      // Of a way like `./gradlew`, a shell says it because the file can't be started, and in another folder nobody can look.
      if (!isKnown && (isUnsure || (OF_SHELL.test(line) && name.includes('/')))) continue;
      const folder = folderFor(name, line, folders, realOf);
      if (folder && isKnown) found.add(folder);
      else if (folder !== undefined) isUnsure = true;
      else if (!isKnown) {
        goneTo ??= foldersGoneTo(text, folders, realOf);
        isUnsure = goneTo.some((cwd) => folderFor(name, line, { ...folders, cwd }, realOf) !== undefined);
      }
    }
  }
  if (found.size === 0 && isUnsure) {
    return [
      "This can come from the sandbox: directly in a folder that has something closed in it, commands can't make, rename or delete anything, "
      + "and mostly can't list what is there. In the other folders in it, they can.",
    ];
  }
  return [...found].map((folder) => {
    const all = closedIn(folder, folders.held);
    const there = all.filter(entryAt);
    const closed = (there.length > 0 ? there : all).map((path) => relative(folder, path));
    const places = closed.length === 1
      ? `${closed[0]} in it is closed to them`
      : `places in it are closed to them, such as ${closed.slice(0, NAMES - 1).join(', ')} and ${closed[Math.min(closed.length, NAMES) - 1]}`;
    return `In this sandbox, commands can't ${folders.canList(folder) ? '' : 'list what is in, or '}make, rename or delete anything directly in ${folder}, because ${places}. `
      + 'In the other folders in it, they can.';
  });
}
