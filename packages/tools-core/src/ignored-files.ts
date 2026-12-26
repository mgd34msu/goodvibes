/**
 * What a search leaves out because a list such as `.gitignore` says so, by the rules of Git, which ripgrep follows as well.
 * The program for another computer does the same in Python (`apps/cli/src/ssh-ignored.ts`).
 */
import { closeSync, fstatSync, lstatSync, readFileSync, realpathSync, type Dirent } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { freeMemory, gitIgnoreFolder, isPathAtOrInside, openFolder, openInPlace, TO_READ, type HeldFolder } from '@goodvibes/sandbox';
import { NameParts, NamePattern } from './name-pattern.ts';
import type { SearchPace } from './search-in-file.ts';

/** The first one that says something about a file decides. That of Git only counts in a repository. */
export const IGNORE_LISTS = ['.rgignore', '.ignore', '.gitignore'] as const;
const OF_GIT = IGNORE_LISTS.indexOf('.gitignore');
/** Git takes no longer list either. */
export const LONGEST_LIST = 100 * 1024 * 1024;

/** What `[[:alpha:]]` and the like stand for, as a part of a regular expression that Python reads as well. */
export const LETTER_CLASSES: Readonly<Record<string, string>> = {
  alnum: '0-9A-Za-z', alpha: 'A-Za-z', blank: '\\x09\\x20', cntrl: '\\x00-\\x1f\\x7f', digit: '0-9', graph: '\\x21-\\x7e', lower: 'a-z',
  print: '\\x20-\\x7e', punct: '\\x21-\\x2f\\x3a-\\x40\\x5b-\\x60\\x7b-\\x7e', space: '\\x09-\\x0d\\x20', upper: 'A-Z', xdigit: '0-9A-Fa-f',
};

/** Git compares bytes, whatever they are the text of. So everything here has one letter for each byte. */
const inBytes = (text: string): string => (/[^\0-\x7f]/.test(text) ? Buffer.from(text).toString('latin1') : text);

const inBrackets = (letter: string): string => (/\w/.test(letter) ? letter : `\\x${letter.charCodeAt(0).toString(16).padStart(2, '0')}`);

/** The letters in brackets, from the place after the first one on, or null when there is no end. */
function lettersAt(text: string, from: number): { readonly like: string; readonly end: number } | null {
  const isNot = text[from] === '!' || text[from] === '^';
  let at = isNot ? from + 1 : from;
  let [like, before] = ['', ''];
  // The first one can also be the bracket that ends it otherwise.
  for (let isFirst = true; isFirst || text[at] !== ']'; isFirst = false, at += 1) {
    const isRange = text[at] === '-' && before !== '' && text[at + 1] !== undefined && text[at + 1] !== ']';
    if (isRange) at += 1;
    const isPlain = text[at] === '\\';
    if (isPlain) at += 1;
    const letter = text[at];
    if (letter === undefined) return null;
    if (isRange) {
      if (before <= letter) like += `${inBrackets(before)}-${inBrackets(letter)}`;
      before = '';
      continue;
    }
    if (letter === '[' && !isPlain && text[at + 1] === ':') {
      const end = text.indexOf(']', at + 2);
      if (end < 0) return null;
      if (end > at + 2 && text[end - 1] === ':') {
        const letters = LETTER_CLASSES[text.slice(at + 2, end - 1)];
        if (letters === undefined) return null;
        like += letters;
        before = '';
        at = end;
        continue;
      }
    }
    like += inBrackets(letter);
    before = letter;
  }
  return { like: `[${isNot ? '^' : ''}${like}]`, end: at };
}

/** Any number of folders, or everything in one at the end of a rule. */
const ANY = Symbol('**');
type Step = string | NamePattern | typeof ANY;

/** What a name in a rule stands for. */
function stepOf(parts: NameParts): Step {
  const [first, ...others] = parts.all();
  if (others.length === 0 && typeof first === 'string') return first;
  const all = [first ?? '', ...others];
  return all.length > 2 && all.every((part) => part === '') ? ANY : new NamePattern(all);
}

