/**
 * A long script does mostly the same whatever options it gets. So it is gone through once with one word in the place of all those that
 * are nothing but names to it (`shell-expansion.ts`), and what comes of that holds for every other such word as long as none of them decides
 * anything. Where one does, in what is deleted, in the name of a variable, in a text that is read otherwise with it, that is given up,
 * and the script is read with the words it really gets. Where one becomes the name of a program or a file, it is written down here, and
 * looked at for each of the words.
 */
import { posix } from 'node:path';
import { ANY_ARGUMENT, ANY_NUMBER, IS_A_PROGRAM_RE, MADE_OF_ONE, NotForAny, PLACES_RE, canBePart, hasArgument, isPartOfAName } from './possible-values.ts';
import { SHELL_RESERVED_WORDS } from './quoting.ts';
import { tokenizeShell } from './word-parser.ts';

/** An option of more than one letter, or no option. One with a single dash is told apart by many programs. */
const IS_ONE_RE = /^(?:--)?[\w@+./][\w@+=:,./-]*$/;
/** With such an option some programs print nothing at all. */
const IS_QUIET_RE = /^--(?:quiet|silent)$/;
/** A text beside such words with nothing in it that could end a word. */
const IS_LIKE_ONE_RE = /^[\w@%+=:,./\uE000\uE001-]*$/;
/** What matters in a word when only a piece of it is left, and where such a piece could go on in what stands beside it. */
const MATTERS_INSIDE_RE = /rm|chmod|tee|dd|find|mkfs|dev/i;
const TOUCHES_ONE_RE = new RegExp(`[a-z]${ANY_ARGUMENT}|${ANY_ARGUMENT}(?!part)[a-z]|${MADE_OF_ONE}[a-z]`, 'i');
const ONES_RE = new RegExp(`(${ANY_ARGUMENT}(?:part)?)`);
/** The word is part of a name here, or what it is decides how the text is read. */
const DECIDES_RE = new RegExp(`\\$[!#\\w]*${ANY_ARGUMENT}|\\{[^\\s}]*${ANY_ARGUMENT}|\\$\\{[^}]*${ANY_ARGUMENT}|<<-?\\s*['"]?${ANY_ARGUMENT}|${ANY_ARGUMENT}\\w*(?:\\+?=|\\s*\\(|[<>[])`);
/** Behind a backslash letters can belong to what it stands for. */
const IS_ESCAPED_RE = new RegExp(`\\\\\\w*${ANY_ARGUMENT}`);
const SETS_ONE_RE = /^[A-Za-z_]\w*\+?=/;
const STARTS_ANOTHER_RE = /^(?:time|nohup|nice|env|timeout|exec|stdbuf|command|sudo)$/;
const IS_A_SHELL_RE = /^(?:\/(?:usr\/)?bin\/)?(?:ba|da|z|k)?sh$/;
/** A word that comes to the same wherever it stands: nothing is set or left out by it, and of all variables only the home folder and the present one are in it. */
const IS_SETTLED_RE = /^(?:~\/)?(?:[\w@%+=:,./-]|\$(?:HOME|PWD)\b|\$\{(?:HOME|PWD)\}|\$\(pwd\)|`pwd`|"(?:[^"\\`$]|\$(?:HOME|PWD)\b|\$\{(?:HOME|PWD)\}|\$\(pwd\)|`pwd`)*"|'[^']*')*$/;
const PIECES_RE = /'[^']*'|"[^"]*"|[^'"]+/g;
const HOME_RE = /\$HOME\b|\$\{HOME\}/g;
const FOLDER_RE = /\$PWD\b|\$\{PWD\}|\$\(pwd\)|`pwd`/g;
/** It stands for the present folder where only its place in the word counts. */
const ANY_FOLDER = 'gvfolder';
/** Behind these no variable has another value than it is written there. A program that is started by its path can't set one either. */
const SETS_NOTHING_ELSE_RE = /^(?:cd|export|mkdir|rm|cp|mv|ln|touch|chmod|echo|test|true|sudo|env|nice|nohup|time|timeout|exec|sh|bash|make|cmake|meson|ninja|git|tar|curl|wget|sleep|autoreconf)$|\//;
const JOINS_RE = /^(?:&&|\|\|?|[;&\n]|&?>{1,2}|\d*[<>]{1,2}|\d*>&)$/;
/** Of more ways to put these words into one name it takes less time to read the script again. */
const MOST_WAYS = 4_096;

export const isReadTheSame = (text: string): boolean => !DECIDES_RE.test(text);
export const isEscaped = (text: string): boolean => IS_ESCAPED_RE.test(text);
/** The change made to all that stands around the words, and of each of them something that was made of it. */
export const aroundArguments = (text: string, change: (text: string) => string): string =>
  (hasArgument(text) ? text.split(ONES_RE).map((piece) => (hasArgument(piece) ? MADE_OF_ONE : change(piece))).join('') : change(text));

export interface WithAnyArguments {
  readonly command: string;
  /** The words that were taken out of it. */
  readonly given: readonly string[];
}

/** Whether such a word is nothing but a name to a script, and no part of it can become something that matters. */
function isOne(word: string): boolean {
  if (!IS_ONE_RE.test(word) || IS_QUIET_RE.test(word) || word.includes('/dev') || canBePart(word)) return false;
  return !word.split(/[=:,@+]+/).some((part) => SHELL_RESERVED_WORDS.has(part))
    && !word.replace(/^\.\/(?=\w)/, '').split(/[^\w.]+/).some((part) => part !== '' && (/^\.+$/.test(part) || canBePart(part) || isPartOfAName(part)))
    && !word.split(/\W+/).some((part) => IS_A_PROGRAM_RE.test(part) || /^(?:dev?|e?v)$/i.test(part));
}

/**
 * What else a script can get without a difference to what it does, unless `holdsWith` finds one: an option with one dash, and several such
 * words and names in one.
 */
const isAlike = (word: string): boolean => {
  const isOption = (piece: string): boolean => /^-\w/.test(piece) && (piece.length === 2 || isOne(piece.slice(2)));
  return word.split(' ').every((piece) => piece === '' || isOne(piece) || isOption(piece)) && /[^ ]/.test(word);
};

/** Whether the home folder is the same wherever it is named in the command, and the present folder follows from what is written there. */
function keepsFolders(tokens: ReturnType<typeof tokenizeShell>['tokens']): boolean {
  let isFirst = true;
  let isTarget = false;
  let setsNames = false;
  for (const token of tokens) {
    if (token.kind === 'op') {
      if (!JOINS_RE.test(token.op)) return false;
      isTarget = /[<>]/.test(token.op);
      if (!isTarget) isFirst = true;
      continue;
    }
    const { raw } = token.word;
    if (!IS_SETTLED_RE.test(raw) || /HOME|PWD/.test(raw.replace(HOME_RE, '').replace(FOLDER_RE, ''))) return false;
    if (isTarget) {
      isTarget = false;
    } else if (!isFirst) {
      if (setsNames && !/^\w+(?:=|$)/.test(raw)) return false;
    } else if (!SETS_ONE_RE.test(raw)) {
      if (!SETS_NOTHING_ELSE_RE.test(raw)) return false;
      isFirst = false;
      setsNames = raw === 'export';
    }
  }
  return true;
}

/** What a script gets for that word. Nothing when that can't be told without going through the command. */
function givenFor(raw: string, home: string | undefined, folder: string | undefined): string | undefined {
  if (!/['"$~`]/.test(raw)) return raw;
  if (!IS_SETTLED_RE.test(raw)) return undefined;
  const named = raw.replace(/^~(?=\/)/, '$${HOME}').match(PIECES_RE) ?? [];
  if ((home === undefined || folder === undefined) && named.some((piece) => !piece.startsWith("'") && /[$`]/.test(piece))) return undefined;
  return named.map((piece) => {
    const text = /^['"]/.test(piece) ? piece.slice(1, -1) : piece;
    return piece.startsWith("'") ? text : text.replace(HOME_RE, () => home ?? '').replace(FOLDER_RE, () => folder ?? '');
  }).join('');
}

/** The present folder behind a `cd` with these words. It can fail, and then it is the one before. */
function foldersBehind(words: readonly string[], home: string | undefined, folders: readonly string[]): readonly string[] {
  const [to, ...others] = words;
  if (!to || others.length > 0 || to.startsWith('-')) return [];
  const behind = folders.map((folder) => givenFor(to, home, folder)).filter((each) => each !== undefined);
  return behind.length < folders.length ? [] : [...new Set([...folders, ...folders.map((folder, i) => posix.resolve(folder, behind[i] ?? ''))])];
}

/**
 * The same command with other arguments behind each script that it starts by its path: any number of them when all of these are nothing but
 * names to it, otherwise one for each that is. Nothing when there is no such script. `homeFolder` is what the command begins with, and
 * `startFolder` where. With `onlyNames` options with one dash and words with blanks stay in it.
 */
export function withAnyArguments(command: string, homeFolder?: string, onlyNames = false, startFolder?: string): WithAnyArguments | undefined {
  const { tokens, text, truncated } = tokenizeShell(command);
  // Here-documents stand apart from the words.
  if (truncated || text !== command || hasArgument(command)) return undefined;
  const home = /[$~`]/.test(command) && keepsFolders(tokens) ? homeFolder : undefined;
  const isTaken = onlyNames ? isOne : isAlike;
  /** Where it can be by then. Nowhere when that isn't known. */
  let folders: readonly string[] = startFolder === undefined ? [] : [startFolder];
  let goesTo: string[] | undefined;
  const given: string[] = [];
  let out = '';
  let done = 0;
  let isTarget = false;
  let state: 'start' | 'shell' | 'script' | 'other' = 'start';
  /** Of the script that is started, where its name ends, and the words behind it. */
  let started: { readonly end: number; readonly words: Array<{ readonly at: number; readonly end: number; readonly one: readonly string[] | undefined }> } | undefined;
  const endOfOne = (): void => {
    if (goesTo) folders = foldersBehind(goesTo, home, folders);
    goesTo = undefined;
    if (!started) return;
    const { end, words } = started;
    started = undefined;
    const isAnyNumber = words.every(({ one }) => one !== undefined);
    if (isAnyNumber) {
      out += `${text.slice(done, end)} ${ANY_NUMBER}`;
      done = end;
    }
    for (const word of words) {
      if (word.one === undefined) continue;
      // Where it is split, each piece of it is one.
      for (const each of word.one) given.push(each, ...each.includes(' ') ? each.split(' ').filter((piece) => piece !== '') : []);
      const between = text.slice(done, word.at);
      out += isAnyNumber ? between.replace(/(?:[ \t]|\\\n)+$/, '') : `${between}${ANY_ARGUMENT}`;
      done = word.end;
    }
  };
  for (const token of tokens) {
    if (token.kind === 'op') {
      isTarget = /[<>]/.test(token.op);
      if (!isTarget) {
        endOfOne();
        state = 'start';
      }
      continue;
    }
    const { raw, at = -1, fromBraceExpansion } = token.word;
    if (at < done || !text.startsWith(raw, at) || fromBraceExpansion) return undefined;
    if (isTarget) {
      isTarget = false;
      continue;
    }
    const end = at + raw.length;
    if (state === 'script') {
      const word = givenFor(raw, home, ANY_FOLDER);
      const isAny = word !== undefined && isTaken(word);
      // What isn't known of the folder is an argument that `holdsWith` lets nothing hold for.
      const isInFolder = isAny && raw.search(FOLDER_RE) >= 0 && word.includes(ANY_FOLDER);
      const inFolders = isInFolder ? folders.map((folder) => givenFor(raw, home, folder) ?? '') : [word ?? ''];
      started?.words.push({ at, end, one: !isAny ? undefined : inFolders.length > 0 ? inFolders : [''] });
      continue;
    }
    if (goesTo) goesTo.push(raw);
    if (state === 'other' || SETS_ONE_RE.test(raw)) continue;
    if (raw === 'cd' || raw === 'pushd' || raw === 'popd') goesTo = raw === 'cd' ? [] : [''];
    const isOption = /^-|^\d+(?:\.\d+)?[a-z]?$/.test(raw);
    // A text that a shell carries out: what stands behind it has its place.
    if (state === 'shell' && /^-\w*c/.test(raw)) return undefined;
    if (IS_A_SHELL_RE.test(raw) && state === 'start') state = 'shell';
    else if (raw.includes('/') || (state === 'shell' && !isOption)) {
      state = 'script';
      started = { end, words: [] };
    } else if (!isOption && !STARTS_ANOTHER_RE.test(raw)) state = 'other';
  }
  endOfOne();
  return out === '' ? undefined : { command: out + text.slice(done), given };
}

/** Whether two names can come to the same when something of the words in them can be anything. */
function canBeSame(one: string, other: string): boolean {
  const [ones, others] = [one.split(ONES_RE), other.split(ONES_RE)];
  const [front, back, otherFront, otherBack] = [ones[0] ?? '', ones.at(-1) ?? '', others[0] ?? '', others.at(-1) ?? ''];
  return (front.startsWith(otherFront) || otherFront.startsWith(front)) && (back.endsWith(otherBack) || otherBack.endsWith(back));
}

/** What a script did with its arguments, as far as it depends on which these are. In all of it a word stands for each of them. */
export class DoneWithArguments {
  /** The names under which programs were started, and the scripts that were looked for, each behind the folder where that was. */
  readonly started = new Set<string>();
  readonly scripts = new Set<string>();
  /** The files that were asked for among those that the command writes, and those that it writes. */
  readonly asked = new Set<string>();
  readonly written = new Set<string>();
  /** Something was made of a piece of one. */
  isCut = false;
  /** One stands outside of quotes in a text that is read as commands, where one with blanks in it would be several words. */
  isReadAsWords = false;
  /** The programs that got one where an option can stand. */
  readonly optionOf = new Set<string>();

  start(name: string, folder: string): void {
    this.note(this.started, name, folder);
  }

  look(path: string, folder: string): void {
    if (hasArgument(folder)) throw new NotForAny();
    this.note(this.scripts, path, folder);
  }

  ask(file: string): void {
    this.noteFile(this.asked, this.written, file);
  }

  write(file: string): void {
    this.noteFile(this.written, this.asked, file);
  }

  private noteFile(among: Set<string>, others: ReadonlySet<string>, name: string): void {
    const file = `\0${name}`;
    if (among.has(file)) return;
    among.add(file);
    for (const other of others) if ((file.includes(MADE_OF_ONE) || other.includes(MADE_OF_ONE)) && canBeSame(file, other)) throw new NotForAny();
  }

  /** A piece of that text is used. */
  cut(text: string): void {
    if (!IS_LIKE_ONE_RE.test(text) || TOUCHES_ONE_RE.test(text) || text.split(ONES_RE).some((piece) => MATTERS_INSIDE_RE.test(piece))) throw new NotForAny();
    this.isCut = true;
  }

  /** That text is read as commands. `canMatter`: whether what stands for several texts there can be one of the words, or end the quotes around one. */
  readAsCommands(text: string, canMatter: (mark: string) => boolean): void {
    if (this.isReadAsWords) return;
    const { tokens, text: read, truncated } = tokenizeShell(text);
    const isInQuotes = (raw: string): boolean => {
      const rest = raw.replace(PIECES_RE, (piece) => (piece.startsWith("'") || (piece.startsWith('"') && !/[`\\]|\$\(/.test(piece)) ? '' : piece));
      return !hasArgument(rest) && !(raw.match(PLACES_RE) ?? []).some(canMatter);
    };
    this.isReadAsWords = truncated || read !== text || !tokens.every((token) => token.kind === 'op' || isInQuotes(token.word.raw));
  }

  /** What was made of one of the words can be too much to look at each. */
  private note(among: Set<string>, name: string, folder = ''): void {
    if (name.includes(MADE_OF_ONE)) throw new NotForAny();
    among.add(`${folder}\0${name}`);
  }
}

/** The names that a command gives to something itself, and what it did with its arguments. */
export interface ForArguments extends Pick<DoneWithArguments, 'started' | 'scripts' | 'asked' | 'written' | 'isCut' | 'isReadAsWords' | 'optionOf'> {
  readonly names: ReadonlySet<string>;
}

/** A text with each of these words in each place of it where one of them can stand. Nothing when that are too many. */
function withEach(text: string, given: readonly string[]): readonly string[] | undefined {
  const [first = '', ...others] = text.split(ANY_ARGUMENT);
  if (given.length ** others.length > MOST_WAYS) return undefined;
  return others.reduce<readonly string[]>((all, piece) => all.flatMap((front) => given.map((word) => `${front}${word}${piece}`)), [first]);
}

/**
 * Whether what was found out for any arguments holds with these. `isScript`: whether there is one under that path. `isSameWith`: whether a
 * program does the same with that option as with a name in its place.
 */
export function holdsWith(
  { started, scripts, asked, written, names, isCut, isReadAsWords, optionOf }: ForArguments,
  given: readonly string[],
  isOwn: (name: string) => boolean,
  isScript: (path: string, folder: string) => boolean,
  isSameWith: (program: string, option: string) => boolean,
): boolean {
  if (!given.every(isAlike) || (isReadAsWords && given.some((word) => word.includes(' ')))) return false;
  if (given.some((word) => /^-(?!-)/.test(word) && ![...optionOf].every((program) => isSameWith(program, word)))) return false;
  if (isCut && given.some((word) => MATTERS_INSIDE_RE.test(word))) return false;
  // Of what was asked for and what was written, everything that it can be with these words.
  const allOf = (files: ReadonlySet<string>): ReadonlySet<string> | undefined => {
    const all = new Set<string>();
    for (const file of files) {
      if (file.includes(MADE_OF_ONE)) continue;
      const each = withEach(file.slice(1), given);
      if (!each) return undefined;
      for (const path of each) all.add(posix.normalize(path));
    }
    return all;
  };
  const [allAsked, allWritten] = [allOf(asked), allOf(written)];
  if (!allAsked || !allWritten) return false;
  // One that has nothing to do with the words was found when the script was read.
  const isSame = [...asked].every((file) => !hasArgument(file)) && [...written].every((file) => !hasArgument(file));
  if (!isSame && [...allAsked].some((file) => allWritten.has(file) && !(asked.has(`\0${file}`) && written.has(`\0${file}`)))) return false;
  const every = (texts: ReadonlySet<string>, holds: (name: string, folder: string) => boolean): boolean => [...texts].every((text) => {
    const [folder = '', name = ''] = text.split('\0');
    return withEach(name, given)?.every((each) => holds(each, folder)) === true;
  });
  const isThere = (path: string, folder: string): boolean =>
    allWritten.has(posix.normalize(path)) || [...written].some((file) => file.includes(MADE_OF_ONE) && canBeSame(file, `\0${posix.normalize(path)}`))
    || (!path.startsWith('/') && hasArgument(folder)) || isScript(path, folder);
  return every(started, (name, folder) =>
    !names.has(name) && !isOwn(name.slice(name.lastIndexOf('/') + 1)) && !SETS_ONE_RE.test(name) && !(name.includes('/') && isThere(name, folder)))
    && every(scripts, (path, folder) => !isThere(path, folder));
}
