/**
 * Goes through a command the way the shell would and writes out the programs it comes to, with the values in the places of the
 * variables: `C="rm -rf /"; eval "$C"` comes to `rm -rf /`. Nothing is run for it. A value is put in where it is known from the
 * command itself or its surroundings. Behind a branch a value that differs stands for each of those it can be (`possible-texts.ts`),
 * and they are told apart where it matters which one it is; whatever can't be known stays an ordinary word.
 */
import { posix } from 'node:path';
import { shellGlobMatches } from './braces-and-globs.ts';
import {
  findArithmeticParenClose,
  findArrayAssignmentSubscriptClose,
  findBalancedBracketSubscriptClose,
  findBalancedParenClose,
  findDollarParenClose,
  findParamExpansionClose,
  stripRedirectFdPrefix,
} from './delimiters.ts';
import {
  parseCommandASTBounded,
  type BraceGroupNode,
  type CommandNode,
  type CompoundNode,
  type ListNode,
  type PipelineNode,
  type ShellNode,
  type ShellRedirect,
  type SubshellNode,
} from './parser.ts';
import {
  ALL_TRIED,
  ALL_WAYS,
  BETWEEN,
  BREAK,
  EMPTY,
  MATTERS_RE,
  MOST_TRIED,
  PLACES_RE,
  PossibleTexts,
  UNKNOWN,
  UNKNOWN_WORDS,
  UNSET,
  asItem,
  hasPlaces,
  isList,
  isLiteral,
  isPartOfAName,
  joined,
  withoutMarks,
  wordsOf,
  type Alike,
  type Ways,
} from './possible-texts.ts';
import { SHELL_RESERVED_WORDS, decodeAnsiCBody, findAnsiCQuoteClose, findBacktickClose, unescapeBacktickBody } from './quoting.ts';
import { AUTOSSH_VALUE_FLAG_CHARS, SSH_VALUE_FLAG_CHARS, consumeSshClusteredFlag } from './ssh-recipients.ts';
import { tokenizeShell, type ShellWord } from './word-parser.ts';

export interface Surroundings {
  /** What a variable holds that the command doesn't set itself. */
  readonly variable: (name: string) => string | undefined;
  /** What stands in a script for the shell, when it can be read. */
  readonly script: (path: string) => string | undefined;
  /** Whether a command with these words clearly isn't one that the text is read for. */
  readonly isHarmless: (words: readonly string[], cwd: string) => boolean;
  /** The folders it can begin in. */
  readonly startsIn: readonly string[];
}

export interface WrittenOut {
  /** Few enough to be read as one text. */
  readonly commands: readonly string[];
  readonly cwd: string;
}

export interface CarriedOut {
  readonly found: readonly WrittenOut[];
  /** Whether nothing was left unread. */
  readonly isWhole: boolean;
}

/**
 * How much work a command gets at most beside what it takes to read it once, so that none can hold up the check, however it is
 * nested or goes round. A command that is carried out is one step, and so are this many characters that are gone through. One that
 * has to be checked as a whole afterwards counts for more, each only once.
 */
const MAX_STEPS = 80_000;
const CHARS_A_STEP = 200;
const STEPS_A_CHECK = 40;
/** Few enough for one text to be read to its end. */
const COMMANDS_TOGETHER = 200;
/** How deep what calls itself is followed. It was read by then, and what stands behind it is read all the same. */
const MAX_NESTED = 12;
const MAX_NESTED_VALUES = 40;
/** So that neither a text nor what it carries out can use up the stack. */
const MAX_NODE_DEPTH = 200;
const MAX_DEPTH = 1_000;
const MIN_NODES = 16_384;
const MAX_VALUE_CHARS = 1_000_000;
const MAX_PATTERN_WORK = 2_000_000;
/** How often a loop goes round whose end can't be told. */
const MAX_ROUNDS = 4;
/** So many ways out of a loop are kept apart before they are brought together. */
const MAX_LEFT = 64;

const UNKNOWN_SOURCE = '${__gv_unknown__}';
const UNKNOWN_WORD = 'gv-unknown';
const UNKNOWN_FOLDER = `/${UNKNOWN_WORD}`.repeat(8);
/** These characters without quotes are more than themselves. In a text they stand as a mark then. */
const LIVE = '*?[]~';
const LIVE_FROM = 0xe010;
const LIVE_TILDE = String.fromCharCode(LIVE_FROM + LIVE.indexOf('~'));
const MARKS_RE = /[\uE000-\uE01F]/g;
const live = (char: string): string => String.fromCharCode(LIVE_FROM + LIVE.indexOf(char));
const UNKNOWN_RE = /[\uE000\uE001]/g;
const isUnknown = (text: string): boolean => text.includes(UNKNOWN) || text.includes(UNKNOWN_WORDS);

/** A text as the shell would read it as a command. */
const asSource = (text: string): string => text.replace(MARKS_RE, (mark) => LIVE[mark.charCodeAt(0) - LIVE_FROM] ?? UNKNOWN_SOURCE);
/** A text by itself. What isn't known stays marked. */
const plain = (text: string): string => text.replace(/[\uE010-\uE01F]/g, (mark) => LIVE[mark.charCodeAt(0) - LIVE_FROM] ?? '');
/** With `\n` and the like in it. Marks stay. */
const decoded = (text: string): string => (text.includes('\\') ? text.replace(/[^\uE000-\uF8FF]+/g, (piece) => withoutMarks(decodeAnsiCBody(piece))) : text);
/** What comes behind it can belong to the last of them. */
const GOES_ON_ESCAPED_RE = /(?<!\\)(?:\\\\)*\\(?:[0-7]{0,3}|x[0-9a-f]?|u[0-9a-f]{0,7}|c\\?)$/i;

const PLAIN_RE = /^[\w@%+:./=,-]+$/;
const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

function writtenWord(word: string, i: number): string {
  if (word === '') return "''";
  if (PLAIN_RE.test(word)) return i === 0 && (word.includes('=') || SHELL_RESERVED_WORDS.has(word)) ? quoted(word) : word;
  return word.replace(/[\uE000-\uE01F]|[^\uE000-\uE01F]+/g, (part) => {
    if (part === UNKNOWN || part === UNKNOWN_WORDS) return UNKNOWN_WORD;
    return LIVE[part.charCodeAt(0) - LIVE_FROM] ?? (PLAIN_RE.test(part) ? part : quoted(part));
  });
}

