/** The files below a folder whose path fits a pattern, in the order of their paths. */
import { Pace, type HeldFolder } from '@goodvibes/sandbox';
import { isNoAccessError } from './file-search.ts';
import { NamePattern } from './name-pattern.ts';

/** What is made or installed. */
export const IGNORE_DIRS: ReadonlySet<string> = new Set(['node_modules', '.git', 'dist', 'target', '.next', '.turbo', '.goodvibes']);

/** One name of a path, and what comes after it. */
export interface Step {
  /** `**`, which stands for any number of folders. */
  readonly isAny: boolean;
  /** What a name has to be like; any will do without it. */
  readonly like?: NamePattern | undefined;
  /** The name itself, when it has no signs that stand for others. */
  readonly name?: string | undefined;
  readonly isHidden: boolean;
  readonly next?: Step | undefined;
}

/** The first steps of each of its alternatives. */
export type PathPattern = readonly Step[];

const MOST_ALTERNATIVES = 1_000;
/** What stands for something else in a pattern. */
export const SIGNS = /[*?[\]{}\\]/;

/** `a{b,c{d,e}}` as `ab`, `acd` and `ace`. */
function alternatives(pattern: string): readonly string[] {
  let [depth, open] = [0, -1];
  const cuts: number[] = [];
  for (let i = 0; i < pattern.length; i += 1) {
    const sign = pattern[i];
    if (sign === '\\') i += 1;
    else if (sign === '{') {
      if (depth === 0) open = i;
      depth += 1;
    } else if (sign === ',' && depth === 1) cuts.push(i);
    else if (sign === '}' && depth > 0) {
      depth -= 1;
      if (depth > 0) continue;
      const parts = [open, ...cuts].map((from, n) => pattern.slice(from + 1, cuts[n] ?? i));
      const ends = alternatives(pattern.slice(i + 1));
      const all = parts.flatMap(alternatives).flatMap((part) => ends.map((end) => pattern.slice(0, open) + part + end));
      if (all.length > MOST_ALTERNATIVES) throw new Error(`The pattern has more than ${MOST_ALTERNATIVES} alternatives.`);
      return all;
    }
  }
  return [pattern];
}

const namesIn = (pattern: string): string[] => pattern.split('/').filter((name) => name !== '' && name !== '.');

const plainly = (text: string): string => text.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');

/** What is before, between and after the stars of a name. */
function partsOf(name: string): readonly string[] {
  const parts = [''];
  for (const [sign, escaped, not, chosen, many, text] of name.matchAll(/\\(.)|\[([!^]?)(\]?[^\]]*)\]|([*?])|([^\\[*?]+)|./gsu)) {
    if (many === '*') {
      parts.push('');
      continue;
    }
    const like = many ? '.' : chosen ? `[${not ? '^' : ''}${chosen.replace(/[\\^[\]]/g, '\\$&')}]` : plainly(escaped ?? text ?? sign);
    parts.push((parts.pop() ?? '') + like);
  }
  return parts;
}

function step(text: string, next: Step | undefined): Step {
  const isHidden = text.startsWith('.');
  if (text === '**' || text === '*') return { isAny: text === '**', isHidden, next };
  if (!SIGNS.test(text)) return { isAny: false, name: text, isHidden, next };
  try {
    return { isAny: false, like: new NamePattern(partsOf(text), 'u'), isHidden, next };
  } catch {
    throw new Error(`"${text}" is no pattern for names.`);
  }
}

/** `isAnywhere`: a pattern without a folder is for a file in any folder. */
export function pathPattern(pattern: string, isAnywhere = false): PathPattern {
  return alternatives(pattern).flatMap((one) => {
    const names = namesIn(one);
    if (isAnywhere && !one.includes('/')) names.unshift('**');
    return names.reduceRight<Step | undefined>((next, name) => (name === '**' && next?.isAny ? next : step(name, next)), undefined) ?? [];
  });
}

export interface PatternOfFiles {
  readonly wanted: PathPattern;
  /** With a `!` before it, a pattern is for all other files. */
  readonly excluded?: PathPattern | undefined;
}

export const patternOfFiles = (pattern: string, isAnywhere = false): PatternOfFiles => (pattern.startsWith('!')
  ? { wanted: pathPattern('**'), excluded: pathPattern(pattern.slice(1), isAnywhere) }
  : { wanted: pathPattern(pattern, isAnywhere) });

/** The folders a pattern begins with that are named in full, such as `src/api` in `src/api/*.ts`. */
export function folderOf(pattern: string): string {
  const names = namesIn(pattern);
  const end = names.findIndex((name) => SIGNS.test(name));
  return names.slice(0, end < 0 ? -1 : end).join('/');
}

/** What a walk had to leave out. */
export interface LeftOut {
  /** Folders it may not open. */
  readonly unreadable: string[];
  /** Folders that are hidden, or hold what is made or installed, unless the pattern names them. */
  readonly unnamed: string[];
}