/** The names in a rule, or null when nothing can be like that. */
function stepsOf(rule: string): readonly Step[] | null {
  const steps: Step[] = [];
  let parts = new NameParts();
  let isEmpty = true;
  for (let at = 0; at < rule.length; at += 1) {
    const isPlain = rule[at] === '\\';
    if (isPlain) at += 1;
    const sign = rule[at];
    if (sign === undefined) return null;
    if (sign === '/') {
      if (isEmpty) return null;
      steps.push(stepOf(parts));
      [parts, isEmpty] = [new NameParts(), true];
      continue;
    }
    isEmpty = false;
    if (isPlain || !'*?['.includes(sign)) {
      parts.letters(sign);
    } else if (sign === '*') {
      parts.star();
    } else if (sign === '?') {
      parts.anyOf('.');
    } else {
      const letters = lettersAt(rule, at + 1);
      if (!letters) return null;
      parts.anyOf(letters.like);
      at = letters.end;
    }
  }
  return isEmpty ? null : [...steps, stepOf(parts)];
}

/** Without the spaces at its end, but for one with a backslash before it. */
function withoutLastSpaces(line: string): string {
  if (!line.endsWith(' ')) return line;
  let end = 0;
  for (let at = 0; at < line.length; at += 1) {
    if (line[at] === '\\') at += 1;
    else if (line[at] === ' ') continue;
    end = at + 1;
  }
  return line.slice(0, end);
}

interface Rule {
  /** With a `!`: what is like this is not left out. */
  readonly isNot: boolean;
  readonly isForFolders: boolean;
  /** Without a slash in it, it is about names in any folder, and has a single step. */
  readonly isAnywhere: boolean;
  readonly steps: readonly Step[];
}

