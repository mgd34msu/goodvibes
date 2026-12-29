import { dlopen, FFIType, type Pointer } from 'bun:ffi';
import { constants as osConstants } from 'node:os';

/** Linux takes no longer path, and says something else of it. */
export const LONGEST_PATH = 4096;

const refusals = new Map<boolean, readonly string[]>();
/**
 * How programs say that they weren't allowed to: in English, and in the language of this computer. `isMounted`: of a file that is
 * mounted read-only itself, where they say that it is in use when they want to put another one in its place.
 */
function wordsOfRefusal(isMounted = false): readonly string[] {
  const known = refusals.get(isMounted);
  if (known) return known;
  const isMac = process.platform === 'darwin';
  // The sandbox of macOS says the second one.
  const words = new Set(isMounted ? ['device or resource busy', 'read-only file system'] : ['permission denied', ...(isMac ? ['operation not permitted'] : [])]);
  try {
    const { newlocale, strerror_l: errorIn } = dlopen(isMac ? '/usr/lib/libSystem.B.dylib' : 'libc.so.6', {
      newlocale: { args: [FFIType.i32, FFIType.cstring, FFIType.ptr], returns: FFIType.ptr },
      strerror_l: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.cstring },
    }).symbols;
    // The bit for the language of messages is this one on Linux and on macOS alike. An empty name is what the variables say.
    const own = newlocale(1 << 5, Buffer.from('\0'), null);
    const { EACCES, EBUSY, EPERM, EROFS } = osConstants.errno;
    const numbers = isMounted ? [EBUSY, EROFS] : isMac ? [EACCES, EPERM] : [EACCES];
    if (own !== null) for (const number of numbers) words.add(String(errorIn(number, own as Pointer)).toLowerCase());
  } catch {
    // Then it is recognised in English only.
  }
  refusals.set(isMounted, [...words]);
  return [...words];
}

/** The letters behind a backslash that stand for another one. */
const LETTERS: ReadonlyMap<string, string> = new Map([['a', '\x07'], ['b', '\b'], ['e', '\x1b'], ['f', '\f'], ['n', '\n'], ['r', '\r'], ['t', '\t'], ['v', '\v']]);
const ESCAPED = /\\(?:([0-3][0-7]{2})|x([\da-fA-F]{2})|u([\da-fA-F]{4})|U(00[\da-fA-F]{6})|([^]))/g;

/** What `it\'s`, `a\nb` and `\303\244` stand for. */
function unescaped(text: string, areBytes: boolean): string {
  if (!text.includes('\\')) return text;
  const parts: Buffer[] = [];
  let from = 0;
  for (const found of text.matchAll(ESCAPED)) {
    const [whole, octal, hex, short, long, letter = ''] = found;
    parts.push(Buffer.from(text.slice(from, found.index)));
    from = found.index + whole.length;
    const point = Number.parseInt(hex ?? short ?? long ?? '', 16);
    if (octal !== undefined) parts.push(Buffer.of(Number.parseInt(octal, 8)));
    else if (hex !== undefined && areBytes) parts.push(Buffer.of(point));
    else if (Number.isNaN(point)) parts.push(Buffer.from(LETTERS.get(letter) ?? letter));
    else parts.push(Buffer.from(point > 0x10_ff_ff ? whole : String.fromCodePoint(point)));
  }
  parts.push(Buffer.from(text.slice(from)));
  return Buffer.concat(parts).toString();
}

/** The words of a command, as its shell takes them out of their quotes. */
export interface CommandWords {
  readonly all: ReadonlySet<string>;
  /** Those of which a part could be taken for the whole name. */
  readonly odd: ReadonlySet<string>;
  /** What the shell opens itself, as in `> a`. */
  readonly opened: ReadonlySet<string>;
}

