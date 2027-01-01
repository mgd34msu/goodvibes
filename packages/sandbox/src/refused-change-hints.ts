import { accessSync, constants, lstatSync, type Stats } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isSeenToIn, placesSeenTo } from './landlock-sibling-access.ts';
import type { ClosedNames } from './git-landlock-steps.ts';
import { realPath, remembered } from './paths.ts';
import { commandWords, isChangeInPython, LONGEST_PATH, OF_SHELL, programOf, refusedIn, wholeRefusal, wordsOfShell, type CommandWords } from './refused-names.ts';
import { isWayElsewhere, partsElsewhere } from './remote-command-parts.ts';

/** What is closed in the folders of a command that can make nothing directly in them. */
export interface FoldersNotToChange {
  readonly held: ReadonlyMap<string, ClosedNames>;
  readonly canList: (folder: string) => boolean;
  /** Programs that load a library can do it all the same (see `landlock-sibling-access.ts`). */
  readonly isHelped: boolean;
  /** And whether the others can, too, when they start in one of the `placesSeenTo`. */
  readonly seesCalls: () => boolean;
  /** Where the command starts. */
  readonly cwd: string;
  /** The home folder, as `~` stands for it. */
  readonly home: string;
}

/** More names of closed places don't make it any clearer. */
const NAMES = 3;

const entryAt = (path: string): Stats | undefined => {
  try {
    return lstatSync(path, { throwIfNoEntry: false });
  } catch {
    return undefined;
  }
};

const isOpenToPerson = (path: string, rights: number): boolean => {
  try {
    accessSync(path, rights);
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
      return entry?.isSymbolicLink() ? realPath(at) : entry && at;
    } catch {
      return undefined;
    }
  });
  return realOf;
}

/** A line that doesn't say which program it is from. */
const OF_NOBODY = /^(?:(?:error|failed|fatal|panic|warning): |[^:]* )/i;