const SHELLS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'mksh', 'ash', 'yash', 'fish']);
const REMOTE_SHELLS = new Set(['ssh', 'slogin', 'autossh']);
/** They start a program with what they found around them. */
const IN_FRONT = new Set([
  'sudo', 'doas', 'env', 'nice', 'ionice', 'timeout', 'time', 'stdbuf', 'chrt', 'taskset', 'strace', 'ltrace', 'unbuffer', 'script', 'flock', 'watch', 'parallel',
  'busybox', 'toybox', 'systemd-run', 'caffeinate', 'runuser', 'su', 'firejail', 'bwrap', 'proot', 'unshare', 'setpriv', 'find', 'fd',
]);
/** They start a program elsewhere, with other folders and variables. */
const ELSEWHERE = new Set(['docker', 'podman', 'nerdctl', 'kubectl', 'oc', 'lxc', 'incus', 'chroot', 'arch-chroot', 'nsenter', 'machinectl', 'distrobox', 'toolbox', 'docker-compose', 'adb']);
const CARRIES_OUT_TEXT = new Set([...SHELLS, ...REMOTE_SHELLS, 'eval', 'source', '.', 'xargs']);
const DECLARES = new Set(['export', 'declare', 'typeset', 'local', 'readonly']);
/** What stands behind these is read in another way than behind a program that nothing is known about. */
const HAS_ITS_OWN_WAY_RE = new RegExp(`(?<![\\w./-])(?:${[
  ...IN_FRONT, ...ELSEWHERE, ...CARRIES_OUT_TEXT, ...DECLARES,
  'command', 'builtin', 'exec', 'nohup', 'setsid', 'trap', 'alias', 'unset', 'set', 'shift', 'read', 'mapfile', 'readarray', 'cd', 'pushd', 'which', 'type',
].map((name) => name.replaceAll('.', '\\.')).join('|')})(?![\\w./-])`);
/** A path where a program stands can be a script. */
const RUNS_A_PATH_RE = /(?:^|[;&|(\n])\s*[^\s;&|]*\//;
/** So many variables, functions and files are looked at for what can come of a text. */
const MOST_LOOKED_AT = 256;
/** These make a text of something that can't be seen in it, and here a name goes on in what can be several things. */
const MAKES_TEXT_RE = /base64|\$\{!/;
const NAME_GOES_ON_RE = /\$\{?\w*[\uE100-\uEFFF]/;
/** What stands behind it holds for what comes later. */
const SETS_RE = /(?:^|[\s\uE002;&|("'])(?:[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=|(?:set|read|cd|pushd|for|mapfile|readarray|export|declare|local|typeset|readonly|printf)[\s\uE002])/;
const PRINTS_RE = /(?:^|[\s\uE002;&|("'/])(?:echo|printf|xargs|which|type)(?=$|[\s\uE002;&|)"'])/;
const RUNS_FILES_RE = /(?:^|[\s\uE002;&|("'/])(?:(?:ba|da|z|k|mk|a|ya|fi)?sh|source|\.)(?=$|[\s\uE002;&|)"'])/;
const WORDS_RE = /[^\s\uE002\uE003;&|()<>"'`$={}]+/g;
const PATHS_RE = /[^\s\uE002\uE003;&|()<>"'`$={}]*[/*?[][^\s\uE002\uE003;&|()<>"'`$={}]*/g;
/** A variable, and whether it is put in with a change. */
const NAMED_RE = /\$\{?#?(\w+|[@*])(\[?[^\s}:=+?[\]-]|:\s*[^\s=+?-])?/g;
/** They neither start nor delete anything, whatever they are given. */
const QUIET = new Set([
  'echo', 'printf', 'true', 'false', 'test', '[', ':', 'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'sort', 'uniq', 'cut', 'tr', 'rev', 'date', 'pwd', 'whoami',
  'id', 'uname', 'sleep', 'mkdir', 'touch', 'basename', 'dirname', 'realpath', 'readlink', 'stat', 'diff', 'cmp', 'which', 'type', 'base64', 'seq', 'wait', 'jobs', 'shopt', 'umask', 'ulimit',
]);
const NAMES_THAT_MATTER = ['rm', 'chmod', 'dd', 'tee', 'find', 'sh', 'bash'];
/** What each of these could do most harm with, and the options that change nothing about what it does it to. */
const DOES_IT_ITSELF: Readonly<Record<string, { readonly worst: readonly string[]; readonly idle?: RegExp }>> = {
  rm: { worst: [], idle: /^-[^-rR]*$/ },
  chmod: { worst: ['-R'] },
  tee: { worst: [] },
  dd: { worst: [] },
  find: { worst: ['-delete'] },
};
const programOf = (name: string): string => name.slice(name.lastIndexOf('/') + 1).toLowerCase();
/** The inside of `((…))`, which comes as the words of a command. */
const isSum = ([first = '', second = '']: readonly string[]): boolean =>
  /^(?:\d+|[$\w]+(?:\+\+|--)|(?:\+\+|--|!)[$\w]+)$/.test(first) || /^[-+*/%=!<>&|^]?=$/.test(second);
/** The ones that delete don't read what they are given there either, and what a shell reads is carried out by itself. */
const readsNoCommands = (words: readonly string[]): boolean => NAMES_THAT_MATTER.includes(words[0] ?? '') || QUIET.has(words[0] ?? '') || isSum(words);
const STARTS_ITSELF_RE = /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/;
const NAME_RE = /^[A-Za-z_]\w*$/;
const NAME_AT_RE = /[A-Za-z_]\w*|[0-9@*#?$!-]/y;
const LEAVES = new Set(['break', 'return', 'exit', 'continue']);
const READS = new Set(['read']);

/** In a text that is read as a command these decide how what stands around them is read. */
const DECIDES_RE = new RegExp(`[;&|<>(){}$\`\\\\'"\\n]|(?:^|\\s)(?:[#~]|[A-Za-z_]\\w*\\+?=)|(?<![\\w-])(?:${[...SHELL_RESERVED_WORDS].join('|')})(?![\\w-])`);
/** What stands in front of a place or behind it that makes every form of it decide. */
const NAMES_SOMETHING_RE = /\$(?:\{[^}]*|[\w!#]*)$|(?:\bfor\s+|<<-?\s*)$/;
const IS_NAMED_RE = /^[\w\uE100-\uF7FF]*(?:(?:\[[^\]]*\])?\+?=|\s*\(\s*\))/;
const IN_A_VALUE_RE = /(?:^|[\s;&|(`])[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=[^\s;&|"']*$/;
const PART_OF_A_WORD_RE = /[\w\uE100-\uF7FF]/;
/** What stands in quotes and what is taken as it is, one place, one variable, and what stands between them. Alone at the end: an open quote. */
const TOKENS_RE = /[\uE100-\uEFFF][\uF000-\uF7FF]|'[^']*'|"(?:[^"`\\$]|\\[^]|\$\w+|\$\{\w+\})*"|\\[^\n]|\$\w+|\$\{\w+\}|[^'"\\$\uE100-\uEFFF]+|[^]/g;
const QUOTED_RE = /'[^']*'|"(?:[^"\\]|\\[^])*"|\\[^]/g;

type Quotes = 'none' | 'single' | 'double' | 'unclear';
/** Whether quotes are open behind it. */
function quotesAfter(text: string, before: Quotes, isStart: boolean): Quotes {
  let state = before;
  for (let i = 0; i < text.length && state !== 'unclear'; i += 1) {
    const char = text[i]!;
    if (state === 'single') {
      if (char === "'") state = 'none';
    } else if (char === '\\') i += 1;
    else if (char === '"') state = state === 'double' ? 'none' : 'double';
    else if (state === 'double') {
      if (char === '`' || (char === '$' && text[i + 1] === '(')) state = 'unclear';
    } else if (char === "'") state = text[i - 1] === '$' ? 'unclear' : 'single';
    else if (char === '<' && text[i + 1] === '<') state = 'unclear';
    else if (char === '#' && (i === 0 ? isStart : /[\s;&|()]/.test(text[i - 1]!))) {
      const end = text.indexOf('\n', i);
      if (end < 0) state = 'unclear';
      else i = end;
    }
  }
  return state;
}
/** Cut at the blanks that stand outside of quotes. */
function blanksApart(text: string): string[] {
  const pieces = [''];
  for (const token of text.match(TOKENS_RE) ?? []) {
    const [first = '', ...others] = /^[\s]|[^'"\\$]\s/.test(token) && !/^['"\\$]/.test(token) ? token.split(/\s+/) : [token];
    pieces.push(`${pieces.pop() ?? ''}${first}`, ...others);
  }
  return pieces;
}
/** What parts a command from the one in front of it, and the same without those that can leave it out. */
const JOINT_RE = /^\s*(?:;(?!;)|\n|&&|\|\|)\s*/;
const NEXT_COMMAND_RE = /^[ \t]*(?:;(?!;)|\n)/;
const ENDS_A_COMMAND_RE = /(?:^|[^\\])\n\s*$|(?:^|\n)(?:[^\n#]*[^\n#;\\])?;[ \t]*$/;
/** What comes next still belongs to it. */
const ENDS_OPEN_RE = /#[^\n]*$|\\$/;
/** As a command for itself. */
const withoutJoint = (text: string): string => text.replace(JOINT_RE, (joint) => (/[&|]/.test(joint) ? `: ${joint}` : ''));

interface Variable {
  /** By their place; a plain value is the one at 0, and one that was taken away has none. */
  readonly items: ReadonlyMap<string, string>;
  readonly isExported: boolean;
  readonly letters?: 'l' | 'u' | undefined;
  /** It holds the name of another one and stands for that. */
  readonly isReference?: boolean | undefined;
}

/** Whether it makes a difference to the never-run list what the place comes to. */
type Matters = (mark: string) => boolean;

/** What a variable of a function was before it, and for which ways, when it became one of the function only there. */
interface Before {
  readonly variable: Variable | undefined;
  readonly only?: { readonly meeting: number; readonly count: number; readonly ways: ReadonlySet<number> } | undefined;
}

/** Never changed: `with` gives new ones, which share with the old ones what stays. */
class Named<T> {
  constructor(
    private readonly base: ReadonlyMap<string, T | undefined> = new Map(),
    private readonly newer: ReadonlyMap<string, T | undefined> = new Map(),
  ) {}

  get(name: string): T | undefined {
    return this.newer.has(name) ? this.newer.get(name) : this.base.get(name);
  }

  with(name: string, value: T | undefined): Named<T> {
    const newer = new Map(this.newer).set(name, value);
    return newer.size < 64 ? new Named(this.base, newer) : new Named(new Map([...this.base, ...newer]));
  }

  get size(): number {
    return this.base.size + this.newer.size;
  }

  all(): Array<readonly [string, T]> {
    return [...new Map([...this.base, ...this.newer])].flatMap(([name, value]) => (value === undefined ? [] : [[name, value] as const]));
  }

  /** The names that can stand for something else in one of the others. */
  differing(others: readonly Named<T>[]): string[] {
    const isOneBase = others.every(({ base }) => base === this.base);
    const names = new Set([this, ...others].flatMap(({ base, newer }) => [...isOneBase ? [] : base.keys(), ...newer.keys()]));
    return [...names].filter((name) => {
      const own = this.get(name);
      return others.some((other) => other.get(name) !== own);
    });
  }
}

/** How things stand when a command begins. */
class World {
  /** Which ways lead here, of those where it had to be told apart. */
  ways: Ways = ALL_WAYS;
  variables = new Named<Variable>();
  /** Each by its number. */
  functions = new Named<string>();
  aliases = new Named<string>();
  /** Files that were written with a known text. */
  files = new Named<string>();
  args: readonly string[] | undefined;
  /** What is left of the standard input, when it is known, or the file it comes from. */
  input: string | undefined;
  inputPath: string | undefined;
  hasRead = false;
  hasInputEnded = false;
  canInputHaveEnded = false;
  /** Whether what is printed goes anywhere but to the screen, and what was printed so far then. */
  isHeard = false;
  printed = '';
  /** What the variables of the running function were before it. */
  outer: ReadonlyMap<string, Before> | undefined;
  atEnd: readonly string[] = [];
  isAllExported = false;
  isElsewhere = false;
  isFolderFromValue = false;

  copy(): World {
    return Object.assign(new World(), this);
  }

  put(name: string, variable: Variable | undefined): void {
    this.variables = this.variables.with(name, variable);
  }

  /** For what is started from here: only what is handed on. */
  onlyExported(): World {
    const child = this.copy();
    child.variables = new Named(new Map(this.variables.all().filter(([, { isExported }]) => isExported)));
    child.outer = undefined;
    child.args = [];
    return child;
  }
}

/** Puts the parts of a word together. Without `separators` it stays one word. */
class Words {
  private readonly done: string[] = [];
  private open: string | undefined;
  /** How many `"$@"` and the like were put in. */
  lists = 0;

  constructor(private readonly texts: PossibleTexts, private readonly separators: string | undefined) {}

  /** A piece in quotes, or as it is written: it is a word, whatever a place in it comes to. */
  add(text: string): void {
    this.open = (this.open ?? '') + (text === '' || hasPlaces(text) ? `${EMPTY}${text}` : text);
  }

  private next(): void {
    const { open } = this;
    if (open !== undefined) this.done.push(...isList(open) ? this.texts.entriesOf(open) : [open.replaceAll(EMPTY, '')]);
    this.open = undefined;
  }

  /** Whole words, as `joined` writes them. */
  addWords(text: string): void {
    text.split(BREAK).forEach((piece, i) => {
      if (i > 0) this.next();
      if (piece !== '') this.open = (this.open ?? '') + piece;
    });
  }

  /** A value without quotes: it is split into words, and its wildcards count. */
  addValue(value: string, separators = this.separators): void {
    if (separators === undefined) {
      this.add(value);
      return;
    }
    if (hasPlaces(value)) {
      this.addWords(this.texts.over(value, `words${separators}`, (piece) => Words.split(piece, separators), true));
      return;
    }
    let from = 0;
    for (let i = 0; i <= value.length; i += 1) {
      if (i < value.length && !separators.includes(value[i]!)) continue;
      if (i > from) this.add(value.slice(from, i).replace(/[*?[\]]/g, live).replaceAll(UNKNOWN, UNKNOWN_WORDS));
      if (i < value.length) this.next();
      from = i + 1;
    }
  }

  private static split(piece: string, separators: string): string {
    let words = '';
    for (const char of piece) words += separators.includes(char) ? BREAK : char === UNKNOWN ? UNKNOWN_WORDS : char === EMPTY ? '' : LIVE.includes(char) && char !== '~' ? live(char) : char;
    return words;
  }

  addList(values: readonly string[], isQuoted: boolean): void {
    this.lists += 1;
    if (this.separators === undefined) {
      this.add(values.map((value) => asText(this.texts, value)).join(' '));
      return;
    }
    values.forEach((value, i) => {
      if (i > 0) this.next();
      if (!isQuoted) this.addValue(value);
      else if (isList(value)) this.addWords(value);
      else this.add(value);
    });
  }

  end(): string[] {
    this.next();
    return this.done;
  }
}

/** What can be any number of words as one text. */
const asText = (texts: PossibleTexts, word: string): string =>
  (isList(word) ? texts.over(word, 'text', (piece) => piece.replaceAll(EMPTY, '').replaceAll(BREAK, ' '), false) : word);

/** `word` is split and its wildcards count, `value` stands behind `NAME=`, `text` in double quotes or a here-document, `pattern` in `${X#…}`. */
type Mode = 'word' | 'value' | 'text' | 'pattern';

const ESCAPE_IN_TEXT_RE = /[$`"\\\n]/;
const CONVERSION_RE = /%(?:%|[-+ #0]*\d*(?:\.(\d+))?([A-Za-z])|\([^)]*\)T)/g;
/** With such a format a value goes in as it is. */
const PUTS_IN_RE = /^(?:[^%\\]|%%|%s|\\[^xuU0-7c])*$/;

/** What `printf` makes of it. */
function formatted(format: string, args: readonly string[]): string {
  let out = '';
  let at = 0;
  do {
    const from = at;
    let end = 0;
    for (const match of format.matchAll(CONVERSION_RE)) {
      out += decoded(format.slice(end, match.index));
      end = match.index + match[0].length;
      const [whole, precision, kind] = match;
      if (whole === '%%') { out += '%'; continue; }
      if (kind === undefined) { out += UNKNOWN; continue; }
      const arg = args[at] ?? '';
      at += 1;
      const number = /^['"]/.test(arg) ? arg.charCodeAt(1) : Number(arg.trim() || 0);
      const base = { d: 10, i: 10, u: 10, o: 8, x: 16, X: 16 }[kind];
      if (isUnknown(arg)) out += arg;
      else if (kind === 's' || kind === 'q') out += precision === undefined ? arg : arg.slice(0, Number(precision));
      else if (kind === 'b') out += decoded(arg);
      else if (kind === 'c') out += arg.slice(0, 1);
      else if (base !== undefined && Number.isSafeInteger(number)) out += kind === 'X' ? number.toString(base).toUpperCase() : number.toString(base);
      else out += UNKNOWN;
    }
    out += decoded(format.slice(end));
    if (at === from) break;
  } while (at < args.length && out.length < MAX_VALUE_CHARS);
  return out;
}

/** A pattern of the shell as a regular expression. Nothing when it can't be told. */
function patternSource(pattern: string, isLongest: boolean): string | undefined {
  let out = '';
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i]!;
    if (char === live('*')) out += isLongest ? '[^]*' : '[^]*?';
    else if (char === live('?')) out += '[^]';
    else if (char === live('[')) {
      const close = pattern.indexOf(live(']'), i + 2);
      const inside = close < 0 ? '' : plain(pattern.slice(i + 1, close));
      if (close < 0 || inside.includes('[:')) return undefined;
      out += `[${/^[!^]/.test(inside) ? '^' : ''}${inside.replace(/^[!^]/, '').replace(/[\\\]^[]/g, '\\$&')}]`;
      i = close;
    } else out += plain(char).replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&');
  }
  return out;
}

function hasWord(node: ShellNode, wanted: ReadonlySet<string>): boolean {
  switch (node.kind) {
    case 'command': return node.words.some(({ value }) => wanted.has(value));
    case 'pipeline': return node.commands.some((each) => hasWord(each, wanted));
    case 'list': return node.items.some((each) => hasWord(each.node, wanted));
    case 'compound': return node.body.some((each) => hasWord(each, wanted));
    default: return hasWord(node.body, wanted);
  }
}

class Reader {
  /** The commands that a value has come into, or that stand before what can't be read, by the folder they run in. */
  readonly found = new Map<string, Set<string>>();
  /** Something was left out that wasn't read before. */
  isCut = false;
  private readonly texts = new PossibleTexts((chars) => this.spend(0, chars));
  private steps = 0;
  private limit: number;
  /** What is being carried out, and how often within itself. */
  private readonly open = new Map<string | ShellNode, number>();
  /** What was broken off once. It is gone through only once from then on. */
  private readonly endless = new Set<string | ShellNode>();
  /** The texts of scripts that are there already. */
  private readonly scripts = new Set<string | ShellNode>();
  private depth = 0;
  private nestedValues = 0;
  /** Greater than 0 while a text is carried out that came from a value. */
  private inValue = 0;
  /** How many values were put in, and how many before the present command. */
  private puts = 0;
  private putsBefore = 0;
  /** In how many ways the present command is gone through. */
  private tries = 1;
  private piped = 0;
  private readonly bodies: ShellNode[] = [];
  private readonly bodyNumbers = new WeakMap<ShellNode, string>();
  private readonly longTexts = new Map<string, number>();
  private readonly numbers = new WeakMap<object, number>();
  private lastNumber = 0;
  /** The loops looked through already for a word that ends them. */
  private readonly canBeLeft = new WeakMap<ShellNode, boolean>();
  private readonly hasLists = new WeakMap<ReadonlyMap<string, string>, boolean>();
  private readonly harmlessWords = new Map<string, boolean>();
  /** What places come to when they are read with the variables of that moment. */
  private readonly readPlaces = new Map<string, string>();
  private readonly leads = new Map<string, boolean>();
  private readonly written = new WeakMap<ShellNode, string>();
  private readonly scriptTexts = new Map<string, string | undefined>();

  private startFolder = '/';

  constructor(private readonly around: Surroundings, length: number) {
    // No command is shorter than two characters.
    this.limit = MAX_STEPS + length / 2;
  }

  /** The whole command, as it begins in that folder. */
  carryOut(command: string, folder: string, all: boolean): void {
    this.startFolder = folder;
    this.steps = 0;
    this.withEnd(this.text(command, new World(), all));
    this.isCut ||= this.isSpent || this.texts.isCut;
  }

  private spend(steps: number, chars = 0): void {
    this.steps += steps + chars / CHARS_A_STEP;
  }

  /** For a list that is copied. */
  private spendOnItems(count = 0): void {
    this.spend(0, count * 10);
  }

  private forChild(world: World): World {
    this.spendOnItems(world.variables.size);
    return world.onlyExported();
  }

  get isSpent(): boolean {
    return this.steps > this.limit;
  }

  /** What takes more than half of the work that is left is broken off there, so that what stands behind it is still read. */
  private isEndless(it: string | ShellNode, run: () => void): boolean {
    const { limit } = this;
    this.limit = Math.min(limit, (this.steps + limit) / 2);
    run();
    if (this.isSpent) this.endless.add(it);
    this.limit = limit;
    return this.endless.has(it);
  }

  /** Carries out a text or a function, which can do the same with itself. A script that is there is read as far as that goes. */
  private within(it: string | ShellNode, world: World, run: () => World): World {
    const times = this.open.get(it) ?? 0;
    const { isCut } = this;
    const isScript = this.scripts.has(it);
    let after: World | undefined;
    if (times < (!this.endless.has(it) ? MAX_NESTED : isScript ? 0 : 1)) {
      this.open.set(it, times + 1);
      if (times === 0 && !isScript) after = run();
      else if (this.isEndless(it, () => { after = run(); })) after = undefined;
      this.open.set(it, times);
    }
    if (isScript) this.isCut = isCut;
    return after ?? this.say(world, undefined);
  }

  /** Carries a text out. Gives back how things stand after it. */
  text(given: string, world: World, isFromValue: boolean): World {
    const text = isFromValue ? this.texts.closed(given) : given;
    return hasPlaces(text) ? this.inPieces(this.known(text), world, isFromValue) : this.textAsItIs(text, world, isFromValue);
  }

  private textAsItIs(text: string, world: World, isFromValue: boolean): World {
    this.spend(0, text.length);
    if (this.isSpent) return world;
    const source = asSource(text);
    const itself = isFromValue ? STARTS_ITSELF_RE.exec(source)?.[0] : undefined;
    if (itself !== undefined) this.keep(itself, UNKNOWN_FOLDER);
    if (itself !== undefined || !source.trim()) return world;
    const parsed = parseCommandASTBounded(source, { maxDepth: MAX_NODE_DEPTH, maxNodes: Math.max(MIN_NODES, source.length), readsWhatRuns: true });
    if (!parsed.ok && parsed.reason !== 'truncated' && !this.scripts.has(source)) this.isCut = true;
    const node = parsed.ok ? parsed.ast : parsed.runs;
    if (!node) return world;
    const isNew = isFromValue || !parsed.ok;
    return this.within(source, world, () => {
      if (isNew) this.inValue += 1;
      const after = this.all(node, world);
      if (isNew) this.inValue -= 1;
      return after;
    });
  }

  /** What was left for the end with `trap`. */
  private withEnd(world: World): World {
    if (world.atEnd.length === 0) return world;
    const after = world.copy();
    after.atEnd = [];
    return world.atEnd.reduce((before, each) => this.text(each, before, true), after);
  }

  // Where ways part and meet

  /** Each of them from how things stand now, and then what holds after whichever it was. */
  private branches(start: World, runs: ReadonlyArray<(inside: World) => World>): World {
    const ends = runs.map((run) => run(Object.assign(start.copy(), { printed: '' })));
    return this.behind(start, this.meet(this.texts.meeting(), ends, start));
  }

  private behind(start: World, after: World): World {
    after.printed = start.printed + after.printed;
    return after;
  }

  /** What differs after the ways of a meeting stands for each of them from here on. */
  private meet(meeting: number, ends: readonly World[], start: World): World {
    const [first = start, ...others] = ends;
    const after = first.copy();
    after.ways = start.ways;
    if (others.length === 0) return after;
    this.spend(0, others.length * 10);
    const isSame = (of: (world: World) => unknown): boolean => others.every((each) => of(each) === of(first));
    const either = (of: (world: World) => string | undefined): string | undefined => {
      if (isSame(of)) return of(first);
      const text = this.texts.either(meeting, ends.map((each) => of(each) ?? UNSET));
      return text === UNSET ? undefined : text;
    };
    if (!isSame(({ variables }) => variables)) {
      const names = first.variables.differing(others.map(({ variables }) => variables));
      this.spend(0, names.length * ends.length * 10);
      for (const name of names) after.put(name, this.meetVariable(meeting, name, ends.map(({ variables }) => variables.get(name)), start));
    }
    for (const kind of ['functions', 'aliases', 'files'] as const) {
      if (isSame((world) => world[kind])) continue;
      for (const name of first[kind].differing(others.map((world) => world[kind]))) after[kind] = after[kind].with(name, either((world) => world[kind].get(name)));
    }
    if (!isSame(({ args }) => args)) after.args = this.meetWords(meeting, ends.map(({ args }) => args));
    after.input = either(({ input }) => input);
    after.inputPath = either(({ inputPath }) => inputPath);
    if (!isSame(({ printed }) => printed)) {
      this.spend(0, ends.reduce((chars, { printed }) => chars + printed.length, 0));
      after.printed = either(({ printed }) => printed) ?? '';
    }
    after.hasRead = ends.every(({ hasRead }) => hasRead);
    after.hasInputEnded = ends.every(({ hasInputEnded }) => hasInputEnded);
    after.canInputHaveEnded = ends.some(({ canInputHaveEnded }) => canInputHaveEnded);
    after.isHeard = ends.some(({ isHeard }) => isHeard);
    after.isAllExported = ends.some(({ isAllExported }) => isAllExported);
    after.isFolderFromValue = ends.some(({ isFolderFromValue }) => isFolderFromValue);
    if (!isSame(({ outer }) => outer)) {
      const names = new Set(ends.flatMap(({ outer }) => [...outer?.keys() ?? []]));
      after.outer = new Map([...names].map((name) => {
        const own = new Set(ends.flatMap(({ outer }, way) => (outer?.has(name) ? [way] : [])));
        const before = ends.find(({ outer }) => outer?.has(name))?.outer?.get(name) ?? { variable: undefined };
        return [name, own.size === ends.length ? before : { ...before, only: { meeting, count: ends.length, ways: own } }];
      }));
    }
    if (!isSame(({ atEnd }) => atEnd)) {
      after.atEnd = [...new Set(ends.flatMap(({ atEnd }) => atEnd))].map((action) => this.texts.either(meeting, ends.map(({ atEnd }) => (atEnd.includes(action) ? action : ''))));
    }
    return after;
  }

  private meetVariable(meeting: number, name: string, each: ReadonlyArray<Variable | undefined>, start: World): Variable | undefined {
    const known = each.find((variable) => variable !== undefined);
    if (!known) return undefined;
    const outside = each.includes(undefined) ? this.outside(start, name) : undefined;
    const items = each.map((variable) => variable?.items ?? new Map([['0', outside ?? UNSET]]));
    const merged = new Map<string, string>();
    for (const place of new Set(items.flatMap((own) => [...own.keys()]))) {
      const texts = items.map((own) => own.get(place));
      const isOfWords = texts.some((text) => text === undefined || isList(text));
      merged.set(place, this.texts.either(meeting, texts.map((text) => (text === undefined ? '' : isOfWords ? asItem(text) : text)), isOfWords));
    }
    return {
      items: merged,
      isExported: each.some((variable) => (variable ? variable.isExported : outside !== undefined)),
      letters: known.letters,
      isReference: known.isReference,
    };
  }

  private meetWords(meeting: number, each: ReadonlyArray<readonly string[] | undefined>): readonly string[] | undefined {
    if (each.every((words) => words === undefined)) return undefined;
    const lists = each.map((words) => words ?? [UNKNOWN_WORDS]);
    return Array.from({ length: Math.max(...lists.map(({ length }) => length)) }, (_, i) => {
      const texts = lists.map((words) => words[i]);
      const isOfWords = texts.some((text) => text === undefined || isList(text));
      return this.texts.either(meeting, texts.map((text) => (text === undefined ? '' : isOfWords ? asItem(text) : text)), isOfWords);
    });
  }

  /** Goes on with what the first place of a text can be, once for each, and brings the ends together again. Of very many, one of each kind. */
  private each(
    text: string,
    at: number,
    world: World,
    then: (text: string, inside: World) => World,
    matters: Matters,
    alike: Alike = this.texts.byTelling,
  ): World {
    const all = this.texts.groupsAt(text, at, world.ways);
    const put = (option: string): string => text.slice(0, at) + option + text.slice(at + 2);
    if (all.length < 2) return then(put(all[0]?.option ?? UNKNOWN), world);
    const { tries } = this;
    let taken = tries * all.length > ALL_TRIED ? this.texts.wanted(all, alike) : all;
    const most = tries * taken.length > ALL_TRIED && matters(text.slice(at, at + 2)) ? MOST_TRIED : ALL_TRIED;
    if (tries * taken.length > most) {
      if (most === MOST_TRIED) this.isCut = true;
      taken = taken.slice(0, Math.max(1, Math.floor(most / tries)));
    }
    this.tries = tries * taken.length;
    const { meeting, count } = this.texts.meetingAt(text, at);
    const ends: World[] = [];
    let some = world;
    for (const { option, ways } of taken) {
      const inside = Object.assign(world.copy(), { printed: '', ways: this.texts.narrowed(world.ways, text, at, ways) });
      this.spend(1, text.length);
      some = then(put(option), inside);
      for (const way of ways) ends[way] = some;
    }
    this.tries = tries;
    // The ways that weren't gone through, and those that can't lead here, are like any other.
    return this.behind(world, this.meet(meeting, Array.from({ length: count }, (_, way) => ends[way] ?? some), world));
  }

  /** Goes on with a text in which nothing is open any more. */
  private settled(text: string, world: World, then: (text: string, inside: World) => World, matters: Matters, alike?: Alike): World {
    const at = this.texts.placeIn(text);
    return at < 0 ? then(text, world) : this.each(text, at, world, (next, inside) => this.settled(next, inside, then, matters, alike), matters, alike);
  }

  /** Parts of commands are alike when they only differ in names that nothing is known about: programs as well as words behind them. */
  private asCommands(world: World): Alike {
    return (option) => {
      const bare = option.replace(/['"\\]/g, '');
      if (hasPlaces(option) || this.texts.canTell(bare) || HAS_ITS_OWN_WAY_RE.test(bare) || RUNS_A_PATH_RE.test(bare)) return undefined;
      const names = bare.match(/[\w-]+/g) ?? [];
      if (names.some((name) => world.functions.get(name) !== undefined || world.aliases.get(name) !== undefined)) return undefined;
      return `${QUIET.has(names[0] ?? '') ? 'quiet ' : ''}${option.replace(/[\w./=:,@%+^-]+/g, 'x').replace(/\s+/g, ' ')}`;
    };
  }

  /** A text that is read as a command: only what decides how it is read is told apart, the rest stays open. */
  private inPieces(given: string, start: World, isFromValue: boolean): World {
    let text = given;
    let world = start;
    for (;;) {
      const at = this.decidingPlace(text);
      if (at < 0) return this.textAsItIs(text, world, isFromValue);
      const isAll = text;
      const before = world;
      const matters: Matters = (mark) => this.canLeadTo(mark, isAll, before);
      if (!this.standsAlone(text, at)) return this.each(text, at, world, (next, inside) => this.inPieces(next, inside, isFromValue), matters, this.asCommands(world));
      // Commands that are there or not: each piece can be carried out by itself, however many there are.
      world = this.textAsItIs(text.slice(0, at), world, isFromValue);
      world = this.each(text.slice(at, at + 2), 0, world, (own, inside) => this.inPieces(withoutJoint(own), inside, isFromValue), matters, this.asCommands(world));
      if (this.isSpent) return world;
      text = withoutJoint(text.slice(at + 2));
    }
  }

  /** Whether the place there is nothing but whole commands between others. */
  private standsAlone(text: string, at: number): boolean {
    const front = text.slice(0, at);
    const back = text.slice(at + 2);
    const mark = text.slice(at, at + 2);
    const isFrontEnded = front === '' || ENDS_A_COMMAND_RE.test(front);
    const isBackApart = !this.texts.canBegin(back, 'another word', (beginning) => !NEXT_COMMAND_RE.test(beginning));
    if (!isFrontEnded && (ENDS_OPEN_RE.test(front) || this.texts.canBegin(mark, 'no joint', (beginning) => !JOINT_RE.test(beginning)))) return false;
    if (isBackApart ? this.texts.canEnd(mark, 'open', (end) => ENDS_OPEN_RE.test(end)) : this.texts.canEnd(mark, 'within', (end) => !ENDS_A_COMMAND_RE.test(end))) return false;
    if (!isFrontEnded && !isBackApart && this.texts.canBeEmpty(mark)) return false;
    return this.isWhole(front) && this.texts.groupsAt(mark, 0, ALL_WAYS).every(({ option }) => this.isWhole(withoutJoint(option)));
  }

  /** Whether it is made of whole commands. What stands open in it is part of a word, or whole commands as well. */
  private isWhole(text: string): boolean {
    if (text.trim() === '') return true;
    const at = hasPlaces(text) ? this.decidingPlace(text) : -1;
    if (at >= 0) return this.standsAlone(text, at) && this.isWhole(withoutJoint(text.slice(at + 2)));
    this.spend(0, text.length);
    // What stands behind it has to be a command for itself then.
    const parsed = parseCommandASTBounded(`${asSource(text)}\n${UNKNOWN_WORD}`, { maxDepth: MAX_NODE_DEPTH, maxNodes: Math.max(MIN_NODES, text.length) });
    if (!parsed.ok || parsed.ast?.kind !== 'list') return false;
    const [before, last] = parsed.ast.items.slice(-2);
    return last?.node.kind === 'command' && last.node.words.length === 1 && last.node.words[0]?.value === UNKNOWN_WORD
      && last.node.assignments.length === 0 && before?.operator !== '&&' && before?.operator !== '||';
  }

  private decidingPlace(text: string): number {
    let quotes: Quotes = 'none';
    let from = 0;
    for (let at = this.texts.placeIn(text); at >= 0; at = this.texts.placeIn(text, at + 2)) {
      this.spend(0, 100 + at - from);
      quotes = quotesAfter(text.slice(from, at), quotes, from === 0);
      from = at + 2;
      if (isLiteral(text[at]!)) continue;
      const mark = text.slice(at, at + 2);
      const front = text.slice(Math.max(0, at - 200), at);
      const back = text.slice(at + 2, at + 202);
      if (NAMES_SOMETHING_RE.test(front) || this.decides(mark, quotes)) return at;
      if (quotes === 'single' || quotes === 'double') continue;
      if (
        (IS_NAMED_RE.test(back) && !/[^\s;&|(`\w\uE100-\uF7FF][\w\uE100-\uF7FF]*$/.test(front))
        || (PART_OF_A_WORD_RE.test(back.slice(0, 1)) && this.texts.canEnd(mark, 'name', (end) => /\$\w+$/.test(end)))
        || (IN_A_VALUE_RE.test(front) && this.texts.any(mark, 'blank', (piece) => /\s/.test(piece.replace(QUOTED_RE, ''))))
        || this.canBeReserved(front, mark, back)
      ) return at;
    }
    return -1;
  }

  /** Whether one of its forms can change how what stands around it is read. */
  private decides(mark: string, quotes: Quotes): boolean {
    if (quotes === 'single') return this.texts.any(mark, 'ends single quotes', (piece) => piece.includes("'"));
    if (quotes === 'double') return this.texts.any(mark, 'read in quotes', (piece) => /["$`\\]/.test(piece));
    return quotes === 'none' ? !this.isPartOfWords(mark) : this.texts.any(mark, 'decides', (piece) => DECIDES_RE.test(piece));
  }

  /** Whether it is words or parts of them wherever it stands outside of quotes. Quotes can be in it when they end there as well. */
  private isPartOfWords(mark: string): boolean {
    return this.texts.every(mark, 'words', (option) => {
      let bare = '';
      for (const token of option.match(TOKENS_RE) ?? []) {
        if (/^['"\\$]$/.test(token)) return false;
        if (hasPlaces(token.slice(0, 1))) {
          if (!isLiteral(token) && !this.isPartOfWords(token)) return false;
          bare += token;
        } else if (/^['"]/.test(token)) {
          for (const inside of token.match(PLACES_RE) ?? []) if (!isLiteral(inside) && this.decides(inside, token.startsWith("'") ? 'single' : 'double')) return false;
          bare += 'x';
        } else bare += /^[\\$]/.test(token) ? 'x' : token;
      }
      return !DECIDES_RE.test(bare);
    });
  }

  /** Whether it makes `if` or `do` with what stands beside it. */
  private canBeReserved(front: string, mark: string, back: string): boolean {
    let from = front.length;
    while (from > 0 && PART_OF_A_WORD_RE.test(front[from - 1]!)) from -= 1;
    let to = 0;
    while (to < back.length && PART_OF_A_WORD_RE.test(back[to]!)) to += 1;
    if (from === front.length && to === 0) return false;
    let count = 0;
    for (const [word] of this.texts.alternatives(front.slice(from) + mark + back.slice(0, to), ALL_WAYS)) {
      if (SHELL_RESERVED_WORDS.has(word)) return true;
      if ((count += 1) > ALL_TRIED) return false;
    }
    return false;
  }

  /** Where something isn't there for some of the ways, that is told apart. */
  private ifThere(text: string | undefined, world: World, then: (text: string | undefined, inside: World) => World): World {
    if (text === undefined || text === UNSET) return then(undefined, world);
    if (!hasPlaces(text) || !this.texts.any(text, 'unset', (piece) => piece === UNSET)) return then(text, world);
    return this.each(text, this.texts.placeIn(text), world, (next, inside) => this.ifThere(next, inside, then), () => true);
  }

  private known(text: string, instead = UNKNOWN): string {
    return hasPlaces(text) ? this.texts.over(text, `known${instead}`, (piece) => piece.replaceAll(UNSET, instead)) : text;
  }

  private plain(text: string): string {
    return hasPlaces(text) ? this.texts.over(text, 'plain', plain) : plain(text);
  }

  private textOf(words: readonly string[]): string {
    return words.map((word) => asText(this.texts, word)).join(' ');
  }

  /** An argument that can be an option or any number of words. Until that is told, what stands behind it can't be read. */
  private isOpen(arg: string | undefined): arg is string {
    if (arg === undefined || !hasPlaces(arg)) return false;
    return isList(arg) || (this.canBeOption(arg) && !/^--\w[\w-]*=/.test(arg));
  }

  private canBeOption(arg: string): boolean {
    return this.texts.canBegin(arg, 'option', (beginning) => beginning.startsWith('-'));
  }

  /** Goes on with the arguments once it is told what stands at that place. */
  private cleared(
    name: string,
    args: readonly string[],
    at: number,
    world: World,
    then: (args: readonly string[], inside: World) => World,
    alike?: Alike,
  ): World {
    const arg = args[at] ?? '';
    const put = (text: string): string[] => [...args.slice(0, at), ...(isList(arg) ? wordsOf(text) : [text]), ...args.slice(at + 1)];
    return this.settled(arg, world, (text, inside) => then(put(text), inside), (mark) => this.canLeadTo(mark, joined([name, ...args]), world, true), alike);
  }

  private canMatter(words: readonly string[]): boolean {
    return this.texts.canMatter(joined(words));
  }

  /**
   * Whether something that matters can come of it when a text with this place in it is carried out: with the variables, functions,
   * files and scripts that it names, and by what of the place is kept for later. Where that can't be told, it can.
   */
  private canLeadTo(mark: string, text: string, world: World, runsFiles = false): boolean {
    const { variables, functions, aliases, files } = world;
    const key = `${[variables, functions, aliases, files].map((each) => this.numberOf(each)).join(' ')} ${runsFiles} ${mark} ${text}`;
    let answer = this.leads.get(key);
    if (answer === undefined) {
      this.leads.set(key, answer = this.canOneLeadTo(mark, text, world, runsFiles));
      this.spend(0, text.length);
    }
    return answer;
  }

  private canOneLeadTo(mark: string, given: string, world: World, runsFiles: boolean): boolean {
    const canBePart = this.texts.canBePart(mark);
    const open: string[] = [];
    const seen = new Set<string>();
    const add = (text: string | undefined): void => {
      if (text === undefined || seen.has(text)) return;
      seen.add(text);
      open.push(text);
    };
    add(given);
    add(world.input);
    const folder = this.known(this.get(world, 'PWD') ?? UNKNOWN);
    for (let text = open.pop(); text !== undefined; text = open.pop()) {
      const pieces = this.texts.piecesOf(text);
      if (!pieces || seen.size > MOST_LOOKED_AT || this.isSpent || this.texts.canMatter(text)) return true;
      const isIn = (pattern: RegExp): boolean => pieces.some((piece) => pattern.test(piece));
      if (NAME_GOES_ON_RE.test(text) || isIn(MAKES_TEXT_RE) || (canBePart && (isIn(SETS_RE) || (world.isHeard && isIn(PRINTS_RE))))) return true;
      const files = runsFiles || isIn(RUNS_FILES_RE) ? WORDS_RE : PATHS_RE;
      for (const piece of pieces) {
        this.spend(0, piece.length);
        if (piece.includes('\\') && isPartOfAName(decoded(piece))) return true;
        for (const [word] of piece.matchAll(files)) {
          if (/[*?[]/.test(word) && /[a-z]/i.test(programOf(word)) && NAMES_THAT_MATTER.some((name) => shellGlobMatches(programOf(word), name))) return true;
          const own = world.files.get(posix.normalize(word));
          if (own !== undefined) add(own);
          else if (!hasPlaces(folder) || word.startsWith('/')) add(this.scriptIn(word, folder)?.text);
        }
        for (const [name] of piece.matchAll(/[A-Za-z_][\w-]*/g)) {
          add(world.aliases.get(name));
          for (const body of this.bodiesOf(world.functions.get(name))) add(this.writtenIn(body));
        }
        for (const [, name = '', change = ''] of piece.matchAll(NAMED_RE)) {
          const values = /\d/.test(name) || name === '@' || name === '*' ? world.args : world.variables.get(this.nameOf(world, name))?.items.values();
          for (const value of values ?? []) {
            // What is left of it when it is cut can be anything that stands in it.
            if (this.texts.any(value, change ? 'letter' : 'part of a name', change ? (part) => /[a-z/]/i.test(part) : isPartOfAName)) return true;
            add(value);
          }
        }
      }
    }
    return false;
  }

  /** The functions that a name can stand for. */
  private bodiesOf(numbers: string | undefined): readonly ShellNode[] {
    if (numbers === undefined) return [];
    return [...this.texts.textsOf(numbers, ALL_WAYS)].flatMap((number) => this.bodies[Number(number)] ?? []);
  }

  /** All the words of it as they are written. */
  private writtenIn(node: ShellNode): string {
    const known = this.written.get(node);
    if (known !== undefined) return known;
    const all: string[] = [];
    const go = (each: ShellNode): void => {
      if (each.kind === 'pipeline') { each.commands.forEach(go); return; }
      if (each.kind === 'list') { each.items.forEach((item) => go(item.node)); return; }
      const words = each.kind === 'command' ? [...each.assignments, ...each.words] : each.kind === 'compound' ? each.headerWords ?? [] : [];
      for (const { raw } of words) all.push(raw);
      for (const { target } of each.redirects) all.push(target.raw, ...target.heredocBodies ?? [], ...target.quotedHeredocBodies ?? []);
      if (each.kind === 'command') all.push('\n');
      else if (each.kind === 'compound') each.body.forEach(go);
      else go(each.body);
    };
    go(node);
    const text = all.join(' ');
    this.spend(0, text.length);
    this.written.set(node, text);
    return text;
  }

  // The parts of a command

  private numberOf(object: object): number {
    const number = this.numbers.get(object) ?? (this.lastNumber += 1);
    this.numbers.set(object, number);
    return number;
  }

  /** A long text as its number. */
  private short(given: string): string | number {
    const text = this.texts.shapeOf(given);
    if (text.length < 40) return text;
    const number = this.longTexts.get(text) ?? this.longTexts.size;
    this.longTexts.set(text, number);
    return number;
  }

  private keyOf({ variables, functions, aliases, files, args, atEnd, input, printed }: World): string {
    const parts = [
      this.numberOf(functions), this.numberOf(aliases), this.numberOf(files), args ? args.map((arg) => this.short(arg)) : null, atEnd,
      input === undefined ? null : this.short(input), this.short(printed),
    ];
    for (const [name, variable] of variables.all()) {
      parts.push(name, Number(variable.isExported));
      for (const [place, text] of variable.items) parts.push(place, this.short(text));
    }
    const key = JSON.stringify(parts);
    this.spend(0, key.length / 4);
    return key;
  }

  /** What is given stays as it was; how things stand afterwards is a new one. */
  private all(node: ShellNode, start: World): World {
    if (this.depth >= MAX_DEPTH) {
      this.isCut = true;
      return start;
    }
    this.depth += 1;
    const after = node.kind === 'list' ? this.list(node.items, start) : node.kind === 'pipeline' ? this.pipeline(node.commands, start) : this.one(node, start);
    this.depth -= 1;
    return after;
  }

  private one(node: Exclude<ShellNode, ListNode | PipelineNode>, start: World): World {
    this.spend(1);
    const world = start.copy();
    if (this.isSpent) return world;
    const { putsBefore } = this;
    this.putsBefore = this.puts;
    const after = node.kind === 'command' ? this.command(node, world) : this.redirected(node.redirects, world, (inside) => this.group(node, inside));
    this.putsBefore = putsBefore;
    return after;
  }

  private group(node: SubshellNode | BraceGroupNode | CompoundNode, world: World): World {
    if (node.kind === 'compound') return this.compound(node, world);
    return node.kind === 'brace-group' ? this.all(node.body, world) : this.child(world, world.copy(), (own) => this.all(node.body, own));
  }

  private list(items: ListNode['items'], start: World): World {
    let world = start;
    let joint: ListNode['items'][number]['operator'];
    for (const { node, operator } of items) {
      const mayBeSkipped = joint === '&&' || joint === '||';
      if (operator === '&') this.all(node, world);
      else world = mayBeSkipped ? this.branches(world, [(inside) => this.all(node, inside), (inside) => inside]) : this.all(node, world);
      joint = operator;
    }
    return world;
  }

  private pipeline(commands: readonly ShellNode[], start: World): World {
    let world = Object.assign(start.copy(), { printed: '', isHeard: start.isHeard || commands.length > 1 });
    commands.forEach((command, i) => {
      const ended = this.all(command, world);
      world = start.copy();
      world.files = ended.files;
      if (i === commands.length - 1) world.printed = start.printed + ended.printed;
      else Object.assign(world, { input: ended.printed, inputPath: undefined, printed: '', isHeard: start.isHeard || i < commands.length - 2 });
    });
    return world;
  }

  /** What a program that is started from here does changes nothing here but files and what was printed. */
  private child(world: World, inside: World, run: (inside: World) => World): World {
    inside.printed = '';
    inside.atEnd = [];
    const ended = this.withEnd(run(inside));
    const after = world.copy();
    after.printed = world.printed + ended.printed;
    if (!ended.isElsewhere) after.files = ended.files;
    return after;
  }

  private compound({ keyword, body, headerWords = [], name, arithmeticHeader }: CompoundNode, world: World): World {
    switch (keyword) {
      case 'function': {
        const [first] = body;
        if (name !== undefined && first) world.functions = world.functions.with(name, this.bodyNumber(first));
        return world;
      }
      case '[[':
      case 'case':
        for (const { raw } of headerWords) this.value(raw, world);
        return body.length === 0 ? world : this.branches(world, [...body.map((branch) => (inside: World) => this.all(branch, inside)), (inside) => inside]);
      case 'if': {
        const start = Object.assign(world.copy(), { printed: '' });
        const ends: World[] = [];
        let asked = start;
        for (let i = 0; i < body.length; i += 2) {
          asked = this.all(body[i]!, asked);
          const then = body[i + 1];
          if (!then) break;
          ends.push(this.all(then, asked));
        }
        return this.behind(world, this.meet(this.texts.meeting(), [...ends, asked], start));
      }
      case 'while':
      case 'until': return this.whileLoop(body, world);
      default: return this.forLoop(headerWords, arithmeticHeader === true, body, world);
    }
  }

  private bodyNumber(body: ShellNode): string {
    const known = this.bodyNumbers.get(body);
    if (known !== undefined) return known;
    const number = String(this.bodies.push(body) - 1);
    this.bodyNumbers.set(body, number);
    return number;
  }

  private whileLoop([condition, body]: readonly ShellNode[], start: World): World {
    if (!condition) return start;
    const left: World[] = [];
    const seen = new Set<string>();
    const reads = hasWord(condition, READS);
    const matters: Matters = (mark) => this.canRoundLeadTo(mark, body ? [condition, body] : [condition], start);
    let rounds = 0;
    let isOver = false;
    /** Goes round until no more than so much of the input is left. */
    const goRound = (from: World, until: number): World => {
      let world = from;
      while (!isOver && rounds < MAX_ROUNDS && !this.isSpent) {
        const { input } = world;
        if (until >= 0 && (input?.length ?? 0) <= until) return world;
        if (reads && input !== undefined && this.beginsWithLines(input)) {
          // Lines that are there or not: once with each of them, and then on with what stands behind them.
          const behind = input.slice(2);
          world = this.each(input.slice(0, 2), 0, world, (own, inside) => {
            inside.input = own + behind;
            return own === '' ? inside : goRound(inside, behind.length);
          }, matters);
          continue;
        }
        const asked = this.all(condition, Object.assign(world.copy(), { hasRead: false, hasInputEnded: false, canInputHaveEnded: false }));
        if (!asked.hasRead || asked.canInputHaveEnded) this.leave(left, asked, start);
        if (asked.hasInputEnded) {
          isOver = true;
          return asked;
        }
        world = body ? this.all(body, asked) : asked;
        if ((world.input?.length ?? 0) < (input?.length ?? 0)) continue;
        rounds += 1;
        const key = this.keyOf(world);
        if (seen.has(key)) {
          // It goes on like that for ever.
          isOver ||= until < 0;
          return world;
        }
        seen.add(key);
      }
      return world;
    };
    const input = reads && start.input !== undefined && this.texts.isMany(start.input) ? this.texts.looseLines(start.input) : undefined;
    const last = goRound(input === undefined ? start : Object.assign(start.copy(), { input }), -1);
    const ends = isOver ? left : [...left, last];
    return ends.length > 0 ? this.meet(this.texts.meeting(), ends, start) : start;
  }

  /** Whether it matters which one of these a round of a loop is for. */
  private canRoundLeadTo(mark: string, nodes: readonly ShellNode[], world: World): boolean {
    return this.texts.any(mark, 'part of a name', isPartOfAName) || this.canLeadTo(mark, [...nodes.map((node) => this.writtenIn(node)), mark].join('\n'), world);
  }

  /** Whether the first place of it is nothing but whole lines, or nothing at all. */
  private beginsWithLines(input: string): boolean {
    return hasPlaces(input.slice(0, 1)) && !isLiteral(input[0]!) && !this.texts.canEnd(input.slice(0, 2), 'within a line', (end) => !end.endsWith('\n'));
  }

  /** One more way out of a loop. */
  private leave(left: World[], world: World, start: World): void {
    if (left.length >= MAX_LEFT) left.splice(0, left.length, this.meet(this.texts.meeting(), left, start));
    left.push(world);
  }

  private forLoop(header: readonly ShellWord[], isCounted: boolean, [body]: readonly ShellNode[], start: World): World {
    const [name, joint, ...words] = header;
    if (!body || !name) return start;
    const isNamed = !isCounted && NAME_RE.test(name.raw);
    const items = !isNamed ? ['', ''] : joint?.value === 'in' ? words.flatMap(({ raw }) => this.words(raw, start)) : start.args ?? [UNKNOWN];
    const canLeave = this.canBeLeft.get(body) ?? hasWord(body, LEAVES);
    this.canBeLeft.set(body, canLeave);
    const left: World[] = [];
    let world = start;
    const round = (item: string, before: World): World => {
      const inside = before.copy();
      if (isNamed) this.set(inside, name.raw, '0', item.replaceAll(UNKNOWN_WORDS, UNKNOWN));
      return this.all(body, inside);
    };
    const roundsFor = (item: string, before: World): World => {
      if (!isList(item)) return round(item, before);
      const words = this.texts.isMany(item) ? this.texts.wordsIn(item) : undefined;
      // Of very many ways to put them together: once with each word that can be in it, or without it.
      if (words) {
        let hasOther = false;
        return [...words].reduce((after, word) => {
          if (!this.texts.canBePart(word)) {
            // One of those that can't be part of anything that matters is as good as another.
            if (hasOther) return after;
            hasOther = true;
          }
          return this.branches(after, [(inside) => round(word, inside), (inside) => inside]);
        }, before);
      }
      return this.settled(item, before, (text, inside) => wordsOf(text).reduce((after, word) => round(word, after), inside), (mark) => this.canRoundLeadTo(mark, [body], start));
    };
    const goThrough = (over: readonly string[]): void => {
      for (const item of over) {
        const after = roundsFor(item, world);
        if (this.isSpent) break;
        world = after;
        if (canLeave) this.leave(left, world, start);
      }
    };
    // One number is as good as another: of very many, those that are left are one that isn't known.
    if (!items.every((item) => /^-?\d+$/.test(item))) goThrough(items);
    else if (this.endless.has(body) || this.isEndless(body, () => goThrough(items))) goThrough([UNKNOWN]);
    return left.length > 0 ? this.meet(this.texts.meeting(), [...left, world], start) : world;
  }

  /** Runs with the redirections in place, and keeps what goes into a file. */
  private redirected(redirects: readonly ShellRedirect[], world: World, run: (inside: World) => World, isForGood = false): World {
    if (redirects.length === 0) return run(world);
    const { input, inputPath, printed, isHeard } = world;
    let hasInput = false;
    let output: { readonly path: string; readonly isAdded: boolean } | undefined;
    for (const { operator, target } of redirects) {
      const op = stripRedirectFdPrefix(operator);
      const number = operator.slice(0, operator.length - op.length);
      if (op.startsWith('<') && op !== '<&' && op !== '<>' && (number === '' || number === '0')) {
        hasInput = true;
        world.inputPath = undefined;
        if (op === '<<<') world.input = `${this.value(target.raw, world)}\n`;
        else if (op.startsWith('<<')) world.input = this.hereDocument(target, op === '<<-', world);
        else {
          world.inputPath = this.value(target.raw, world);
          world.input = this.contentOf(world.inputPath, world);
        }
      } else if (op === '>&' && /^(?:\d+-?|-)$/.test(target.raw)) {
        if (number === '' || number === '1') output = { path: '', isAdded: false };
      } else if (op !== '<&' && !op.startsWith('<<')) {
        const path = this.value(target.raw, world);
        if (this.texts.canMatter(path)) this.note([':'], world, { op, path });
        if (number === '' || number === '1') output = { path: this.plain(path), isAdded: op.includes('>>') };
      }
    }
    if (output) Object.assign(world, { printed: '', isHeard: output.path !== '' });
    const after = run(world);
    if (hasInput && !isForGood) { after.input = input; after.inputPath = inputPath; }
    if (!output) return after;
    const { path, isAdded } = output;
    if (path) this.write(after, path, isAdded ? `${this.known(this.contentOf(path, after) ?? '', '')}${after.printed}` : after.printed);
    after.printed = printed;
    after.isHeard = isHeard;
    return after;
  }

  private write(world: World, path: string, text: string): void {
    for (const each of this.texts.textsOf(path, world.ways, ALL_TRIED)) {
      const own = posix.normalize(each);
      const old = world.files.get(own);
      world.files = world.files.with(own, hasPlaces(path) ? this.texts.mapped(path, world.ways, (one) => (one === each ? text : old ?? UNSET)) : text);
    }
  }

  private hereDocument({ heredocBodies, quotedHeredocBodies }: ShellWord, isIndented: boolean, world: World): string {
    const body = (quotedHeredocBodies ?? heredocBodies ?? []).join('');
    const text = isIndented ? body.replace(/^\t+/gm, '') : body;
    return quotedHeredocBodies ? text : this.value(text, world, 'text');
  }

  private contentOf(path: string, world: World): string | undefined {
    if (hasPlaces(path)) {
      const text = this.texts.mapped(path, world.ways, (each) => this.contentOf(each, world) ?? UNSET);
      return text === UNSET ? undefined : text;
    }
    const wanted = plain(path);
    return wanted === '/dev/stdin' || wanted === '-' || wanted === '/dev/fd/0' ? world.input : world.files.get(posix.normalize(wanted));
  }

  /** Whether a value has come into the present command. */
  private get isPut(): boolean {
    return this.inValue > 0 || this.puts > this.putsBefore;
  }

  private command({ words, assignments, redirects }: CommandNode, world: World): World {
    const [first, ...others] = words;
    if (first && assignments.length === 0 && DECLARES.has(first.value)) return this.declare(first.value, others, world);
    const all = words.flatMap(({ raw }) => this.words(raw, world));
    const isAlone = words.length === 0;
    const before = new Map<string, Variable | undefined>();
    for (const { raw } of assignments) {
      const name = /^\w+/.exec(raw)?.[0] ?? '';
      if (!before.has(name)) before.set(name, world.variables.get(name));
      this.assign(raw, world, isAlone ? undefined : true);
    }
    const after = this.redirected(redirects, world, (inside) => {
      if (!isAlone) return this.run(all, inside);
      // `$(<file)`
      if (assignments.length === 0 && inside.isHeard) inside.printed += this.known(inside.input ?? '');
      return inside;
    }, all.length === 1 && all[0] === 'exec');
    if (!isAlone) for (const [name, variable] of before) after.put(name, variable);
    return after;
  }

  /** Carries a command out whose words are known. */
  private run(given: readonly string[], world: World, isFirst = true): World {
    // What stands in front and isn't known can come to no word at all.
    const from = Math.max(0, given.findIndex((word) => word === '' || word.replaceAll(UNKNOWN_WORDS, '') !== ''));
    if (hasPlaces(given[from] ?? '')) {
      return this.cleared('', given.slice(from), 0, world, (next, inside) => this.run(next, inside, isFirst), this.asCommands(world));
    }
    const [first = '', ...args] = given.slice(from);
    const name = this.programIn(first);
    const body = isFirst ? world.functions.get(name) : undefined;
    if (body !== undefined) {
      return this.ifThere(body, world, (number, inside) => (number === undefined ? this.runNamed(name, args, inside, isFirst) : this.settled(number, inside, (each, own) => {
        const node = this.bodies[Number(each)];
        return node ? this.call(node, args, own) : own;
      }, (mark) => this.canLeadTo(mark, joined([name, ...args]), world))));
    }
    return this.runNamed(name, args, world, isFirst);
  }

  private runNamed(name: string, args: readonly string[], world: World, isFirst: boolean): World {
    const alias = isFirst ? world.aliases.get(name) : undefined;
    if (alias !== undefined) {
      return this.ifThere(alias, world, (text, inside) => {
        const { aliases } = inside;
        inside.aliases = aliases.with(name, undefined);
        const after = text === undefined
          ? this.runNamed(name, args, inside, isFirst)
          : this.text(`${text} ${args.map((arg) => (hasPlaces(arg) || /[\uE000-\uE01F]/.test(arg) ? this.texts.literal(arg) : quoted(arg))).join(' ')}`, inside, true);
        after.aliases = aliases;
        return after;
      });
    }
    // One of these comes here when it was put together: what stands behind it is a command.
    if (SHELL_RESERVED_WORDS.has(name) && name !== 'time' && args.length > 0) return this.run(args, world);
    const base = name.slice(name.lastIndexOf('/') + 1).toLowerCase();
    if (DECLARES.has(base)) return this.declareWords(base, args, world);
    const again = (next: readonly string[], inside: World): World => this.runNamed(name, next, inside, false);
    switch (base) {
      case 'eval': return this.text(this.textOf(args[0] === '--' ? args.slice(1) : args), world, this.isPut);
      case '.':
      case 'source': return this.source(args, world);
      case 'command':
      case 'builtin':
      case 'exec':
      case 'nohup':
      case 'setsid': {
        let at = 0;
        for (; at < args.length; at += base === 'exec' && args[at] === '-a' ? 2 : 1) {
          if (this.isOpen(args[at])) return this.cleared(name, args, at, world, again);
          if (!/^-/.test(args[at]!)) break;
        }
        if (base === 'command' && /^-[pvV]*[vV]/.test(args[0] ?? '')) return this.say(world, `${asText(this.texts, args[1] ?? '')}\n`);
        return at < args.length ? this.run(args.slice(at), world, false) : world;
      }
      case 'trap': {
        if (this.isOpen(args[0])) return this.cleared(name, args, 0, world, again);
        const [action = ''] = args[0] === '--' ? args.slice(1) : args;
        this.spend(0, world.atEnd.length);
        if (args.length > 1 && action !== '' && !/^-/.test(action) && !world.atEnd.includes(action)) world.atEnd = [...world.atEnd, action];
        return world;
      }
      case 'alias': {
        for (const [i, given] of args.entries()) {
          const arg = this.plain(given);
          const [whole, alias = ''] = /^([^=]+)=/.exec(arg) ?? [];
          if (isList(given) || hasPlaces(whole ?? arg)) return this.cleared(name, args, i, world, again);
          if (whole) world.aliases = world.aliases.with(alias, given.slice(whole.length));
        }
        return world;
      }
      case 'unset': {
        const open = args.findIndex(hasPlaces);
        if (open >= 0) return this.cleared(name, args, open, world, again);
        const isFunction = args[0] === '-f';
        for (const arg of args.filter((each) => !each.startsWith('-'))) {
          if (isFunction) world.functions = world.functions.with(arg, undefined);
          else if (NAME_RE.test(arg)) world.put(arg, { items: new Map(), isExported: false });
        }
        return world;
      }
      case 'set': return this.setOptions(args, world);
      case 'shift': {
        if (hasPlaces(args[0] ?? '')) return this.cleared(name, args, 0, world, again);
        const count = Number(args[0] ?? 1);
        this.spendOnItems(world.args?.length);
        if (world.args) world.args = Number.isSafeInteger(count) ? this.sliced(world.args, count, undefined, world) : undefined;
        return world;
      }
      case 'read': {
        const open = args.findIndex(hasPlaces);
        if (open >= 0) return this.cleared(name, args, open, world, again);
        this.read(args, world);
        return world;
      }
      case 'mapfile':
      case 'readarray': {
        const into = args.findLast((arg) => NAME_RE.test(arg)) ?? 'MAPFILE';
        const lines = world.input === undefined ? [UNKNOWN] : this.known(world.input).replace(/\n$/, '').split('\n');
        world.put(into, {
          items: new Map(lines.map((line, i) => [String(i), hasPlaces(line) ? this.texts.over(line, 'lines', (piece) => piece.replaceAll('\n', BREAK), true) : line])),
          isExported: false,
        });
        if (world.input !== undefined) world.input = '';
        this.puts += 1;
        return world;
      }
      case 'return':
      case 'exit':
      case 'break':
      case 'continue': return world;
      case 'cd':
      case 'pushd': this.changeFolder(args, world); return world;
      case 'echo': {
        let from = 0;
        for (; from < args.length; from += 1) {
          if (this.isOpen(args[from]) && this.texts.any(args[from]!, 'echo', (piece) => /^-[neE]+$/.test(piece))) return this.cleared(name, args, from, world, again);
          if (!/^-[neE]+$/.test(args[from]!)) break;
        }
        const options = args.slice(0, from).join('');
        const text = this.plain(this.textOf(args.slice(from)));
        return this.say(world, `${options.includes('e') ? this.decoded(text, world) : text}${options.includes('n') ? '' : '\n'}`);
      }
      case 'printf': {
        const at = args[0] === '--' ? 1 : args[0] === '-v' ? 2 : 0;
        if (this.isOpen(args[0]) || isList(args[at] ?? '')) return this.cleared(name, args, this.isOpen(args[0]) ? 0 : at, world, again);
        const text = this.formatted(this.plain(args[at] ?? ''), args.slice(at + 1).map((arg) => this.plain(arg)), world);
        if (args[0] !== '-v') return this.say(world, text);
        this.setByName(world, args[1] ?? '', text);
        return world;
      }
      case 'cat': {
        const files = args.filter((arg) => arg === '-' || !arg.startsWith('-')).map((arg) => asText(this.texts, arg));
        const texts = files.length === 0 ? [world.input] : files.map((file) => this.contentOf(file, world));
        return this.say(world, texts.map((text) => (text === undefined ? `${UNKNOWN}\n` : this.known(text, `${UNKNOWN}\n`))).join(''));
      }
      case 'base64': {
        const { input } = world;
        const isKnown = input !== undefined && args.some((arg) => /^(?:-\w*[dD]\w*|--dec\w*)$/.test(arg));
        const read = (text: string): string => (isUnknown(text) || text.includes(UNSET) ? `${UNKNOWN}\n` : withoutMarks(Buffer.from(text, 'base64').toString()));
        return this.say(world, isKnown ? this.texts.mapped(input, world.ways, read) : undefined);
      }
      case 'which':
      case 'type': return this.say(world, `${asText(this.texts, args.at(-1) ?? '')}\n`);
      case 'tee': {
        const input = world.input === undefined ? `${UNKNOWN}\n` : this.known(world.input);
        this.note([name, ...args], world);
        for (const arg of args) if (!arg.startsWith('-')) this.write(world, this.plain(asText(this.texts, arg)), input);
        return this.say(world, input);
      }
      case 'xargs': return this.xargs(args, world);
      default:
    }
    if (SHELLS.has(base)) return this.shell(args, world);
    if (REMOTE_SHELLS.has(base)) return this.remote(base, args, world);
    const isStarter = IN_FRONT.has(base) || ELSEWHERE.has(base);
    const at = isStarter ? args.findIndex((arg) => this.carriesOutText(arg)) : -1;
    if (hasPlaces(args[at] ?? '')) return this.cleared(name, args, at, world, again);
    if (!QUIET.has(base)) this.note([name, ...args], world);
    if (isStarter) {
      if (at < 0) return this.say(world, undefined);
      if (ELSEWHERE.has(base)) return this.elsewhere(world, (inside) => this.run(args.slice(at), inside, false));
      return this.child(world, world.copy(), (inside) => {
        for (const arg of args.slice(0, at)) this.setWritten(inside, asText(this.texts, arg), true);
        return this.run(args.slice(at), inside, false);
      });
    }
    if (!name.includes('/')) return this.say(world, undefined);
    return this.withScript(name, world, (script, own) => (!script ? this.say(own, undefined) : this.child(own, this.forChild(own), (inside) => {
      inside.args = args;
      return this.text(script.text, inside, script.isNew);
    })));
  }

  private carriesOutText(arg: string): boolean {
    const isOne = (word: string): boolean => {
      const own = plain(word);
      return CARRIES_OUT_TEXT.has(own.slice(own.lastIndexOf('/') + 1));
    };
    if (!hasPlaces(arg)) return isOne(arg);
    let count = 0;
    for (const [text] of this.texts.alternatives(arg, ALL_WAYS)) {
      if (wordsOf(text).some(isOne)) return true;
      if ((count += 1) > ALL_TRIED) return false;
    }
    return false;
  }

  /** The program that a word names, also when only a pattern of it is given. */
  private programIn(word: string): string {
    const name = plain(word);
    if (name === word) return name;
    const own = name.slice(name.lastIndexOf('/') + 1);
    // Without a letter it stands for whatever comes first there.
    const found = /[a-z]/i.test(own) ? NAMES_THAT_MATTER.find((each) => shellGlobMatches(own, each)) : undefined;
    if (found) this.puts += 1;
    return found ?? name;
  }

  private decoded(text: string, world: World): string {
    if (!hasPlaces(text)) return decoded(text);
    const isInPieces = !this.texts.any(text, 'open escape', (piece) => GOES_ON_ESCAPED_RE.test(piece));
    return isInPieces ? this.texts.over(text, 'decoded', decoded) : this.texts.mapped(text, world.ways, decoded);
  }

  private formatted(format: string, args: readonly string[], world: World): string {
    if (!hasPlaces(format)) {
      if (!args.some(hasPlaces) || (PUTS_IN_RE.test(format) && !args.some(isList))) return formatted(format, args);
      // With one value at a time each of them makes its own text.
      if ([...format.matchAll(CONVERSION_RE)].filter(([whole]) => whole !== '%%').length === 1) {
        return args.map((arg) => (!hasPlaces(arg) ? formatted(format, [arg]) : this.texts.mapped(arg, world.ways, (text) => {
          const words = isList(arg) ? wordsOf(text) : [text];
          return words.length === 0 ? '' : formatted(format, words);
        }))).join('');
      }
    }
    return this.texts.mapped(joined([format, ...args]), world.ways, (text) => {
      const [first = '', ...others] = wordsOf(text);
      return formatted(first, others);
    });
  }

  /** Writes a command down as it stands now, when a value has come into it, unless it can't matter to the never-run list. */
  private note(words: readonly string[], world: World, redirect?: { readonly op: string; readonly path: string }): void {
    if (this.isSpent || !(this.isPut || world.isFolderFromValue)) return;
    const input = readsNoCommands(words) ? '' : world.input ?? '';
    this.spend(1, input.length);
    const given = input !== '' && this.texts.canMatter(input) ? this.known(input) : '';
    if (!redirect && given === '' && !this.canMatter(words)) return;
    const folder = this.known(this.get(world, 'PWD') ?? UNKNOWN);
    const isAlone = !redirect && given === '' && words.some(hasPlaces);
    const folders = isAlone ? [...this.texts.textsOf(folder, world.ways)].map((cwd) => (isUnknown(cwd) ? UNKNOWN_FOLDER : cwd)) : [];
    if (isAlone && this.isHarmless(words, folders)) return;
    const parts = [joined(isAlone ? this.fewer(words, folders) : words), folder, redirect?.path ?? '', given];
    const texts = parts.some(hasPlaces) ? this.texts.textsOf(parts.join(BETWEEN), world.ways) : [parts.join(BETWEEN)];
    for (const text of texts) {
      if (this.isSpent) return;
      const [own = '', cwd = '', path = '', read = ''] = text.split(BETWEEN);
      let behind = '';
      if (redirect) {
        if (!/^\/dev\/(?!null$|std|tty|fd\/)/.test(plain(path))) continue;
        behind = ` ${redirect.op} ${writtenWord(path, 1)}`;
      }
      if (MATTERS_RE.test(read)) behind += ` <<< ${writtenWord(read.replace(/\n$/, ''), 1)}`;
      this.noteOne(wordsOf(own), isUnknown(cwd) ? UNKNOWN_FOLDER : cwd, behind);
    }
  }

  private noteOne(words: readonly string[], cwd: string, behind: string): void {
    const command = `${words.map(writtenWord).join(' ')}${behind}`;
    this.spend(0, command.length);
    if (!MATTERS_RE.test(command)) return;
    this.spendOnItems(words.length);
    if (behind !== '' || !this.around.isHarmless(words.map((word) => plain(word).replace(UNKNOWN_RE, UNKNOWN_WORD)), cwd)) this.keep(command, cwd);
  }

  /** Whether no word of it can name anything big, whatever it comes to: then it doesn't matter which of them go together. */
  private isHarmless([name = '', ...args]: readonly string[], folders: readonly string[]): boolean {
    return args.every((arg) => folders.every((cwd) => this.isHarmlessWord(name, arg, cwd)));
  }

  private isHarmlessWord(name: string, arg: string, cwd: string): boolean {
    const key = `${name}\0${cwd}\0${arg}`;
    const known = this.harmlessWords.get(key);
    if (known !== undefined) return known;
    const words = this.texts.wordsIn(arg);
    this.spend(0, (words?.size ?? 0) * 20);
    const isHarmless = words !== undefined
      && this.around.isHarmless([name, ...DOES_IT_ITSELF[programOf(name)]?.worst ?? [], ...words].map((word) => plain(word).replace(UNKNOWN_RE, UNKNOWN_WORD)), cwd);
    this.harmlessWords.set(key, isHarmless);
    return isHarmless;
  }

  /** With one form of each argument that changes nothing about whether it may be run. */
  private fewer([name = '', ...args]: readonly string[], folders: readonly string[]): string[] {
    const own = DOES_IT_ITSELF[programOf(name)];
    if (!own) return [name, ...args];
    return [name, ...args.flatMap((arg) => {
      if (!hasPlaces(arg) || !this.isHarmless([name, arg], folders)) return [arg];
      for (const word of this.texts.wordsIn(arg) ?? []) if (/^[-*?[\uE010-\uE012]/.test(word) && !own.idle?.test(word)) return [arg];
      const [[text] = ['']] = this.texts.alternatives(arg, ALL_WAYS);
      return isList(arg) ? wordsOf(text) : [text];
    })];
  }

  private keep(command: string, cwd: string): void {
    const commands = this.found.get(cwd) ?? new Set();
    this.found.set(cwd, commands);
    if (commands.has(command)) return;
    commands.add(command);
    this.spend(STEPS_A_CHECK);
  }

  /** What a program prints. Nothing: that can't be known. */
  private say(world: World, printed: string | undefined): World {
    const unknown = `${UNKNOWN}\n`;
    if (world.isHeard && (printed !== undefined || !world.printed.endsWith(unknown))) world.printed += printed ?? unknown;
    return world;
  }

  /** What isn't known can be several lines: nothing else that isn't known has to stand beside it. */
  private withoutRepeats(text: string): string {
    if (!hasPlaces(text)) return text.replace(/\uE000[\uE000\n]*\uE000/g, UNKNOWN);
    let done = '';
    let run: string[] = [];
    const close = (): void => {
      const isOne = (piece: string): boolean => (hasPlaces(piece) ? this.texts.any(piece, 'unknown', isUnknown) : isUnknown(piece));
      const first = run.find((piece) => !hasPlaces(piece) && isOne(piece)) ?? run.find(isOne);
      if (run.length < 2 || first === undefined) done += run.join('');
      else done += hasPlaces(first) ? `${first}${run.some((piece) => !hasPlaces(piece)) ? '\n' : ''}` : `${UNKNOWN}\n`;
      run = [];
    };
    for (const [piece] of text.matchAll(/[\uE100-\uEFFF][\uF000-\uF7FF]|[\uE000\n]+|[^\uE000\n\uE100-\uEFFF]+/g)) {
      const isIdle = hasPlaces(piece) ? !isLiteral(piece) && !this.texts.any(piece, 'known part', (part) => /[^\uE000\n]/.test(part)) : /^[\uE000\n]/.test(piece);
      if (isIdle) run.push(piece);
      else {
        close();
        done += piece;
      }
    }
    close();
    return done;
  }

  private call(body: ShellNode, args: readonly string[], world: World): World {
    return this.within(body, world, () => {
      const after = this.all(body, Object.assign(world.copy(), { args, outer: new Map() }));
      for (const [name, { variable, only }] of after.outer ?? []) {
        const now = after.variables.get(name);
        after.put(name, only ? this.meetVariable(only.meeting, name, Array.from({ length: only.count }, (_, way) => (only.ways.has(way) ? variable : now)), after) : variable);
      }
      after.args = world.args;
      after.outer = world.outer;
      return after;
    });
  }

  /** A script by its path: one that this command wrote before, or one that is there. */
  private withScript(path: string, world: World, then: (script: { readonly text: string; readonly isNew: boolean } | undefined, inside: World) => World): World {
    if (hasPlaces(path)) return this.settled(path, world, (each, inside) => this.withScript(each, inside, then), (mark) => this.canLeadTo(mark, path, world, true));
    return this.ifThere(this.contentOf(path, world), world, (own, inside) => {
      if (own !== undefined) return then({ text: own, isNew: true }, inside);
      if (inside.isElsewhere || isUnknown(path)) return then(undefined, inside);
      const folder = this.known(this.get(inside, 'PWD') ?? UNKNOWN);
      if (hasPlaces(folder) && !path.startsWith('/')) return this.settled(folder, inside, (each, there) => then(this.scriptIn(path, each), there), () => true);
      return then(this.scriptIn(path, folder), inside);
    });
  }

  private scriptIn(path: string, folder: string): { readonly text: string; readonly isNew: boolean } | undefined {
    if (isUnknown(folder) && !path.startsWith('/')) return undefined;
    const whole = posix.resolve(path.startsWith('/') ? '/' : folder, path);
    if (!this.scriptTexts.has(whole)) {
      const text = this.around.script(whole);
      this.scriptTexts.set(whole, text === undefined ? undefined : withoutMarks(text));
    }
    const text = this.scriptTexts.get(whole);
    if (text === undefined) return undefined;
    this.scripts.add(text);
    return { text, isNew: false };
  }

  private source([path = '', ...others]: readonly string[], world: World): World {
    if (isList(path)) return this.cleared('.', [path, ...others], 0, world, (next, inside) => this.source(next, inside));
    return this.withScript(this.plain(path), world, (script, inside) => {
      if (!script) return inside;
      const { args } = inside;
      if (others.length > 0) inside.args = others;
      const after = this.text(script.text, inside, script.isNew);
      after.args = args;
      return after;
    });
  }

  private shell(args: readonly string[], world: World): World {
    let at = 0;
    let isText = false;
    let isInput = false;
    const again = (next: readonly string[], inside: World): World => this.shell(next, inside);
    for (; at < args.length; at += 1) {
      if (this.isOpen(args[at])) return this.cleared('sh', args, at, world, again);
      const arg = plain(args[at]!);
      if (arg === '--' || arg === '-') { at += 1; break; }
      if (!/^[-+]./.test(arg)) break;
      if (arg.startsWith('--')) { if (/^--(?:rcfile|init-file)$/.test(arg)) at += 1; continue; }
      if (arg.startsWith('-')) { isText ||= arg.includes('c'); isInput ||= arg.includes('s'); }
      if (/[oO]$/.test(arg)) at += 1;
    }
    if (isList(args[at] ?? '')) return this.cleared('sh', args, at, world, again);
    if (isText && isList(args[at + 1] ?? '')) return this.cleared('sh', args, at + 1, world, again);
    const operands = args.slice(at);
    const [first, ...others] = operands;
    const isRead = !isText && (isInput || first === undefined);
    const start = (text: string | undefined, isNew: boolean, own: World): World => (text === undefined ? this.say(own, undefined) : this.child(own, this.forChild(own), (inside) => {
      inside.args = isText ? others.slice(1) : isRead ? operands : others;
      if (isRead) inside.input = undefined;
      if (isText) inside.put('0', { items: new Map([['0', others[0] ?? UNKNOWN]]), isExported: false });
      return this.text(text, inside, isNew);
    }));
    if (isText) return start(first, this.isPut, world);
    if (!isRead) return this.withScript(this.plain(first ?? ''), world, (script, own) => start(script?.text, script?.isNew ?? true, own));
    return this.ifThere(world.input, world, (input, own) => {
      if (input !== undefined || own.inputPath === undefined) return start(input, true, own);
      return this.withScript(this.plain(this.known(own.inputPath)), own, (script, inside) => start(script?.text, true, inside));
    });
  }

  /** On another machine or in a container: neither the folder nor the variables of here. */
  private elsewhere(world: World, run: (inside: World) => World): World {
    const inside = new World();
    inside.ways = world.ways;
    inside.isElsewhere = true;
    inside.input = world.input;
    inside.isHeard = world.isHeard;
    inside.args = [];
    return this.child(world, inside, run);
  }

  private remote(name: string, args: readonly string[], world: World): World {
    const valueFlags = name === 'autossh' ? AUTOSSH_VALUE_FLAG_CHARS : SSH_VALUE_FLAG_CHARS;
    let at = 0;
    let hasHost = false;
    for (; at < args.length; at += 1) {
      const arg = args[at]!;
      if ((!hasHost || this.canBeOption(arg)) && this.isOpen(arg)) {
        return this.cleared(name, args, at, world, (next, inside) => this.remote(name, next, inside));
      }
      if (arg === '--') continue;
      if (arg.startsWith('-')) { if (consumeSshClusteredFlag(arg, args[at + 1], valueFlags).consumedNext) at += 1; continue; }
      if (hasHost) break;
      hasHost = true;
    }
    const isRead = at >= args.length;
    const text = isRead ? world.input : this.textOf(args.slice(at));
    if (text === undefined) return this.say(world, undefined);
    return this.elsewhere(world, (inside) => {
      if (isRead) inside.input = undefined;
      // It begins in the home folder.
      this.changeFolder([], inside);
      return this.text(text, inside, true);
    });
  }

  private xargs(args: readonly string[], world: World): World {
    let at = 0;
    let replaced: string | undefined;
    let separator: string | undefined;
    let isSingle = false;
    for (; at < args.length; at += 1) {
      if (this.isOpen(args[at])) return this.cleared('xargs', args, at, world, (next, inside) => this.xargs(next, inside));
      const arg = plain(args[at]!);
      if (!/^-./.test(arg)) break;
      const [, letter = '', joint = ''] = /^-(\w)(.*)$/.exec(arg) ?? [];
      const value = (): string => joint || plain(args[at += 1] ?? '');
      if (/^--(?:null|replace|delimiter)/.test(arg)) {
        const given = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : undefined;
        if (arg.startsWith('--n')) separator = '\0';
        else if (arg.startsWith('--r')) replaced = given ?? '{}';
        else separator = decoded(given ?? plain(args[at += 1] ?? ''));
      } else if (letter === '0') separator = '\0';
      else if (letter === 'I') replaced = value();
      else if (letter === 'i') replaced = joint || '{}';
      else if (letter === 'd') separator = decoded(value());
      else if (letter && 'LnPsEa'.includes(letter)) { isSingle ||= letter === 'n' || letter === 'L'; value(); }
    }
    const command = args.slice(at);
    const input = world.input === undefined ? UNKNOWN_WORDS : this.known(world.input);
    const by = separator ?? (replaced === undefined ? undefined : '\n');
    const pieces = input.split(by ?? /\s+/).filter(Boolean).flatMap((piece) => {
      if (!hasPlaces(piece)) return [piece.replaceAll(UNKNOWN, UNKNOWN_WORDS)];
      const words = this.texts.over(piece, `pieces${by ?? ''}`, (text) => (by === undefined ? text.replace(/\s+/g, BREAK) : text.replaceAll(by, BREAK)), true);
      return this.texts.entriesOf(this.texts.over(words, 'wordsUnknown', (text) => text.replaceAll(UNKNOWN, UNKNOWN_WORDS)));
    });
    if (command.length === 0) return this.say(world, `${this.textOf(pieces)}\n`);
    this.puts += 1;
    return this.child(world, world.copy(), (start) => {
      start.input = undefined;
      const run = (words: readonly string[], inside: World): World => {
        this.spend(1, words.length);
        return this.isSpent ? inside : this.run(words, inside.copy(), false);
      };
      if (replaced === undefined && !isSingle) return run([...command, ...pieces], start);
      const runWith = (piece: string, inside: World): World => run(replaced === undefined ? [...command, piece] : command.map((word) => word.replaceAll(replaced, piece)), inside);
      // Without anything to put in it runs all the same, once.
      const isEmpty = pieces.every((piece) => isList(piece) && this.texts.canBeEmpty(piece));
      if (isEmpty && replaced === undefined) start = pieces.length === 0 ? run(command, start) : this.branches(start, [(inside) => run(command, inside), (inside) => inside]);
      return pieces.reduce((inside, piece) => (!isList(piece) ? runWith(piece, inside) : this.settled(
        piece, inside, (text, own) => wordsOf(text).reduce((before, each) => runWith(each, before), own), (mark) => this.canLeadTo(mark, joined([...command, piece]), world, true),
      )), start);
    });
  }

  private changeFolder(args: readonly string[], world: World): void {
    const target = args.find((arg) => !/^-(?:[LPen@]+|-)$/.test(arg)) ?? LIVE_TILDE;
    if (this.isPut) world.isFolderFromValue = true;
    const from = this.known(this.get(world, 'PWD') ?? UNKNOWN);
    const home = this.known(this.get(world, 'HOME') ?? UNKNOWN);
    const folder = this.texts.together([target, from, home], world.ways, ([given = '', before = '', own = '']) => {
      const to = isList(target) ? wordsOf(given)[0] ?? LIVE_TILDE : given;
      // No such option: it goes nowhere.
      if (/^-./.test(to)) return before;
      const path = plain(to.startsWith(LIVE_TILDE) ? `${own}${to.slice(1)}` : to);
      return path === '-' || isUnknown(path) || (isUnknown(before) && !path.startsWith('/')) ? UNKNOWN : posix.resolve(before, path);
    });
    // From there each path is looked at anew, and every round of a loop can lead further down.
    this.spend(0, 4 * folder.length);
    if (folder !== from) this.set(world, 'PWD', '0', folder);
  }

  private setOptions(args: readonly string[], world: World): World {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (this.isOpen(arg)) return this.cleared('set', args, i, world, (next, inside) => this.setOptions(next, inside));
      if (arg === '--' || !/^[-+]/.test(arg)) { world.args = args.slice(arg === '--' ? i + 1 : i); return world; }
      if (/^[-+]\w*a/.test(arg) || (/^[-+]o$/.test(arg) && args[i + 1] === 'allexport')) world.isAllExported = arg.startsWith('-');
      if (/^[-+]\w*o$/.test(arg)) i += 1;
    }
    return world;
  }

  private read(args: readonly string[], world: World): void {
    let isRaw = false;
    let into: string | undefined;
    let end = '\n';
    const names: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (!arg.startsWith('-')) { names.push(arg); continue; }
      const [, letters = '', takes = '', joint = ''] = /^-([a-zA-Z]*?)(?:([adinNptu])(.*))?$/s.exec(arg) ?? [];
      isRaw ||= letters.includes('r');
      if (!takes) continue;
      const value = joint || args[i += 1] || '';
      if (takes === 'a') into = value;
      if (takes === 'd') end = value.slice(0, 1) || '\0';
    }
    const isKnown = world.input !== undefined;
    let line = UNKNOWN;
    if (world.input !== undefined) {
      // All of it is only looked at line by line: a loop can go through many thousands.
      const { input } = world;
      const cut = (text: string): readonly [string, string] => {
        let at = text.indexOf(end);
        while (!isRaw && at > 0 && text[at - 1] === '\\') at = text.indexOf(end, at + 1);
        return at < 0 ? [text, ''] : [text.slice(0, at), text.slice(at + 1)];
      };
      let left: string;
      [line, left] = cut(input);
      line = this.known(line);
      const isInside = (piece: string): boolean => piece.includes(end) || (!isRaw && piece.includes('\\'));
      if (hasPlaces(line) && this.texts.any(line, `ends${end}${isRaw}`, isInside)) {
        // One of its forms ends earlier.
        const first = left === '' && !input.endsWith(end) ? line : `${line}${end}`;
        [line, left] = [this.texts.mapped(first, world.ways, (text) => cut(text)[0]), this.texts.mapped(first, world.ways, (text) => cut(text)[1]) + left];
      }
      world.hasRead = true;
      world.hasInputEnded = input === '';
      world.canInputHaveEnded = this.texts.canBeEmpty(input);
      world.input = left;
      if (!isRaw) line = this.texts.over(line, 'unescaped', (piece) => piece.replace(/\\(\n|[^])/g, (_, char: string) => (char === '\n' ? '' : char)));
      this.puts += 1;
      this.spend(0, line.length);
    }
    const separators = this.separators(world);
    const fieldsOf = (text: string): string[] => {
      const isSeparator = (at: number): boolean => at < text.length && separators.includes(text[at]!);
      const pieces: string[] = [];
      let from = 0;
      while (isSeparator(from)) from += 1;
      while (from < text.length && (into !== undefined || pieces.length < names.length - 1)) {
        let to = from;
        while (to < text.length && !isSeparator(to)) to += 1;
        pieces.push(text.slice(from, to));
        for (from = to; isSeparator(from);) from += 1;
      }
      if (into !== undefined) return pieces;
      let to = text.length;
      while (to > from && isSeparator(to - 1)) to -= 1;
      return [...pieces, text.slice(from, to)];
    };
    if (into !== undefined) {
      const pieces = this.texts.entriesOf(this.texts.mapped(line, world.ways, (text) => joined(fieldsOf(text)), true));
      world.put(into, { items: new Map(pieces.map((piece, i) => [String(i), piece])), isExported: false });
      return;
    }
    if (names.length === 0) this.set(world, 'REPLY', '0', line);
    // Into one name goes all of it but the blanks at its ends.
    const hasOpenEnd = [line.slice(0, 2), line.slice(-2)].some((end) => hasPlaces(end) && this.texts.any(end, `ends with ${separators}`, (piece) =>
      piece === '' || separators.includes(piece[0]!) || separators.includes(piece.at(-1)!)));
    const pieces = !hasPlaces(line) || (names.length < 2 && !hasOpenEnd) ? fieldsOf(line) : names.map((_, i) => this.texts.mapped(line, world.ways, (text) => fieldsOf(text)[i] ?? ''));
    names.forEach((name, i) => this.setByName(world, name, isKnown ? pieces[i] ?? '' : UNKNOWN));
  }

  private declare(kind: string, words: readonly ShellWord[], world: World): World {
    let isExported: boolean | undefined = kind === 'export' ? true : undefined;
    let letters: 'l' | 'u' | undefined;
    let isReference: boolean | undefined;
    let isFunction = false;
    let after = world;
    const isOwn = kind !== 'export' && kind !== 'readonly' && world.outer !== undefined;
    for (const { raw } of words) {
      if (/^[-+]\w/.test(raw)) {
        if (raw.startsWith('-')) {
          if (raw.includes('x')) isExported = true;
          letters = raw.includes('l') ? 'l' : raw.includes('u') ? 'u' : letters;
          isReference ||= raw.includes('n') && kind !== 'export';
          isFunction ||= /[fF]/.test(raw);
        } else if (raw.includes('x')) isExported = false;
        continue;
      }
      if (isFunction) continue;
      const name = /^[A-Za-z_]\w*/.exec(raw)?.[0];
      if (name === undefined) {
        after = this.declareWords(kind, this.words(raw, after), after);
        continue;
      }
      const old = after.variables.get(name);
      if (isOwn && after.outer && !after.outer.has(name)) after.outer = new Map(after.outer).set(name, { variable: old });
      if (/^[A-Za-z_]\w*(?:\[|\+?=)/.test(raw)) {
        if (letters !== undefined) after.put(name, { items: old?.items ?? new Map(), isExported: old?.isExported ?? false, letters });
        this.assign(raw, after, isExported, isReference);
      } else {
        const outside = old ? undefined : this.get(after, name);
        after.put(name, {
          items: isOwn ? new Map() : old?.items ?? new Map(outside === undefined ? [] : [['0', outside]]),
          isExported: isExported ?? old?.isExported ?? false,
          letters: letters ?? old?.letters,
          isReference: isReference ?? old?.isReference,
        });
      }
    }
    return after;
  }

  /** The same for words that came from values. */
  private declareWords(kind: string, words: readonly string[], world: World): World {
    const isExported = kind === 'export' ? true : undefined;
    return words.reduce((before, word) => {
      if (!isList(word) && !hasPlaces(word.slice(0, Math.max(0, word.indexOf('='))))) {
        this.setWritten(before, word, isExported);
        return before;
      }
      return this.settled(word, before, (text, inside) => {
        for (const each of isList(word) ? wordsOf(text) : [text]) this.setWritten(inside, each, isExported);
        return inside;
      }, this.texts.canBePart);
    }, world);
  }

  /** `NAME=value` with the value in it already. */
  private setWritten(world: World, word: string, isExported: boolean | undefined): void {
    const name = /^([A-Za-z_]\w*)=/.exec(word)?.[1];
    if (name !== undefined) this.set(world, name, '0', word.slice(name.length + 1), { isExported });
  }

  /** `NAME=value`, `NAME+=value`, `NAME[place]=value` or `NAME=(…)`, as it is written. */
  private assign(raw: string, world: World, isExported?: boolean, isReference?: boolean): void {
    const name = /^[A-Za-z_]\w*/.exec(raw)?.[0] ?? '';
    let at = name.length;
    let key = '0';
    if (raw[at] === '[') {
      const close = findArrayAssignmentSubscriptClose(raw, at);
      if (close < 0) return;
      key = this.place(raw.slice(at + 1, close), world);
      at = close + 1;
    }
    const isAdded = raw[at] === '+';
    const right = raw.slice(at + (isAdded ? 2 : 1));
    if (!right.startsWith('(') || !right.endsWith(')')) {
      const value = this.value(right, world);
      if (!hasPlaces(key)) {
        this.set(world, name, key, value, { isAdded, isExported, isReference });
        return;
      }
      for (const each of this.texts.textsOf(key, world.ways, ALL_TRIED)) {
        const old = this.get(world, name, each) ?? '';
        const next = isAdded ? `${old}${value}` : value;
        this.set(world, name, each, this.texts.mapped(key, world.ways, (one) => (one === each ? next : old)), { isExported, isReference });
      }
      return;
    }
    const old = world.variables.get(name);
    const items = new Map(isAdded ? old?.items ?? [] : []);
    let next = [...items.keys()].reduce((after, place) => (/^\d+$/.test(place) ? Math.max(after, Number(place) + 1) : after), 0);
    for (const token of tokenizeShell(right.slice(1, -1)).tokens) {
      if (token.kind !== 'word') continue;
      const { raw: each } = token.word;
      const close = each.startsWith('[') ? findBalancedBracketSubscriptClose(each, 0) : -1;
      if (close > 0 && each[close + 1] === '=') {
        const place = this.place(each.slice(1, close), world);
        items.set(place, this.value(each.slice(close + 2), world));
        if (/^\d+$/.test(place)) next = Number(place) + 1;
      } else {
        for (const word of this.words(each, world)) {
          items.set(String(next), word);
          next += 1;
        }
      }
    }
    this.spendOnItems(items.size);
    world.put(name, { items, isExported: isExported ?? old?.isExported ?? false, letters: old?.letters });
  }

  /** The place in an array that stands in the brackets. */
  private place(raw: string, world: World): string {
    const text = this.value(raw, world);
    const value = NAME_RE.test(text) ? this.get(world, text) : undefined;
    return value !== undefined && (hasPlaces(value) || /^\d+$/.test(value)) ? this.known(value) : text;
  }

  private setByName(world: World, given: string, value: string): void {
    for (const name of this.texts.textsOf(given, world.ways, ALL_TRIED)) {
      const [, into, key = '0'] = /^([A-Za-z_]\w*)(?:\[([^\]]*)\])?$/.exec(name) ?? [];
      if (!into) continue;
      const old = this.get(world, into, key);
      this.set(world, into, key, hasPlaces(given) ? this.texts.mapped(given, world.ways, (one) => (one === name ? value : old ?? UNSET)) : value);
    }
  }

  private set(
    world: World,
    given: string,
    key: string,
    value: string,
    { isAdded = false, isExported, isReference }: { readonly isAdded?: boolean; readonly isExported?: boolean | undefined; readonly isReference?: boolean | undefined } = {},
  ): void {
    const name = isReference ? given : this.nameOf(world, given);
    if (hasPlaces(name)) {
      const next = isAdded ? `${this.known(this.get(world, given, key) ?? UNKNOWN)}${value}` : value;
      if (key === '0') this.setByName(world, name, next);
      return;
    }
    const old = world.variables.get(name);
    let text = isAdded ? `${this.known(this.get(world, name, key) ?? UNKNOWN)}${value}` : value;
    if (old?.letters) text = this.texts.over(text, `letters${old.letters}`, old.letters === 'l' ? (piece) => piece.toLowerCase() : (piece) => piece.toUpperCase());
    if (text.length > MAX_VALUE_CHARS) text = UNKNOWN;
    const isOnly = key === '0' && (old?.items.size ?? 0) < 2;
    if (!isOnly) this.spendOnItems(old?.items.size);
    world.put(name, {
      items: isOnly ? new Map([['0', text]]) : new Map(old?.items ?? []).set(key, text),
      isExported: isExported ?? (world.isAllExported || (old ? old.isExported : this.outside(world, name) !== undefined)),
      letters: old?.letters,
      isReference: isReference ?? old?.isReference,
    });
  }

  /** The variable that a name stands for. With a place in it, it is one of several. */
  private nameOf(world: World, name: string): string {
    const variable = world.variables.get(name);
    const target = variable?.isReference ? variable.items.get('0') : undefined;
    return target !== undefined && (hasPlaces(target) || NAME_RE.test(target)) ? target : name;
  }

  private outside(world: World, name: string): string | undefined {
    if (name === 'IFS') return ' \t\n';
    // Elsewhere the home folder of here stands for the one there.
    if (world.isElsewhere && name !== 'HOME') return undefined;
    const value = name === 'PWD' ? this.startFolder : this.around.variable(name);
    return value === undefined ? undefined : withoutMarks(value);
  }

  private isListed(items: ReadonlyMap<string, string>): boolean {
    if (items.size < 2) return isList(items.get('0') ?? '');
    const known = this.hasLists.get(items) ?? [...items.values()].some(isList);
    this.hasLists.set(items, known);
    return known;
  }

  /** What a variable holds. Nothing when that can't be known. */
  private get(world: World, given: string, key = '0'): string | undefined {
    const name = this.nameOf(world, given);
    const orNothing = (text: string): string | undefined => (text === UNSET ? undefined : text);
    if (hasPlaces(name)) return orNothing(this.texts.mapped(name, world.ways, (each) => (each === given ? UNKNOWN : this.get(world, each, key) ?? UNSET)));
    const variable = world.variables.get(name);
    if (!variable) return key === '0' ? this.outside(world, name) : undefined;
    if (hasPlaces(key)) return orNothing(this.texts.mapped(key, world.ways, (each) => this.get(world, name, each) ?? UNSET));
    if (isUnknown(key)) return undefined;
    const { items } = variable;
    if (this.isListed(items) && /^-?\d+$/.test(key)) return this.nth([...items.values()], Number(key), world) ?? '';
    return orNothing(asText(this.texts, items.get(/^-\d+$/.test(key) ? [...items.keys()].at(Number(key)) ?? key : key) ?? ''));
  }

  /** The word at that place of a list, some of whose entries can be any number of words. */
  private nth(list: readonly string[], at: number, world: World): string | undefined {
    if (at >= 0 && !list.slice(0, at + 1).some((word) => isList(word) || word === UNKNOWN_WORDS)) return list[at];
    // Only as far as it can be reached.
    let to = 0;
    for (let sure = 0; to < list.length && (at < 0 || sure <= at); to += 1) if (!isList(list[to]!) && list[to] !== UNKNOWN_WORDS) sure += 1;
    const front = joined(list.slice(0, to));
    const any = this.texts.isMany(front) ? this.texts.wordsIn(front) : undefined;
    // Of very many it can be each of the words that are in one of them.
    if (any) return any.has(UNKNOWN_WORDS) ? undefined : this.texts.either(this.texts.meeting(), ['', ...any]);
    const text = this.texts.mapped(front, world.ways, (all) => {
      const words = wordsOf(all);
      // Behind what isn't known nothing has its place.
      const unknown = words.indexOf(UNKNOWN_WORDS);
      return unknown >= 0 && (at < 0 || unknown <= at) ? UNSET : words.at(at) ?? '';
    });
    return text === UNSET ? undefined : text;
  }

  private sliced(list: readonly string[], from: number, to: number | undefined, world: World): string[] {
    if (!list.slice(0, to ?? from).some(isList)) return list.slice(from, to);
    const words = this.texts.isMany(joined(list)) ? this.texts.looseWords(joined(list)) : undefined;
    if (words) return [...words];
    return this.texts.entriesOf(this.texts.mapped(joined(list), world.ways, (all) => joined(wordsOf(all).slice(from, to)), true));
  }

  private separators(world: World): string {
    const value = this.get(world, 'IFS') ?? '';
    return isUnknown(value) || hasPlaces(value) ? ' \t\n' : value;
  }

  private words(raw: string, world: World): string[] {
    const words = new Words(this.texts, this.separators(world));
    this.expand(raw, world, 'word', words);
    return words.end();
  }

  private value(raw: string, world: World, mode: Mode = 'value'): string {
    const words = new Words(this.texts, undefined);
    this.expand(raw, world, mode, words);
    return words.end().join('');
  }

  /** Goes through a word as it is written and puts in what the shell would. */
  private expand(raw: string, world: World, mode: Mode, words: Words): void {
    this.spend(0, raw.length);
    const isTooDeep = this.nestedValues >= MAX_NESTED_VALUES;
    if (isTooDeep || this.isSpent) {
      // A command can stand in it.
      if (isTooDeep && /[`(]/.test(raw)) this.isCut = true;
      words.add(UNKNOWN);
      return;
    }
    this.nestedValues += 1;
    let isQuoted = mode === 'text';
    let listsBefore = words.lists;
    const put = (value: string | undefined): void => {
      const instead = isQuoted || mode !== 'word' ? UNKNOWN : UNKNOWN_WORDS;
      if (value === undefined || value === UNSET) {
        words.add(instead);
        return;
      }
      this.puts += 1;
      this.spend(0, value.length);
      const known = this.known(value, instead);
      if (isQuoted) words.add(known);
      else words.addValue(known);
    };
    for (let i = 0; i < raw.length;) {
      const char = raw[i]!;
      if (char === '\\') {
        const next = raw[i + 1] ?? '';
        if (isQuoted && (!ESCAPE_IN_TEXT_RE.test(next) || (mode === 'text' && next === '"'))) words.add(`\\${next}`);
        else if (next !== '\n') words.add(next);
        i += 2;
      } else if (char === '"' && mode !== 'text') {
        // With nothing between them they are a word, but not around a list that is empty.
        if (isQuoted && words.lists === listsBefore) words.add('');
        isQuoted = !isQuoted;
        listsBefore = words.lists;
        i += 1;
      } else if (char === "'" && !isQuoted) {
        const close = raw.indexOf("'", i + 1);
        words.add(raw.slice(i + 1, close < 0 ? raw.length : close));
        i = close < 0 ? raw.length : close + 1;
      } else if (char === '`') {
        const close = findBacktickClose(raw, i + 1);
        if (close < 0) { words.add(char); i += 1; continue; }
        put(this.printedBy(unescapeBacktickBody(raw.slice(i + 1, close), isQuoted), world));
        i = close + 1;
      } else if (char === '$') {
        i = this.expandDollar(raw, i, world, isQuoted, words, put);
      } else if ((char === '<' || char === '>') && raw[i + 1] === '(' && !isQuoted) {
        const close = findBalancedParenClose(raw, i + 1);
        if (close < 0) { words.add(char); i += 1; continue; }
        const printed = this.printedBy(raw.slice(i + 2, close), world);
        const path = `/dev/fd/gv${this.piped += 1}`;
        if (char === '<' && printed !== undefined) world.files = world.files.with(path, `${printed}\n`);
        words.add(path);
        i = close + 1;
      } else if (hasPlaces(char)) {
        // It came into this text from a value and is read here for the first time.
        const mark = raw.slice(i, i + 2);
        if (isLiteral(mark)) {
          const text = this.texts.literalOf(mark, 0);
          if (isList(text) && mode === 'word') words.addWords(text);
          else words.add(asText(this.texts, text));
        } else if (!isQuoted && this.texts.any(mark, 'read', (piece) => /['"\\$]/.test(piece))) {
          // What is written in it in quotes or with a variable is read here as well.
          const key = `${this.numberOf(world.variables)} ${world.args ? this.numberOf(world.args) : ''} ${mode} ${mark}`;
          let own = this.readPlaces.get(key);
          if (own === undefined) {
            own = mode !== 'word'
              ? this.texts.changed(mark, (option) => this.value(option, world, mode))
              : this.texts.changed(mark, (option) => blanksApart(option).map((piece) => joined(this.words(piece, world))).join(BREAK), true);
            this.readPlaces.set(key, own);
          }
          if (mode !== 'word') words.add(own);
          else words.addWords(own);
        } else if (isQuoted || mode !== 'word') words.add(mark);
        else words.addValue(mark, ' \t\n');
        i += 2;
      } else if (isQuoted) {
        const from = i;
        for (i += 1; i < raw.length && !/["$`\\\uE100-\uEFFF]/.test(raw[i]!);) i += 1;
        words.add(raw.slice(from, i));
      } else if (char === '~' && mode !== 'pattern' && (i === 0 || (mode === 'value' && raw[i - 1] === ':')) && /^(?:[/:]|$)/.test(raw.slice(i + 1, i + 2))) {
        words.add(world.variables.get('HOME') ? this.known(this.get(world, 'HOME') ?? UNKNOWN) : LIVE_TILDE);
        i += 1;
      } else if ((mode === 'word' || mode === 'pattern') && LIVE.includes(char) && char !== '~') {
        words.add(live(char));
        i += 1;
      } else {
        const from = i;
        for (i += 1; i < raw.length && /[\w./:=,@%+-]/.test(raw[i]!);) i += 1;
        words.add(raw.slice(from, i));
      }
    }
    this.nestedValues -= 1;
  }

  /** From a `$` on. Returns where it goes on. */
  private expandDollar(raw: string, at: number, world: World, isQuoted: boolean, words: Words, put: (value: string | undefined) => void): number {
    const next = raw[at + 1] ?? '';
    if (next === "'" && !isQuoted) {
      const close = findAnsiCQuoteClose(raw, at + 2);
      if (close < 0) return raw.length;
      words.add(this.decoded(raw.slice(at + 2, close), world));
      return close + 1;
    }
    if (next === '"' && !isQuoted) return at + 1;
    if (next === '(') {
      const isNumber = raw[at + 2] === '(';
      const close = isNumber ? findArithmeticParenClose(raw, at + 1) : findDollarParenClose(raw, at + 1);
      if (close >= 0) {
        const isReckoned = isNumber && raw[close - 1] === ')';
        // What it comes to isn't known, but commands in it are carried out.
        if (isReckoned) this.value(raw.slice(at + 3, close - 1), world, 'text');
        put(isReckoned ? undefined : this.printedBy(raw.slice(at + 2, close), world));
        return close + 1;
      }
    }
    if (next === '{') {
      const close = findParamExpansionClose(raw, at + 1, isQuoted);
      if (close >= 0 && /[\s|]/.test(raw[at + 2] ?? '')) {
        put(this.printedBy(raw.slice(at + 3, close), world));
        return close + 1;
      }
      if (close >= 0) {
        this.parameter(raw.slice(at + 2, close), world, isQuoted, words, put);
        return close + 1;
      }
    }
    NAME_AT_RE.lastIndex = at + 1;
    const name = NAME_AT_RE.exec(raw)?.[0];
    if (name === undefined) {
      words.add('$');
      return at + 1;
    }
    this.parameter(name, world, isQuoted, words, put);
    return at + 1 + name.length;
  }

  /** What `$(…)` comes to. */
  private printedBy(source: string, world: World): string | undefined {
    const inside = Object.assign(world.copy(), { printed: '', isHeard: true, atEnd: [] });
    const text = this.trimmed(this.withoutRepeats(this.withEnd(this.text(source, inside, false)).printed));
    this.spend(0, text.length);
    return isUnknown(text) && text.replaceAll(UNKNOWN, '').trim() === '' ? undefined : text;
  }

  /** Without the ends of the last lines. */
  private trimmed(given: string): string {
    const text = given.replace(/\n+$/, '');
    if (!hasPlaces(text.at(-2) ?? '')) return text;
    const front = text.slice(0, -2);
    const { meeting, count } = this.texts.meetingAt(text, text.length - 2);
    const ends = Array.from({ length: count }, () => '');
    let isEmpty = false;
    for (const { option, ways } of this.texts.groupsAt(text, text.length - 2, ALL_WAYS)) {
      const own = this.trimmed(option);
      isEmpty ||= own === '' && front !== '';
      for (const way of ways) ends[way] = own;
    }
    // Where it comes to nothing, the end of what stands before it is the end. With very many of them a line end may stay.
    const before = isEmpty && front.length < 400 ? this.trimmed(front) : front;
    return before === front ? front + this.texts.either(meeting, ends) : this.texts.either(meeting, ends.map((end) => (end === '' ? before : front + end)));
  }

  /** `${…}`, or `$NAME` without the braces. */
  private parameter(body: string, world: World, isQuoted: boolean, words: Words, put: (value: string | undefined) => void): void {
    const [head, prefix = '', name = ''] = /^([!#]?)([A-Za-z_]\w*|\d+|[@*#?$!-])/.exec(body) ?? [];
    if (head === undefined) { put(undefined); return; }
    let rest = body.slice(head.length);
    let place: string | undefined;
    if (rest.startsWith('[')) {
      const close = findBalancedBracketSubscriptClose(rest, 0);
      if (close < 0) { put(undefined); return; }
      place = rest.slice(1, close);
      rest = rest.slice(close + 1);
    }
    if (place === '@' || place === '*' || (place === undefined && (name === '@' || name === '*'))) {
      const items = world.variables.get(this.nameOf(world, name))?.items ?? new Map<string, string>();
      // One that isn't set in one of the ways has no word there.
      let values = place === undefined ? world.args : [...prefix === '!' ? items.keys() : items.values()].map((value) => (value === UNSET ? UNKNOWN_WORDS : this.known(value, UNKNOWN_WORDS)));
      const part = /^:\s*(\d+)(?::\s*(\d+))?$/.exec(rest);
      if (values && part) {
        const start = Math.max(0, Number(part[1]) - (place === undefined ? 1 : 0));
        values = this.sliced(values, start, part[2] === undefined ? undefined : start + Number(part[2]), world);
      } else if (values && rest) {
        const change = (value: string): string => this.changed(value, rest, world, isQuoted) ?? UNKNOWN;
        values = values.map((value) => (isList(value) ? this.texts.mapped(value, world.ways, (text) => joined(wordsOf(text).map(change)), true) : change(value)));
      }
      if (!values) put(undefined);
      else if (prefix === '#' && values.some(isList)) put(this.texts.isMany(joined(values)) ? undefined : this.texts.mapped(joined(values), world.ways, (text) => String(wordsOf(text).length)));
      else if (prefix === '#') put(String(values.length));
      else if (isQuoted && (place ?? name) === '*') put(values.map((value) => asText(this.texts, value)).join(this.separators(world).slice(0, 1)));
      else {
        this.puts += 1;
        this.spend(0, values.reduce((chars, value) => chars + value.length + 1, 0));
        words.addList(values, isQuoted);
      }
      return;
    }
    const get = (each: string, key?: string): string | undefined => {
      if (each === '0') return world.variables.get('0')?.items.get('0');
      if (/^\d/.test(each)) return world.args && (this.nth(world.args, Number(each) - 1, world) ?? (world.args.includes(UNKNOWN_WORDS) ? undefined : ''));
      if (each === '#') return world.args && (world.args.some((arg) => isList(arg) || arg === UNKNOWN_WORDS) ? undefined : String(world.args.length));
      return NAME_RE.test(each) ? this.get(world, each, key) : undefined;
    };
    let value = get(name, place === undefined ? undefined : this.place(place, world));
    if (prefix === '!' && value !== undefined) {
      value = this.texts.mapped(value, world.ways, (text) => {
        const [, target, key] = /^([A-Za-z_]\w*|\d+)(?:\[([^\]]*)\])?$/.exec(text) ?? [];
        return (target === undefined ? undefined : get(target, key)) ?? UNSET;
      });
    }
    if (prefix === '#') {
      put(value === undefined || this.texts.isMany(value) ? undefined : this.texts.mapped(value, world.ways, (text) => (isUnknown(text) || text === UNSET ? UNSET : String(text.length))));
      return;
    }
    const result = rest ? this.changed(value === UNSET ? undefined : value, rest, world, isQuoted) : value;
    if (/^:?=/.test(rest) && result !== undefined && NAME_RE.test(name)) this.set(world, name, '0', result);
    put(result);
  }

  /** What `${X…}` makes of the value with what stands behind the name. */
  private changed(value: string | undefined, rest: string, world: World, isQuoted: boolean): string | undefined {
    const instead = /^(:?)([-=+?])/.exec(rest);
    if (instead) {
      const [head, colon, kind] = instead;
      if (kind === '?') return value;
      if (value !== undefined && !this.texts.canBeEmpty(value)) return kind === '+' ? this.value(rest.slice(head.length), world, isQuoted ? 'text' : 'value') : value;
      if (value === '' && colon === '' && kind !== '+') return value;
      if (value === '' && colon === ':' && kind === '+') return '';
      const other = this.value(rest.slice(head.length), world, isQuoted ? 'text' : 'value');
      const unknown = value === '' ? '' : this.texts.either(this.texts.meeting(), kind === '+' ? [other, ''] : [other, UNSET]);
      return this.texts.mapped(value ?? UNSET, world.ways, (text) => {
        if (text === UNSET) return unknown;
        const isEmpty = text === '' && colon === ':';
        return kind === '+' ? (isEmpty ? '' : other) : isEmpty ? other : text;
      });
    }
    if (value === undefined) return undefined;
    const kept = (texts: readonly string[], change: (texts: readonly string[]) => string | undefined): string | undefined => {
      const text = this.texts.together(texts, world.ways, (each) => (each[0] === UNSET ? UNSET : change(each) ?? UNSET));
      return text === UNSET ? undefined : text;
    };
    const cut = /^(##?|%%?)/.exec(rest)?.[0];
    if (cut) {
      const isFront = cut.startsWith('#');
      return kept([value, this.value(rest.slice(cut.length), world, 'pattern')], ([text = '', given = '']) => {
        const pattern = this.pattern(given, cut.length === 2, text.length, isFront ? 0 : 1);
        if (pattern === undefined) return undefined;
        if (isFront) return new RegExp(`^(?:${pattern})([^]*)$`).exec(text)?.[1] ?? text;
        return new RegExp(`^([^]*${cut.length === 2 ? '?' : ''})(?:${pattern})$`).exec(text)?.[1] ?? text;
      });
    }
    if (rest.startsWith('/')) {
      const kind = /^\/[/#%]?/.exec(rest)?.[0] ?? '/';
      const [, from = '', to = ''] = /^((?:\\[^]|[^\\/])*)(?:\/([^]*))?$/.exec(rest.slice(kind.length)) ?? [];
      return kept([value, this.value(from, world, 'pattern'), this.value(to, world)], ([text = '', given = '', other = '']) => {
        const pattern = this.pattern(given, true, text.length, kind === '/#' ? 0 : 1);
        if (pattern === undefined || pattern === '') return pattern === undefined ? undefined : text;
        return text.replace(new RegExp(`${kind === '/#' ? '^' : ''}(?:${pattern})${kind === '/%' ? '$' : ''}`, kind === '//' ? 'g' : ''), () => other);
      });
    }
    const letters = /^(\^\^?|,,?|@[ULu])/.exec(rest)?.[0];
    if (letters) {
      const isLower = letters.startsWith(',') || letters === '@L';
      const change = isLower ? (text: string) => text.toLowerCase() : (text: string) => text.toUpperCase();
      if (letters.length === 2 && letters !== '@u') return this.texts.over(value, `letters${isLower ? 'l' : 'u'}`, change);
      return kept([value], ([text = '']) => `${change(text.slice(0, 1))}${text.slice(1)}`);
    }
    if (rest === '@E') return this.decoded(value, world);
    if (rest === '@Q') return kept([value], ([text = '']) => (isUnknown(text) ? undefined : quoted(text)));
    const part = /^:([^:]*)(?::([^]*))?$/.exec(rest);
    if (!part) return undefined;
    return kept([value, this.value(part[1] ?? '', world), part[2] === undefined ? '' : this.value(part[2], world)], ([text = '', ...numbers]) => {
      if (isUnknown(text)) return undefined;
      const [start = 0, length] = numbers.map((number, i) => (i === 1 && part[2] === undefined ? undefined : Number(number.trim() || 0)));
      if (!Number.isSafeInteger(start) || (length !== undefined && !Number.isSafeInteger(length))) return undefined;
      const tail = text.slice(start);
      return length === undefined ? tail : tail.slice(0, length);
    });
  }

  /** The pattern as a regular expression for a text of so many characters. Nothing when it can't be told or would take long. */
  private pattern(pattern: string, isLongest: boolean, chars: number, openEnds: number): string | undefined {
    const places = pattern.split(live('*')).length - 1 + openEnds;
    const work = Math.max(1, chars) ** places * Math.max(1, pattern.length);
    if (isUnknown(pattern) || work > MAX_PATTERN_WORK) return undefined;
    this.spend(0, work / 10);
    return patternSource(pattern, isLongest);
  }
}

/** What a command comes to where that isn't seen in it as it is written. With `all`, what is seen in it as well. */
export function writtenOut(command: string, around: Surroundings, all = false): CarriedOut {
  const reader = new Reader(around, command.length);
  for (const folder of new Set(around.startsIn)) reader.carryOut(withoutMarks(command), folder, all);
  const found = [...reader.found].flatMap(([cwd, all]) => {
    const commands = [...all];
    return Array.from({ length: Math.ceil(commands.length / COMMANDS_TOGETHER) }, (_, i) =>
      ({ commands: commands.slice(i * COMMANDS_TOGETHER, (i + 1) * COMMANDS_TOGETHER), cwd }));
  });
  return { found, isWhole: !reader.isCut };
}