const IS_ODD = /[\s'"`‘’“”„«»]/;

export const commandWords = (all: ReadonlySet<string>, opened: ReadonlySet<string> = new Set()): CommandWords =>
  ({ all, odd: new Set([...all].filter((word) => IS_ODD.test(word))), opened });

export function wordsOfShell(text: string): CommandWords {
  const [all, opened] = [new Set<string>(), new Set<string>()];
  let isOpened = false;
  /** For each open bracket and backtick, whether it stands in double quotes. */
  const around: { readonly mark: string; readonly isQuoted: boolean }[] = [];
  let isQuoted = false;
  let word: string | undefined;
  const end = (): void => {
    if (word === undefined) return;
    all.add(word);
    // `of=a`
    const value = word.indexOf('=') + 1;
    if (value > 0) all.add(word.slice(value));
    if (isOpened) opened.add(word);
    isOpened = false;
    word = undefined;
  };
  const goIn = (mark: string): void => {
    end();
    around.push({ mark, isQuoted });
    isQuoted = false;
  };
  for (let at = 0; at < text.length; at += 1) {
    const letter = text.charAt(at);
    const next = text.charAt(at + 1);
    if (letter === '\\') {
      const isKept = isQuoted && !'$`"\\\n'.includes(next);
      word = `${word ?? ''}${isKept ? '\\' : ''}${next === '\n' ? '' : next}`;
      at += 1;
    } else if (letter === '"') {
      word ??= '';
      isQuoted = !isQuoted;
    } else if (letter === '`') {
      if (around.at(-1)?.mark !== '`') goIn('`');
      else {
        end();
        isQuoted = around.pop()?.isQuoted === true;
      }
    } else if (letter === '$' && next === '(') {
      goIn('(');
      at += 1;
    } else if (isQuoted) word = (word ?? '') + letter;
    else if (letter === "'" || (letter === '$' && next === "'")) {
      const isEscaped = letter === '$';
      const from = at + (isEscaped ? 2 : 1);
      let to = text.indexOf("'", from);
      while (isEscaped && to > 0 && isBehindBackslash(text, to, from)) to = text.indexOf("'", to + 1);
      const inside = text.slice(from, to < 0 ? undefined : to);
      word = (word ?? '') + (isEscaped ? unescaped(inside, true) : inside);
      at = to < 0 ? text.length : to;
    } else if (letter === '(') goIn('(');
    else if (letter === ')') {
      end();
      if (around.at(-1)?.mark === '(') isQuoted = around.pop()?.isQuoted === true;
    } else if (/[\s;&|<>]/.test(letter)) {
      end();
      isOpened ||= letter === '<' || letter === '>';
    } else word = (word ?? '') + letter;
  }
  end();
  return commandWords(all, opened);
}

/** Whether an odd number of backslashes stands before this place. */
function isBehindBackslash(text: string, at: number, from: number): boolean {
  let first = at;
  while (first > from && text.charAt(first - 1) === '\\') first -= 1;
  return (at - first) % 2 === 1;
}

/** Each quotation mark that begins a name, with those that end it. */
const CLOSING: ReadonlyMap<string, string> = new Map([
  ["'", "'"], ['"', '"'], ['`', "'`"], ['‘', '’'], ['“', '”“'], ['„', '“”'], ['«', '»'], ['»', '«'],
]);
const MARKS = /['"`‘’“”„«»]/g;
/** A line that says what was refused has a few. More than this are made up, and looking at them would take long. */
const MOST_MARKS = 1000;

/** Whether a name in quotation marks can be over here. Before a letter, the mark belongs to the name itself. */
const isOver = (line: string, at: number): boolean => at >= line.length || /[\s:,;.!?)\]}>|]/.test(line.charAt(at)) || line.startsWith('->', at);

interface Quoted {
  readonly end: number;
  readonly ways: readonly string[];
}

/**
 * The name in the quotation marks that begin here. A mark in the name itself is written in one of three ways: `'it'\''s'` as in a
 * shell, by the programs of the system, `'it\'s'` by languages such as Python, and `'it's'` by programs that don't look at it.
 * A backslash can belong to the name or be such a sign. Then there are two ways to read it.
 */
function quotedAt(line: string, start: number, closing: string): Quoted | undefined {
  const first = start + 1;
  let from = first;
  let before = '';
  let early: number | undefined;
  for (let at = first; at < line.length; at += 1) {
    const mark = line.charAt(at);
    if (!closing.includes(mark)) continue;
    if (mark === "'" && line.startsWith("\\''", at + 1)) {
      before += `${line.slice(from, at)}'`;
      from = at + 4;
      at = from - 1;
      continue;
    }
    if (mark === "'" && line.startsWith("$'", at + 1)) {
      const end = line.indexOf("'", at + 3);
      if (end < 0) return undefined;
      before += line.slice(from, at) + unescaped(line.slice(at + 3, end), true);
      const isMark = line.startsWith("\\''", end + 1);
      if (!isMark && line.charAt(end + 1) !== "'") return isOver(line, end + 1) ? { end: end + 1, ways: [before] } : undefined;
      if (isMark) before += "'";
      from = end + (isMark ? 4 : 2);
      at = from - 1;
      continue;
    }
    const isEscaped = from === first && isBehindBackslash(line, at, first);
    if (!isOver(line, at + 1)) {
      if (early !== undefined && !isEscaped) break;
      continue;
    }
    if (isEscaped) {
      // `'a\' b'` is one name, and in `'a\' to 'b'` the backslash belongs to it.
      early ??= at;
      continue;
    }
    const inside = line.slice(from, at);
    // No letter is written with more than ten.
    const ways = from === first && inside.length < 10 * LONGEST_PATH ? [unescaped(inside, line.charAt(start - 1) === 'b'), inside] : [before + inside];
    // Some languages have spaces between the marks and the name.
    return { end: at + 1, ways: [...new Set('«»“”'.includes(mark) ? ways.map((way) => way.trim()) : ways)] };
  }
  return early === undefined ? undefined : { end: early + 1, ways: [line.slice(first, early)] };
}