/** `find` says this of a folder that it can't list, and of a program that it can't start. */
const OF_FIND = /^find: ['"‘„«].*['"’“”»]: [^:]*$/;

/** Programs that do everything in the folder they are started in, and say a name as they were given it. */
const STAYING = new Set((
  'touch mkdir rmdir rm mv cp ln install mktemp mkfifo truncate tee dd chmod ls find cat head tail grep rg wc sort uniq cut tr diff '
  + 'echo printf true pwd sleep date test ['
).split(' '));

/** Those of them that show what is in a file, where others can have said something. */
const SHOWING = new Set('tee dd cat head tail grep rg sort uniq cut tr diff'.split(' '));

/**
 * Says of a name that isn't a full path whether it certainly means something seen from where the command started. After a `cd`,
 * and of a script, `make` or `git`, nobody knows in which folder it was by then. And a name that isn't in the command itself,
 * or that comes in a line of a program that isn't, can come from a file that it shows.
 */
function whetherFromStart(text: string, { all, opened }: CommandWords): (name: string, line: string) => boolean {
  // Quotes are not looked at: at worst, a word in them is taken for a program that isn't known.
  const programs = new Set(
    text.replace(/[<>]&|&>|>\|/g, ' ').split(/[;&|(){}`\n]/).flatMap((part) => part.trim().split(/\s/, 1)).filter((word) => word !== ''),
  );
  if (![...programs].every((word) => STAYING.has(word)) || /\s-(?:exec|ok)/.test(text)) return () => false;
  const canShowOthers = [...programs].some((word) => SHOWING.has(word));
  const words = `\0${[...all].join('\0')}`;
  return (name, line) => {
    if (OF_SHELL.test(line) ? !opened.has(name) : canShowOthers && !programs.has(programOf(line))) return false;
    // `ls` says `.` when it is given no name, and `mkdir -p a/b` says `a`.
    if (all.has(name) || (name === '.' && all.has('ls')) || words.includes(`\0${name}/`)) return true;
    // `mv x a` says `a/x`.
    for (let end = name.lastIndexOf('/'); end > 0; end = name.lastIndexOf('/', end - 1)) {
      if (all.has(name.slice(0, end)) || all.has(name.slice(0, end + 1))) return true;
    }
    return false;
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

/** Whether this is closed itself, or can't be renamed or deleted because something in it is. */
function isRefusedItself(path: string, isChange: boolean, held: FoldersNotToChange['held'], realOf: (path: string) => string | undefined): boolean {
  if (path.length >= LONGEST_PATH) return false;
  if (isClosed(path, held)) return true;
  const above = realOf(dirname(path));
  // A link is made, renamed and deleted itself. Everything else is done to what it leads to.
  const place = above === undefined ? path : join(above, basename(path));
  return isClosed(isChange ? place : realOf(path) ?? place, held) || (isChange && held.get(dirname(place))?.has(basename(place)) === true);
}

/**
 * The folder in which this could not be made, renamed or deleted because of what else is in it, or which could not be listed
 * for that. Null when it is a link and that can be the folder of the link as well as what the link leads to, and when a file
 * can't be started anyway and nothing says whether it should be (`isChange`: it shouldn't).
 */
function folderFor(
  name: string, line: string, isChange: boolean, { held, canList, cwd }: FoldersNotToChange, realOf: (path: string) => string | undefined,
): string | null | undefined {
  const path = isAbsolute(name) ? name : `${cwd}/${name}`;
  if (path.length >= LONGEST_PATH) return undefined;
  const target = realOf(path);
  const isOfFind = OF_FIND.test(line);
  if (target === undefined) {
    if (isOfFind || entryAt(path)) return undefined;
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
  if (OF_SHELL.test(line) || isOfFind || !isOpenToPerson(path, constants.R_OK | constants.W_OK)) return undefined;
  const entry = isLink ? join(realOf(dirname(path)) ?? '', basename(path)) : target;
  const folder = dirname(entry);
  if (!held.has(folder) || held.get(folder)?.has(basename(entry))) return listed;
  if (!isChange && !isOpenToPerson(path, constants.X_OK)) return entryAt(target)?.isDirectory() ? undefined : null;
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
 * `PATH` can save something in them: `files`. `saved` tells how many errors about each of them are of Gits whose settings
 * are saved. `areMounted`: with bubblewrap.
 */
export function explainRefusedSettings(
  files: readonly string[], cwd: string, said: string, saved: ReadonlyMap<string, number> = new Map(), areMounted = false,
): readonly string[] {
  const names = said.split('\n').flatMap((line) => refusedIn(line, undefined, areMounted)?.names.flat() ?? []).map((name) => resolve(cwd, name).replace(/\.lock$/, ''));
  return [
    ...files.filter((file) => names.filter((name) => name === file).length > (saved.get(file) ?? 0)).map((file) => `${file} is closed to commands. Which remote branch belongs to a branch `
      + 'can be saved there, but only by a Git that is called by its name, as in `git branch --set-upstream-to`.'),
    ...(said.includes("could not set 'core.worktree'")
      ? ['The settings of a submodule are closed to commands, so this Git ended. `git submodule update` brings a submodule to the commit that the repository has for it.'] : []),
  ];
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
  const isScript = command.length === 3 && flag === '-c' && /(?:^|\/)(?:ba|da|k|z)?sh$/.test(shell);
  const text = isScript ? script : command.join(' ');
  let words: CommandWords | undefined;
  const wordsOf = (): CommandWords => (words ??= isScript ? wordsOfShell(script) : commandWords(new Set(command)));
  let isFromStart: ReturnType<typeof whetherFromStart> | undefined;
  let goneTo: readonly string[] | undefined;
  let elsewhere: ReturnType<typeof partsElsewhere> | undefined;
  const realOf = realPaths();
  // No program that starts there is refused anything because of what else is in a folder.
  let places: readonly string[] | undefined;
  const isSeenTo = (cwd: string): boolean => folders.isHelped && isSeenToIn(cwd, places ??= placesSeenTo(folders.held.keys(), folders)) && folders.seesCalls();
  const lines = said.split('\n');
  for (const index of lines.keys()) {
    const line = wholeRefusal(lines, index);
    const ofBun = OF_BUN.exec(line);
    const unlisted = ofBun && folderForBun(ofBun, text, folders, realOf);
    if (unlisted) found.add(unlisted);
    const refused = refusedIn(line, wordsOf);
    const inPython = refused && isChangeInPython(lines, index);
    // Git has `remote:` before what the other computer says.
    if (!refused || inPython === false || line.startsWith('remote: ')) continue;
    const isOfShellHere = OF_SHELL.test(line) && refused.names.flat().some((name) => wordsOf().opened.has(name));
    elsewhere ??= partsElsewhere(text);
    if (elsewhere === 'all' && !isOfShellHere && !isWayElsewhere(programOf(line)) && !OF_NOBODY.test(line)) continue;
    // These load the library wherever there is one, as do Node and Bun, who say the last one.
    if (folders.isHelped && (OF_SHELL.test(line) || (STAYING.has(programOf(line)) && programOf(line) !== 'rg') || /, scandir '/.test(line))) continue;
    const isChange = refused.isChange || inPython === true || (STAYING.has(programOf(line)) && !OF_FIND.test(line));
    // That is refused to every program, and then nothing else is to blame.
    if (folders.isHelped && refused.names.flat().some((name) => isRefusedItself(resolve(folders.cwd, name), isChange, folders.held, realOf))) continue;
    const isHere = (name: string): boolean => !isAbsolute(name) && name.length < LONGEST_PATH && (isFromStart ??= whetherFromStart(text, wordsOf()))(name, line);
    const isMeantHere = refused.isClear && refused.names.some((ways) => ways.some(isHere));
    // A full path is one of this computer, unless it can be another one that says it.
    const isSaidHere = elsewhere === 'none' || isOfShellHere || line.startsWith('scp: open local ');
    for (const ways of refused.names) {
      const isKnown = isMeantHere || (refused.isClear && isSaidHere && ways.every((way) => isAbsolute(way)));
      // Of a way like `./gradlew`, a shell says it because the file can't be started, and in another folder nobody can look.
      if (!isKnown && (isUnsure || (OF_SHELL.test(line) && ways.some((way) => way.includes('/') && !isAbsolute(way))))) continue;
      // As the command has it, if it does.
      const given = ways.length > 1 ? ways.filter((way) => wordsOf().all.has(way)) : ways;
      const folderFrom = (cwd: string): string | null | undefined => {
        const all = new Set((given.length > 0 ? given : ways).map((way) => folderFor(way, line, isChange, { ...folders, cwd }, realOf)));
        const folder = all.size > 1 ? null : [...all][0];
        return folder !== undefined && isSeenTo(cwd) ? undefined : folder;
      };
      const folder = folderFrom(folders.cwd);
      if (folder && isKnown) found.add(folder);
      else if (folder !== undefined) isUnsure = true;
      else if (!isKnown) {
        goneTo ??= foldersGoneTo(text, folders, realOf);
        isUnsure = goneTo.some((cwd) => folderFrom(cwd) !== undefined);
      }
    }
  }
  // Who can't do it, where a library does it for the others.
  const without = "programs that don't use the C library of the system, such as those written in Go,";
  // Of the folders that are left here.
  const canFromThere = folders.isHelped && (found.size > 0 || isUnsure) && folders.seesCalls();
  if (found.size === 0 && isUnsure) {
    return [folders.isHelped
      ? `This can come from the sandbox: directly in a folder that has something closed in it, ${without} ${canFromThere
        ? 'can make, rename or delete something only if they are started in that folder. In the other folders in it, they always can.'
        : "can't make, rename or delete anything. In the other folders in it, they can."}`
      : "This can come from the sandbox: directly in a folder that has something closed in it, commands can't make, rename or delete anything, "
        + "and mostly can't list what is there. In the other folders in it, they can.",
    ];
  }
  // One that the person has locked is refused to everything they start.
  return [...found].filter((folder) => !folders.canList(folder) || isOpenToPerson(folder, constants.W_OK)).map((folder) => {
    const all = closedIn(folder, folders.held);
    const there = all.filter(entryAt);
    const closed = (there.length > 0 ? there : all).map((path) => relative(folder, path));
    const places = closed.length === 1
      ? `${closed[0]} in it is closed to them`
      : `places in it are closed to them, such as ${closed.slice(0, NAMES - 1).join(', ')} and ${closed[Math.min(closed.length, NAMES) - 1]}`;
    if (canFromThere) {
      return `In this sandbox, ${without} can ${folders.canList(folder) ? '' : 'list what is in, or '}make, rename or delete something directly in ${folder} only if they are started in that folder, because ${places}. `
        + 'In the other folders in it, they always can.';
    }
    return `In this sandbox, ${folders.isHelped ? without : 'commands'} can't ${folders.canList(folder) ? '' : 'list what is in, or '}make, rename or delete anything directly in ${folder}, because ${places}. `
      + 'In the other folders in it, they can.';
  });
}