function ruleOf(line: string): Rule | null {
  if (line.startsWith('#')) return null;
  let rule = withoutLastSpaces(line.replace(/\r$/, ''));
  const isNot = rule.startsWith('!');
  if (isNot) rule = rule.slice(1);
  const isForFolders = rule.endsWith('/');
  if (isForFolders) rule = rule.slice(0, -1);
  const steps = stepsOf(rule.replace(/^\//, ''));
  return steps && { isNot, isForFolders, isAnywhere: !rule.includes('/'), steps };
}

const fitsName = (step: Step | undefined, name: string): boolean => (typeof step === 'string' ? step === name : step === ANY || (step?.fits(name) ?? false));

/** Whether the names from this one on are like the steps. Only the last `**` ever has to stand for more than it did. */
function fitsSteps(steps: readonly Step[], names: readonly string[], from: number): boolean {
  let [at, next, any, reached] = [from, 0, -1, from];
  while (at < names.length) {
    const step = steps[next];
    if (step === ANY) {
      if (next === steps.length - 1) return true;
      any = next;
      next += 1;
      reached = at;
    } else if (fitsName(step, names[at] ?? '')) {
      next += 1;
      at += 1;
    } else if (any >= 0) {
      reached += 1;
      at = reached;
      next = any + 1;
    } else {
      return false;
    }
  }
  return next === steps.length;
}

/** What a rule takes at most, for a list that is longer than there is memory for. */
const RULE_BYTES = 400;

/** One list, with one letter for each of its bytes. The last rule that something is like decides. */
class IgnoreList {
  /** The number of the last rule for each name that is given as it is, with a minus before it when it has a `!`. */
  private readonly forFiles = new Map<string, number>();
  private readonly forFolders = new Map<string, number>();
  /** All others with their numbers. */
  private readonly others: Array<Rule & { readonly number: number }> = [];

  /** Whether one of them is about a certain place in the repository. */
  hasPlaces(): boolean {
    return this.others.some(({ isAnywhere, steps }) => !isAnywhere && steps[0] !== ANY);
  }

  static async of(text: string, pace: SearchPace): Promise<IgnoreList> {
    const list = new IgnoreList();
    let number = 0;
    for (let at = text.startsWith('\xef\xbb\xbf') ? 3 : 0; at < text.length;) {
      const feed = text.indexOf('\n', at);
      const end = feed < 0 ? text.length : feed;
      const rule = ruleOf(text.slice(at, end));
      at = end + 1;
      if (rule) {
        number += 1;
        const [name] = rule.steps;
        if (!rule.isAnywhere || typeof name !== 'string') list.others.push({ ...rule, number });
        else for (const known of rule.isForFolders ? [list.forFolders] : [list.forFolders, list.forFiles]) known.set(name, rule.isNot ? -number : number);
      }
      if (!pace.isDue()) continue;
      if (number * RULE_BYTES > freeMemory()) throw new Error('A list of ignored files is too long for the memory that is free.');
      await pace.rest();
    }
    return list;
  }

  /** Undefined when it says nothing about it. `names`: the way to it, of which the first `from` are not below the list. */
  leavesOut(names: readonly string[], from: number, isFolder: boolean): boolean | undefined {
    const name = names.at(-1) ?? '';
    const known = (isFolder ? this.forFolders : this.forFiles).get(name) ?? 0;
    for (let i = this.others.length - 1; i >= 0; i -= 1) {
      const { number, isNot, isForFolders, isAnywhere, steps } = this.others[i]!;
      if (number < Math.abs(known)) break;
      if ((isFolder || !isForFolders) && (isAnywhere ? fitsName(steps[0], name) : fitsSteps(steps, names, from))) return !isNot;
    }
    return known === 0 ? undefined : known > 0;
  }
}

/** Undefined for one that is not there, may not be read or is no file, such as a link: Git doesn't follow those either. */
function textFrom(open: () => number): string | undefined {
  try {
    const fd = open();
    try {
      const st = fstatSync(fd);
      return st.isFile() && st.size <= LONGEST_LIST ? readFileSync(fd, 'latin1') : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

/** The list in the Git folder itself. In a worktree and in a submodule, `.git` is a file that says where that is. */
function listOfRepository(folder: HeldFolder): string | undefined {
  const pointer = textFrom(() => folder.open('.git', TO_READ));
  try {
    let own = realpathSync(resolve(folder.path, pointer === undefined ? '.git' : Buffer.from(pointer, 'latin1').toString().replace(/^gitdir: |\r?\n$/g, '')));
    const common = textFrom(() => openInPlace(join(own, 'commondir')));
    if (common !== undefined) own = realpathSync(resolve(own, Buffer.from(common, 'latin1').toString().trim()));
    return textFrom(() => openInPlace(join(own, 'info', 'exclude')));
  } catch {
    return undefined;
  }
}

let ofPerson: { readonly folder: string; readonly list: IgnoreList | undefined } | undefined;
/** What the person wants to be ignored in every repository. */
async function listOfPerson(pace: SearchPace): Promise<IgnoreList | undefined> {
  const folder = gitIgnoreFolder();
  if (folder === null) return undefined;
  if (ofPerson?.folder !== folder) {
    const text = textFrom(() => openInPlace(join(folder, 'git', 'ignore')));
    ofPerson = { folder, list: text === undefined ? undefined : await IgnoreList.of(text, pace) };
  }
  return ofPerson.list;
}

/** ripgrep takes the places in that list from the folder it searches, not from the top of the repository. */
export const ignoresPlacesEverywhere = async (pace: SearchPace): Promise<boolean> => (await listOfPerson(pace))?.hasPlaces() ?? false;

/** A list, and how many names of a way are not below it. */
interface Placed {
  readonly list: IgnoreList;
  readonly from: number;
}

const hasRepository = (folder: string): boolean => {
  try {
    return lstatSync(join(folder, '.git'), { throwIfNoEntry: false }) !== undefined;
  } catch {
    return false;
  }
};

/**
 * The top of the repository that a folder is in. `isOfHome`: that is the home folder or above it, as when a person keeps
 * all settings in one. It says nothing about the projects there.
 */
export function repositoryAbove(folder: string): { readonly top: string; readonly isOfHome: boolean } | undefined {
  let home = process.env['HOME']?.trim() || homedir();
  try {
    home = realpathSync(home);
  } catch {
    // There is none.
  }
  for (let top = folder; ; top = dirname(top)) {
    if (hasRepository(top)) return { top, isOfHome: top !== folder && isPathAtOrInside(home, top) };
    if (top === dirname(top)) return undefined;
  }
}

/** What is left out in one folder, by the lists in it and in those above. */
export class Ignored {
  /** All lists that count here, in the order in which they are asked. */
  private readonly inTurn: readonly Placed[];

  private constructor(
    /** The way to it from the topmost folder on whose lists count, or null for what is above that one. */
    private readonly names: readonly string[] | null,
    /** Of each kind in `IGNORE_LISTS`, the nearest one first. */
    private readonly lists: ReadonlyArray<readonly Placed[]>,
    /** Those of the repository it is in and of the person. */
    private readonly ofRepository: readonly Placed[] | undefined,
    /** Not in that of the home folder, which says nothing about a project. */
    readonly isInRepository: boolean,
  ) {
    this.inTurn = lists.flatMap((placed, kind) => (kind !== OF_GIT || ofRepository ? placed : [])).concat(ofRepository ?? []);
  }

  /** For a folder in this one. `entries`: what is in it. Without `held`, it can't be opened. */
  async inside(name: string, held: HeldFolder | undefined, entries: readonly Pick<Dirent, 'name'>[], pace: SearchPace): Promise<Ignored> {
    const names = this.names ? [...this.names, inBytes(name)] : [];
    const there = new Set<string>();
    for (const entry of entries) if (entry.name === '.git' || entry.name.endsWith('ignore')) there.add(entry.name);
    if (!held || there.size === 0) return new Ignored(names, this.lists, this.ofRepository, this.isInRepository);
    const placed = async (text: string | undefined): Promise<readonly Placed[]> => (text ? [{ list: await IgnoreList.of(text, pace), from: names.length }] : []);
    const isTop = there.has('.git');
    const lists: Array<readonly Placed[]> = [];
    for (const [kind, list] of IGNORE_LISTS.entries()) {
      const own = there.has(list) ? await placed(textFrom(() => held.open(list, TO_READ))) : [];
      // What the repository around another one ignores is not said about the files of that one.
      lists.push([...own, ...(isTop && kind === OF_GIT ? [] : this.lists[kind] ?? [])]);
    }
    if (!isTop) return new Ignored(names, lists, this.ofRepository, this.isInRepository);
    const everywhere = await listOfPerson(pace);
    return new Ignored(names, lists, [...await placed(listOfRepository(held)), ...(everywhere ? [{ list: everywhere, from: names.length }] : [])], true);
  }

  /** Undefined when no list says anything about it. */
  leavesOut(name: string, isFolder: boolean): boolean | undefined {
    if (this.inTurn.length === 0) return undefined;
    const names = [...this.names ?? [], inBytes(name)];
    for (const { list, from } of this.inTurn) {
      const said = list.leavesOut(names, from, isFolder);
      if (said !== undefined) return said;
    }
    return undefined;
  }

  /** For what is above a folder: as far up as the workspace goes, or the repository. */
  static async above(folder: string, workspace: string, pace: SearchPace): Promise<Ignored> {
    const repository = repositoryAbove(folder);
    const everywhere = repository?.isOfHome ? await listOfPerson(pace) : undefined;
    let place = new Ignored(null, IGNORE_LISTS.map(() => []), repository?.isOfHome ? (everywhere ? [{ list: everywhere, from: 0 }] : []) : undefined, false);
    const tops = [workspace, ...(repository && !repository.isOfHome ? [repository.top] : [])].filter((top) => isPathAtOrInside(folder, top));
    let at = tops.reduce((highest, one) => (one.length < highest.length ? one : highest), folder);
    for (const name of relative(at, folder).split('/').filter(Boolean)) {
      place = await place.into(at, pace);
      at = join(at, name);
    }
    return place;
  }

  /** `inside`, for a folder that is not open. */
  async into(folder: string, pace: SearchPace): Promise<Ignored> {
    const held = openedAbove(folder);
    try {
      return await this.inside(basename(folder), held, ['.git', ...IGNORE_LISTS].filter((list) => held?.has(list)).map((list) => ({ name: list })), pace);
    } finally {
      held?.close();
    }
  }
}

/** Whether a file below a folder is left out, or a folder on the way to it. `isMade`: as in `WhatIsNamed`. */
export async function isFileIgnored(folder: string, path: string, pace: SearchPace, isMade: (name: string, isInRepository: boolean) => boolean): Promise<boolean> {
  let place = await Ignored.above(folder, folder, pace);
  const names = path.split('/');
  for (const [i, name] of names.entries()) {
    place = await place.into(join(folder, ...names.slice(0, i)), pace);
    const isFolder = i < names.length - 1;
    if (place.leavesOut(name, isFolder) ?? (isFolder && isMade(name, place.isInRepository))) return true;
  }
  return false;
}

/** What is in a folder that can't be opened may be searched all the same. */
function openedAbove(folder: string): HeldFolder | undefined {
  try {
    return openFolder(folder);
  } catch {
    return undefined;
  }
}