/** What a line says was refused. */
export interface Refused {
  /** The names, each with the ways in which it can be read. */
  readonly names: readonly (readonly string[])[];
  /** Whether these are certainly the whole names. */
  readonly isClear: boolean;
  /** Whether the line says that something should be made, renamed or deleted. */
  readonly isChange: boolean;
}

/** The names in quotation marks, and the text around them, with one mark in place of each. */
function quotedIn(line: string): { readonly names: Refused['names']; readonly isClear: boolean; readonly sentence: string } {
  const names: (readonly string[])[] = [];
  let sentence = '';
  let end = 0;
  let isClear = true;
  if ((line.match(MARKS)?.length ?? 0) > MOST_MARKS) return { names, isClear: false, sentence };
  const marks = new RegExp(MARKS);
  for (let found = marks.exec(line); found; found = marks.exec(line)) {
    const [mark] = found;
    const at = found.index;
    // Python writes `b'a'`.
    const isInWord = /[\w/\\$]$/.test(line.slice(Math.max(0, at - 1), at)) && !/(?:^|\W)b$/.test(line.slice(Math.max(0, at - 2), at));
    // As in "can't".
    if (isInWord && "'’".includes(mark) && /\w/.test(line.charAt(at + 1))) continue;
    const closing = isInWord ? undefined : CLOSING.get(mark);
    const quoted = closing === undefined ? undefined : quotedAt(line, at, closing);
    if (!quoted) {
      isClear = false;
      continue;
    }
    marks.lastIndex = quoted.end;
    if (quoted.ways.every((way) => way.replaceAll(mark, '').trim() === '')) continue;
    sentence += `${line.slice(end, at)}'`;
    end = quoted.end;
    names.push(quoted.ways);
  }
  return { names, isClear, sentence: sentence + line.slice(end) };
}

export const OF_SHELL = /^[\w./-]*sh: /;
/** They say a name as it is, without quotation marks around it. */
const SAYS_AS_IT_IS = /^(?:[\w./-]*sh|grep|rg): /;
/** From programs that make nothing themselves: they say it of a file that they couldn't start. */
const OF_STARTER = /^(?:[^\s:]*\/)?(?:env|make(?:\[\d+\])?|nice|nohup|stdbuf|timeout|xargs): /;
/** That a program couldn't be started, or a folder not entered. */
const OF_START = new RegExp(
  '\\b(?:cannot|can\'t|could not|couldn\'t|failed to|unable to) (?:exec\\w*|run|start|spawn|launch|chdir|change (?:directory )?to)\\b'
  // Git, Node.js and Go
  + '|\\bexpanding alias\\b|denied, (?:access|chdir|spawn) \'|\\bexec: \''
  // The system
  + '|\\bloading shared libraries\\b',
  'i',
);
const OF_CHANGE = /\b(?:copy|creat|delet|link|mkdir|mov|remov|renam|replac|rmdir|symlink|unlink|writ)/i;
/** What stands before a name when nothing else can belong to it: the program that says it, and the line of a script. */
const OF_PROGRAM_ONLY = /^(?:[^\s:]+: )?(?:(?:[^\s:./]+ )?\d+: )?(?:cannot (?:create|open) )?$/;
const VERBS = /^(?:cannot create|open|create|createtemp|mkdir|mkdirtemp|rename|link|symlink|remove|unlink|unlinkat) /;
/**
 * Go names both: `rename a b: permission denied`. When one has a space in it, that can only be told if both are whole paths. The
 * first one of a symbolic link is only what the link says.
 */