export const UNNAMED_AT_MOST = 1_000;

/**
 * Whether a file with this name fits, or else what a folder with this name has to be searched for. `any` is for a name
 * that need not be named when it is hidden.
 */
function fitting(steps: PathPattern, name: string, kind: 'file' | 'folder' | 'any'): { readonly fits: boolean; readonly below: PathPattern; readonly isUnnamed: boolean } {
  const isHidden = kind !== 'any' && name.startsWith('.');
  const isMade = kind === 'folder' && IGNORE_DIRS.has(name);
  let [fits, isUnnamed] = [false, false];
  const below: Step[] = [];
  for (const first of steps) {
    for (let at: Step | undefined = first; at; at = at.next) {
      const { isAny, next } = at;
      if (at.name === undefined ? at.like?.fits(name) ?? true : at.name === name) {
        const isNamed = isMade ? at.name === name : !isHidden || at.isHidden;
        const rest = isAny ? at : next;
        if (!isNamed) isUnnamed = true;
        else if (rest && !below.includes(rest)) below.push(rest);
        if (isNamed && !next) fits = true;
      }
      // `**` can also stand for no folder at all.
      if (!isAny) break;
    }
  }
  return { fits, below, isUnnamed };
}

/** Whether a path fits, also one with hidden names in it. */
export function fitsPattern(pattern: PathPattern, path: string): boolean {
  let [steps, fits] = [pattern, false];
  for (const name of path.split('/')) ({ fits, below: steps } = fitting(steps, name, 'any'));
  return fits;
}

export interface WalkedFile {
  /** From the folder on that is walked through. */
  readonly path: string;
  readonly name: string;
  /** The folder it is in, which is open until the next file is asked for. */
  readonly folder: HeldFolder;
}

/** Nothing is there any more, or something that is no folder. */
const isGoneError = (err: unknown): boolean => ['ENOENT', 'ENOTDIR', 'ELOOP'].includes((err as NodeJS.ErrnoException).code ?? '');

/** An entry that fits, and the steps for what is in it when it is a folder. */
interface Entry {
  readonly name: string;
  readonly path: string;
  readonly below?: PathPattern | undefined;
}

/**
 * Links are not followed and not given. Every folder is opened in the one before, so that a command that puts a link in the
 * place of one meanwhile leads this nowhere else. `isLeftOut`: a path that is not to be looked at, that of a folder with a
 * slash at its end.
 */
export async function* walkFiles(
  top: HeldFolder,
  pattern: PathPattern,
  { unreadable, unnamed }: LeftOut,
  signal: AbortSignal,
  isLeftOut: (path: string) => boolean = () => false,
): AsyncGenerator<WalkedFile> {
  const pace = new Pace();
  /** The folders on the way to the present one, with what is left to do in each. The last entry is taken first. */
  const open: Array<{ readonly folder: HeldFolder; readonly left: Entry[] }> = [];
  const enter = async (folder: HeldFolder, at: string, steps: PathPattern): Promise<void> => {
    const left: Entry[] = [];
    open.push({ folder, left });
    for (const entry of await folder.entries()) {
      const isFolder = entry.isDirectory();
      if (!isFolder && !entry.isFile()) continue;
      const { name } = entry;
      const { fits, below, isUnnamed } = fitting(steps, name, isFolder ? 'folder' : 'file');
      const path = at ? `${at}/${name}` : name;
      if (!isFolder) {
        if (fits && !isLeftOut(path)) left.push({ name, path });
      } else if (below.length > 0) {
        if (!isLeftOut(`${path}/`)) left.push({ name, path, below });
      } else if (isUnnamed && unnamed.length < UNNAMED_AT_MOST) unnamed.push(path);
    }
    const key = ({ name, below }: Entry): string => (below ? `${name}/` : name);
    left.sort((a, b) => (key(a) < key(b) ? 1 : -1));
  };
  try {
    try {
      await enter(top, '', pattern);
    } catch (err) {
      if (!isNoAccessError(err)) throw err;
      unreadable.push('.');
    }
    for (let last = open.at(-1); last; last = open.at(-1)) {
      const next = last.left.pop();
      if (!next) {
        open.pop();
        if (last.folder !== top) last.folder.close();
      } else if (!next.below) {
        yield { path: next.path, name: next.name, folder: last.folder };
      } else {
        try {
          await enter(last.folder.folder(next.name), next.path, next.below);
        } catch (err) {
          // It may have gone while the others were looked at, or something else is there by now.
          if (!isGoneError(err)) unreadable.push(next.path);
        }
      }
      if (pace.isDue()) {
        signal.throwIfAborted();
        await pace.rest();
      }
    }
  } finally {
    for (const { folder } of open) if (folder !== top) folder.close();
  }
}