const OF_GO_WITH_TWO = /^(rename|link|symlink) (?:(\S+) (\S+)|(\/.+?) (\/.+))$/;
/** Ruby says the method before that and the name behind it: `a.rb:1:in 'File.delete': Permission denied @ apply2files - a (Errno::EACCES)`. */
const OF_RUBY = /^(?: @ \w+)? - (.+) \(Errno::E(?:ACCES|PERM)\)$/;
const RUBY_STARTS = /(?:chdir|exec|popen|spawn|system|`)'$/;

/** How a sentence begins that ends with a name as it is, such as `cannot mkdir a` and `couldn't open temporary file ./a`. */
const CANNOT = new RegExp(
  '(?:^|\\s)(?:can ?not|can\'t|couldn\'t|could not|unable to|failed to) '
  + '(?:copy|create|delete|do inplace edit on|link|make|mkdir|mkfifo|move|open|redirect|remove|rename|replace|rmdir|save|symlink|touch|truncate|unlink|update|write)\\b',
  'i',
);
/** Words with which such a sentence can end instead. Then the name stands before it, if anywhere: `tar: a: Cannot open`. */
const NO_NAME = /^(?:database|directory|document|file|folder|it|name|output|pipe|socket|stream)$/i;
const IS_PATH = /^\.{0,2}\//;

/** The names in such a sentence. Those with a space in them can only be told from the words before them when they are paths. */
function namesInSentence(sentence: string): readonly string[] {
  const start = CANNOT.exec(sentence);
  if (!start) return [];
  // `cannot open a for writing`
  const rest = sentence.slice(start.index + start[0].length).replace(/ for [\w -]{1,30}$/, '').trim();
  const path = IS_PATH.test(rest) ? 0 : rest.search(/\s\.{0,2}\//);
  const names = path < 0
    ? rest.split(' to ').map((part) => part.slice(part.lastIndexOf(' ') + 1))
    : rest.slice(path).trim().split(/ (?:->|to) (?=\.{0,2}\/)/);
  // Nothing names more than two.
  return names.length > 2 ? [] : names.filter((name) => name !== '' && !NO_NAME.test(name) && !name.includes('://'));
}

/** The line that says what was refused, where another one has only the refusal: with unzip and Cargo above it, with zip below. */
export function wholeRefusal(lines: readonly string[], index: number): string {
  // The log of Go puts the time before it.
  const line = (lines[index] ?? '').replace(/^\d{4}\/\d\d\/\d\d \d\d:\d\d:\d\d(?:\.\d+)? /, '');
  const ofZip = 'zip I/O error: ';
  const alone = line.slice(line.startsWith(ofZip) ? ofZip.length : 0).trim();
  const words = alone.length > 200 ? undefined : wordsOfRefusal().find((each) => alone.toLowerCase().startsWith(each));
  if (words === undefined || !/^(?: \(os error \d+\))?\.?$/.test(alone.slice(words.length))) return line;
  // zip has the name in brackets, and Cargo has `Caused by:` and an empty line between the two.
  const said = line.startsWith(ofZip)
    ? lines[index + 1]?.replace(/\((.+)\)$/, '$1')
    : lines.slice(Math.max(0, index - 3), index).findLast((each) => !/^\s*(?:Caused by:)?$/.test(each));
  return said !== undefined && CANNOT.test(said) ? `${said.trimEnd()}: ${alone}` : line;
}

/** The program that says a line. */
export const programOf = (line: string): string => /^(?:[^\s:]*\/)?([^\s:/]+): /.exec(line)?.[1] ?? '';

/** The word of the command with which this text ends, when it is one of which a part could be taken for the whole name. */
function givenAtEnd(text: string, odd: ReadonlySet<string>): string | undefined {
  if (odd.size === 0) return undefined;
  let space = text.length > LONGEST_PATH ? text.indexOf(' ', text.length - LONGEST_PATH) : -1;
  if (space < 0 && text.length > LONGEST_PATH) return undefined;
  do {
    const end = text.slice(space + 1);
    // In `sh -c "touch 'a'"` the word is a command, and `cannot touch 'a'` ends with the same.
    if (odd.has(end) && !end.startsWith(`${programOf(text)} `)) return end;
    space = text.indexOf(' ', space + 1);
  } while (space >= 0);
  return undefined;
}

/**
 * What a line says was refused: the names in quotation marks, and else what stands before that, as in
 * `bash: line 1: a: Permission denied`, `open a: permission denied` and `fatal: cannot mkdir a: Permission denied`. Nothing when it
 * is about starting a program or entering a folder: then a right of their own is missing. `isMounted` as in `wordsOfRefusal`.
 */
export function refusedIn(line: string, wordsOf?: () => CommandWords, isMounted = false): Refused | undefined {
  const lower = line.toLowerCase();
  const words = wordsOfRefusal(isMounted).find((each) => lower.includes(each));
  if (words === undefined || OF_STARTER.test(line)) return undefined;
  const at = lower.indexOf(words);
  const after = line.slice(at + words.length);
  // `git@example.com: Permission denied (publickey)` is what another computer says. Rust and rsync have the number there.
  if (/^ \((?!os error|\d+\))/.test(after)) return undefined;
  const refused = (names: Refused['names'], sentence: string, isClear: boolean): Refused | undefined =>
    OF_START.test(sentence) ? undefined : { names, isClear, isChange: OF_CHANGE.test(sentence) };
  const before = line.slice(0, at);
  const said = before.endsWith(': ') ? before.slice(0, -2) : undefined;
  const ofRuby = OF_RUBY.exec(after)?.[1];
  if (said !== undefined && ofRuby !== undefined) {
    const two = /^\((.+), (.+)\)$/.exec(ofRuby);
    return RUBY_STARTS.test(said) ? undefined : refused(two ? [two.slice(1, 2), two.slice(2)] : [[ofRuby]], said, true);
  }
  const given = said === undefined || !wordsOf ? undefined : givenAtEnd(said, wordsOf().odd);
  if (said !== undefined && given !== undefined) {
    const sentence = said.slice(0, said.length - given.length);
    return refused([[given]], sentence, given.startsWith('/') || OF_PROGRAM_ONLY.test(sentence));
  }
  if (!SAYS_AS_IT_IS.test(line)) {
    const quoted = quotedIn(line);
    if (quoted.names.length > 0) return refused(quoted.names, quoted.sentence, quoted.isClear);
  }
  const last = said === undefined ? '' : said.slice(said.lastIndexOf(': ') + 1).trimStart();
  const two = OF_GO_WITH_TWO.exec(last);
  if (said !== undefined && two) {
    const [first = '', second = ''] = [two[2] ?? two[4], two[3] ?? two[5]];
    const names = two[1] === 'symlink' ? [second] : [first, second];
    const isClear = names.every((each) => each.startsWith('/')) || OF_PROGRAM_ONLY.test(said.slice(0, said.length - last.length));
    return refused(names.map((each) => [each]), said.slice(0, said.length - first.length - second.length - 1), isClear);
  }
  const name = last.replace(VERBS, '');
  // Several words are a sentence, unless they are a path. And a line begins with the program that says it: `docker: permission denied`.
  const isPath = IS_PATH.test(name);
  if (name !== '' && !name.includes(':') && (isPath || (!name.includes(' ') && name !== said))) {
    const sentence = before.slice(0, before.length - 2 - name.length);
    return refused([[name]], sentence, name.startsWith('/') || OF_PROGRAM_ONLY.test(sentence));
  }
  if (said === undefined || !CANNOT.test(last)) return undefined;
  const inSentence = namesInSentence(last);
  const names = inSentence.length > 0 ? inSentence : nameBefore(said.slice(0, -last.length).replace(/:\s*$/, ''));
  return names.length === 0 ? undefined : refused(names.map((each) => [each]), said, names.every((each) => each.startsWith('/')));
}

/** The name in front of a sentence that has none: `tar: a: Cannot open`, `perl: Can't do inplace edit on a: Cannot make temp name`. */
function nameBefore(said: string): readonly string[] {
  const last = said.slice(said.lastIndexOf(': ') + 1).trimStart();
  if (CANNOT.test(last)) return namesInSentence(last);
  return IS_PATH.test(last) || (last !== said && last !== '' && !/[\s:]/.test(last)) ? [last] : [];
}

const OF_PYTHON = /^(?:\w+\.)*PermissionError: /;
/** The calls with which Python starts a program or enters a folder. */
const PYTHON_STARTS = /\b(?:_execute_child|_?posix_spawnp?|exec[lv]p?e?|_?fork_exec|f?chdir|spawn[lv]p?e?)\b/;

/**
 * Python says the same whatever was refused. The call stands in the lines above that: whether it makes, renames or deletes
 * something, or starts a program or enters a folder. Undefined when it isn't there.
 */
export function isChangeInPython(lines: readonly string[], index: number): boolean | undefined {
  if (!OF_PYTHON.test(lines[index] ?? '')) return undefined;
  for (let at = index - 1; at >= 0; at -= 1) {
    const line = lines[at] ?? '';
    if (!line.startsWith(' ')) return undefined;
    // Which part of a line it was, stands below that.
    const below = lines[at + 1] ?? '';
    const [first, last] = /^[ ~^]+$/.test(below) ? [below.search(/[~^]/), below.length] : [0, undefined];
    if (PYTHON_STARTS.test(line.slice(first, last))) return false;
    // Before 3.13 it has no lines of a program that was given on the command line.
    if (/^ +File "/.test(line)) return at < index - 1 ? true : undefined;
  }
  return undefined;
}
