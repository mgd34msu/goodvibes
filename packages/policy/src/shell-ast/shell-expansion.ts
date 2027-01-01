/**
 * Goes through a command the way the shell would and writes out the programs it comes to, with the values in the places of the
 * variables: `C="rm -rf /"; eval "$C"` comes to `rm -rf /`. Nothing is run for it. A value is put in where it is known from the
 * command itself or its surroundings. Behind a branch a value that differs stands for each of those it can be (`possible-values.ts`),
 * and they are told apart where it matters which one it is; whatever can't be known stays an ordinary word.
 */
import { posix } from 'node:path';
import { ARGUMENTS, Answer, Answers, LEFT_FOR_THE_END, type Heard } from './walk-dependencies.ts';
import { DoneWithArguments, aroundArguments, holdsWith, isEscaped, isReadTheSame, withAnyArguments, type ForArguments } from './argument-abstraction.ts';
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
import { DoneBefore } from './walk-memo.ts';
import { NamesSet } from './assigned-names.ts';
import { MOST_ITEMS_APART, OneForSeveral, isSameList, isSameButNames, isSameStart, isSameVariable } from './state-merging.ts';
import { ONE_NAME_RE, canDecide, countAskedFor, hasMarks, isOfArguments, partsOfList, saidOf } from './option-loops.ts';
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
  ANY_ARGUMENT,
  ANY_NUMBER,
  BETWEEN,
  BREAK,
  EMPTY,
  MADE_OF_ONE,
  MATTERS_RE,
  MOST_TRIED,
  NotForAny,
  PLACES_RE,
  PossibleTexts,
  UNKNOWN,
  UNKNOWN_WORD,
  UNKNOWN_WORDS,
  UNSET,
  asItem,
  hasArgument,
  hasPlaces,
  isList,
  isLiteral,
  isPartOfAName,
  joined,
  withoutMarks,
  wordsOf,
  type Alike,
  type Group,
} from './possible-values.ts';
import { SHELL_RESERVED_WORDS, decodeAnsiCBody, findAnsiCQuoteClose, findBacktickClose, unescapeBacktickBody } from './quoting.ts';
import { isNumber, partsOfScript, withoutPacked, type End, type ScriptPart } from './script-end.ts';
import { CLASSES, PatternWithLists, ShellPattern, type Around, type PatternList, type PatternPart, type PatternPlace, type PatternSet } from './shell-pattern.ts';
import { printsNothing } from './silent-programs.ts';
import { AUTOSSH_VALUE_FLAG_CHARS, SSH_VALUE_FLAG_CHARS, consumeSshClusteredFlag } from './ssh-recipients.ts';
import { sumIn, type Sum } from './arithmetic.ts';
import { otherReadings, tokenizeShell, type ShellWord } from './word-parser.ts';
import { WRAPPER_SPECS } from './wrapper-specs.ts';
import { IS_ARRAY, NAMES_OF_TEXTS, World, changedBetween, countOf, kindAndSize, kindOnly, namesOf, withoutValue, type Before, type Names, type Otherwise, type Variable } from './shell-state.ts';

export interface Surroundings {
  /** What a variable holds that the command doesn't set itself. */
  readonly variable: (name: string) => string | undefined;
  /** What stands in a script for the shell, when it can be read. */
  readonly script: (path: string) => string | undefined;
  /** Whether a command with these words clearly isn't one that the text is read for. */
  readonly isHarmless: (words: readonly string[], cwd: string) => boolean;
  /** Whether what stands there is one of the computer's own programs, which only its administrator can change. */
  readonly isOfTheSystem: (path: string) => boolean;
  /** The folders it can begin in. */
  readonly startsIn: readonly string[];
  /** Told of the work as it is done, in steps. It can break the reading off with an error. */
  readonly onWork?: ((steps: number) => void) | undefined;
}

export interface WrittenOut {
  /** Few enough to be read as one text. */
  readonly commands: readonly string[];
  readonly cwd: string;
  /** Something in them is given to a program that isn't followed, so that it has to be looked at for the worst it can be. */
  readonly isUnfollowed: boolean;
}

export interface CarriedOut {
  readonly found: readonly WrittenOut[];
  /** Whether nothing of the command itself was left unread. */
  readonly isWhole: boolean;
  /** And nothing of the scripts it runs. */
  readonly areScriptsWhole: boolean;
  /** The folders for which it isn't known what its scripts do whatever arguments they get (`forAnyArguments`), or doesn't hold with these. */
  readonly openForAny: readonly string[];
}

/**
 * How much work a command gets at most beside what it takes to read it once, so that none can hold up the check, however it is
 * nested or goes round. A command that is carried out is one step, and so are this many characters that are gone through. One that
 * has to be checked as a whole afterwards counts for more, each only once.
 */
const MAX_STEPS = 80_000;
/** One that starts a script. What takes longer than that is gone through as a whole, which costs less, and what was done until then is lost. */
const STEPS_FOR_A_SCRIPT = 5_000;
/** What goes round gets half of what is left, but never less than that as long as there is more: what is nested is halved each time. */
const LEAST_FOR_A_PART = 1_000;
/** No script of more characters comes to its end that way, so that isn't tried. */
const LONGEST_IN_STEPS = 100_000;
const CHARS_A_STEP = 200;
/** To find the commands in a text takes longer than to go through it. That is no part of what a command gets at most, as it is done once. */
const CHARS_PARSED_A_STEP = 40;
const STEPS_A_CHECK = 40;
/** None is shorter. */
const CHARS_A_COMMAND = 2;
/** Few enough for one text to be read to its end. */
const COMMANDS_TOGETHER = 200;
/** How deep what calls itself is followed. It was read by then, and what stands behind it is read all the same. */
const MAX_NESTED = 12;
const MAX_NESTED_VALUES = 40;
/** So that neither a text nor what it carries out can use up the stack. */
const MAX_NODE_DEPTH = 1_000;
const MAX_DEPTH = 1_000;
const MIN_NODES = 16_384;
/** As long as a script can be. Of a longer value is kept what matters in it. */
const MAX_VALUE_CHARS = 4 * 1024 * 1024;
/**
 * So many characters can come about in texts and lists that are put together from others, and so many for each one that is written in the
 * command or in a script. Behind that only what matters is kept of such a text: a short command can make one that is larger than the
 * memory. What isn't longer than SHORT_TEXT isn't counted. The scripts of a whole system don't come to a tenth of it.
 */
const MOST_PUT_TOGETHER = 1_000_000;
const PUT_TOGETHER_A_CHAR = 4;
const SHORT_TEXT = 1_000;
/** An entry of a list takes as much beside its text. */
const CHARS_AN_ITEM = 20;
/** From so many characters at once it is told what matters in them. */
const CHARS_AT_A_TIME = 1_000_000;
/** So many texts of which only that was kept can stand in another one. */
const MOST_GISTS = 4;
/** How often a loop goes round whose end can't be told. */
const MAX_ROUNDS = 4;
/** How often a command is gone through as a whole while something new comes of it, and with how much work. */
const MOST_ROUNDS_AT_ONCE = 16;
const MOST_STEPS_AT_ONCE = 400_000;
/** What still becomes more after so many of them is only followed by the words in it. */
const ROUNDS_WITH_FEW = 4;
const ROUNDS_FOR_A_SCRIPT = 2;
/** So many ways out of a loop are kept apart before they are brought together. */
const MAX_LEFT = 64;
/** So many different things to do at the end are kept apart by the way that leads to them. */
const MAX_AT_END = 8;
/** From so much work on it is kept what came of each part. A short command is done before that is worth it. */
const KEPT_FROM = 1_000;
/** Where a command is gone through as a whole, what it puts into a file is kept as it is up to so many characters. */
const LONG_FILE = 4_096;

const UNKNOWN_SOURCE = '${__gv_unknown__}';
const UNKNOWN_FOLDER = `/${UNKNOWN_WORD}`.repeat(8);
/** These characters without quotes are more than themselves. In a text they stand as a mark then. */
const LIVE = '*?[]~';
/** With these it is the other way round: in a pattern they can be more than themselves, and in quotes a mark stands for them there. */
const QUOTED_IN_PATTERNS = '-!^()|+@';
const QUOTED_IN_PATTERNS_RE = /[-!^()|+@]/g;
const MARKED = `${LIVE}${QUOTED_IN_PATTERNS}`;
const LIVE_FROM = 0xe010;
const LIVE_TILDE = String.fromCharCode(LIVE_FROM + LIVE.indexOf('~'));
const MARKS_RE = /[\uE000-\uE01F]/g;
const live = (char: string): string => String.fromCharCode(LIVE_FROM + MARKED.indexOf(char));
/** Without one, a pattern stands for nothing but itself, and is looked for as it is, however long it is. */
const HAS_WILDCARDS_RE = new RegExp(`[\\uE000-\\uE00F${live('*')}${live('?')}${live('[')}]`);
const UNKNOWN_RE = /[\uE000\uE001]/g;
const isUnknown = (text: string): boolean => text.includes(UNKNOWN) || text.includes(UNKNOWN_WORDS);

/** A text as the shell would read it as a command. */
const asSource = (text: string): string => text.replace(MARKS_RE, (mark) => MARKED[mark.charCodeAt(0) - LIVE_FROM] ?? UNKNOWN_SOURCE);
/** A text by itself. What isn't known stays marked. */
const plain = (text: string): string => text.replace(/[\uE010-\uE01F]/g, (mark) => MARKED[mark.charCodeAt(0) - LIVE_FROM] ?? '');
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
/** The same as those in `IN_FRONT`, but the plain reading of a command doesn't know them and says nothing of what they start. */
const IN_FRONT_UNSEEN = new Set([
  'arch', 'bundle', 'catchsegv', 'dbus-run-session', 'direnv', 'fakeroot', 'faketime', 'hyperfine', 'mise', 'perf', 'pipenv', 'poetry', 'proxychains', 'proxychains4',
  'rlwrap', 'systemd-inhibit', 'torsocks', 'toybox', 'tsocks', 'uv', 'uwsm-app', 'valgrind', 'xvfb-run',
]);
/** They start a program with what they found around them. */
const IN_FRONT = new Set([
  ...IN_FRONT_UNSEEN,
  'sudo', 'doas', 'env', 'nice', 'ionice', 'timeout', 'time', 'stdbuf', 'chrt', 'taskset', 'strace', 'ltrace', 'unbuffer', 'script', 'flock', 'watch', 'parallel',
  'busybox', 'systemd-run', 'caffeinate', 'runuser', 'su', 'firejail', 'bwrap', 'proot', 'unshare', 'setpriv', 'find', 'fd',
]);
/** They start a program elsewhere, with other folders and variables. */
const ELSEWHERE = new Set(['docker', 'podman', 'nerdctl', 'kubectl', 'oc', 'lxc', 'incus', 'chroot', 'arch-chroot', 'nsenter', 'machinectl', 'distrobox', 'toolbox', 'docker-compose', 'adb']);
/** What stands behind their `-c` or `-S` is carried out. */
const GIVES_A_SHELL = new Set(['su', 'runuser', 'sg', 'flock', 'script', 'env']);
const ONLY_IN_A_SHELL = new Set(['eval', 'source', '.']);
const CARRIES_OUT_TEXT = new Set([...SHELLS, ...REMOTE_SHELLS, ...ONLY_IN_A_SHELL, 'xargs']);
const DECLARES = new Set(['export', 'declare', 'typeset', 'local', 'readonly']);
/** What stands behind these is read in another way than behind a program that nothing is known about. */
const OWN_WAYS = new Set([
  ...IN_FRONT, ...ELSEWHERE, ...CARRIES_OUT_TEXT, ...DECLARES,
  'command', 'builtin', 'exec', 'nohup', 'setsid', 'trap', 'alias', 'unset', 'set', 'shift', 'read', 'mapfile', 'readarray', 'cd', 'pushd', 'popd', 'which', 'type',
]);
const HAS_ITS_OWN_WAY_RE = new RegExp(`(?<![\\w./-])(?:${[...OWN_WAYS].map((name) => name.replaceAll('.', '\\.')).join('|')})(?![\\w./-])`);
/** Nothing can be written there, whatever is in it. */
const IS_A_FOLDER_RE = /(?:^|\/)\.{0,2}$/;
/** A path where a program stands can be a script. */
const RUNS_A_PATH_RE = /(?:^|[;&|(\n])[^\S\n]*[^\s;&|]*\//;
/** So many variables, functions and files are looked at for what can come of a text. */
const MOST_LOOKED_AT = 256;
/** These make a text of something that can't be seen in it, and here a name goes on in what can be several things. */
const MAKES_TEXT_RE = /base64|\$\{!/;
const NAME_GOES_ON_RE = /\$\{?\w*[\uE100-\uEFFF]/;
/** What stands behind it holds for what comes later. */
const SETS_RE = /(?:^|[\s\uE002;&|("'])(?:[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=|(?:set|read|cd|pushd|for|mapfile|readarray|export|declare|local|typeset|readonly|printf)[\s\uE002]|popd(?![\w./-]))/;
const PRINTS_RE = /(?:^|[\s\uE002;&|("'/])(?:echo|printf|xargs|which|type|pwd|dirname|basename)(?=$|[\s\uE002;&|)"'])/;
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
/** Where that writes counts as one place, wherever it stands. */
const BY_TEE = {};
/** Their arguments are looked into for what they do to variables, files or what comes behind them. */
const LOOK_INTO_ARGUMENTS = new Set([
  ...REMOTE_SHELLS, 'trap', 'alias', 'unalias', 'unset', 'enable', 'disable', 'shopt', 'shift', 'read', 'mapfile', 'readarray', 'base64', 'xargs', 'tee', 'umask', 'ulimit', 'kill', 'cmp',
]);
/** What these come to follows from what they are given to read. */
const LOOK_INTO_INPUT = new Set(['base64', 'xargs']);
/** These start what stands behind their own options. */
const STARTS_THE_REST_RE = /^(?:command|builtin|exec|nohup|setsid)$/;
/** What stands behind their first argument is none of their options. */
const OPTIONS_IN_FRONT_RE = /^(?:command|builtin|exec|nohup|setsid|echo|printf|set)$/;
/** They tell nothing but whether something is so, or end something, and with an option as well. */
const TELLS_WHETHER_RE = /^(?:\[|test|expr|:|true|false|exit|return|break|continue)$/;
/** Of what these print something is known. */
const PRINTS_WHAT_IS_KNOWN_RE = /^(?:echo|printf|cat|basename|dirname|which|type|base64|shopt|umask|ulimit)$/;
/** Whether a program does the same when a word that was a name is an option. */
function isSameWithOption(program: string, option: string): boolean {
  if (!isGoneThrough(program) || TELLS_WHETHER_RE.test(program)) return true;
  if (program === 'echo') return !/^-[neE]+$/.test(option);
  return QUIET.has(program) && !PRINTS_WHAT_IS_KNOWN_RE.test(program) && printsNothing(program, [option]) === printsNothing(program, ['x']);
}
/** What every program gets, and none works on. */
const ONLY_SAYS_WHERE = new Set(['PATH', 'PWD', 'OLDPWD']);
/** An address, and a letter of any other alphabet: neither can come to a folder or to an option. */
const NAMES_NO_FOLDER_RE = /^(?:https?|mailto):[^\s'"`$\\;|<>(){}]*$|[^\0-\x7F\uE000-\uF8FF]/gi;
/** Whether something is known about a program of that name, so that it is another matter than one that nothing is known about. */
function isGoneThrough(given: string): boolean {
  const name = given.toLowerCase();
  return LOOK_INTO_ARGUMENTS.has(name) || QUIET.has(name) || OWN_WAYS.has(name) || CARRIES_OUT_INPUT.has(name) || LEAVES.has(name)
    || Object.hasOwn(DOES_IT_ITSELF, name) || Object.hasOwn(WRAPPER_SPECS, name) || printsNothing(name, ['x']);
}
/** The inside of `((…))`, which comes as the words of a command. */
const isSum = ([first = '', second = '']: readonly string[]): boolean =>
  /^(?:\d+|[$\w]+(?:\+\+|--)|(?:\+\+|--|!)[$\w]+)$/.test(first) || /^[-+*/%=!<>&|^]?=$/.test(second);
/** The ones that delete don't read what they are given there either, and what a shell reads is carried out by itself. */
const readsNoCommands = (words: readonly string[]): boolean => NAMES_THAT_MATTER.includes(words[0] ?? '') || QUIET.has(words[0] ?? '') || isSum(words);
/** What carries out what it is given to read, by itself or as a shell for somebody or somewhere else. */
const CARRIES_OUT_INPUT = new Set([
  ...SHELLS, ...REMOTE_SHELLS, 'csh', 'tcsh', 'rbash', 'su', 'script', 'parallel', 'chroot', 'arch-chroot', 'nsenter', 'unshare', 'machinectl', 'distrobox', 'toolbox', 'firejail', 'proot',
  'at', 'batch', 'crontab', 'newgrp', 'login', 'sg', 'nix-shell', 'tmux', 'screen', 'expect', 'gdb', 'make', 'ed', 'ex', 'vi', 'vim', 'nvim', 'mysql', 'mariadb', 'psql', 'sqlite3',
  'python', 'python2', 'python3', 'pypy', 'pypy3', 'perl', 'ruby', 'php', 'lua', 'luajit', 'node', 'nodejs', 'bun', 'deno', 'tsx', 'ts-node', 'awk', 'gawk', 'mawk', 'nawk',
  'osascript', 'pwsh', 'powershell', 'tclsh', 'wish', 'r', 'rscript', 'julia', 'groovy', 'elixir', 'erl', 'guile', 'racket', 'swift',
]);
const AS_A_SHELL_RE = /^(?:-[a-zA-Z]*[si]|--shell|--login)$/;
const STARTS_ITSELF_RE = /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/;
const NAME_RE = /^[A-Za-z_]\w*$/;
/** So many words of a script's arguments stand beside each other before they are taken for any number of them. */
const MOST_IN_A_ROW = 4;
const ARGUMENTS_RE = new RegExp(`${ANY_ARGUMENT}(?:part)?`, 'g');
/** `NAME=value`, where the name has nothing of an argument in it. */
const SET_WITH_ONE_RE = new RegExp(`^(?!\\w*${ANY_ARGUMENT})[A-Za-z_]\\w*=`);
/** A variable, or one entry of it. */
const ENTRY_RE = /^([A-Za-z_]\w*)(?:\[([^]+)\])?$/;
/** bash follows so many names in a row that each stand for the next one. */
const MOST_REFERENCES = 8;
const HAS_REFERENCES_RE = /\b(?:local|declare|typeset)\s+-\w*n/;
/** While a function has a variable of its own with that name, the one outside of all functions is kept under this one. */
const outsideOf = (name: string): string => `__gv_outside_${name}`;

/** What a name goes on to when its variable stands for that. Itself: it ends there. Nothing: it leads nowhere. */
function goesOnTo(from: string, standsFor: string): string {
  if (standsFor === UNSET || standsFor === '') return from;
  if (isUnknown(standsFor)) return UNKNOWN;
  const place = ENTRY_RE.exec(from)?.[2];
  if (place === undefined) return standsFor;
  // An entry has no entries itself.
  return NAME_RE.test(standsFor) ? `${standsFor}[${place}]` : '';
}
/** What is known of a variable when it is set, beside its value. */
interface Setting {
  readonly isAdded?: boolean | undefined;
  readonly isExported?: boolean | undefined;
  readonly letters?: Variable['letters'];
  /** It is a new one of the function, whatever has that name outside of it. */
  readonly isNew?: boolean | undefined;
  /** It is set, or declared, as an array: `NAME[place]=…`, `declare -a NAME`. */
  readonly isArray?: boolean | undefined;
}
const NO_ITEMS: ReadonlyMap<string, string> = new Map<string, string>();
const orNothing = (text: string): string | undefined => (text === UNSET ? undefined : text);
/** Whether what is declared with it in a function is only there for the function. */
const canBeOwn = (kind: string, world: World): boolean => kind !== 'export' && kind !== 'readonly' && world.outer !== undefined;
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
const TOKENS_RE = /[\uE100-\uEFFF][\uF000-\uF7FF]|'[^']*'|"[^"`\\$]*(?:(?:\\[^]|\$\w|\$\{\w+\})[^"`\\$]*)*"|\\[^\n]|\$\w+|\$\{\w+\}|[^'"\\$\uE100-\uEFFF]+|[^]/g;
const QUOTED_RE = /'[^']*'|"[^"\\]*(?:\\[^][^"\\]*)*"|\\[^]/g;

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

/** Whether it makes a difference to the never-run list what the place comes to. */
type Matters = (mark: string) => boolean;

/** An answer, and the names it depends on. */
interface FoundOut<T> {
  readonly result: T;
  readonly names?: Names;
  /** The same for a command that is gone through as a whole. */
  readonly heard?: Heard;
}
/** Where what is printed goes anyway, and where what is written can't be read again. */
const IS_STDOUT_RE = /^\/(?:dev\/(?:stdout|fd\/1)|proc\/self\/fd\/1)$/;
const KEEPS_NOTHING_RE = /^\/(?:dev\/(?:null|stderr|tty|fd\/2)|proc\/self\/fd\/2)$/;
/** A part of a loop that hasn't read a line of its input yet. */
const NOTHING_READ = { hasRead: false, hasInputEnded: false, canInputHaveEnded: false } as const;
/** A word of `[ … ]` as it is written: an argument, or signs that no shell changes. */
const COMPARED_RE = /^(?:[\w./:,+%@=!\]-]+|"[\w./:,+%@=!\] -]*"|'[^'\\]*'|\$[\d#]|\$\{(?:\d+|#)\}|"\w*(?:\$[\d#]|\$\{(?:\d+|#)\})")$/;
/** It isn't only about texts. */
const ASKS_MORE_RE = /^["']?-(?![nz]?["']?$)/;
/** So many arguments, and as often, a loop is gone round just as the shell does. */
const MOST_IN_TURN = 64;
/** Whether it isn't just one text that is known. */
const isUnsettled = (text: string): boolean => hasPlaces(text) || hasMarks(text);
interface Turn {
  readonly world: World;
  /** What stands behind it in the same round isn't carried out, and with `isOver` no further round. */
  readonly isLeft: boolean;
  readonly isOver: boolean;
}
/** For the body of a function that has no variables of its own yet. */
const NONE_BEFORE: ReadonlyMap<string, Before> = new Map();
/** In front of the number of a function that is called, to tell it from a text. */
const CALL = '\0call\0';

/** Puts the parts of a word together. Without `separators` it stays one word. */
class Words {
  private readonly done: string[] = [];
  private open: string | undefined;
  /** How many `"$@"` and the like were put in. */
  lists = 0;
  /** How many characters all of it has by now. */
  chars = 0;

  constructor(private readonly texts: PossibleTexts, private readonly separators: string | undefined) {}

  /** A piece in quotes, or as it is written: it is a word, whatever a place in it comes to. */
  add(text: string): void {
    this.chars += text.length;
    this.open = (this.open ?? '') + (text === '' || hasPlaces(text) ? `${EMPTY}${text}` : text);
  }

  private next(): void {
    const { open } = this;
    if (open !== undefined) this.done.push(...isList(open) ? this.texts.entriesOf(open) : [open.replaceAll(EMPTY, '')]);
    this.open = undefined;
  }

  /** What there is by now of the present word becomes another text. */
  change(open: (text: string) => string): void {
    if (this.open !== undefined) this.open = open(this.open);
  }

  /** Whole words, as `joined` writes them. */
  addWords(text: string): void {
    this.chars += text.length;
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
const PUTS_IN_RE = /^[^%\\]*(?:(?:%%|%s|\\[^xuU0-7c])[^%\\]*)*$/;

/** What `printf` makes of it. It ends early where that comes to more than so many characters. */
function withFormat(format: string, args: readonly string[], most: number, areAny = false): string {
  if (areAny && (format.includes(MADE_OF_ONE) || isEscaped(format))) throw new NotForAny();
  let out = '';
  let at = 0;
  do {
    const from = at;
    let end = 0;
    for (const match of format.matchAll(CONVERSION_RE)) {
      if (out.length > most) return out;
      out += decoded(format.slice(end, match.index));
      end = match.index + match[0].length;
      const [whole, precision, kind] = match;
      if (whole === '%%') { out += '%'; continue; }
      if (kind === undefined) { out += UNKNOWN; continue; }
      const arg = args[at] ?? '';
      at += 1;
      if (areAny && hasArgument(arg) && (precision !== undefined || !'sqb'.includes(kind) || (kind === 'b' && isEscaped(arg)))) throw new NotForAny();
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
  } while (at < args.length && out.length <= most);
  return out;
}

/** A value that is put into a pattern without quotes: its wildcards count, and a `\` in it holds. */
const asPattern = (value: string): string => (/[\\*?[\]]/.test(value) ? value.replace(/\\([^])|[*?[\]]/g, (all, escaped: string | undefined) => {
  if (escaped === undefined) return live(all);
  return QUOTED_IN_PATTERNS.includes(escaped) ? live(escaped) : escaped;
}) : value);
/** The same in quotes: none of its signs is more than itself. */
const asQuotedPattern = (value: string): string => value.replace(QUOTED_IN_PATTERNS_RE, live);
/** `[:…:]`, `[=…=]` or `[.….]` in brackets. No name of a class is longer than that. */
const NAMED_IN_SET_RE = new RegExp(`${live('[')}(?:([:=])([^\\]${live(']')}]{0,60}?)\\1|(\\.)([^]{1,60}?)\\.)${live(']')}`, 'y');
/** Behind a bracket that is never closed. */
const OPEN_SET_RE = new RegExp(`${live('*')}|${live('[')}[:.=]`);
/** What begins a list of patterns in front of a bracket. Only with a setting of bash (`extglob`), and not in every shell. */
const LISTS: Readonly<Record<string, PatternList['kind'] | undefined>> = { [live('?')]: '?', [live('*')]: '*', '+': '+', '@': '@', '!': '!' };
const BEGINS_LIST_RE = new RegExp(`[${live('?')}${live('*')}+@!]\\(`);
function hasLists(pattern: string): boolean {
  const from = pattern.search(BEGINS_LIST_RE);
  return from >= 0 && pattern.includes(')', from);
}
/** So deep they are read within each other. */
const MOST_LISTS_WITHIN = 32;
/** Under this name stands whether that setting is on: `1` or `0`. */
const EXTENDED = '__gv_extglob__';
/** The folders that `pushd` put aside, the last one first, each in its line. */
const PILE = '__gv_folders__';
/** It is there when a variable with something big in it can be handed on to the programs that are started. */
const HANDS_ON = '__gv_hands_on__';
const MOST_PILED = 9;
const below = (pile: string): string => pile.slice(pile.indexOf('\n') + 1);

/**
 * What stands in brackets, read from behind the first one on, and where it ends. Nothing when no bracket closes it, `unknown` when it
 * can't be told. `isOdd`: bash finds the end of it in more than one way.
 */
function setIn(pattern: string, from: number): { readonly place: PatternSet; readonly end: number; readonly isOdd: boolean } | 'unknown' | undefined {
  const isNot = /[!^]/.test(pattern[from] ?? '');
  const first = isNot ? from + 1 : from;
  const ranges: number[] = [];
  const classes: RegExp[] = [];
  let at = first;
  let isOdd = false;
  const named = (): RegExpExecArray | null => {
    NAMED_IN_SET_RE.lastIndex = at;
    return NAMED_IN_SET_RE.exec(pattern);
  };
  const next = (): number | undefined => {
    const [whole, , , dot, name = ''] = named() ?? [];
    if (whole !== undefined) {
      at += whole.length;
      // As the end of a range a class doesn't mean anything, and bash looks for the last bracket in more than one way then.
      return dot !== undefined && [...name].length === 1 ? name.codePointAt(0) : undefined;
    }
    const code = pattern.codePointAt(at) ?? 0;
    // It begins like a name and is none.
    isOdd ||= pattern[at] === live('[') && /[:.=]/.test(pattern[at + 1] ?? '');
    at += code > 0xffff ? 2 : 1;
    return code > 0xffff ? code : plain(String.fromCharCode(code)).charCodeAt(0);
  };
  while (at < pattern.length) {
    if (pattern[at] === live(']') && at > first) return { place: { isNot, ranges, classes }, end: at, isOdd: isOdd || (isNot && pattern[first] === live(']')) };
    const [whole, kind, name = ''] = named() ?? [];
    if (whole !== undefined && kind !== undefined) {
      const known = kind === ':' && Object.hasOwn(CLASSES, plain(name)) ? CLASSES[plain(name)] : undefined;
      if (known) classes.push(known);
      else if (kind === '=' && [...name].length === 1) ranges.push(name.codePointAt(0)!, name.codePointAt(0)!);
      at += whole.length;
      continue;
    }
    const start = next();
    let end = start;
    if (pattern[at] === '-' && at + 1 < pattern.length && pattern[at + 1] !== live(']')) {
      at += 1;
      end = next();
    }
    if (start === undefined || end === undefined) return 'unknown';
    ranges.push(start, end);
  }
  return undefined;
}

/** A pattern of the shell, read. Nothing when it can't be told. */
function shellPattern(pattern: string): ShellPattern | undefined {
  if (isUnknown(pattern)) return undefined;
  let places: PatternPlace[] = [];
  const pieces = [places];
  const lastClose = pattern.lastIndexOf(live(']'));
  // Before bash 5 replaces something, it counts how many characters the pattern stands for, and counts these wrongly.
  let canBeMissed = false;
  const isOddWhenOpen = OPEN_SET_RE.test(pattern);
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i]!;
    const set = char === live('[') && i < lastClose ? setIn(pattern, i + 1) : undefined;
    if (set === 'unknown') return undefined;
    if (char === live('[')) canBeMissed ||= set ? set.isOdd : pieces.length === 1 && isOddWhenOpen;
    if (set) {
      places.push(set.place);
      i = set.end;
    } else if (char === live('*')) pieces.push((places = []));
    else if (char === live('?')) places.push('any');
    else {
      const code = pattern.codePointAt(i)!;
      places.push(code > 0xffff ? code : plain(char).charCodeAt(0));
      if (code > 0xffff) i += 1;
    }
  }
  return new ShellPattern(pieces, canBeMissed);
}

/** The same where lists of patterns count (`extglob`). */
function patternWithLists(pattern: string): PatternWithLists | undefined {
  if (isUnknown(pattern)) return undefined;
  const lastClose = pattern.lastIndexOf(live(']'));
  let at = 0;
  let canBeMissed = false;
  const read = (within: number): PatternPart[] | undefined => {
    const parts: PatternPart[] = [];
    // Other brackets in a list belong to it.
    let open = 0;
    while (at < pattern.length) {
      const char = pattern[at]!;
      const kind = pattern[at + 1] === '(' ? LISTS[char] : undefined;
      const set = char === live('[') && at < lastClose ? setIn(pattern, at + 1) : undefined;
      if (within > 0 && open === 0 && (char === ')' || char === '|')) return parts;
      if (kind) {
        if (within >= MOST_LISTS_WITHIN) return undefined;
        at += 1;
        const options: PatternPart[][] = [];
        do {
          at += 1;
          const option = read(within + 1);
          if (!option || at >= pattern.length) return undefined;
          options.push(option);
        } while (pattern[at] === '|');
        at += 1;
        parts.push({ kind, options });
      } else if (set === 'unknown' || (char === live('[') && !set && within > 0)) return undefined;
      else if (set) {
        canBeMissed ||= set.isOdd;
        parts.push(set.place);
        at = set.end + 1;
      } else {
        if (char === live('[')) canBeMissed = true;
        if (within > 0 && (char === '(' || char === ')')) open += char === '(' ? 1 : -1;
        const code = pattern.codePointAt(at)!;
        parts.push(char === live('*') ? '*' : char === live('?') ? 'any' : code > 0xffff ? code : plain(char).charCodeAt(0));
        at += code > 0xffff ? 2 : 1;
      }
    }
    return parts;
  };
  const parts = read(0);
  return parts && new PatternWithLists(parts, canBeMissed);
}

/** In what is put in for a pattern, newer versions of bash put in for `&` what was found. */
const withFound = (other: string, found: string): string => other.replaceAll('&', () => found);
/** The same where it comes out of a value: a `\` in front of it holds there. */
const withFoundAndEscapes = (other: string, found: string): string => other.replace(/\\[\\&]|&/g, (each) => each[1] ?? found);

/** Where the pattern in `${X/…/…}` ends: at the first `/` that isn't written in quotes or in something that is put in. */
function endOfPattern(raw: string, from: number): number {
  let isQuoted = false;
  for (let i = from; i < raw.length; i += 1) {
    const char = raw[i]!;
    if (char === '\\') i += 1;
    else if (char === '"') isQuoted = !isQuoted;
    else if (char === "'" && !isQuoted) i = (raw.indexOf("'", i + 1) + 1 || raw.length + 1) - 1;
    else if (char === '/' && !isQuoted) return i;
    else if (char === '`' || (char === '$' && /[({]/.test(raw[i + 1] ?? ''))) {
      const close = char === '`' ? findBacktickClose(raw, i + 1) : raw[i + 1] === '(' ? findDollarParenClose(raw, i + 1) : findParamExpansionClose(raw, i + 1, isQuoted);
      if (close > i) i = close;
    }
  }
  return raw.length;
}

/**
 * A long text with every four of its lines that follow each other once, or of its words when it hardly has lines. One that is put
 * together mostly has the same ones again and again. What was left out between two others isn't known any more.
 */
function eachOnce(text: string): string {
  const separator = ['\n', BREAK, ' '].find((char) => text.split(char).length > text.length / SHORT_TEXT);
  if (separator === undefined) return text;
  const pieces = text.split(separator);
  const numbers = new Map<string | number, number>();
  const numberOf = (it: string | number): number => {
    const known = numbers.get(it) ?? numbers.size + 1;
    if (known > numbers.size) numbers.set(it, known);
    return known;
  };
  const together = (one: number, other: number): number => one * 2 ** 26 + other;
  const seen = new Set<number>();
  const out: string[] = [];
  let done = 0;
  const upTo = (i: number): void => {
    const from = Math.max(done, i - 3);
    if (from > done) out.push(separator === BREAK ? UNKNOWN_WORDS : UNKNOWN);
    for (done = from; done <= i; done += 1) out.push(pieces[done]!);
  };
  // The last piece, and the last two pairs of them.
  let [last, pair, before] = [0, 0, 0];
  for (const [i, piece] of pieces.entries()) {
    const number = numberOf(piece);
    const next = numberOf(together(last, number));
    const four = together(before, next);
    if (!seen.has(four)) upTo(i);
    seen.add(four);
    [last, before, pair] = [number, pair, next];
  }
  if (done < pieces.length) upTo(pieces.length - 1);
  return out.join(separator);
}

/** The texts that were read as commands: they are the same however they are gone through. */
type Parsed = Map<string, ReturnType<typeof parseCommandASTBounded>>;

function hasWord(node: ShellNode, wanted: ReadonlySet<string>): boolean {
  switch (node.kind) {
    case 'command': return node.words.some(({ value }) => wanted.has(value));
    case 'pipeline': return node.commands.some((each) => hasWord(each, wanted));
    case 'list': return node.items.some((each) => hasWord(each.node, wanted));
    case 'compound': return node.body.some((each) => hasWord(each, wanted));
    default: return hasWord(node.body, wanted);
  }
}

let bigFolders: { readonly home: string; readonly pattern: RegExp } | undefined;
/** Finds the home folder and those above it, and what one of these begins with. */
function bigFoldersFor(home: string): RegExp {
  if (bigFolders?.home !== home) {
    const oneOf = (texts: readonly string[]): string => `(?:${texts.map((text) => text.replace(/[.*+?^${}()|[\]\\/-]/g, '\\$&')).join('|')})`;
    const names = ['home', 'Users', 'root', ...home.split('/').filter(Boolean)];
    const beginnings = ['/home', home].flatMap((path) => Array.from(path, (_, i) => path.slice(0, i + 1))).filter((path) => /[^/]$/.test(path));
    bigFolders = { home, pattern: new RegExp(`(?:^|[\\s;&|(/])${oneOf(names)}(?:/[*.]*)?(?:$|[\\s;&|)])|^${oneOf(beginnings)}$`) };
  }
  return bigFolders.pattern;
}

class Reader {
  /** The commands that a value has come into, or that stand before what can't be read, by the folder they run in. */
  readonly found = new Map<string, Set<string>>();
  readonly unfollowed = new Map<string, Set<string>>();
  /** Something was left out that wasn't read before. */
  isCut = false;
  protected readonly texts = new PossibleTexts(this);
  protected done = new DoneBefore(this.texts, this);
  protected steps = 0;
  private limit: number;
  /** How much more it gets for the scripts that are carried out, or how much less. */
  private forScripts = 0;
  /** How many characters were put together so far, and how many can be. */
  protected putTogetherSoFar = 0;
  private mostPutTogether: number;
  /** What is kept of a text there was no room for. */
  private readonly gists = new Map<string, string>();
  /** What is being carried out, and how often within itself. */
  private readonly open = new Map<string | ShellNode, number>();
  /** What was broken off once. It is gone through only once from then on. */
  private readonly endless = new Set<string | ShellNode>();
  /** The texts of scripts that are there already. */
  private readonly scripts = new Set<string | ShellNode>();
  private readonly partsOfScripts = new Map<string, readonly ScriptPart[]>();
  /** Something can have been done that lets a script go on behind an `exit` or an `exec`. */
  private goesOnBehindEnds = false;
  private namesKsh = false;
  nested = 0;
  isLimited = false;
  private depth = 0;
  private nestedValues = 0;
  /** Greater than 0 while a text is carried out that came from a value. */
  inValue = 0;
  /** How many values were put in, and how many before the present command. */
  puts = 0;
  /** The places of entries that are just worked out. */
  private readonly openPlaces = new Set<string>();
  private putsBefore = 0;
  tries = 1;
  private piped = 0;
  private readonly bodies: ShellNode[] = [];
  /** The numbers of functions that are read-only, and by which number they had before. */
  private readonly keptBodies = new Set<string>();
  private readonly keptNumbers = new Map<string, string>();
  /** Somewhere a function has names that stand for others. */
  private hasReferences = false;
  /** Where the ways of an `if` met, by what it asked. */
  private readonly askedBefore = new Map<string, number>();
  /** The arguments aren't everywhere those from the beginning any more. */
  private hasOtherArgs = false;
  private readonly bodyNumbers = new WeakMap<ShellNode, string>();
  private readonly sameBodies = new Map<string, string>();
  private readonly longTexts = new Map<string, number>();
  private readonly numbers = new WeakMap<object, number>();
  private lastNumber = 0;
  /** The loops looked through already for a word that ends them. */
  private readonly canBeLeft = new WeakMap<ShellNode, boolean>();
  private readonly sums = new WeakMap<SubshellNode, Sum | undefined>();
  private readonly hasLists = new WeakMap<ReadonlyMap<string, string>, boolean>();
  private readonly harmlessWords = new Map<string, boolean>();
  /** What places come to when they are read with the variables of that moment. */
  private readonly readPlaces = new Map<string, FoundOut<string>>();
  private readonly leads = new Map<string, FoundOut<boolean>>();
  private readonly written = new WeakMap<ShellNode, string>();
  private readonly scriptTexts = new Map<string, string | undefined>();

  protected readonly used = new Set<string>();
  private readonly namesSet = new NamesSet();
  /** How often something came to what names can mean everywhere. What was found out before that has to be found out again. */
  protected changes = 0;
  protected startFolder = '/';
  /** The command itself. */
  private given = '';
  /** It is read for whatever arguments its scripts get. What depends on one of these is noted there, or breaks the reading off. */
  protected withArguments: DoneWithArguments | undefined;
  private readonly anyNumber = new Map<string, string>();

  readonly bigFolders: RegExp;

  constructor(protected readonly around: Surroundings, private readonly parsed: Parsed, length: number, mostSteps = MAX_STEPS) {
    this.limit = mostSteps + length / CHARS_A_COMMAND;
    this.mostPutTogether = MOST_PUT_TOGETHER + length * PUT_TOGETHER_A_CHAR;
    this.bigFolders = bigFoldersFor(around.variable('HOME') ?? '');
  }

  /** The whole command, as it begins in that folder. */
  carryOut(command: string, folder: string, all: boolean): void {
    this.startFolder = folder;
    this.steps = 0;
    this.done = new DoneBefore(this.texts, this);
    this.withEnd(this.text(command, new World(this.done.asked), all));
    this.isCut ||= this.isSpent || this.texts.isCut;
  }

  /** The same for whatever arguments its scripts get. Nothing where that depends on them. */
  carryOutForAny(command: string, folder: string, all: boolean): FoundForAny | undefined {
    const withArguments = new DoneWithArguments();
    this.withArguments = withArguments;
    this.given = command;
    this.texts.hasAnyArguments = true;
    try {
      this.carryOut(command, folder, all);
    } catch (err) {
      if (err instanceof NotForAny) return undefined;
      throw err;
    }
    const { started, scripts, asked, written, isCut, isReadAsWords, optionOf } = withArguments;
    const { functions, aliases } = this.done.asked;
    const names = new Set([...functions.given, ...aliases.given]);
    return { found: this.found, unfollowed: this.unfollowed, started, scripts, asked, written, isCut, isReadAsWords, optionOf, names };
  }

  /** Carries it out, unless that was done with the same around it: then what came of it is known. */
  protected once(it: ShellNode | string, world: World, run: (start: World) => World): World {
    if (this.steps < KEPT_FROM) return run(world);
    const { hasRead, hasInputEnded, canInputHaveEnded } = world;
    const after = this.done.carryOut(it, Object.assign(world.copy(), NOTHING_READ), MAX_NESTED, (start) => {
      // How it was reached makes no difference to what can come of it, so its own possibilities are counted for themselves.
      const { tries } = this;
      this.tries = 1;
      const end = run(start);
      this.tries = tries;
      return end;
    });
    if (after.hasRead) return after;
    // It read nothing, or not in each of the ways through it.
    after.hasRead = hasRead;
    after.hasInputEnded = hasInputEnded && !after.canInputHaveEnded;
    after.canInputHaveEnded ||= canInputHaveEnded;
    return after;
  }

  get isAsAWhole(): boolean {
    return false;
  }

  get hasScripts(): boolean {
    return this.scripts.size > 0;
  }

  get namesSoFar(): number {
    return this.used.size + this.done.asked.variables.given.size;
  }

  /** What a function, a variable, a file or a program is called by later, and what is read in its own way behind it. */
  isName(text: string): boolean {
    return HAS_ITS_OWN_WAY_RE.test(text) || this.isCalled(text);
  }

  hasOwnWay(word: string): boolean {
    let [from, to] = [0, word.length];
    while (from < to && ';&|(){}!'.includes(word[from]!)) from += 1;
    while (to > from && ';&|(){}'.includes(word[to - 1]!)) to -= 1;
    return OWN_WAYS.has(programOf(word.slice(from, to)));
  }

  isCalled(text: string): boolean {
    return this.used.has(text) || (/^\/[^\s\uE000-\uF8FF]+$/.test(text) && !this.isOfAny(text) && this.scriptIn(text, '/') !== undefined);
  }

  isStarted(name: string): boolean {
    const { functions, aliases, files } = this.done.asked;
    return functions.given.has(name) || aliases.given.has(name) || (name.includes('/') && !this.isOfAny(name) && (files.given.has(name) || this.scriptIn(name, '/') !== undefined));
  }

  isValue(name: string): boolean {
    return /^(?:\d|[@*])$/.test(name) || this.done.asked.variables.given.has(name) || this.isSetOutside(name);
  }

  /** The names that a text can ask for: whoever puts one of them together means that one. */
  private noteNames(text: string): void {
    for (const [, variable, body] of text.matchAll(/\$\{?[!#]?(\w+)|(?:^|[\s;&|(])([\w-]+)[ \t]*\(\)/g)) this.used.add(variable ?? body ?? '');
  }

  /**
   * How much is known by now that the whole command is read by, beside its names. None of it is ever forgotten, so with the same number it
   * is the same.
   */
  protected get knownInGeneral(): number {
    return Number(this.goesOnBehindEnds) + Number(this.namesKsh) + Number(this.hasReferences) + Number(this.hasOtherArgs) + Number(this.namesSet.canBeAny)
      + this.scripts.size + this.endless.size + this.keptBodies.size + this.texts.gists.size;
  }

  /** For whoever wants to know one of them. */
  protected argsOf(world: World): World['args'] {
    this.done.asked.variables.onAsk?.(ARGUMENTS);
    return world.args;
  }

  /** Whether something in it is an argument that can be any, or was made of one. */
  protected isOfAny(text: string | undefined): boolean {
    return this.withArguments !== undefined && text !== undefined && this.texts.any(text, 'an argument', hasArgument);
  }

  /** For where another argument could make a difference. */
  private notOfAny(...texts: ReadonlyArray<string | undefined>): void {
    if (this.withArguments && texts.some((text) => this.isOfAny(text))) throw new NotForAny();
  }

  /** Whether it is nothing but arguments as they were given. */
  private isAnyAlone(arg: string): boolean {
    const words = this.texts.wordsIn(arg);
    return words !== undefined && [...words].every((word) => word === ANY_ARGUMENT);
  }

  /** Whether there is a piece in it that was made of an argument. */
  private isOfOne(text: string): boolean {
    return this.withArguments !== undefined && this.texts.any(text, 'made of one', (piece) => piece.includes(MADE_OF_ONE));
  }

  /** What another argument could have made of it: nothing, or any piece of that text. */
  private pieceOf(text: string): string {
    this.withArguments?.cut(text);
    return this.texts.anyOf(['', MADE_OF_ONE, ...isUnknown(text) ? [`${UNKNOWN}${MADE_OF_ONE}`] : []]);
  }

  /** An argument with blanks in it comes to any number of words, and with other separators than blanks to any number of its pieces. */
  private splitUp(text: string, world: World, isWhole = false): string {
    if (!this.isOfAny(text)) return text;
    const separators = this.separators(world);
    const between = /[\w@%+=:,./-]/.exec(separators)?.[0];
    if (between === undefined) {
      return !separators.includes(' ') ? text
        : this.texts.mapped(text, world.ways, (each) => joined((isWhole ? wordsOf(each) : [each]).flatMap((word) => word.split(/\s+/)).map((word) => this.wordsOfOne(word))), true);
    }
    const some = this.texts.anyOf(['', MADE_OF_ONE, `${MADE_OF_ONE}${between}${MADE_OF_ONE}`]);
    const split = (each: string): string => {
      if (!hasArgument(each)) return each;
      this.withArguments?.cut(each);
      return each.replace(ARGUMENTS_RE, some);
    };
    return this.texts.mapped(text, world.ways, (each) => (isWhole ? joined(wordsOf(each).map(split)) : split(each)), isWhole);
  }

  /** What a word with an argument in it comes to when that can have blanks in it. */
  private wordsOfOne(word: string): string {
    if (!hasArgument(word)) return word;
    const ones: readonly string[] = word.match(ARGUMENTS_RE) ?? [];
    const number = this.anyNumberOf(ones.includes(MADE_OF_ONE) ? MADE_OF_ONE : ANY_ARGUMENT);
    if (word === ones[0]) return number;
    const [front = '', back = ''] = [word.split(ARGUMENTS_RE)[0], word.split(ARGUMENTS_RE).at(-1)];
    return this.texts.either(this.texts.meeting(), [word, joined([`${front}${ones[0] ?? ''}`, number, `${ones.at(-1) ?? ''}${back}`])], true);
  }

  /** Any number of words like that one. */
  private anyNumberOf(word: string): string {
    const own = word === ANY_ARGUMENT ? word : MADE_OF_ONE;
    const known = this.anyNumber.get(own) ?? this.texts.either(this.texts.meeting(), ['', own, joined([own, own])], true);
    this.anyNumber.set(own, known);
    return known;
  }

  /** The arguments of a script, with any number of them where the word for it stands. */
  private argsFor(args: readonly string[]): readonly string[] {
    return this.withArguments ? args.map((arg) => (arg === ANY_NUMBER ? this.anyNumberOf(ANY_ARGUMENT) : arg)) : args;
  }

  /** Many of them in a row stand for any number. */
  private withoutRows(words: string[]): string[] {
    if (!this.withArguments) return words;
    const out: string[] = [];
    for (let from = 0; from < words.length;) {
      const word = words[from]!;
      let to = from + 1;
      while (hasArgument(word) && words[to] === word) to += 1;
      out.push(...to - from > MOST_IN_A_ROW ? [this.anyNumberOf(word)] : words.slice(from, to));
      from = to;
    }
    return out;
  }

  /** From here on the words of a list have no place any more: any number of arguments stands before them. */
  private anyNumberFrom(list: readonly string[]): number {
    return this.withArguments ? list.findIndex((word) => isList(word) && this.isOfAny(word)) : -1;
  }

  /** The word that can stand anywhere in a list like that. Which one it is depends on their number, so none beside them may be one that matters. */
  private anyWordOf(list: readonly string[]): string {
    const words = this.texts.wordsIn(joined(list));
    if (!words || words.size > ALL_TRIED) throw new NotForAny();
    const others = [...words].filter((word) => !hasArgument(word));
    // Of one list that stands for several nobody knows the order anyway.
    const isOfSeveral = list.length === 1 && ![...this.anyNumber.values()].some((mark) => list[0]?.includes(mark));
    if (others.some((word) => /^(?:\.\.?\/)+\w/.test(word) || (!isOfSeveral && !this.texts.isOfNothing(word)))) throw new NotForAny();
    return isOfSeveral ? this.texts.wide(['', ...words], false, 'worst') : this.texts.anyOf(['', ...words]);
  }

  /** What is left of such a list when words were taken from its front, as many as there were or fewer. */
  private restOf(list: readonly string[]): string[] {
    if (this.anyWordOf(list) === '') return [];
    // Only the arguments among them are kept.
    if ([...this.texts.wordsIn(joined(list)) ?? []].some((word) => word !== '' && !hasArgument(word) && !this.texts.isOfNothing(word))) throw new NotForAny();
    return [this.anyNumberOf(list.every((word) => this.isAnyAlone(word)) ? ANY_ARGUMENT : MADE_OF_ONE)];
  }

  /** Writes down that something is started under that name. */
  private canBeStarted(name: string, world: World): void {
    if (!this.withArguments || !this.isOfAny(name)) return;
    for (const folder of this.texts.textsOf(this.known(this.get(world, 'PWD') ?? UNKNOWN), world.ways)) {
      for (const each of this.texts.textsOf(name, world.ways)) for (const word of wordsOf(each)) {
        if (!hasArgument(word)) continue;
        this.withArguments.start(word, folder);
        this.withArguments.look(word, folder);
      }
    }
  }

  /** Whether an argument stands where that program can take it for an option. */
  private takesForOption(base: string, args: readonly string[]): boolean {
    for (const [i, arg] of args.entries()) {
      if (this.texts.any(arg, 'begins with an argument', (piece) => wordsOf(piece).some((word) => word.startsWith(ANY_ARGUMENT)))) return true;
      if (arg === '--') return false;
      const isNoOption = !hasPlaces(arg) && !isUnknown(arg) && !arg.startsWith('-') && !args[i - 1]?.startsWith('-');
      if (isNoOption && (OPTIONS_IN_FRONT_RE.test(base) || SHELLS.has(base))) return false;
    }
    return false;
  }

  /** Breaks it off where a program looks into arguments that can be any. */
  private lookedInto(name: string, base: string, args: readonly string[], world: World): void {
    if (!this.withArguments) return;
    this.canBeStarted(name, world);
    if (LOOK_INTO_INPUT.has(base)) this.notOfAny(world.input);
    if (!args.some((arg) => this.isOfAny(arg))) return;
    if (this.takesForOption(base, args)) for (const each of this.texts.wordsIn(name) ?? ['rm']) this.withArguments.optionOf.add(programOf(each));
    // It can part its lines at any sign.
    if ((base === 'mapfile' || base === 'readarray') && args.some((arg) => hasPlaces(arg) || /^-\w*d/.test(arg))) this.notOfAny(world.input);
    if (LOOK_INTO_ARGUMENTS.has(base) || (/^[ef]?grep$/.test(base) && args.some((arg) => this.isOfOne(arg)))) throw new NotForAny();
    // A piece of one can be an option that has the others read otherwise.
    if (base === 'echo' && args.some((arg) => this.isOfOne(arg)) && args.some((arg) => this.texts.any(arg, 'escape', (piece) => piece.includes('\\')))) throw new NotForAny();
    // With nothing but options it gives on what it reads.
    if (base === 'cat' && world.input !== undefined) throw new NotForAny();
    // An option in front is left out, and what stands behind it is the program.
    if (STARTS_THE_REST_RE.test(base) && !(base === 'command' && /^-[pvV]*[vV]/.test(args[0] ?? ''))) {
      const from = args.findIndex((arg) => hasArgument(arg) || hasPlaces(arg) || !arg.startsWith('-'));
      if (this.isOfAny(args[from]) && !args.slice(from).every((arg) => this.isAnyAlone(arg))) throw new NotForAny();
    }
    if (base === 'set' && (this.isOfAny(args[0]) || hasPlaces(args[0] ?? '') || (args[0] !== '--' && /^[-+]/.test(args[0] ?? '')))) throw new NotForAny();
  }

  /** Something that is asked again and again while nothing changes. */
  protected foundOut<T>(answers: Map<string, FoundOut<T>>, key: string, world: World, find: () => T): T {
    const known = answers.get(key);
    if (known && (known.names || !this.done.isListening)) {
      if (known.names) this.done.hear(known.names, world);
      return known.result;
    }
    const answer = this.done.isListening ? this.done.listening(world.copy(), find) : { result: find() };
    answers.set(key, answer);
    return answer.result;
  }

  spend(steps: number, chars = 0): void {
    const work = steps + chars / CHARS_A_STEP;
    this.steps += work;
    this.around.onWork?.(work);
  }

  /** For a list that is copied. */
  private spendOnItems(count = 0): void {
    this.spend(0, count * 10);
  }

  protected forChild(world: World): World {
    this.spendOnItems(world.variables.size);
    return world.onlyExported();
  }

  get isSpent(): boolean {
    return this.steps > this.limit + this.forScripts;
  }

  /** Whether there is room for so many characters more in a text, which has `whole` with them. */
  private hasRoomFor(more: number, whole = more): boolean {
    if (whole <= SHORT_TEXT) return true;
    if (this.putTogetherSoFar + more > this.mostPutTogether) return false;
    this.putTogetherSoFar += more;
    return true;
  }

  /** `more` of them are new: all but those of the longest one, when nothing else is said. */
  protected putTogether(parts: readonly string[], between = '', more?: number): string {
    let chars = 0;
    let longest = 0;
    for (const { length } of parts) {
      chars += length + between.length;
      longest = Math.max(longest, length);
    }
    return this.hasRoomFor(more ?? chars - longest, chars) ? this.withFewGists(parts.join(between)) : this.gistOf(parts, between);
  }

  /** What matters in the text that these come to. Where in it that stands isn't known any more. */
  private gistOf(parts: readonly string[], between = ''): string {
    let text = '';
    for (const [i, part] of parts.entries()) {
      text += `${i > 0 ? this.gist(between) : ''}${this.gist(part)}`;
      if (text.length > CHARS_AT_A_TIME) text = this.gist(text);
    }
    return this.gist(text);
  }

  private gist(text: string): string {
    if (text.length <= SHORT_TEXT && this.gistsIn(text) <= MOST_GISTS) return text;
    const known = this.gists.get(text);
    if (known !== undefined) return known;
    this.spend(0, text.length);
    const isOfWords = isList(text) || text.includes(BREAK);
    const gist = this.texts.wide([isOfWords ? UNKNOWN_WORDS : UNKNOWN, eachOnce(text)], isOfWords, 'worst');
    for (const [place] of gist.matchAll(PLACES_RE)) this.texts.gists.add(place);
    this.gists.set(text, gist);
    return gist;
  }

  private gistsIn(text: string): number {
    const { gists } = this.texts;
    return gists.size > 0 && hasPlaces(text) ? (text.match(PLACES_RE) ?? []).filter((place) => gists.has(place)).length : 0;
  }

  /** With each of them there are more ways to read it. */
  private withFewGists(text: string): string {
    return this.gistsIn(text) > MOST_GISTS ? this.gist(text) : text;
  }

  /** The same for a list of these words. */
  private gistOfWords(words: readonly string[]): string {
    return this.gistOf(words.map(asItem), BREAK);
  }

  /** What an array has in it when it is made from these. */
  private itemsOf(values: readonly string[]): Map<string, string> {
    return this.hasRoomFor(values.length * CHARS_AN_ITEM) ? new Map(values.map((value, i) => [String(i), value])) : new Map([['0', this.gistOfWords(values)]]);
  }

  /** What was printed by now, with what is printed behind it. */
  withMore(printed: string, more: string): string {
    if (printed === '') return more;
    if (!this.hasRoomFor(more.length, printed.length + more.length)) return this.gistOf([printed, more]);
    return this.gistsIn(more) > 0 ? this.withFewGists(printed + more) : printed + more;
  }

  /** What takes more than half of the work that is left is broken off there, so that what stands behind it is still read. */
  private isEndless(it: string | ShellNode, run: () => void): boolean {
    const { limit } = this;
    this.limit = Math.min(limit, Math.max((this.steps + limit - this.forScripts) / 2, this.steps + LEAST_FOR_A_PART - this.forScripts));
    run();
    if (this.isSpent) {
      this.endless.add(it);
      // With the few steps that a script gets it was only long perhaps.
      this.isCut ||= this.forScripts < 0;
    }
    this.limit = limit;
    return this.endless.has(it);
  }

  /** Carries out a text or a function, which can do the same with itself. */
  private within(it: string | ShellNode, world: World, run: () => World): World {
    const times = this.open.get(it) ?? 0;
    let after: World | undefined;
    if (times < (this.endless.has(it) ? 1 : MAX_NESTED)) {
      this.open.set(it, times + 1);
      this.nested += 1;
      if (times === 0) after = run();
      else if (this.isEndless(it, () => { after = run(); })) after = undefined;
      this.nested -= 1;
      this.open.set(it, times);
    } else this.isLimited = true;
    return after ?? this.say(world, undefined);
  }

  /** Carries a text out. Gives back how things stand after it. */
  text(given: string, world: World, isFromValue: boolean): World {
    const text = isFromValue ? this.texts.closed(given) : given;
    return hasPlaces(text) ? this.inPieces(this.known(text), world, isFromValue) : this.textAsItIs(text, world, isFromValue);
  }

  private parse(source: string): ReturnType<typeof parseCommandASTBounded> {
    this.around.onWork?.(source.length / CHARS_PARSED_A_STEP);
    const parsed = parseCommandASTBounded(source, { maxDepth: MAX_NODE_DEPTH, maxNodes: Math.max(MIN_NODES, source.length), readsWhatRuns: true });
    this.parsed.set(source, parsed);
    return parsed;
  }

  private textAsItIs(text: string, world: World, isFromValue: boolean): World {
    this.spend(0, text.length);
    if (this.isSpent) return world;
    if (this.isOfAny(text) && !isReadTheSame(text)) throw new NotForAny();
    const source = asSource(text);
    const itself = isFromValue ? STARTS_ITSELF_RE.exec(source)?.[0] : undefined;
    if (itself !== undefined) this.keep(itself, UNKNOWN_FOLDER);
    if (itself !== undefined || !source.trim()) return world;
    if (text !== this.given && this.isOfAny(source)) {
      this.withArguments?.readAsCommands(source, (mark) => this.isOfAny(mark) || this.texts.any(mark, 'quotes', (piece) => /["'`\\]/.test(piece)));
    }
    const parsed = this.parsed.get(source) ?? this.parse(source);
    this.namesKsh ||= source.includes('ksh');
    this.hasReferences ||= HAS_REFERENCES_RE.test(source);
    const { texts: others, isCut } = otherReadings(source, parsed, this.namesKsh);
    if (isCut) {
      this.isCut = true;
      // Where nothing else has to wait for it, more is tried.
      this.around.onWork?.(Infinity);
    }
    if (others.length === 0) return this.inOneReading(source, parsed, world, isFromValue);
    if (this.scripts.has(source)) for (const other of others) this.scripts.add(other);
    return this.branches(world, [
      (inside) => this.inOneReading(source, parsed, inside, isFromValue),
      ...others.map((other) => (inside: World) => this.textAsItIs(other, inside, isFromValue)),
    ]);
  }

  private inOneReading(source: string, parsed: ReturnType<typeof parseCommandASTBounded>, world: World, isFromValue: boolean): World {
    if (!parsed.ok && parsed.reason !== 'truncated' && !this.scripts.has(source)) this.isCut = true;
    const node = parsed.ok ? parsed.ast : parsed.runs;
    if (!node) return world;
    this.noteNames(source);
    this.namesSet.add(source);
    const isNew = isFromValue || !parsed.ok;
    return this.once(isNew ? `\0new\0${source}` : source, world, (start) => this.within(source, start, () => {
      if (isNew) this.inValue += 1;
      const after = this.scripts.has(source) ? this.upToItsEnd(source, node, start) : this.all(node, start);
      if (isNew) this.inValue -= 1;
      return after;
    }));
  }

  /** What stands behind the end of a script isn't carried out. */
  private upToItsEnd(script: string, node: ShellNode, start: World): World {
    const parts = this.partsOfScripts.get(script) ?? partsOfScript(node);
    this.partsOfScripts.set(script, parts);
    let world = start;
    for (const { node: each, end } of parts) {
      world = this.all(each, world);
      if (end && this.isOver(end, world)) break;
    }
    return world;
  }

  /** Whether the script ends there for certain: with a function of that name, or without the command of the shell, it goes on. */
  private isOver({ name, word, isBehindOthers }: End, world: World): boolean {
    if (isBehindOthers || this.goesOnBehindEnds || world.functions.get(name) !== undefined || world.aliases.get(name) !== undefined) return false;
    if (word === undefined || (name === 'exit' && isNumber(word))) return true;
    const [first = '', ...others] = this.words(word, world);
    if (this.isOfAny(first)) return false;
    const texts = [...this.texts.textsOf(first, world.ways)].map((text) => text.replaceAll(EMPTY, ''));
    if (name === 'exec') return texts.every((text) => /^[^-\uE000-\uF8FF]/.test(text));
    const canBeNothing = !word.startsWith('"');
    return others.length === 0 && texts.every((text) => /^-?\d{1,18}$/.test(text) || (text === '' && canBeNothing));
  }

  /** What was left for the end with `trap`. */
  protected withEnd(world: World): World {
    if (world.atEnd.length === 0) return world;
    const after = world.copy();
    after.atEnd = [];
    return world.atEnd.reduce((before, each) => this.text(each, before, true), after);
  }

  // Where ways part and meet

  /** Each of them from how things stand now, and then what holds after whichever it was. */
  protected branches(start: World, runs: ReadonlyArray<(inside: World) => World>): World {
    const ends = runs.map((run) => run(Object.assign(start.copy(), { printed: '' })));
    return this.behind(start, this.meet(this.texts.meeting(), ends, start));
  }

  private behind(start: World, after: World): World {
    after.printed = this.withMore(start.printed, after.printed);
    return after;
  }

  /** What differs after the ways of a meeting stands for each of them from here on. */
  protected meet(meeting: number, ends: readonly World[], start: World): World {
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
      const all = [...new Set(ends.flatMap(({ atEnd }) => atEnd))];
      after.atEnd = all.length > MAX_AT_END ? this.texts.eachOnce(ends.map(({ atEnd }) => atEnd))
        : all.map((action) => this.texts.either(meeting, ends.map(({ atEnd }) => (atEnd.includes(action) ? action : ''))));
    }
    return after;
  }

  private meetVariable(meeting: number, name: string, each: ReadonlyArray<Variable | undefined>, start: World): Variable | undefined {
    const known = each.find((variable) => variable !== undefined);
    if (!known) return undefined;
    const outside = each.includes(undefined) ? this.outside(start, name) : undefined;
    const onlyStandsFor = (variable: Variable | undefined): boolean => variable?.standsFor !== undefined && variable.items.size === 0;
    const items = each.map((variable) => (onlyStandsFor(variable) ? new Map([['0', '']]) : variable?.items ?? new Map([['0', outside ?? UNSET]])));
    const merged = new Map<string, string>();
    for (const place of new Set(items.flatMap((own) => [...own.keys()]))) {
      const texts = items.map((own) => own.get(place));
      const isOfWords = texts.some((text) => text === undefined || isList(text));
      merged.set(place, this.texts.either(meeting, texts.map((text) => (text === undefined ? '' : isOfWords ? asItem(text) : text)), isOfWords));
    }
    // One that is missing in some of the ways leaves its place empty there.
    if (!items.some((own) => this.isListed(own))) this.hasLists.set(merged, false);
    return {
      items: merged,
      isExported: each.some((variable) => (variable ? variable.isExported : outside !== undefined)),
      letters: known.letters,
      standsFor: each.every((variable) => variable?.standsFor === undefined) ? undefined : this.texts.either(meeting, each.map((variable) => variable?.standsFor ?? UNSET)),
      kind: each.every((variable) => variable?.kind === known.kind) ? known.kind : this.texts.either(meeting, each.map((variable) => variable?.kind ?? '')),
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
    // What stands within an option is one of its forms, not another one for each of all others.
    let formsIn = ({ option }: Group): number => this.texts.waysOf(option);
    const formsOf = (groups: readonly Group[]): number => groups.reduce((sum, group) => sum + formsIn(group), 0);
    let taken = tries * formsOf(all) > ALL_TRIED ? this.texts.wanted(all, alike) : all;
    let forms = formsOf(taken);
    if (tries * forms > MOST_TRIED) {
      const counts = new Map(taken.map((group) => [group, this.texts.waysUnder(group.option, this.texts.narrowed(world.ways, text, at, group.ways), MOST_TRIED)]));
      formsIn = (group) => counts.get(group) ?? 1;
      forms = formsOf(taken);
    }
    const most = tries * forms > ALL_TRIED && matters(text.slice(at, at + 2)) ? MOST_TRIED : ALL_TRIED;
    if (tries * taken.length > most) {
      this.isCut ||= most === MOST_TRIED;
      taken = taken.slice(0, Math.max(1, Math.floor(most / tries)));
      forms = formsOf(taken);
    }
    const { meeting, count } = this.texts.meetingAt(text, at);
    const ends: World[] = [];
    let some = world;
    for (const group of taken) {
      const { option, ways } = group;
      const inside = Object.assign(world.copy(), { printed: '', ways: this.texts.narrowed(world.ways, text, at, ways) });
      this.tries = tries * forms / formsIn(group);
      this.spend(1, text.length);
      some = then(put(option), inside);
      for (const way of ways) ends[way] = some;
    }
    this.tries = tries;
    // The ways that weren't gone through, and those that can't lead here, are like any other.
    return this.behind(world, this.meet(meeting, Array.from({ length: count }, (_, way) => ends[way] ?? some), world));
  }

  /** Goes on with a text in which nothing is open any more. */
  private settled(given: string, world: World, then: (text: string, inside: World) => World, matters: Matters, alike?: Alike): World {
    let text = given;
    // Of very many ways to put it together only the different texts count, whatever goes together with them.
    const isTooMuch = (): boolean => this.texts.isMany(text, MOST_TRIED / this.tries);
    for (const kept of this.texts.lessAndLess) if (isTooMuch()) text = this.texts.wide([text], isList(text), kept);
    if (isTooMuch()) text = this.texts.eachInFront(text) ?? text;
    const go = (next: string, inside: World): World => {
      const at = this.texts.placeIn(next);
      return at < 0 ? then(next, inside) : this.each(next, at, inside, go, matters, alike);
    };
    return go(text, world);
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
      let at = this.decidingPlace(text);
      if (at >= 0 && this.tries * this.texts.waysOf(text) > MOST_TRIED && (this.isAsAWhole || this.tries * this.texts.meetingAt(text, at).count > MOST_TRIED)) {
        // Of what comes in too many ways only that is told apart which is part of something that is never run.
        text = this.texts.reduced(this.texts.under(text, world.ways), 'worst');
        if (this.isAsAWhole && this.tries * this.texts.waysOf(text) > MOST_TRIED) text = this.texts.wide([text], false, 'worst');
        at = this.decidingPlace(text);
      }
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
    // In very many ways: it isn't there, or it is one of the others.
    if (this.tries * this.texts.waysOf(text) > ALL_TRIED) return this.branches(world, [(inside) => then(undefined, inside), (inside) => then(this.known(text), inside)]);
    return this.each(text, this.texts.placeIn(text), world, (next, inside) => this.ifThere(next, inside, then), () => true);
  }

  private known(text: string, instead = UNKNOWN): string {
    return hasPlaces(text) ? this.texts.over(text, `known${instead}`, (piece) => piece.replaceAll(UNSET, instead)) : text;
  }

  protected plain(text: string): string {
    return hasPlaces(text) ? this.texts.over(text, 'plain', plain) : plain(text);
  }

  private textOf(words: readonly string[]): string {
    return this.putTogether(words.map((word) => asText(this.texts, word)), ' ');
  }

  /** An argument that can be an option or any number of words. Until that is told, what stands behind it can't be read. */
  private isOpen(arg: string | undefined): boolean {
    if (arg === undefined || !hasPlaces(arg)) return false;
    return isList(arg) || (this.canBeOption(arg) && !/^--\w[\w-]*=/.test(arg));
  }

  private canBeOption(arg: string): boolean {
    return this.texts.canBegin(arg, 'option', (beginning) => beginning.startsWith('-'));
  }

  /** Goes on with the arguments once it is told what stands at that place. */
  protected cleared(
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
    const key = `${this.changes} ${[variables, functions, aliases, files].map((each) => this.numberOf(each)).join(' ')} ${runsFiles} ${mark} ${text}`;
    return this.foundOut(this.leads, key, world, () => {
      this.spend(0, text.length);
      return this.canOneLeadTo(mark, text, world, runsFiles);
    });
  }

  private canOneLeadTo(mark: string, given: string, world: World, runsFiles: boolean): boolean {
    if (this.isOfAny(mark) || this.isOfAny(given)) return true;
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
          const values = /^\d|^[@*]$/.test(name) ? this.argsOf(world) ?? [] : this.basesOf(world, name).flatMap((each) => [...world.variables.get(each)?.items.values() ?? []]);
          for (const value of values) {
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
  protected all(node: ShellNode, start: World): World {
    if (this.depth >= MAX_DEPTH) {
      this.isCut = true;
      return start;
    }
    this.depth += 1;
    const after = node.kind === 'list' ? this.list(node.items, start) : node.kind === 'pipeline' ? this.pipeline(node.commands, start) : this.one(node, start);
    this.depth -= 1;
    return after;
  }

  protected one(node: Exclude<ShellNode, ListNode | PipelineNode>, start: World): World {
    this.spend(1);
    const world = start.copy();
    if (this.isSpent) return world;
    const { putsBefore } = this;
    this.putsBefore = this.puts;
    const carryOut = (inside: World): World => (node.kind === 'command' ? this.command(node, inside) : this.redirected(node.redirects, inside, (own) => this.group(node, own)));
    const isWorthKeeping = node.kind === 'subshell' || (node.kind === 'compound' && node.keyword !== 'function' && node.body.length > 0);
    const after = isWorthKeeping ? this.once(node, world, carryOut) : carryOut(world);
    this.putsBefore = putsBefore;
    return after;
  }

  private group(node: SubshellNode | BraceGroupNode | CompoundNode, world: World): World {
    if (node.kind === 'compound') return this.compound(node, world);
    if (node.kind === 'brace-group') return this.all(node.body, world);
    const sum = node.isSum ? this.sumIn(node) : undefined;
    if (!sum || sum.starts.some((name) => world.functions.get(name) !== undefined)) return this.child(world, world.copy(), (own) => this.all(node.body, own));
    return this.child(world, world.copy(), (own) => {
      for (const { raw } of sum.doing) this.value(raw, own);
      return own;
    });
  }

  private sumIn(node: SubshellNode): Sum | undefined {
    if (!this.sums.has(node)) this.sums.set(node, sumIn(node.body, (name) => OWN_WAYS.has(name)));
    return this.sums.get(node);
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
      if (i === commands.length - 1) world.printed = this.withMore(start.printed, ended.printed);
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
    after.printed = this.withMore(world.printed, ended.printed);
    if (!ended.isElsewhere) after.files = ended.files;
    return after;
  }

  private compound({ keyword, body, headerWords = [], name, arithmeticHeader }: CompoundNode, world: World): World {
    switch (keyword) {
      case 'function': {
        const [first] = body;
        if (name === undefined || !first) return world;
        this.notOfAny(name);
        const number = this.bodyNumber(first);
        const kept = this.keptFunction(name, world);
        // Not every shell knows functions that are read-only.
        world.functions = world.functions.with(name, kept === undefined ? number : this.texts.either(this.texts.meeting(), [kept, number]));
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
        // Two that ask the same go the same way.
        const question = ends.length === 1 ? this.questionIn(body[0]!, start) : undefined;
        const meeting = this.askedBefore.get(question ?? '') ?? this.texts.meeting();
        if (question !== undefined) this.askedBefore.set(question, meeting);
        return this.behind(world, this.meet(meeting, [...ends, asked], start));
      }
      case 'while':
      case 'until': return this.whileLoop(body, world, keyword === 'until');
      default: return this.forLoop(headerWords, arithmeticHeader === true, body, world);
    }
  }

  /** What a condition asks that only compares texts which are known, or the arguments as they were from the beginning: the answer to that is always the same. */
  private questionIn(condition: ShellNode, world: World): string | undefined {
    const [only, ...more] = condition.kind === 'list' ? condition.items : [{ node: condition, operator: undefined }];
    if (this.isAsAWhole || this.namesSet.canBeAny || !only || more.length > 0 || only.operator === '&') return undefined;
    const { node } = only;
    if (node.kind !== 'command' || node.assignments.length > 0 || node.redirects.length > 0) return undefined;
    const written = node.words.map(({ raw }) => raw);
    const [name = ''] = written;
    if ((name !== '[' && name !== 'test') || !written.slice(1).every((raw) => COMPARED_RE.test(raw))) return undefined;
    if (world.functions.get(name) !== undefined || world.aliases.get(name) !== undefined) return undefined;
    if (!world.args) return this.hasOtherArgs || written.some((raw) => ASKS_MORE_RE.test(raw)) ? undefined : written.join(' ');
    const words = written.flatMap((raw) => (raw.includes('$') ? this.words(raw, world) : [raw]));
    return words.slice(1).some((word) => /[*?[\uE000-\uF8FF]/.test(word) || ASKS_MORE_RE.test(word)) ? undefined : JSON.stringify(words);
  }

  private bodyNumber(body: ShellNode): string {
    const known = this.bodyNumbers.get(body);
    if (known !== undefined) return known;
    // Two that are written the same are the same, wherever they come from and wherever their words stand.
    const written = JSON.stringify(body).replace(/,"at":\d+/g, '');
    this.spend(0, written.length / 4);
    const number = this.sameBodies.get(written) ?? String(this.bodies.push(body) - 1);
    this.sameBodies.set(written, number);
    this.bodyNumbers.set(body, number);
    return number;
  }

  /** `readonly -f NAME`: the function has another number from then on. */
  private keepFunction(name: string, world: World): void {
    const own = world.functions.get(name);
    if (own === undefined) return;
    world.functions = world.functions.with(name, this.texts.mapped(own, world.ways, (number) => {
      const body = this.bodies[Number(number)];
      if (number === UNSET || !body || this.keptBodies.has(number)) return number;
      const kept = this.keptNumbers.get(number) ?? String(this.bodies.push(body) - 1);
      this.keptNumbers.set(number, kept);
      this.keptBodies.add(kept);
      return kept;
    }));
  }

  /** The function of that name as far as it is read-only. Nothing when it isn't. */
  private keptFunction(name: string, world: World): string | undefined {
    const own = this.keptBodies.size > 0 ? world.functions.get(name) : undefined;
    return own === undefined ? undefined : orNothing(this.texts.mapped(own, world.ways, (number) => (this.keptBodies.has(number) ? number : UNSET)));
  }

  /**
   * Goes round a loop as the shell does, for as long as nothing but arguments that are known decides how it goes on. So what a script
   * does with its options is just what it does with these. Nothing when something else decides.
   */
  protected inTurn([condition, body]: readonly ShellNode[], start: World, isUntil: boolean): World | undefined {
    // Where a word stands for any argument, it can go every way.
    if (!condition || !body || this.withArguments || !canDecide(body)) return undefined;
    let world = start;
    let alike = 0;
    for (let turns = 0; turns < MOST_IN_TURN && !this.isSpent; turns += 1) {
      const args = this.argsOf(world);
      if (!args || args.length > MOST_IN_TURN || args.some(isUnsettled)) return undefined;
      const goesOn = this.saidTo(condition, world);
      if (goesOn === undefined) return undefined;
      if (goesOn === isUntil) return world;
      const after = this.turn(body, world, new Set());
      if (!after) return undefined;
      world = after.world;
      // With the same arguments it goes round for ever, or something in it has ended the script.
      if (isSameList(world.args, args)) alike += 1;
      if (after.isOver || alike === MAX_ROUNDS) return world;
    }
    return undefined;
  }

  /** One part of such a round. `set`: the names that got a value in it, and nothing else since then that could give them another. */
  private turn(node: ShellNode, start: World, set: Set<string>): Turn | undefined {
    const goOn = (): Turn => ({ world: this.all(node, start), isLeft: false, isOver: false });
    if (node.kind === 'command') {
      const names = node.assignments.map(({ raw }) => /^[A-Za-z_]\w*(?==)/.exec(raw)?.[0] ?? '');
      const [name, count, ...more] = node.words.map(({ raw }) => raw);
      if (name === undefined) {
        const after = goOn();
        for (const each of names) set.add(each);
        return after;
      }
      if (name !== 'shift') set.clear();
      if (!canDecide(node)) return goOn();
      if (names.length > 0 || node.redirects.length > 0 || start.functions.get(name) !== undefined || start.aliases.get(name) !== undefined) return undefined;
      if (name === 'set') return goOn();
      // What stands behind the loop is looked at as if the script went on there.
      if (name === 'exit' || name === 'return') return { world: start, isLeft: true, isOver: true };
      if (name === 'shift') {
        // Without as many, not every shell leaves them as they are. Where there are none, that makes no difference.
        const left = start.args?.length ?? 0;
        return more.length === 0 && /^\d{1,4}$/.test(count ?? '1') && (left === 0 || Number(count ?? 1) <= left) ? goOn() : undefined;
      }
      return (name === 'break' || name === 'continue') && count === undefined ? { world: start, isLeft: true, isOver: name === 'break' } : undefined;
    }
    if (node.kind === 'list') {
      let now: Turn = { world: start, isLeft: false, isOver: false };
      for (const items of partsOfList(node.items)) {
        const after = this.turnOfPart(items, now.world, set);
        if (!after || after.isLeft) return after;
        now = after;
      }
      return now;
    }
    if (node.kind === 'compound' && node.redirects.length === 0) {
      const taken = node.keyword === 'case' ? this.takenOf(node, start, set) : node.keyword === 'if' ? this.takenOfIf(node, start) : undefined;
      if (taken) return taken.length === 0 ? { world: start, isLeft: false, isOver: false } : this.turn(taken[0]!, start, set);
    }
    if (node.kind === 'brace-group' && node.redirects.length === 0) return this.turn(node.body, start, set);
    set.clear();
    return canDecide(node) ? undefined : goOn();
  }

  /** `… && … || …`, or a single one. */
  private turnOfPart(items: ListNode['items'], start: World, set: Set<string>): Turn | undefined {
    const [first] = items;
    if (items.length === 1 && first && first.operator !== '&') return this.turn(first.node, start, set);
    if (!items.some(({ node }) => canDecide(node))) {
      set.clear();
      return { world: this.list(items, start), isLeft: false, isOver: false };
    }
    let now: Turn = { world: start, isLeft: false, isOver: false };
    let said: boolean | undefined;
    let joint: ListNode['items'][number]['operator'];
    for (const { node, operator } of items) {
      if (operator === '&' || (joint !== undefined && said === undefined)) return undefined;
      const isSkipped = joint !== undefined && said === (joint === '||');
      joint = operator;
      if (isSkipped) continue;
      said = this.saidTo(node, now.world);
      if (said !== undefined) continue;
      const after = this.turn(node, now.world, set);
      if (!after || after.isLeft) return after;
      if (node.kind === 'command' && node.words[0]?.raw === 'shift') said = (now.world.args?.length ?? 0) > 0;
      now = after;
    }
    return now;
  }

  /** The branch of a `case` that is taken, or none. Nothing when that isn't known. */
  private takenOf({ branches, headerWords = [], body }: CompoundNode, world: World, set: ReadonlySet<string>): readonly ShellNode[] | undefined {
    const [asked] = headerWords;
    const name = ONE_NAME_RE.exec(asked?.raw ?? '');
    if (!branches || !asked || !(name ? set.has(name[1] ?? name[2] ?? '') : isOfArguments(asked.raw))) return undefined;
    const text = this.value(asked.raw, world);
    if (isUnsettled(text)) return undefined;
    for (const { from, to, part } of branches) {
      const said = headerWords.slice(from, to).map(({ raw }) => this.isFor(text, raw, world));
      if (said.includes(true)) return part === undefined ? [] : body.slice(part, part + 1);
      if (said.includes(undefined)) return undefined;
    }
    return [];
  }

  /** The same of an `if`. */
  private takenOfIf({ body }: CompoundNode, world: World): readonly ShellNode[] | undefined {
    for (let i = 0; i + 1 < body.length; i += 2) {
      const said = this.saidTo(body[i]!, world);
      if (said !== false) return said && body.slice(i + 1, i + 2);
    }
    return body.length % 2 === 1 ? body.slice(-1) : [];
  }

  /** Whether that pattern stands for the text, in every shell. */
  private isFor(text: string, raw: string, world: World): boolean | undefined {
    if (/[$`~]/.test(raw)) return undefined;
    const pattern = this.value(raw, world, 'pattern');
    if (isUnknown(pattern) || hasPlaces(pattern) || pattern.includes(live('[')) || hasLists(pattern)) return undefined;
    const isWhole = (own: string, of: string): boolean => shellPattern(own)?.endOfStart(of, true) === of.length;
    if (isWhole(pattern, text)) return true;
    // A script can have it that small letters are as good as capital ones.
    return isWhole(pattern.toLowerCase(), text.toLowerCase()) ? undefined : false;
  }

  /** What a condition says that is only about the arguments. */
  private saidTo(node: ShellNode, world: World): boolean | undefined {
    if (node.kind === 'pipeline') {
      const said = node.commands.length === 1 ? this.saidTo(node.commands[0]!, world) : undefined;
      return said === undefined ? undefined : said !== node.negated;
    }
    if (node.kind === 'list') {
      let said: boolean | undefined;
      let joint: ListNode['items'][number]['operator'];
      for (const { node: each, operator } of node.items) {
        if (operator === '&' || (joint !== undefined && joint !== '&&' && joint !== '||')) return undefined;
        if (joint === undefined || said === (joint === '&&')) said = this.saidTo(each, world);
        if (said === undefined) return undefined;
        joint = operator;
      }
      return said;
    }
    const count = countAskedFor(node);
    if (count !== undefined) return isOfArguments(count) ? saidOf([this.value(count, world), '-gt', '0']) : undefined;
    if (node.redirects.length > 0) return undefined;
    if (node.kind === 'compound' && node.keyword === '[[') {
      const raws = (node.headerWords ?? []).map(({ raw }) => raw);
      if (raws.length === 0 || !raws.every(isOfArguments)) return undefined;
      const words = raws.map((raw) => this.value(raw, world));
      if (words.some(isUnsettled)) return undefined;
      const [, sign = '', pattern = ''] = raws;
      if (raws.length !== 3 || !/^(?:=|==|!=)$/.test(sign)) return saidOf(words);
      // In quotes it is no pattern.
      const isSame = /^"[^"]*\$[^"]*"$/.test(pattern) ? words[0] === words[2] : this.isFor(words[0]!, pattern, world);
      return isSame === undefined ? undefined : isSame !== (sign === '!=');
    }
    if (node.kind !== 'command' || node.assignments.length > 0) return undefined;
    const [name = '', ...raws] = node.words.map(({ raw }) => raw);
    if (world.functions.get(name) !== undefined || world.aliases.get(name) !== undefined) return undefined;
    if (raws.length === 0 && (name === ':' || name === 'true')) return true;
    if (!(name === 'test' || (name === '[' && raws.pop() === ']')) || !raws.every(isOfArguments)) return undefined;
    const words = raws.flatMap((raw) => this.words(raw, world));
    return words.some(isUnsettled) ? undefined : saidOf(words);
  }

  protected whileLoop(parts: readonly ShellNode[], start: World, isUntil: boolean): World {
    const [condition, body] = parts;
    if (!condition) return start;
    const inTurn = this.inTurn(parts, start, isUntil);
    if (inTurn) return inTurn;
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
        const asked = this.all(condition, Object.assign(world.copy(), NOTHING_READ));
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
    const items = !isNamed ? ['', ''] : joint?.value === 'in' ? words.flatMap(({ raw }) => this.words(raw, start)) : this.argsOf(start) ?? [UNKNOWN];
    const go = (over: readonly string[], from: World): World => this.rounds(over, body, from, (item, before) => {
      const inside = before.copy();
      if (isNamed) this.setInLoop(inside, name.raw, item.replaceAll(UNKNOWN_WORDS, UNKNOWN));
      return this.all(body, inside);
    });
    // Standing for others, it can't stand for itself or for what isn't a name: the loop ends there.
    const standsFor = isNamed ? this.kindOf(start, name.raw)?.standsFor : undefined;
    if (standsFor !== undefined) this.notOfAny(...items);
    const last = standsFor === undefined ? '' : this.lastReference(start, name.raw);
    const end = standsFor === undefined ? -1 : items.findIndex((item) => item === last || (!hasPlaces(item) && !isUnknown(item) && !ENTRY_RE.test(item)));
    if (end < 0) return go(items, start);
    const ended = (from: World): World => go(items.slice(0, end), from);
    return this.holdsValue(standsFor!) ? this.branches(start, [ended, (inside) => go(items, inside)]) : ended(start);
  }

  /** Goes round once with each of them. */
  protected rounds(items: readonly string[], body: ShellNode, start: World, round: (item: string, before: World) => World): World {
    const canLeave = this.canBeLeft.get(body) ?? hasWord(body, LEAVES);
    this.canBeLeft.set(body, canLeave);
    const left: World[] = [];
    let world = start;
    const roundsFor = (item: string, before: World): World => {
      if (!isList(item)) return round(item, before);
      const all = this.texts.isMany(item) ? this.texts.wordsIn(item) : undefined;
      // Of very many ways to put them together: once with each word that can be in it, or without it.
      if (all) {
        let hasOther = false;
        return [...all].reduce((after, word) => {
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
    let output: { readonly path: string; readonly isAdded: boolean; readonly place: object } | undefined;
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
        if (number === '' || number === '1') output = { path: '', isAdded: false, place: target };
      } else if (op !== '<&' && !op.startsWith('<<')) {
        const path = this.value(target.raw, world);
        const folder = path.startsWith('/') ? '' : this.known(this.get(world, 'PWD') ?? '');
        const whole = folder.includes('/dev') ? this.putTogether([folder, '/', path]) : path;
        if (this.texts.canMatter(whole)) this.note([':'], world, { op, path: whole });
        const own = this.plain(path);
        // Behind `>&` a number is something that is open already.
        const isFile = op !== '>&' || this.texts.any(path, 'a file', (piece) => !/^(?:\d+-?|-)?$/.test(piece) && piece !== UNSET);
        if ((number === '' || number === '1') && !IS_STDOUT_RE.test(own)) output = { path: !isFile || KEEPS_NOTHING_RE.test(own) ? '' : own, isAdded: op.includes('>>'), place: target };
      }
    }
    if (output) Object.assign(world, { printed: '', isHeard: output.path !== '' });
    const after = run(world);
    if (hasInput && !isForGood) { after.input = input; after.inputPath = inputPath; }
    if (!output) return after;
    const { path, isAdded, place } = output;
    if (path) this.write(after, path, after.printed, isAdded, place);
    after.printed = printed;
    after.isHeard = isHeard;
    return after;
  }

  /** What goes into a file at that place of the command: instead of what was in it, or behind that. */
  protected write(world: World, path: string, given: string, isAdded: boolean, _place: object): void {
    const text = isAdded ? this.putTogether([this.known(this.contentOf(path, world) ?? '', ''), given]) : given;
    for (const [own, each] of this.filesAt(path, world)) {
      const old = hasPlaces(path) ? world.files.get(own) : undefined;
      world.files = world.files.with(own, hasPlaces(path) ? this.texts.mapped(path, world.ways, (one) => (one === each ? text : old ?? UNSET)) : text);
    }
  }

  /** The files that can be meant, each with what leads to it. */
  protected filesAt(path: string, world: World): ReadonlyArray<readonly [string, string]> {
    const files = [...this.texts.textsOf(path, world.ways, ALL_TRIED)].filter((each) => !IS_A_FOLDER_RE.test(each)).map((each) => [posix.normalize(each), each] as const);
    for (const [own] of files) {
      this.used.add(own);
      this.withArguments?.write(own);
    }
    return files;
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
    if (wanted === '/dev/null') return '';
    if (wanted === '/dev/stdin' || wanted === '-' || wanted === '/dev/fd/0') return world.input;
    const file = posix.normalize(wanted);
    this.withArguments?.ask(file);
    return world.files.get(file);
  }

  /** Whether a value has come into the present command. */
  private get isPut(): boolean {
    return this.inValue > 0 || this.puts > this.putsBefore;
  }

  private command({ words, assignments, redirects }: CommandNode, world: World): World {
    const [first, ...others] = words;
    if (first && assignments.length === 0 && DECLARES.has(first.value)) return this.declare(first.value, others, world);
    let all = this.withoutRows(words.flatMap(({ raw }) => this.words(raw, world)));
    if (all.length > words.length && !this.hasRoomFor(all.reduce((chars, word) => chars + word.length + CHARS_AN_ITEM, 0))) all = [all[0]!, this.gistOfWords(all.slice(1))];
    const isAlone = words.length === 0;
    const before = new Map<string, Variable | undefined>();
    for (const { raw } of assignments) {
      const name = /^\w+/.exec(raw)?.[0] ?? '';
      for (const each of isAlone ? [] : this.basesOf(world, name)) if (!before.has(each)) before.set(each, world.variables.own(each));
      this.assign(raw, world, isAlone ? {} : { isExported: true });
    }
    const after = this.redirected(redirects, world, (inside) => {
      if (!isAlone) return this.run(all, inside);
      // `$(<file)`
      if (assignments.length === 0 && inside.isHeard) inside.printed = this.withMore(inside.printed, this.known(inside.input ?? ''));
      return inside;
    }, all.length === 1 && all[0] === 'exec');
    if (isAlone || before.size === 0) return after;
    for (const [name, variable] of before) after.put(name, variable);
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
          : this.text(this.putTogether([text, ...args.map((arg) => (hasPlaces(arg) || /[\uE000-\uE01F]/.test(arg) ? this.texts.literal(arg) : quoted(arg)))], ' '), inside, true);
        after.aliases = aliases;
        return after;
      });
    }
    // One of these comes here when it was put together: what stands behind it is a command.
    if (SHELL_RESERVED_WORDS.has(name) && name !== 'time' && args.length > 0) return this.run(args, world);
    const base = name.slice(name.lastIndexOf('/') + 1).toLowerCase();
    this.lookedInto(name, base, args, world);
    if (DECLARES.has(base)) return this.declareWords(base, args, world);
    const again = (next: readonly string[], inside: World): World => this.runNamed(name, next, inside, false);
    switch (base) {
      case 'eval': {
        const text = this.textOf(args[0] === '--' ? args.slice(1) : args);
        if (this.texts.any(text, 'unknown', isUnknown)) this.canSetAny();
        return this.text(text, world, this.isPut);
      }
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
        this.done.asked.variables.onAsk?.(LEFT_FOR_THE_END);
        // Before the next command it can still make a function of that name.
        this.goesOnBehindEnds ||= args.some((arg) => hasPlaces(arg) || /^(?:SIG)?(?:DEBUG|ERR|RETURN)$/i.test(arg));
        if (args.length > 1 && action !== '' && !/^-/.test(action) && !world.atEnd.includes(action)) world.atEnd = [...world.atEnd, action];
        return world;
      }
      case 'alias': {
        for (const [i, given] of args.entries()) {
          const arg = this.plain(given);
          const [whole, alias = ''] = /^([^=]+)=/.exec(arg) ?? [];
          if (isList(given) || hasPlaces(whole ?? arg)) return this.cleared(name, args, i, world, again);
          // In a script not every shell puts it in, and none does on the same line.
          if (whole) world.aliases = world.aliases.with(alias, this.texts.either(this.texts.meeting(), [given.slice(whole.length), UNSET]));
        }
        return world;
      }
      case 'unalias': {
        const open = args.findIndex(hasPlaces);
        if (open >= 0) return this.cleared(name, args, open, world, again);
        for (const arg of args) world.aliases = world.aliases.with(arg, undefined);
        return world;
      }
      case 'unset': {
        const open = args.findIndex(hasPlaces);
        if (open >= 0) return this.cleared(name, args, open, world, again);
        const options = args.filter((each) => each.startsWith('-')).join('');
        for (const arg of args.filter((each) => !each.startsWith('-'))) {
          if (options.includes('f')) world.functions = world.functions.with(arg, this.keptFunction(arg, world));
          else if (options.includes('n')) this.endReference(arg, world, true);
          else if (NAME_RE.test(arg)) {
            const body = options.includes('v') ? undefined : world.functions.get(arg);
            // Where there is no variable of that name it takes away the function.
            const value = body === undefined || world.variables.get(arg)?.items.size === 0 ? UNSET : this.get(world, arg) ?? UNSET;
            if (body !== undefined) world.functions = world.functions.with(arg, orNothing(this.texts.mapped(value, world.ways, (each) => (each === UNSET ? this.keptFunction(arg, world) ?? UNSET : body))));
            this.takeAway(world, this.nameOf(world, arg, true));
          }
        }
        return world;
      }
      case 'enable':
      case 'disable':
      case 'shopt':
        this.goesOnBehindEnds ||= args.some((arg) => hasPlaces(arg) || arg === 'execfail' || (base === 'enable' ? /^-\w*[nfd]/.test(arg) : /^(?:exit|exec)$/.test(arg)));
        if (base === 'shopt' && args.some((arg) => hasPlaces(arg) || isUnknown(arg) || arg === 'extglob')) {
          const given = args.filter((arg) => arg.startsWith('-')).join('');
          const isKnown = !args.some((arg) => hasPlaces(arg) || isUnknown(arg));
          // Asked only whether it is on, nothing changes.
          if (!isKnown || /[su]/.test(given)) this.put(world, EXTENDED, { items: new Map([['0', isKnown ? (given.includes('s') ? '1' : '0') : '']]), isExported: false });
        }
        break;
      case 'set': return this.setOptions(args, world);
      case 'shift': {
        this.hasOtherArgs = true;
        if (hasPlaces(args[0] ?? '')) return this.cleared(name, args, 0, world, again);
        const count = Number(args[0] ?? 1);
        this.spendOnItems(this.argsOf(world)?.length);
        if (world.args) world.args =Number.isSafeInteger(count) ? this.sliced(world.args, count, undefined, world) : undefined;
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
        const items = this.itemsOf(lines.map((line) => (hasPlaces(line) ? this.texts.over(line, 'lines', (piece) => piece.replaceAll('\n', BREAK), true) : line)));
        this.setItems(world, into, items, { isExported: false });
        if (world.input !== undefined) world.input = '';
        this.puts += 1;
        return world;
      }
      case 'return':
      case 'exit':
      case 'break':
      case 'continue': return world;
      case 'cd': this.changeFolder(args, world); return world;
      case 'pushd': this.pushFolder(args, world); return world;
      case 'popd': this.popFolder(world); return world;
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
        return this.say(world, this.putTogether(texts.map((text) => (text === undefined ? `${UNKNOWN}\n` : this.known(text, `${UNKNOWN}\n`)))));
      }
      case 'base64': {
        const { input } = world;
        const isKnown = input !== undefined && args.some((arg) => /^(?:-\w*[dD]\w*|--dec\w*)$/.test(arg));
        const read = (text: string): string => (isUnknown(text) || text.includes(UNSET) ? `${UNKNOWN}\n` : withoutMarks(Buffer.from(text, 'base64').toString()));
        return this.say(world, isKnown ? this.texts.mapped(input, world.ways, read) : undefined);
      }
      case 'which':
      case 'type': return this.say(world, `${asText(this.texts, args.at(-1) ?? '')}\n`);
      case 'pwd': return this.say(world, `${this.known(this.get(world, 'PWD') ?? UNKNOWN)}\n`);
      case 'dirname':
      case 'basename': {
        const path = args[0] === '--' ? args[1] : args.length === 1 ? args[0] : undefined;
        if (path === undefined || this.isOpen(path) || /^-./.test(path)) return this.say(world, undefined);
        return this.say(world, this.texts.mapped(this.known(this.plain(asText(this.texts, path))), world.ways, (each) => {
          const [, folder = '', last = ''] = /^([^]*\/)?([^/]*)\/*$/.exec(each) ?? [];
          if (this.isOfAny(each)) return `${this.pieceOf(each) && MADE_OF_ONE}\n`;
          if (isUnknown(last) || each.includes(UNSET)) return `${UNKNOWN}\n`;
          return `${base === 'basename' ? last || each.slice(0, 1) : folder === '' && last !== '' ? '.' : folder.replace(/\/+$/, '') || (each && '/') || '.'}\n`;
        }));
      }
      case 'tee': {
        const input = world.input === undefined ? `${UNKNOWN}\n` : this.known(world.input);
        this.note([name, ...args], world);
        const isAdded = args.some((arg) => /^(?:-\w*a\w*|--append)$/.test(arg));
        for (const arg of args) {
          if (this.isSpent) break;
          if (!arg.startsWith('-')) this.write(world, this.plain(asText(this.texts, arg)), input, isAdded, BY_TEE);
        }
        return this.say(world, input);
      }
      case 'xargs': return this.xargs(args, world);
      default:
    }
    if (SHELLS.has(base)) return this.shell(args, world);
    if (REMOTE_SHELLS.has(base)) return this.remote(base, args, world);
    const isStarter = IN_FRONT.has(base) || ELSEWHERE.has(base) || Object.hasOwn(WRAPPER_SPECS, base);
    const text = isStarter ? this.textFor(base, args) : undefined;
    const at = isStarter && text === undefined
      ? args.findIndex((arg, i) => this.carriesOutText(arg, base === 'time') || this.isScriptHere(arg, args[i - 1], base, world)) : -1;
    if (isStarter && this.withArguments) {
      if (text !== undefined) this.notOfAny(...args);
      // Each of them can be the program, or the script that it carries out.
      else for (const arg of at >= 0 ? args.slice(0, at + 1) : args) this.canBeStarted(arg, world);
    }
    if (hasPlaces(args[at] ?? '')) return this.cleared(name, args, at, world, again);
    if (!QUIET.has(base)) {
      this.note([name, ...args], world);
      if (text === undefined && (base === 'find' || !(base in DOES_IT_ITSELF))) this.noteUnfollowed([name, ...at < 0 ? args : args.slice(0, at)], world);
    }
    if (text !== undefined) return this.child(world, world.copy(), (inside) => this.text(text, inside, this.isPut));
    if (isStarter) {
      if (at < 0) return printsNothing(name, args) ? world : this.say(world, undefined);
      if (ELSEWHERE.has(base)) return this.elsewhere(world, (inside) => this.run(args.slice(at), inside, false));
      return this.child(world, world.copy(), (inside) => {
        for (const arg of args.slice(0, at)) this.setWritten(inside, asText(this.texts, arg), true);
        const isUnseen = IN_FRONT_UNSEEN.has(base);
        if (isUnseen) this.inValue += 1;
        const after = this.run(args.slice(at), inside, false);
        if (isUnseen) this.inValue -= 1;
        return after;
      });
    }
    if (printsNothing(name, args)) return world;
    if (!name.includes('/')) return this.say(world, undefined);
    return this.withScript(name, world, (script, own) => (!script ? this.say(own, undefined) : this.child(own, this.forChild(own), (inside) => {
      inside.args = this.argsFor(args);
      return this.text(script.text, inside, script.isNew);
    })), args);
  }

  /** The text that such a program has a shell carry out, as in `su -c '…'`. */
  private textFor(program: string, args: readonly string[]): string | undefined {
    const { commandFlags, valueFlags } = WRAPPER_SPECS[program] ?? {};
    if (program === 'watch') {
      let at = 0;
      while (/^-./.test(args[at] ?? '')) {
        if (/^(?:-x|--exec)$/.test(args[at]!)) return undefined;
        at += valueFlags?.has(args[at]!) ? 2 : 1;
      }
      return at < args.length ? this.textOf(args.slice(at)) : undefined;
    }
    if (!commandFlags || !GIVES_A_SHELL.has(program)) return undefined;
    const short = program === 'env' ? /^-[0iv]*S([^]+)?$/ : /^-[aefFlmnopPquvx]*c([^]+)?$/;
    for (const [i, arg] of args.entries()) {
      const isShort = short.exec(arg);
      if (isShort) return isShort[1] ?? args[i + 1];
      const [, option = '', joint] = /^(--[\w-]+)(?:=([^]*))?$/.exec(arg) ?? [];
      if (commandFlags.has(option)) return joint ?? args[i + 1];
      // From here on it can be the program itself with what belongs to it.
      if (program === 'env' && !arg.startsWith('-') && !arg.includes('=')) return undefined;
    }
    return undefined;
  }

  /** What is given to a program that isn't followed is judged by itself, with the values that are put in only there. */
  private noteUnfollowed(words: readonly string[], world: World): void {
    const isOne = (text: string): boolean => /[$`]/.test(text) && this.texts.canMatter(text);
    const input = CARRIES_OUT_INPUT.has(programOf(words[0] ?? '')) && isOne(world.input ?? '') ? this.known(world.input ?? '') : '';
    if (this.isSpent || (input === '' && !words.some(isOne))) return;
    const names = new Set([...`${joined(words)} ${input}`.matchAll(/\$\{?([A-Za-z_]\w*)/g)].map(([, name = '']) => name));
    const values = [...names].flatMap((name) => {
      const value = this.get(world, name);
      return value === undefined ? [] : [`${name}=${this.known(value)}`];
    });
    const parts = [joined(values.length > 0 ? ['env', ...values, ...words] : words), this.known(this.get(world, 'PWD') ?? UNKNOWN), input];
    for (const text of parts.some(hasPlaces) ? this.texts.textsThatMatter(parts.join(BETWEEN), world.ways) : [parts.join(BETWEEN)]) {
      if (this.isSpent) return;
      const [own = '', cwd = '', read = ''] = text.split(BETWEEN);
      const command = `${wordsOf(own).map(writtenWord).join(' ')}${read === '' ? '' : ` <<< ${writtenWord(read.replace(/\n$/, ''), 1)}`}`;
      this.spend(1, command.length);
      this.keep(command, isUnknown(cwd) ? UNKNOWN_FOLDER : cwd, this.unfollowed);
    }
  }

  /** Whether that is a script that a program such as `timeout` starts. */
  private isScriptHere(arg: string, before: string | undefined, program: string, world: World): boolean {
    if (hasPlaces(arg) || !arg.includes('/') || ELSEWHERE.has(program)) return false;
    if ((program === 'find' || program === 'fd') && !/^(?:-exec|-execdir|-ok|-okdir|-x|-X|--exec|--exec-batch)$/.test(before ?? '')) return false;
    const folder = this.known(this.get(world, 'PWD') ?? UNKNOWN);
    return (arg.startsWith('/') || !hasPlaces(folder)) && this.scriptIn(this.plain(arg), folder) !== undefined;
  }

  /** `isShell`: what stands there can also be something that only a shell itself does. */
  private carriesOutText(arg: string, isShell: boolean): boolean {
    const isOne = (word: string): boolean => {
      const own = plain(word);
      return (isShell || !ONLY_IN_A_SHELL.has(own)) && CARRIES_OUT_TEXT.has(own.slice(own.lastIndexOf('/') + 1));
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
    this.notOfAny(name);
    const own = name.slice(name.lastIndexOf('/') + 1);
    // Without a letter it stands for whatever comes first there.
    const found = /[a-z]/i.test(own) ? NAMES_THAT_MATTER.find((each) => shellGlobMatches(own, each)) : undefined;
    if (found) this.puts += 1;
    return found ?? name;
  }

  private decoded(text: string, world: World): string {
    const read = (piece: string): string => {
      if (this.withArguments && isEscaped(piece)) throw new NotForAny();
      return decoded(piece);
    };
    if (!hasPlaces(text)) return read(text);
    const isInPieces = !this.texts.any(text, 'open escape', (piece) => GOES_ON_ESCAPED_RE.test(piece));
    return isInPieces ? this.texts.over(text, 'decoded', read) : this.texts.mapped(text, world.ways, read);
  }

  private formatted(format: string, args: readonly string[], world: World): string {
    let isTooLong = false;
    const text = this.filledIn(format, args, world, (own, values) => {
      const filled = withFormat(own, values, Math.max(SHORT_TEXT, this.mostPutTogether - this.putTogetherSoFar), this.withArguments !== undefined);
      isTooLong ||= !this.hasRoomFor(filled.length);
      return isTooLong ? '' : filled;
    });
    if (!isTooLong) return text;
    const few = args.length > MOST_TRIED ? [this.gistOfWords(args)] : args.map((arg) => this.gist(arg));
    return this.gist(this.filledIn(this.gist(format), few, world, (own, values) => withFormat(own, values, CHARS_AT_A_TIME, this.withArguments !== undefined)));
  }

  private filledIn(format: string, args: readonly string[], world: World, formatted: (format: string, args: readonly string[]) => string): string {
    if (!hasPlaces(format)) {
      if (!args.some(hasPlaces) || (PUTS_IN_RE.test(format) && !args.some(isList))) return formatted(format, args);
      // With one value at a time each of them makes its own text.
      if ([...format.matchAll(CONVERSION_RE)].filter(([whole]) => whole !== '%%').length === 1) {
        const each = args.flatMap((arg) => (!this.isAsAWhole && isList(arg) && this.texts.isMany(arg) ? this.texts.looseWords(arg) ?? [arg] : [arg]));
        return each.map((arg) => (!hasPlaces(arg) ? formatted(format, [arg]) : this.texts.mapped(arg, world.ways, (text) => {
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
  protected note(words: readonly string[], world: World, redirect?: { readonly op: string; readonly path: string }): void {
    if (this.isSpent || !(this.isPut || world.isFolderFromValue)) return;
    const input = readsNoCommands(words) ? '' : world.input ?? '';
    this.spend(1, input.length);
    const given = input !== '' && this.texts.canMatter(input) ? this.known(input) : '';
    if (!redirect && given === '' && !this.canMatter(words)) return;
    const folder = this.known(this.get(world, 'PWD') ?? UNKNOWN);
    this.notOfAny(...words, folder, redirect?.path, given);
    const isAlone = !redirect && given === '' && words.some(hasPlaces) && !hasPlaces(words[0] ?? '');
    const folders = isAlone ? [...this.texts.textsOf(folder, world.ways)].map((cwd) => (isUnknown(cwd) ? UNKNOWN_FOLDER : cwd)) : [];
    if (isAlone && this.isHarmless(words, folders)) return;
    const parts = [joined(isAlone ? this.fewer(words, folders) : words), folder, redirect?.path ?? '', given];
    const texts = parts.some(hasPlaces) ? this.texts.textsThatMatter(parts.join(BETWEEN), world.ways) : [parts.join(BETWEEN)];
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

  private keep(command: string, cwd: string, among = this.found): void {
    this.notOfAny(command, cwd);
    const commands = among.get(cwd) ?? new Set();
    among.set(cwd, commands);
    if (commands.has(command)) return;
    commands.add(command);
    this.spend(STEPS_A_CHECK);
  }

  /** What a program prints. Nothing: that can't be known. */
  protected say(world: World, printed: string | undefined): World {
    const unknown = `${UNKNOWN}\n`;
    if (!world.isHeard || (printed === undefined && world.printed.endsWith(unknown))) return world;
    world.printed = this.withMore(world.printed, printed ?? unknown);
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
    const ended = this.once(`${CALL}${this.bodyNumber(body)}`, Object.assign(world.copy(), { args, outer: NONE_BEFORE }), (start) => this.within(body, start, () => {
      const { variables } = start;
      const after = this.all(body, start);
      for (const [name, { variable, only }] of after.outer ?? []) {
        const now = after.variables.get(name);
        // Through a name that stands for it this function can have set the one outside of all functions.
        const outside = this.hasReferences && !variables.get(outsideOf(name)) ? after.variables.get(outsideOf(name)) : undefined;
        if (outside) after.put(outsideOf(name), undefined);
        const before = !outside || (!variable && outside.items.size === 0) ? variable : { ...outside, isExported: variable?.isExported ?? this.outside(start, name) !== undefined };
        after.put(name, only ? this.meetVariable(only.meeting, name, Array.from({ length: only.count }, (_, way) => (only.ways.has(way) ? before : now)), after) : before);
      }
      after.outer = start.outer;
      return after;
    }));
    return Object.assign(ended, { args: world.args, outer: world.outer });
  }

  /** Something is carried out here that isn't known. */
  private canSetAny(): void {
    if (this.namesSet.canBeAny) return;
    this.namesSet.canBeAny = true;
    this.changes += 1;
  }

  /** Whether it is certain that a name without a value holds nothing. Elsewhere it can have one that isn't known here. */
  private isNowhere(name: string, world: World): boolean {
    return NAME_RE.test(name) && !world.isElsewhere && !world.variables.get(name) && this.isSetNowhere(name);
  }

  protected isSetNowhere(name: string): boolean {
    return this.namesSet.isNowhere(name, !this.isAsAWhole);
  }

  /** A script by its path: one that this command wrote before, or one that is there. `args`: what it is started with, unless it is only read in. */
  private withScript(
    path: string,
    world: World,
    then: (script: { readonly text: string; readonly isNew: boolean } | undefined, inside: World) => World,
    args?: readonly string[],
  ): World {
    if (hasPlaces(path)) return this.settled(path, world, (each, inside) => this.withScript(each, inside, then, args), (mark) => this.canLeadTo(mark, path, world, true));
    return this.ifThere(this.contentOf(path, world), world, (own, inside) => {
      if (own !== undefined) return then({ text: own, isNew: true }, inside);
      if (inside.isElsewhere || isUnknown(path)) return then(undefined, inside);
      const folder = this.known(this.get(inside, 'PWD') ?? UNKNOWN);
      const found = (cwd: string, there: World): World => then(args && this.isOnlyAProgram(path, args, cwd, there) ? undefined : this.scriptIn(path, cwd), there);
      return hasPlaces(folder) && !path.startsWith('/') ? this.settled(folder, inside, found, () => true) : found(folder, inside);
    });
  }

  /**
   * One of the computer's own programs isn't read when it is started by its name, and by its path neither, although it is a script, unless
   * it is given something big, or something that is carried out. In which folder it is started makes no difference, as by its name.
   */
  private isOnlyAProgram(path: string, args: readonly string[], folder: string, world: World): boolean {
    if (this.isOfAny(path) || this.isOfAny(folder) || !this.around.isOfTheSystem(posix.resolve(path.startsWith('/') ? '/' : folder, path))) return false;
    if (world.input !== undefined && (this.isOfAny(world.input) || this.texts.canMatter(world.input))) return false;
    return !world.variables.get(HANDS_ON) && this.isNothingBig(args);
  }

  private scriptIn(path: string, folder: string): { readonly text: string; readonly isNew: boolean } | undefined {
    if (this.isOfAny(path) || (!path.startsWith('/') && this.isOfAny(folder))) {
      this.withArguments?.look(path, path.startsWith('/') ? '/' : folder);
      return undefined;
    }
    if (isUnknown(folder) && !path.startsWith('/')) return undefined;
    const whole = posix.resolve(path.startsWith('/') ? '/' : folder, path);
    if (!this.scriptTexts.has(whole)) {
      const text = this.around.script(whole);
      this.scriptTexts.set(whole, text === undefined ? undefined : withoutPacked(withoutMarks(text), (own) => this.parse(own)));
      if (text !== undefined) {
        this.forScripts = this.isAsAWhole ? this.forScripts + text.length / CHARS_A_COMMAND : text.length > LONGEST_IN_STEPS ? -Infinity : Math.min(this.forScripts, STEPS_FOR_A_SCRIPT - MAX_STEPS);
        this.mostPutTogether += text.length * PUT_TOGETHER_A_CHAR;
      }
    }
    const text = this.scriptTexts.get(whole);
    if (text === undefined) return undefined;
    this.notOfAny(text);
    this.scripts.add(text);
    return { text, isNew: false };
  }

  private source([path = '', ...others]: readonly string[], world: World): World {
    if (isList(path)) return this.cleared('.', [path, ...others], 0, world, (next, inside) => this.source(next, inside));
    return this.withScript(this.plain(path), world, (script, inside) => {
      if (!script) {
        this.canSetAny();
        return inside;
      }
      const { args } = inside;
      if (others.length > 0) inside.args = this.argsFor(others);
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
      this.notOfAny(args[at]);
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
      inside.args = this.argsFor(isText ? others.slice(1) : isRead ? operands : others);
      if (isRead) inside.input = undefined;
      if (isText) this.put(inside, '0', { items: new Map([['0', others[0] ?? UNKNOWN]]), isExported: false });
      return this.text(text, inside, isNew);
    }));
    if (isText) return start(first, this.isPut, world);
    if (!isRead) return this.withScript(this.plain(first ?? ''), world, (script, own) => start(script?.text, script?.isNew ?? true, own), others);
    return this.ifThere(world.input, world, (input, own) => {
      if (input !== undefined || own.inputPath === undefined) return start(input, true, own);
      return this.withScript(this.plain(this.known(own.inputPath)), own, (script, inside) => start(script?.text, true, inside));
    });
  }

  /** On another machine or in a container: neither the folder nor the variables of here. */
  private elsewhere(world: World, run: (inside: World) => World): World {
    const inside = new World(this.done.asked);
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
      const runWith = (piece: string, inside: World): World => run(replaced === undefined ? [...command, piece] : command.map((word) => this.putTogether(replaced === '' ? [word] : word.split(replaced), piece)), inside);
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
    const isBack = target === '-';
    if (this.isPut || isBack) world.isFolderFromValue = true;
    const from = this.known(this.get(world, 'PWD') ?? UNKNOWN);
    const home = this.known(this.get(world, 'HOME') ?? UNKNOWN);
    // Where it was before this command nobody has said: that can be the home folder.
    const last = isBack ? this.known(this.get(world, 'OLDPWD') ?? home, home) : '';
    const folder = this.texts.together([isBack ? last : target, from, home], world.ways, ([given = '', before = '', own = '']) => {
      const to = isList(target) ? wordsOf(given)[0] ?? LIVE_TILDE : given;
      // No such option: it goes nowhere.
      if (/^-./.test(to)) return before;
      const path = plain(to.startsWith(LIVE_TILDE) ? `${own}${to.slice(1)}` : to);
      return isUnknown(path) || (isUnknown(before) && !path.startsWith('/')) ? UNKNOWN : posix.resolve(before, path);
    });
    this.goTo(folder, from, world);
  }

  private goTo(given: string, from: string, world: World): void {
    const isAny = this.isOfAny(given);
    if (isAny && [given, from].some((text) => this.texts.any(text, 'device', (piece) => piece.includes('dev')))) throw new NotForAny();
    const folder = isAny ? `/${MADE_OF_ONE}` : this.texts.together([given, from], world.ways, ([to = '', before = '']) => to || before);
    // From there each path is looked at anew, and every round of a loop can lead further down.
    this.spend(0, 4 * folder.length);
    if (folder === from) return;
    this.set(world, 'OLDPWD', '0', from);
    this.set(world, 'PWD', '0', folder);
  }

  /** `pushd` keeps where it was on a pile, and `popd` goes back there. Without a folder the two on top change places. */
  private pushFolder(args: readonly string[], world: World): void {
    const from = this.known(this.get(world, 'PWD') ?? UNKNOWN);
    const pile = this.pileIn(world);
    if (args.some((arg) => !/^-./.test(arg))) this.changeFolder(args, world);
    else {
      world.isFolderFromValue = true;
      this.goTo(this.top(pile), from, world);
    }
    const more = this.putTogether([from, '\n', args.length === 0 ? this.texts.over(pile, 'below', below) : pile]);
    this.setPile(world, this.texts.over(more, 'pile', (text) => text.split('\n').slice(0, MOST_PILED).join('\n')));
  }

  private popFolder(world: World): void {
    const pile = this.pileIn(world);
    if (pile === '') return;
    world.isFolderFromValue = true;
    this.goTo(this.top(pile), this.known(this.get(world, 'PWD') ?? UNKNOWN), world);
    this.setPile(world, this.texts.over(pile, 'below', below));
  }

  private top(pile: string): string {
    return this.texts.over(pile, 'top', (text) => text.slice(0, Math.max(0, text.indexOf('\n'))));
  }

  private pileIn(world: World): string {
    return this.known(world.variables.get(PILE)?.items.get('0') ?? '', '');
  }

  private setPile(world: World, pile: string): void {
    this.put(world, PILE, { items: new Map([['0', pile]]), isExported: false });
  }

  private setOptions(args: readonly string[], world: World): World {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (this.isOpen(arg)) return this.cleared('set', args, i, world, (next, inside) => this.setOptions(next, inside));
      if (arg === '--' || !/^[-+]/.test(arg)) {
        this.hasOtherArgs = true;
        this.done.asked.variables.onAsk?.(ARGUMENTS);
        world.args = args.slice(arg === '--' ? i + 1 : i);
        return world;
      }
      if (/^[-+]\w*a/.test(arg) || (/^[-+]o$/.test(arg) && args[i + 1] === 'allexport')) world.isAllExported = arg.startsWith('-');
      if (/^[-+]\w*o$/.test(arg)) i += 1;
    }
    return world;
  }

  protected read(args: readonly string[], world: World): void {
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
    if (/[\w@%+=:,./-]/.test(end)) this.notOfAny(line);
    if (names.length > 0 || into !== undefined) line = this.splitUp(line, world);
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
      this.setItems(world, into, this.itemsOf(pieces), { isExported: false });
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
    /** `-n`, or `+n`: it isn't one any more. */
    let isReference: boolean | undefined;
    let isFunction = false;
    let isKept = kind === 'readonly';
    let isArray = false;
    let after = world;
    let isOwn = canBeOwn(kind, world);
    for (const { raw } of words) {
      if (/^[-+]\w/.test(raw)) {
        if (raw.startsWith('-')) {
          if (raw.includes('x')) isExported = true;
          letters = raw.includes('l') ? 'l' : raw.includes('u') ? 'u' : letters;
          if (raw.includes('n') && kind !== 'export') isReference = true;
          if (raw.includes('g')) isOwn = false;
          isFunction ||= /[fF]/.test(raw);
          isKept ||= raw.includes('r');
          isArray ||= /[aA]/.test(raw);
        } else {
          if (raw.includes('x')) isExported = false;
          if (raw.includes('n')) isReference = false;
        }
        continue;
      }
      if (isFunction) {
        if (isKept) for (const word of this.words(raw, after)) this.keepFunction(this.plain(word), after);
        continue;
      }
      const name = /^[A-Za-z_]\w*/.exec(raw)?.[0];
      if (name === undefined) {
        after = this.declareWords(kind, this.words(raw, after), after, isReference, isOwn);
        continue;
      }
      const isSet = /^[A-Za-z_]\w*(?:\[|\+?=)/.test(raw);
      if (isReference === true) {
        const target = /^\w+\+?=([^]*)$/.exec(raw)?.[1];
        after = this.declareReference(name, target === undefined ? undefined : this.plain(this.value(target, after)), isOwn, after);
        continue;
      }
      const isNew = isOwn && after.outer !== undefined && !after.outer.has(name);
      if (isNew) this.keepOuter(after, name);
      const how = { isExported, letters, isNew, isArray };
      if (isSet) this.assign(raw, after, how);
      else this.declareNames(name, after, how, isOwn);
      if (isReference === false) this.endReference(name, after);
    }
    return after;
  }

  /** From here on the name is the function's own one, and what it was before comes back behind it. */
  private keepOuter(world: World, name: string): void {
    const variable = this.kindOf(world, name);
    world.outer = new Map(world.outer).set(name, { variable });
    // In the first function with one of that name it is the one outside of all functions.
    if (!this.hasReferences || this.isAsAWhole || world.variables.get(outsideOf(name))) return;
    const value = variable ? undefined : this.outside(world, name);
    world.put(outsideOf(name), world.variables.get(name) ?? { items: value === undefined ? NO_ITEMS : new Map([['0', value]]), isExported: false });
  }

  /** `declare NAME` without a value. */
  private declareNames(given: string, world: World, { isExported, letters, isNew, isArray }: Setting, isOwn: boolean): void {
    for (const name of isNew ? [given] : this.basesOf(world, given)) {
      const old = isOwn ? this.kindOf(world, name) : world.variables.get(name);
      const outside = old || isOwn ? undefined : this.outside(world, name);
      const isKept = !isOwn || (!isNew && (name !== given || old?.standsFor !== undefined));
      this.put(world, name, {
        items: !isKept ? NO_ITEMS : old?.items ?? (outside === undefined ? NO_ITEMS : new Map([['0', outside]])),
        isExported: isExported ?? old?.isExported ?? false,
        letters: letters ?? old?.letters,
        standsFor: isNew ? undefined : old?.standsFor,
        kind: isArray ? IS_ARRAY : isNew ? undefined : old?.kind,
      });
    }
  }

  /** `declare -n NAME=target`. Without a target it is what the variable holds. */
  private declareReference(name: string, target: string | undefined, isOwn: boolean, world: World): World {
    this.notOfAny(target);
    const isItself = (text: string): boolean => ENTRY_RE.exec(text)?.[1] === name;
    if (target !== undefined && hasPlaces(target) && [...this.texts.textsOf(target, world.ways)].some(isItself)) {
      return this.settled(target, world, (text, inside) => this.declareReference(name, text, isOwn, inside), () => true);
    }
    if (target !== undefined && isItself(target)) {
      // In a function that is the one outside of all functions. Elsewhere there is no such thing.
      if (target !== name || !isOwn || world.outer === undefined) return world;
      if (!world.outer.has(name)) this.keepOuter(world, name);
      if (world.variables.get(outsideOf(name))) this.standFor(world, name, outsideOf(name), undefined);
      return world;
    }
    const isNew = isOwn && world.outer !== undefined && !world.outer.has(name);
    if (isNew) this.keepOuter(world, name);
    const old = isNew ? undefined : world.variables.get(name);
    if (target === undefined && old?.standsFor !== undefined) return world;
    const own = target ?? this.known(old?.items.get('0') ?? '');
    // An array stays what it is.
    this.standFor(world, name, this.texts.mapped(old?.kind ?? '', world.ways, (kind) => (kind === IS_ARRAY ? UNSET : own)), old);
    return world;
  }

  /** Makes a variable stand for what is named like that. What can't be a name leaves it as it was. */
  private standFor(world: World, name: string, target: string, old: Variable | undefined): void {
    const names = this.texts.mapped(target, world.ways, (each) => (each === '' || isUnknown(each) || ENTRY_RE.test(each) ? each : UNSET));
    if (names === UNSET && old) return;
    this.put(world, name, {
      items: this.holdsValue(names) ? old?.items ?? NO_ITEMS : NO_ITEMS,
      isExported: old?.isExported ?? false,
      letters: old?.letters,
      standsFor: names === UNSET ? undefined : names,
      kind: old?.kind,
    });
  }

  /** Whether one of the things that it can stand for is a value of its own. */
  private holdsValue(standsFor: string): boolean {
    return this.texts.any(standsFor, 'has a value', (piece) => piece.includes(UNSET));
  }

  /** `declare +n NAME`: it holds the name then. `unset -n NAME`: it is gone. One that stands for nothing else stays as it is. */
  private endReference(name: string, world: World, isGone = false): void {
    const variable = world.variables.get(name);
    if (variable?.standsFor === undefined) return;
    const own = variable.items.get('0') ?? '';
    const held = this.texts.mapped(variable.standsFor, world.ways, (each) => (each === UNSET ? own : isGone ? '' : each));
    this.put(world, name, { ...variable, items: new Map([...variable.items, ['0', held]]), standsFor: undefined });
  }

  /** The last one in a row of names that each stand for the next one, or the name itself. */
  private lastReference(world: World, name: string): string {
    const known = new Map<string, string>();
    const lastFrom = (from: string, left: number): string => {
      const before = known.get(from);
      if (before !== undefined) return before;
      this.spend(1);
      // In a circle none is the last one.
      known.set(from, from);
      const last = this.texts.mapped(this.kindOf(world, from)?.standsFor ?? '', world.ways, (to) =>
        (left > 0 && NAME_RE.test(to) && this.kindOf(world, to)?.standsFor !== undefined ? lastFrom(to, left - 1) : from));
      known.set(from, last);
      return last;
    };
    return lastFrom(name, MOST_REFERENCES);
  }

  /** What a loop goes round with. A variable that stands for others stands for each of these in turn, as far as it can. */
  private setInLoop(world: World, name: string, item: string): void {
    const last = this.lastReference(world, name);
    for (const each of this.texts.textsOf(last, world.ways)) {
      const standsFor = this.kindOf(world, each)?.standsFor;
      const now = (text: string, before: string): string => (last === each ? text : this.forOneOf(last, each, text, before, world));
      if (standsFor === undefined || this.holdsValue(standsFor)) this.setEntry(world, each, '0', now(item, this.valueOf(world, each, '0') ?? UNSET), {});
      const old = world.variables.peek(each);
      if (standsFor === undefined || !old) continue;
      const canBe = (to: string): boolean => isUnknown(to) || (ENTRY_RE.exec(to)?.[1] ?? each) !== each;
      this.put(world, each, {
        ...old,
        standsFor: now(this.texts.mapped(standsFor, world.ways, (one) => (one === UNSET ? one : this.texts.mapped(item, world.ways, (to) => (canBe(to) ? to : one)))), standsFor),
      });
    }
  }

  /** `unset`: of several only one is taken away. */
  private takeAway(world: World, names: string): void {
    for (const each of this.texts.textsOf(names, world.ways)) {
      const [, name, place] = ENTRY_RE.exec(each) ?? [];
      if (name === undefined) continue;
      if (names === each && place === undefined) this.put(world, name, { items: NO_ITEMS, isExported: false });
      else {
        const key = place === undefined ? '0' : this.placeOnce(place, world);
        this.setEntry(world, name, key, this.forOneOf(names, each, '', this.valueOf(world, name, key) ?? UNSET, world), {});
      }
    }
  }

  /** The same for words that came from values. */
  private declareWords(kind: string, words: readonly string[], world: World, areReferences = false, areOwn = canBeOwn(kind, world)): World {
    const isExported = kind === 'export' ? true : undefined;
    let [isReference, isOwn] = [areReferences, areOwn];
    const written = (word: string, inside: World): World => {
      this.notOfAny(SET_WITH_ONE_RE.test(word) ? undefined : word);
      const [, name = '', value] = /^([A-Za-z_]\w*)(?:=([^]*))?$/.exec(word) ?? [];
      if (isReference && name !== '') return this.declareReference(name, value, isOwn, inside);
      if (/^-\w*n/.test(word) && kind !== 'export') isReference = true;
      if (/^-\w*g/.test(word)) isOwn = false;
      this.setWritten(inside, word, isExported);
      return inside;
    };
    return words.reduce((before, word) => {
      if (!isList(word) && !hasPlaces(word.slice(0, Math.max(0, word.indexOf('='))))) return written(word, before);
      return this.settled(word, before, (text, inside) => (isList(word) ? wordsOf(text) : [text]).reduce((after, each) => written(each, after), inside), this.texts.canBePart);
    }, world);
  }

  /** `NAME=value` with the value in it already. */
  private setWritten(world: World, word: string, isExported: boolean | undefined): void {
    const name = /^([A-Za-z_]\w*)=/.exec(word)?.[1];
    if (name !== undefined) this.set(world, name, '0', word.slice(name.length + 1), { isExported });
  }

  /** `NAME=value`, `NAME+=value`, `NAME[place]=value` or `NAME=(…)`, as it is written. */
  private assign(raw: string, world: World, how: Setting = {}): void {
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
    // The same for one entry of an array.
    if (at > name.length && !how.isNew && this.nameOf(world, name, true) === '') this.put(world, name, { items: NO_ITEMS, isExported: false });
    if (!right.startsWith('(') || !right.endsWith(')')) {
      const value = this.value(right, world);
      if (!hasPlaces(key)) {
        this.set(world, name, key, value, { ...how, isAdded, isArray: how.isArray || at > name.length });
        return;
      }
      for (const each of this.texts.textsOf(key, world.ways, ALL_TRIED)) {
        const old = this.get(world, name, each) ?? '';
        const next = isAdded ? this.putTogether([old, value]) : value;
        this.set(world, name, each, this.texts.mapped(key, world.ways, (one) => (one === each ? next : old)), how);
      }
      return;
    }
    const items = new Map(isAdded && !how.isNew ? this.itemsIn(world, name) : []);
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
    this.setItems(world, name, items, how);
  }

  /** What something is added to that nobody has set. Gone through as a whole it can still be set by what comes later. */
  private get unset(): string {
    return this.isAsAWhole ? UNKNOWN : '';
  }

  /** The whole of an array. */
  private setItems(world: World, given: string, items: ReadonlyMap<string, string>, { isExported, isNew, letters }: Setting): void {
    // An array ends a circle: it can't stand for something else.
    const names = isNew ? given : this.nameOf(world, given, true) || given;
    for (const name of this.texts.textsOf(names, world.ways)) {
      if (!NAME_RE.test(name)) continue;
      const old = this.kindOf(world, name);
      this.put(world, name, {
        items: names === name ? items : this.itemsForOneOf(names, name, items, world.variables.get(name)?.items ?? NO_ITEMS, world),
        isExported: isExported ?? old?.isExported ?? false,
        letters: letters ?? old?.letters,
        standsFor: names === name ? undefined : old?.standsFor,
        kind: names === name ? IS_ARRAY : this.forOneOf(names, name, IS_ARRAY, old?.kind ?? '', world),
      });
    }
  }

  /** What an array holds when only that one of several is set. */
  private itemsForOneOf(names: string, name: string, items: ReadonlyMap<string, string>, old: ReadonlyMap<string, string>, world: World): ReadonlyMap<string, string> {
    const all = (each: ReadonlyMap<string, string>): string => joined([...each.values()]);
    if (this.isListed(items) || this.isListed(old) || items.size + old.size > MOST_ITEMS_APART) return new Map([['0', this.forOneOf(names, name, all(items), all(old), world, true)]]);
    const each = new Map([...new Set([...items.keys(), ...old.keys()])].map((place) => {
      const [now, before] = [items.get(place), old.get(place)];
      if (now !== undefined && before !== undefined) return [place, this.forOneOf(names, name, now, before, world)];
      return [place, this.forOneOf(names, name, now === undefined ? '' : asItem(now), before === undefined ? '' : asItem(before), world, true)];
    }));
    this.hasLists.set(each, false);
    return each;
  }

  /** What a variable holds when only that one of several is set. */
  protected forOneOf(names: string, name: string, value: string, old: string, world: World, asWholeWords = false): string {
    return this.texts.mapped(names, world.ways, (each) => (each === name ? value : old), asWholeWords);
  }

  /** The place in an array that stands in the brackets. */
  private place(raw: string, world: World): string {
    const text = this.value(raw, world);
    this.notOfAny(text);
    const value = NAME_RE.test(text) ? this.get(world, text) : undefined;
    return value !== undefined && (hasPlaces(value) || /^\d+$/.test(value)) ? this.known(value) : text;
  }

  private setByName(world: World, given: string, value: string): void {
    this.notOfAny(given);
    for (const name of this.texts.textsOf(given, world.ways, ALL_TRIED)) {
      const [, into, place] = /^([A-Za-z_]\w*)(?:\[([^\]]*)\])?$/.exec(name) ?? [];
      if (!into) continue;
      const key = place ?? '0';
      const old = this.get(world, into, key);
      this.set(world, into, key, hasPlaces(given) ? this.texts.mapped(given, world.ways, (one) => (one === name ? value : old ?? UNSET)) : value, { isArray: name === given && place !== undefined });
    }
  }

  private set(world: World, given: string, key: string, value: string, how: Setting = {}): void {
    const names = how.isNew ? given : this.nameOf(world, given, true);
    if (names === given) {
      this.setEntry(world, given, key, value, how);
      return;
    }
    const next = how.isAdded ? this.putTogether([this.known(this.get(world, given, key) ?? this.unset, this.unset), value]) : value;
    for (const each of this.texts.textsOf(names, world.ways)) {
      const [, name, place] = ENTRY_RE.exec(each) ?? [];
      // An entry has no entries itself, not even with the place 0.
      if (name === undefined || (place !== undefined && (key !== '0' || how.isArray))) continue;
      const own = place === undefined ? key : this.placeOnce(place, world);
      // What an entry is set of is an array from then on, also when it stood for something else.
      const before = place === undefined ? undefined : this.kindOf(world, name);
      if (before?.standsFor !== undefined) this.put(world, name, { ...before, standsFor: names === each ? undefined : this.forOneOf(names, each, UNSET, before.standsFor, world) });
      const old = world.variables.get(name)?.items.get(own) ?? (own === '0' ? this.outside(world, name) : undefined) ?? UNSET;
      this.setEntry(world, name, own, names === each ? next : this.forOneOf(names, each, next, old, world), { ...how, isAdded: false, isArray: (how.isArray || place !== undefined) && names === each });
    }
  }

  /** The same for a variable itself, whatever it stands for. */
  private setEntry(world: World, name: string, key: string, value: string, { isAdded, isExported, letters: ownLetters, isNew, isArray = false }: Setting): void {
    const isWhole = isNew || (key === '0' && (this.kindOf(world, name, kindAndSize)?.items.size ?? 0) < 2);
    const old = isWhole ? world.variables.peek(name) : world.variables.get(name);
    let text = isAdded && !isNew ? this.putTogether([this.known(this.valueOf(world, name, key) ?? this.unset, this.unset), value]) : value;
    const letters = ownLetters ?? old?.letters;
    if (letters) text = this.texts.over(text, `letters${letters}`, (piece) => aroundArguments(piece, (own) => (letters === 'l' ? own.toLowerCase() : own.toUpperCase())));
    text = text.length > MAX_VALUE_CHARS ? this.gist(text) : this.withFewGists(text);
    if (!isWhole) this.spendOnItems(old?.items.size);
    const standsFor = isNew || key !== '0' ? undefined : old?.standsFor;
    // Where nobody has said yet what it stands for, that is what it is given.
    const names = standsFor === undefined ? undefined
      : this.texts.mapped(standsFor, world.ways, (each) => (each !== '' ? each : this.texts.mapped(text, world.ways, (to) => (isUnknown(to) || ENTRY_RE.test(to) ? to : ''))));
    const items: ReadonlyMap<string, string> = names !== undefined && !this.holdsValue(names) ? NO_ITEMS : isWhole ? new Map([[key, text]]) : new Map(old?.items ?? []).set(key, text);
    if (!isWhole && !isList(text) && old && !this.isListed(old.items)) this.hasLists.set(items, false);
    this.put(world, name, {
      items,
      isExported: isExported ?? (world.isAllExported || (old ? old.isExported : this.outside(world, name) !== undefined)),
      letters,
      standsFor: names,
      kind: isArray ? IS_ARRAY : isNew ? undefined : old?.kind,
    });
  }

  protected put(world: World, name: string, variable: Variable): void {
    world.put(name, variable);
    if (!variable.isExported || name === HANDS_ON || ONLY_SAYS_WHERE.has(name) || world.variables.peek(HANDS_ON)) return;
    if (!this.isNothingBig([...variable.items.values()])) this.put(world, HANDS_ON, { items: new Map([['0', '1']]), isExported: true });
  }

  /** Whether none of them names anything big, from whichever folder. */
  private isNothingBig(texts: readonly string[]): boolean {
    return !texts.some((text) => this.isOfAny(text)) && this.isHarmless([HANDS_ON, ...texts.map((text) => text.replace(NAMES_NO_FOLDER_RE, 'x'))], [UNKNOWN_FOLDER]);
  }

  /**
   * What a name stands for: a variable, or one entry of it as `name[place]`. With a place in it, it is one of several. Empty: nothing, it
   * goes round in a circle or on for longer than bash follows. Who sets an entry sets it in the variable that is named with it.
   */
  private nameOf(world: World, name: string, isToSet = false): string {
    return this.kindOf(world, name)?.standsFor === undefined ? name : this.followed(world, name, isToSet);
  }

  /** From one to the next, as far as bash goes. */
  protected followed(world: World, from: string, isToSet: boolean): string {
    const ends = new Map<string, string>();
    const endOf = (entry: string, left: number): string => {
      const key = `${left} ${entry}`;
      const known = ends.get(key);
      if (known !== undefined) return known;
      this.spend(1);
      const end = this.texts.mapped(this.heldBy(world, entry, isToSet), world.ways, (held) => {
        const to = goesOnTo(entry, held);
        if (to === entry || to === '' || to === UNKNOWN) return to;
        return left === 0 ? '' : endOf(to, left - 1);
      });
      ends.set(key, end);
      return end;
    };
    return endOf(from, MOST_REFERENCES);
  }

  /** What the variable that is named there stands for. */
  protected heldBy(world: World, entry: string, isToSet: boolean): string {
    const [, name = '', place] = ENTRY_RE.exec(entry) ?? [];
    return (isToSet && place !== undefined ? undefined : this.kindOf(world, name)?.standsFor) ?? UNSET;
  }

  /** The variables that a name can stand for, also where only an entry of one is meant. */
  private basesOf(world: World, given: string): string[] {
    const names = this.nameOf(world, given, true);
    if (names === given) return [given];
    return [...new Set([...this.texts.textsOf(names, world.ways)].flatMap((each) => ENTRY_RE.exec(each)?.[1] ?? []))];
  }

  /** What comes of it with each of these names. */
  protected withEach(names: string, world: World, of: (name: string) => string, asWholeWords = false): string {
    return this.texts.mapped(names, world.ways, of, asWholeWords);
  }

  /** For what is asked about it without its value. */
  private kindOf(world: World, name: string, what = kindOnly): Variable | undefined {
    if (this.withArguments && hasArgument(name)) throw new NotForAny();
    const variable = world.variables.peek(name);
    this.done.asked.variables.note(what(name), variable);
    return variable;
  }

  isSetOutside(name: string): boolean {
    return name === 'PWD' || name === 'IFS' || this.around.variable(name) !== undefined;
  }

  outside(world: World, name: string): string | undefined {
    if (name === 'IFS') return ' \t\n';
    // Elsewhere the home folder of here stands for the one there.
    if (world.isElsewhere && name !== 'HOME') return undefined;
    const value = name === 'PWD' ? this.startFolder : this.around.variable(name);
    return value === undefined ? undefined : withoutMarks(value);
  }

  /** Whether an entry can be several words, or none, so that the ones behind it are at another place. */
  private isListed(items: ReadonlyMap<string, string>): boolean {
    const known = this.hasLists.get(items);
    if (known !== undefined || items.size < 2) return known ?? isList(items.get('0') ?? '');
    const isIt = [...items.values()].some(isList);
    this.hasLists.set(items, isIt);
    return isIt;
  }

  /** What a variable holds. Nothing when that can't be known. */
  private get(world: World, given: string, key = '0'): string | undefined {
    const names = this.nameOf(world, given);
    return names === given ? this.valueOf(world, given, key) : orNothing(this.withEach(names, world, (each) => this.entryOf(world, each, key) ?? UNSET));
  }

  /** The same for what a name stands for: a variable, or one entry of it. */
  private entryOf(world: World, entry: string, key: string): string | undefined {
    if (entry === '') return '';
    const [, name, place] = ENTRY_RE.exec(entry) ?? [];
    if (name === undefined) return undefined;
    if (place === undefined) return this.valueOf(world, name, key);
    if (key !== '0') return '';
    if (place !== '@' && place !== '*') return this.valueOf(world, name, this.placeOnce(place, world));
    return this.putTogether([...world.variables.get(name)?.items.values() ?? []].map((value) => asText(this.texts, value)), ' ');
  }

  /** The place in the brackets of a name that others stand for. It can ask for what stands for itself. */
  private placeOnce(raw: string, world: World): string {
    if (this.openPlaces.has(raw) || this.isSpent) return '';
    this.openPlaces.add(raw);
    this.spend(1, raw.length);
    const place = this.place(raw, world);
    this.openPlaces.delete(raw);
    return place;
  }

  /** The entries of an array. */
  private itemsIn(world: World, given: string): ReadonlyMap<string, string> {
    const names = this.nameOf(world, given);
    const own = (name: string): ReadonlyMap<string, string> => (NAME_RE.test(name) ? world.variables.get(name)?.items ?? NO_ITEMS : NO_ITEMS);
    return hasPlaces(names) ? new Map([['0', this.withEach(names, world, (name) => joined([...own(name).values()]), true)]]) : own(names);
  }

  /** What a variable itself holds, whatever it stands for. */
  private valueOf(world: World, name: string, key: string): string | undefined {
    if (this.withArguments && hasArgument(name)) throw new NotForAny();
    const variable = world.variables.get(name);
    if (!variable) return key === '0' ? this.outside(world, name) : undefined;
    if (hasPlaces(key)) return orNothing(this.texts.mapped(key, world.ways, (each) => this.valueOf(world, name, each) ?? UNSET));
    if (isUnknown(key)) return undefined;
    const { items } = variable;
    if (this.isListed(items) && /^-?\d+$/.test(key)) return this.nth([...items.values()], Number(key), world) ?? '';
    // What stands at a place that isn't known can be meant by every name.
    return orNothing(asText(this.texts, items.get(/^-\d+$/.test(key) ? [...items.keys()].at(Number(key)) ?? key : key) ?? items.get(UNKNOWN) ?? ''));
  }

  /** The word at that place of a list, some of whose entries can be any number of words. */
  private nth(list: readonly string[], at: number, world: World): string | undefined {
    if (at >= 0 && !list.slice(0, at + 1).some((word) => isList(word) || word === UNKNOWN_WORDS)) return list[at];
    const from = this.anyNumberFrom(list);
    if (from >= 0 && (at < 0 || from <= at)) return this.anyWordOf(at < 0 ? list : list.slice(from));
    // Only as far as it can be reached.
    let to = 0;
    for (let sure = 0; to < list.length && (at < 0 || sure <= at); to += 1) if (!isList(list[to]!) && list[to] !== UNKNOWN_WORDS) sure += 1;
    const front = joined(list.slice(0, to));
    const isInWords = this.texts.isInWords(front);
    const any = isInWords || this.texts.isMany(front) ? this.texts.wordsIn(front) : undefined;
    // Of very many it can be each of the words that are in one of them.
    if (any && !isInWords) return any.has(UNKNOWN_WORDS) ? undefined : this.texts.either(this.texts.meeting(), ['', ...any]);
    const anyOf = (words: Iterable<string>): string => this.texts.wide(['', UNKNOWN, ...[...words].filter((word) => word !== UNKNOWN_WORDS)], false, 'worst');
    if (any) return anyOf(any);
    const text = this.texts.mapped(front, world.ways, (all) => {
      const words = wordsOf(all);
      const unknown = words.indexOf(UNKNOWN_WORDS);
      if (unknown < 0 || (at >= 0 && unknown > at)) return words.at(at) ?? '';
      // Behind what isn't known nothing has its place. Where it is gone through as a whole that can be several that aren't told apart any more.
      return this.isAsAWhole ? anyOf(words.slice(unknown)) : UNSET;
    });
    return text === UNSET ? undefined : text;
  }

  private sliced(list: readonly string[], from: number, to: number | undefined, world: World): string[] {
    const all = joined(list);
    if (this.texts.isInWords(all)) return [...list];
    const any = this.anyNumberFrom(list);
    if (any >= 0 && (from < 0 || any < Math.max(from, to ?? 0))) return this.restOf(from < 0 ? list : list.slice(any));
    const cut = (words: readonly string[]): string[] => {
      const unknown = this.isAsAWhole ? words.indexOf(UNKNOWN_WORDS) : -1;
      return unknown >= 0 && unknown < from ? words.slice(unknown) : words.slice(from, to);
    };
    if (!list.slice(0, to ?? from).some(isList)) return cut(list);
    const words = !this.isAsAWhole && this.texts.isMany(all) ? this.texts.looseWords(all) : undefined;
    if (words) return [...words];
    return this.texts.entriesOf(this.texts.mapped(all, world.ways, (each) => joined(cut(wordsOf(each))), true));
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

  /** The path that `<(…)` stands for. */
  protected pipeFor(_source: string): string {
    return `/dev/fd/gv${this.piped += 1}`;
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
    const isInPattern = mode === 'pattern' && /[[($`]/.test(raw);
    const inQuotes = (text: string): string => (isInPattern ? asQuotedPattern(text) : text);
    const put = (value: string | undefined): void => {
      const instead = isQuoted || mode !== 'word' ? UNKNOWN : UNKNOWN_WORDS;
      if (value === undefined || value === UNSET) {
        words.add(instead);
        return;
      }
      this.puts += 1;
      // By itself it is only named once more. When it is split, each word is a text.
      const more = isQuoted || mode !== 'word' ? Math.min(words.chars, value.length) : 2 * value.length;
      const hasRoom = this.hasRoomFor(more, words.chars + value.length);
      if (!hasRoom) words.change((text) => this.gist(text));
      const own = hasRoom ? value : this.gist(value);
      this.spend(0, own.length);
      const known = !isQuoted && mode === 'word' ? this.splitUp(this.known(own, instead), world) : this.known(own, instead);
      if (mode === 'pattern') words.add(isQuoted ? this.texts.over(known, 'in a pattern', asQuotedPattern) : this.texts.over(known, 'as a pattern', asPattern));
      else if (isQuoted) words.add(known);
      else words.addValue(known);
    };
    for (let i = 0; i < raw.length;) {
      const char = raw[i]!;
      if (char === '\\') {
        const next = raw[i + 1] ?? '';
        if (isQuoted && (!ESCAPE_IN_TEXT_RE.test(next) || (mode === 'text' && next === '"'))) words.add(`\\${inQuotes(next)}`);
        else if (next !== '\n') words.add(inQuotes(next));
        i += 2;
      } else if (char === '"' && mode !== 'text') {
        // With nothing between them they are a word, but not around a list that is empty.
        if (isQuoted && words.lists === listsBefore) words.add('');
        isQuoted = !isQuoted;
        listsBefore = words.lists;
        i += 1;
      } else if (char === "'" && !isQuoted) {
        const close = raw.indexOf("'", i + 1);
        words.add(inQuotes(raw.slice(i + 1, close < 0 ? raw.length : close)));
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
        const source = raw.slice(i + 2, close);
        const printed = this.printedBy(source, world);
        const path = this.pipeFor(source);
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
          const args = this.argsOf(world);
          const key = `${this.changes} ${this.numberOf(world.variables)} ${args ? this.numberOf(args) : ''} ${mode} ${mark}`;
          const own = this.foundOut(this.readPlaces, key, world, () => (mode !== 'word'
            ? this.texts.changed(mark, (option) => this.value(option, world, mode))
            : this.texts.changed(mark, (option) => blanksApart(option).map((piece) => joined(this.words(piece, world))).join(BREAK), true)));
          if (mode !== 'word') words.add(own);
          else words.addWords(own);
        } else if (isQuoted || mode !== 'word') words.add(mark);
        else words.addValue(mark, ' \t\n');
        i += 2;
      } else if (isQuoted) {
        const from = i;
        for (i += 1; i < raw.length && !/["$`\\\uE100-\uEFFF]/.test(raw[i]!);) i += 1;
        words.add(inQuotes(raw.slice(from, i)));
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
      const end = raw[at + 2] === '(' ? findArithmeticParenClose(raw, at + 1) : -1;
      // Without a `))` it is a command that begins with a bracket.
      const close = end >= 0 ? end : findDollarParenClose(raw, at + 1);
      if (close >= 0) {
        const isReckoned = end >= 0 && raw[close - 1] === ')';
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
    // A number is one word, whichever it is.
    if (/^[?$]$/.test(name) && !/\d/.test(this.separators(world))) words.add(UNKNOWN);
    else this.parameter(name, world, isQuoted, words, put);
    return at + 1 + name.length;
  }

  /** What `$(…)` comes to. */
  private printedBy(source: string, world: World): string | undefined {
    const inside = Object.assign(world.copy(), { printed: '', isHeard: true, atEnd: [] });
    const text = this.withFewGists(this.trimmed(this.withoutRepeats(this.withEnd(this.text(source, inside, false)).printed)));
    this.spend(0, text.length);
    return isUnknown(text) && text.replaceAll(UNKNOWN, '').trim() === '' ? undefined : text;
  }

  /** Without the ends of the last lines. */
  private trimmed(given: string): string {
    const text = given.replace(/\n+$/, '');
    if (!hasPlaces(text.at(-2) ?? '')) return text;
    if (this.isAsAWhole && !this.texts.canEnd(text, 'line', (end) => end.endsWith('\n'))) return text;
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
      const items = this.itemsIn(world, name);
      // One that isn't set in one of the ways has no word there.
      let values = place === undefined ? this.argsOf(world) : [...prefix === '!' ? items.keys() : items.values()].map((value) => (value === UNSET ? UNKNOWN_WORDS : this.known(value, UNKNOWN_WORDS)));
      const part = /^:\s*(\d+)(?::\s*(\d+))?$/.exec(rest);
      if (values && part) {
        const start = Math.max(0, Number(part[1]) - (place === undefined ? 1 : 0));
        values = this.sliced(values, start, part[2] === undefined ? undefined : start + Number(part[2]), world);
      } else if (values && /^:?[-=?]/.test(rest)) {
        // What stands behind it only counts where there is nothing in all of them.
        const isColon = rest.startsWith(':');
        if (values.every((value) => isList(value) || value === UNKNOWN_WORDS || (isColon && this.texts.canBeEmpty(value)))) {
          const other = rest.startsWith('?', Number(isColon)) ? UNKNOWN : this.value(rest.slice(isColon ? 2 : 1), world, isQuoted ? 'text' : 'value');
          values = values.every((value) => value === '') ? [other] : [...values, this.texts.either(this.texts.meeting(), ['', other])];
        }
      } else if (values && rest) {
        const change = (value: string): string => this.changed(value, rest, world, isQuoted) ?? UNKNOWN;
        values = values.map((value) => (isList(value) ? this.texts.mapped(value, world.ways, (text) => joined(wordsOf(text).map(change)), true) : change(value)));
      }
      if (!values) put(undefined);
      else if (prefix === '#' && this.anyNumberFrom(values) >= 0) put(MADE_OF_ONE);
      else if (prefix === '#' && values.some(isList)) put(this.texts.isMany(joined(values)) ? undefined : this.texts.mapped(joined(values), world.ways, (text) => String(wordsOf(text).length)));
      else if (prefix === '#') put(String(values.length));
      else if (isQuoted && (place ?? name) === '*') {
        if (this.anyNumberFrom(values) >= 0 && !this.separators(world).startsWith(' ')) throw new NotForAny();
        put(this.putTogether(values.map((value) => asText(this.texts, value)), this.separators(world).slice(0, 1)));
      } else {
        if (!isQuoted && this.withArguments) values = values.map((value) => this.splitUp(value, world, isList(value)));
        this.puts += 1;
        const chars = values.reduce((sum, value) => sum + value.length + 1, 0);
        this.spend(0, chars);
        const more = (isQuoted ? 0 : chars) + values.length * CHARS_AN_ITEM;
        words.addList(this.hasRoomFor(more, words.chars + chars) ? values : [this.gistOfWords(values)], isQuoted);
      }
      return;
    }
    const get = (each: string, key?: string): string | undefined => {
      if (each === '0') return world.variables.get('0')?.items.get('0');
      const args = /^[\d#]/.test(each) ? this.argsOf(world) : undefined;
      if (/^\d/.test(each)) return args && (this.nth(args, Number(each) - 1, world) ?? (args.includes(UNKNOWN_WORDS) ? undefined : ''));
      if (each === '#' && args && this.anyNumberFrom(args) >= 0) return MADE_OF_ONE;
      if (each === '#') return args && (args.some((arg) => isList(arg) || arg === UNKNOWN_WORDS) ? undefined : String(args.length));
      return NAME_RE.test(each) ? this.get(world, each, key) : undefined;
    };
    const names = prefix === '!' && place === undefined ? this.nameOf(world, name) : name;
    let value = names === name ? get(name, place === undefined ? undefined : this.place(place, world)) : undefined;
    if (prefix === '!') {
      const byName = (given: string): string => this.texts.mapped(given, world.ways, (text) => {
        const [, target, key] = /^([A-Za-z_]\w*|\d+)(?:\[([^\]]*)\])?$/.exec(text) ?? [];
        return (target === undefined ? undefined : get(target, key)) ?? UNSET;
      });
      if (value !== undefined) value = byName(value);
      // Of one that stands for another it is the name of that.
      else if (names !== name) value = this.withEach(names, world, (each) => (each === name ? byName(this.valueOf(world, name, '0') ?? UNSET) : each));
    }
    // For `${X-…}` and the like that it isn't set is enough.
    if (value === undefined && prefix === '' && !/^:?[-=?]/.test(rest) && this.isNowhere(place === undefined && NAME_RE.test(name) ? this.nameOf(world, name) : name, world)) {
      if (/^:?\+/.test(rest)) rest = '';
      value = '';
    }
    if (prefix === '#') {
      if (this.isOfAny(value)) put(MADE_OF_ONE);
      else put(value === undefined || this.texts.isMany(value) || this.gistsIn(value) > 0 ? undefined : this.texts.mapped(value, world.ways, (text) => (isUnknown(text) || text === UNSET ? UNSET : String(text.length))));
      return;
    }
    const as = (how: string): string | undefined => this.changed(value === UNSET ? undefined : value, how, world, isQuoted);
    let result = rest ? as(rest) : value;
    // Where nothing stands in a list it came as empty, but without the colon that makes a difference.
    if (/^[-=+?]/.test(rest) && prefix === '' && (place !== undefined || /^[1-9]/.test(name)) && value !== undefined && this.texts.canBeEmpty(value)) {
      const args = this.argsOf(world);
      const isMissing = place === undefined && args !== undefined && Number(name) > args.length && !args.some((arg) => isList(arg) || arg === UNKNOWN_WORDS);
      const missing = as(`:${rest}`);
      result = isMissing || result === missing ? missing : result === undefined || missing === undefined ? undefined : this.texts.either(this.texts.meeting(), [result, missing]);
    }
    if (/^:?=/.test(rest) && result !== undefined && NAME_RE.test(name)) this.set(world, name, '0', result);
    put(result);
  }

  /** What comes of it with a pattern. Where it can't be told whether lists count in it, both. */
  private withPattern(
    given: string, world: World, either: (...texts: readonly string[]) => string, change: (pattern: ShellPattern | PatternWithLists | undefined) => string | undefined,
  ): string | undefined {
    const extended = hasLists(given) ? world.variables.get(EXTENDED)?.items.get('0') ?? '' : '0';
    const asItIs = extended === '1' ? undefined : change(HAS_WILDCARDS_RE.test(given) ? shellPattern(given) : new ShellPattern([plain(given)]));
    if (extended === '0') return asItIs;
    const pattern = patternWithLists(given);
    const withLists = change(pattern);
    this.spend(0, pattern?.noted);
    if (extended === '1') return withLists;
    return asItIs === undefined || withLists === undefined ? undefined : either(asItIs, withLists);
  }

  /** What `${X…}` makes of the value with what stands behind the name. */
  private changed(value: string | undefined, rest: string, world: World, isQuoted: boolean): string | undefined {
    const instead = /^(:?)([-=+?])/.exec(rest);
    if (instead) {
      const [head, colon, kind] = instead;
      // Nothing behind it is run then.
      if (kind === '?') return value === undefined || colon === '' ? value : orNothing(this.texts.mapped(value, world.ways, (text) => (text === '' ? UNSET : text)));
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
    const anyPartOf = (...texts: readonly string[]): string => this.texts.wide([UNKNOWN, ...texts], false, 'worst');
    const either = (...texts: readonly string[]): string => {
      const different = [...new Set(texts)];
      return different.length > 1 ? this.texts.either(this.texts.meeting(), different) : different[0] ?? '';
    };
    const kept = (texts: readonly string[], change: (texts: readonly string[]) => string | undefined): string | undefined => {
      // When both can be very many, or it isn't known any more what stands where in it.
      if (texts.length > 1 && (this.gistsIn(texts[0]!) > 0 || (this.isAsAWhole && this.texts.isMany(texts.join(BETWEEN))))) {
        this.notOfAny(...texts);
        return anyPartOf(...texts.filter((_, i) => i !== 1));
      }
      const text = this.texts.together(texts, world.ways, (each) => {
        this.notOfAny(each[1]);
        return each[0] === UNSET ? UNSET : this.isOfAny(each[0]) ? this.pieceOf(`${each[0]}${each[2] ?? ''}`) : change(each) ?? UNSET;
      });
      return text === UNSET ? undefined : text;
    };
    const cut = /^(##?|%%?)/.exec(rest)?.[0];
    if (cut) {
      const isFront = cut.startsWith('#');
      const isLongest = cut.length === 2;
      return kept([value, this.value(rest.slice(cut.length), world, 'pattern')], ([text = '', given = '']) => this.withPattern(given, world, either, (pattern) => {
        this.spend(0, given.length + (HAS_WILDCARDS_RE.test(given) ? text.length : 0));
        if (!pattern) return isUnknown(given) ? undefined : anyPartOf(text);
        if (pattern.hasClasses && isUnknown(text)) return undefined;
        const left = isFront ? text.slice(pattern.endOfStart(text, isLongest) ?? 0) : text.slice(0, pattern.startOfEnd(text, isLongest) ?? text.length);
        if (pattern.isTooMuch) return anyPartOf(text);
        return pattern instanceof PatternWithLists && pattern.canBeMissed ? anyPartOf(text, left) : left;
      }));
    }
    if (rest.startsWith('/')) {
      const isEach = rest[1] === '/';
      const from = rest.slice(isEach ? 2 : 1);
      const close = endOfPattern(from, from.startsWith('/') ? 1 : 0);
      const to = from.slice(close + 1);
      const putsIn = /[&$`\uE100-\uEFFF]/.test(to.replace(/\\[^]|'[^']*'|"[^"$`]*"/g, ''));
      const isEdge = !isEach && !/^[\\'"]/.test(from);
      return kept([value, this.value(from.slice(0, close), world, 'pattern'), this.value(to, world)], ([text = '', read = '', other = '']) => {
        const edge = isEdge ? /^[#%]/.exec(read)?.[0] : undefined;
        const given = edge ? read.slice(1) : read;
        if (given === '') {
          const added = putsIn ? either(other, withFound(other, ''), withFoundAndEscapes(other, '')) : other;
          return edge === '#' ? added + text : edge === '%' ? text + added : text;
        }
        return this.withPattern(given, world, either, (pattern) => {
          this.spend(0, text.length + given.length);
          if (!pattern) return isUnknown(given) ? undefined : anyPartOf(text, other);
          if (pattern.hasClasses && isUnknown(text)) return undefined;
          const start = edge === '#' ? 0 : edge === '%' ? pattern.startOfEnd(text, true) : undefined;
          // At the beginning of nothing at all, bash only looks for what begins with a `*`.
          const end = edge !== '#' ? text.length : text === '' && pattern instanceof PatternWithLists && !pattern.beginsWithAny ? undefined : pattern.endOfStart(text, true);
          const { parts, found }: Around = !edge ? pattern.around(text, isEach)
            : start === undefined || end === undefined ? { parts: [text], found: [] } : { parts: [text.slice(0, start), text.slice(end)], found: [text.slice(start, end)] };
          if (pattern.isTooMuch) return anyPartOf(text, other);
          const changed = this.putTogether(parts, other);
          const withLists = pattern instanceof PatternWithLists;
          if (withLists ? pattern.canBeMissedWithin : pattern.canBeMissed && found.length > 0) return anyPartOf(text, other, changed);
          // Nothing at all isn't always found at the end, nor where there is nothing else.
          const canBeKept = withLists && found[0] === '' && (edge === '%' || text === '') ? [text] : [];
          if (found.length === 0 || !putsIn || !/&|\\\\/.test(other)) return either(changed, ...canBeKept);
          const more = found.reduce((chars, each) => chars + each.length, 0) * (other.split('&').length - 1);
          if (!this.hasRoomFor(more, text.length + more)) return anyPartOf(text, other);
          return either(changed, ...canBeKept, ...[withFound, withFoundAndEscapes].map((put) => parts.map((part, i) => (i === 0 ? part : put(other, found[i - 1]!) + part)).join('')));
        });
      });
    }
    const letters = /^(\^\^?|,,?|@[ULu])/.exec(rest)?.[0];
    if (letters) {
      const isLower = letters.startsWith(',') || letters === '@L';
      const change = isLower ? (text: string) => text.toLowerCase() : (text: string) => text.toUpperCase();
      if (letters.length === 2 && letters !== '@u') return this.texts.over(value, `letters${isLower ? 'l' : 'u'}`, (piece) => aroundArguments(piece, change));
      return kept([value], ([text = '']) => `${change(text.slice(0, 1))}${text.slice(1)}`);
    }
    if (rest === '@E') return this.decoded(value, world);
    if (rest === '@Q') return kept([value], ([text = '']) => (isUnknown(text) ? undefined : quoted(text)));
    const part = /^:([^:]*)(?::([^]*))?$/.exec(rest);
    if (!part) return undefined;
    const [start, length] = [this.value(part[1] ?? '', world), part[2] === undefined ? '' : this.value(part[2], world)];
    this.notOfAny(start, length);
    return kept([value, start, length], ([text = '', ...numbers]) => {
      if (isUnknown(text)) return undefined;
      const [start = 0, length] = numbers.map((number, i) => (i === 1 && part[2] === undefined ? undefined : Number(number.trim() || 0)));
      if (!Number.isSafeInteger(start) || (length !== undefined && !Number.isSafeInteger(length))) return undefined;
      const tail = text.slice(start);
      return length === undefined ? tail : tail.slice(0, length);
    });
  }
}

/** What stands for a function or a text that is carried out: how everybody comes to it, and what comes of it. */
interface ForEverybody {
  start: World;
  /** The arguments and inputs that somebody came to it with. */
  readonly came: Set<string>;
  end: World | undefined;
  round: number;
  isOpen: boolean;
  /** What each of its commands came to when it was gone through last. */
  readonly commands: Map<ShellNode, GoneThrough>;
}
/** What a command came to with these things around it, and what it asked for. */
interface GoneThrough {
  readonly start: World;
  readonly end: World;
  /** What else it was read by. */
  readonly how: readonly number[];
  readonly heard: Heard;
  readonly puts: number;
  readonly putTogether: number;
}
/** What is set in a loop or a part, and for whoever asks that. For a part also what comes of it. */
interface SetInIt {
  readonly names: Set<string>;
  readonly answer: Answer;
}
/** With what it was called in this round, and how many of these calls it is just gone through for. */
interface Calls {
  open: number;
  readonly each: Set<string>;
}
/** A function is gone through for so many different calls by itself. */
const CALLS_APART = 8;

/** What one place of the command puts into a file: in this round and in the one before. */
interface Piece {
  readonly isAdded: boolean;
  round: number;
  now: Set<string>;
  before: Set<string>;
  /** Everything that it ever was, for one that goes on to become more. */
  all: string | undefined;
  /** It can be left out, and it can be put in more than once. */
  canBeMissing: boolean;
  isSeveral: boolean;
  /** How it stands in the file. */
  text: string | undefined;
}
/** So many different texts of one place are kept as they are. */
const PIECES_APART = 8;

/** These mean at each place what they were set to last, up to so many different things. */
const SET_LAST = ['PWD', 'OLDPWD', 'IFS'];
const MOST_LAST = 3;
const SHIFTS = new Set(['shift']);

/**
 * For a command that can't be gone through step by step to its end: goes through it as a whole instead, and again for as long as
 * something new comes of it. Whatever a name is set to anywhere it can mean everywhere, but where it was just set it means only that.
 * Each function is gone through once for each different way it is called, and from some number of these on once for all. So that comes
 * to an end however long the command is, and what it puts together at one place and carries out at another is found. In the later rounds
 * a command is only gone through again when something that it asked for has another answer now (`walk-dependencies.ts`).
 */
class AllAtOnce extends Reader {
  private readonly together = new OneForSeveral(this.texts, this);
  private readonly everybody = new Map<string, ForEverybody>();
  private readonly calls = new Map<string, Calls>();
  private readonly pipes = new Map<string, string>();
  private everywhere = new World(this.done.asked);
  /** What was set where it wasn't a function's own, and for each function what its own ones were set to in it. */
  private notOwn = new World(this.done.asked);
  private readonly own = new Map<string, World>();
  private readonly inBoth = new Map<string, { readonly here: Variable; readonly other: Variable; readonly both: Variable | undefined }>();
  /** The functions that are just gone through, the last one called last. */
  private readonly inFunctions: string[] = [];
  /** The variables that are set in each loop and each part, and those of them that are just gone through. */
  private readonly sets = new Map<string | ShellNode, SetInIt>();
  private readonly openParts: Array<{ readonly sets: SetInIt; readonly isCall: boolean }> = [];
  /** The function or the text that is just gone through. */
  private inPart: ForEverybody | undefined;
  private readonly answers = new Answers();
  /** Whether a few texts stand for themselves, as they do in the first rounds. */
  private readonly few = new Answer();
  /** What wasn't the name of anything when somebody asked. */
  private readonly unknown = { called: new Set<string>(), started: new Set<string>(), value: new Set<string>() };
  /** How often it turned out later that it is one. */
  private becameKnown = 0;
  /** What goes into each file, by the place that puts it there. */
  private readonly pieces = new Map<string, Map<object, Piece>>();
  /** How many ways can be taken or not to get to the present command. */
  private forks = 0;
  private round = 1;
  private isNew = false;

  constructor(around: Surroundings, parsed: Parsed, length: number, keepsWords: boolean) {
    super(around, parsed, length, MOST_STEPS_AT_ONCE);
    this.texts.keepsWords = keepsWords;
    // Most long scripts write into a file whose name isn't known, some of them only late.
    for (const name of [UNKNOWN, UNKNOWN_WORDS]) this.used.add(name);
    for (const kind of NAMES_OF_TEXTS) this.done.asked[kind].onAsk = (name) => { this.answers.ask(this.answers.to(kind, name)); };
    this.done.asked.variables.onAsk = (name) => { this.answers.noteVariable(withoutValue(name) ?? name); };
    this.texts.onFew = () => { this.answers.ask(this.few); };
  }

  override get isAsAWhole(): boolean {
    return true;
  }

  override carryOut(command: string, folder: string, all: boolean): void {
    this.startFolder = folder;
    this.steps = 0;
    this.everybody.clear();
    this.everywhere = new World(this.done.asked);
    this.notOwn = new World(this.done.asked);
    this.own.clear();
    for (this.round = 1; ; this.round += 1) {
      this.isNew = false;
      this.putTogetherSoFar = 0;
      this.calls.clear();
      if (this.texts.keepsFew !== this.isEarly) {
        this.texts.keepsFew = this.isEarly;
        this.answers.change(this.few);
        this.changes += 1;
      }
      this.askAgain();
      this.withEnd(this.text(command, new World(this.done.asked), all));
      if (this.isSpent || (!this.isNew && this.round > 1)) break;
      if (this.round < MOST_ROUNDS_AT_ONCE) continue;
      this.isCut = true;
      break;
    }
    this.isCut ||= this.isSpent || this.texts.isCut;
  }

  /** What is the same in the next round is written the same, so that it is known again. */
  override text(given: string, world: World, isFromValue: boolean): World {
    // Each text is gone through once, in however many ways one comes to it.
    const { tries } = this;
    this.tries = 1;
    const after = super.text(this.texts.reduced(given, 'everything'), world, isFromValue);
    this.tries = tries;
    return after;
  }

  protected override pipeFor(source: string): string {
    const known = this.pipes.get(source) ?? super.pipeFor(source);
    this.pipes.set(source, known);
    return known;
  }

  protected override one(node: Exclude<ShellNode, ListNode | PipelineNode>, start: World): World {
    const given = this.withAll(start);
    const commands = this.inPart?.commands;
    // In the first round what is found isn't kept yet, so everything is gone through once more.
    if (this.round === 1 || given.isElsewhere || !commands) return this.goThrough(node, given);
    const { puts, putTogetherSoFar } = this;
    const how = [this.knownInGeneral + this.becameKnown, this.nested, this.inValue, this.tries, Number(this.forks > 0), Number(this.isInLoop)];
    const before = commands.get(node);
    const known = before && this.asBefore(before, given, how);
    if (known) {
      if (known !== before) commands.set(node, known);
      this.spend(0, 1);
      this.answers.hear(known.heard);
      this.answers.again(known.heard);
      this.puts += known.puts;
      this.putTogetherSoFar += known.putTogether;
      return this.withAll(known.end);
    }
    const { result, heard } = this.answers.listening(() => this.goThrough(node, given));
    this.answers.hear(heard);
    commands.set(node, { start: given, end: result, how, heard, puts: this.puts - puts, putTogether: this.putTogetherSoFar - putTogetherSoFar });
    return result;
  }

  /** What it came to, if it would come to the same now. What other variables mean by now stays as it is. */
  private asBefore(before: GoneThrough, start: World, how: readonly number[]): GoneThrough | undefined {
    const { start: then, end, heard } = before;
    if (!how.every((each, i) => each === before.how[i]) || !isSameButNames(then, start) || !this.answers.isStill(heard)) return undefined;
    const others = start.variables.unlike(then.variables, isSameVariable);
    const [hasOtherArgs, hasOtherEnd] = [!isSameList(then.args, start.args), !isSameList(then.atEnd, start.atEnd)];
    if (hasOtherArgs) others.push(ARGUMENTS);
    if (hasOtherEnd) others.push(LEFT_FOR_THE_END);
    if (others.length === 0) return before;
    if (others.some((name) => SET_LAST.includes(name)) || this.answers.isAbout(heard, others)) return undefined;
    if ((hasOtherArgs && !isSameList(then.args, end.args)) || (hasOtherEnd && !isSameList(then.atEnd, end.atEnd))) return undefined;
    const changed = end.variables.unlike(then.variables, isSameVariable).map((name) => [name, end.variables.own(name)] as const);
    const now = { args: hasOtherArgs ? start.args : end.args, atEnd: hasOtherEnd ? start.atEnd : end.atEnd, variables: start.variables.withThese(changed) };
    return { ...before, start, end: Object.assign(end.copy(), now) };
  }

  private goThrough(node: Exclude<ShellNode, ListNode | PipelineNode>, given: World): World {
    const after = super.one(node, given);
    if (after.isElsewhere) return after;
    if (NAMES_OF_TEXTS.some((kind) => after[kind] !== given[kind])) {
      const changed = changedBetween(given, after, NAMES_OF_TEXTS);
      for (const own of this.pieces.keys()) changed.files.delete(own);
      if (countOf(changed) > 0 && this.together.addTo(this.everywhere, after, changed)) {
        for (const kind of NAMES_OF_TEXTS) for (const name of changed[kind]) this.answers.change(this.answers.to(kind, name));
        this.isMore();
      }
    }
    return this.withAll(after);
  }

  /** Looks once in each round whether something is a name by now that wasn't one, or can be set that couldn't. */
  private askAgain(): void {
    for (const name of this.answers.saidToBeNothing) if (!this.isSetNowhere(name)) this.answers.change(this.answers.to('nothing', name));
    const { called, started, value } = this.unknown;
    for (const name of called) if (super.isCalled(name)) this.becameKnown += Number(called.delete(name));
    for (const name of started) if (super.isStarted(name)) this.becameKnown += Number(started.delete(name));
    for (const name of value) if (super.isValue(name)) this.becameKnown += Number(value.delete(name));
  }

  override isCalled(text: string): boolean {
    const is = super.isCalled(text);
    if (!is) this.unknown.called.add(text);
    return is;
  }

  override isStarted(name: string): boolean {
    const is = super.isStarted(name);
    if (!is) this.unknown.started.add(name);
    return is;
  }

  override isValue(name: string): boolean {
    const is = super.isValue(name);
    if (!is) this.unknown.value.add(name);
    return is;
  }

  protected override isSetNowhere(name: string): boolean {
    const is = super.isSetNowhere(name);
    if (is) this.answers.ask(this.answers.to('nothing', name));
    return is;
  }

  protected override foundOut<T>(answers: Map<string, FoundOut<T>>, key: string, _: World, find: () => T): T {
    const known = answers.get(key);
    const answer = known?.heard ? known : this.answers.listening(find);
    answers.set(key, answer);
    if (answer.heard) this.answers.hear(answer.heard);
    return answer.result;
  }

  /** What still becomes more later than that is known only by its words, or not at all. */
  private get isEarly(): boolean {
    return this.round <= (this.texts.keepsWords ? ROUNDS_WITH_FEW : ROUNDS_FOR_A_SCRIPT);
  }

  /** Something can be more than it could so far. */
  private isMore(): void {
    this.changes += 1;
    this.isNew = true;
  }

  protected override branches(start: World, runs: ReadonlyArray<(inside: World) => World>): World {
    this.forks += 1;
    const after = super.branches(start, runs);
    this.forks -= 1;
    return after;
  }

  /**
   * What is put into a file at one place stands behind what is put there at the places before. So a script that a command writes piece
   * by piece is read as it comes to be, and not by the words in it.
   */
  protected override write(world: World, path: string, given: string, isAdded: boolean, place: object): void {
    if (world.isElsewhere) {
      super.write(world, path, given, isAdded, place);
      return;
    }
    const text = this.brief(this.texts.reduced(given, 'everything'));
    this.spend(0, text.length);
    const [isInFork, isInLoop] = [this.forks > 0, this.isInLoop];
    for (const [own] of this.filesAt(path, world)) {
      const goesIn = (): void => { this.goesInto(own, place, text, isAdded, isInFork, isInLoop); };
      goesIn();
      this.answers.noteDone(goesIn);
    }
    world.files = this.everywhere.files;
  }

  /** What is done here can be done several times. */
  private get isInLoop(): boolean {
    return this.openParts.some(({ isCall }) => !isCall);
  }

  private goesInto(file: string, place: object, text: string, isAdded: boolean, isInFork: boolean, isInLoop: boolean): void {
    const pieces = this.pieces.get(file) ?? new Map<object, Piece>();
    this.pieces.set(file, pieces);
    const piece = pieces.get(place) ?? { isAdded, round: 0, now: new Set(), before: new Set(), all: undefined, canBeMissing: false, isSeveral: false, text: undefined };
    pieces.set(place, piece);
    if (piece.round !== this.round) Object.assign(piece, { round: this.round, before: piece.now, now: new Set() });
    const [canBeMissing, isSeveral] = [piece.canBeMissing || isInFork, piece.isSeveral || piece.now.size > 0 || isInLoop];
    const isMore = !piece.before.has(text) && !piece.now.has(text);
    if (isMore && !this.isEarly) piece.all = this.texts.wide([...piece.all === undefined ? [...piece.before, ...piece.now] : [piece.all], text], false, 'worst');
    if (isMore || canBeMissing !== piece.canBeMissing || isSeveral !== piece.isSeveral) this.isMore();
    Object.assign(piece, { canBeMissing, isSeveral });
    piece.now.add(text);
    const was = piece.text;
    piece.text = this.inFile(piece);
    if (piece.text === was) return;
    const all = [...pieces.values()];
    const first = this.oneOfThem(all.flatMap(({ isAdded, text }) => (isAdded || text === undefined ? [] : [text])));
    this.everywhere.files = this.everywhere.files.with(file, this.putTogether([first, ...all.map(({ isAdded, text }) => (isAdded ? text ?? '' : ''))], '', piece.text.length));
    this.answers.change(this.answers.to('files', file));
    this.changes += 1;
  }

  private inFile({ now, before, all, isAdded, canBeMissing, isSeveral }: Piece): string {
    const text = all ?? this.oneOfThem([...new Set([...before, ...now])]);
    if (!isAdded || !(isSeveral || canBeMissing)) return text;
    if (!isSeveral) return this.texts.orNot(text, 1);
    // Whole lines can stand there in any order; what is part of one can become one with itself.
    return text.endsWith('\n') ? [1, 2].map((number) => this.texts.orNot(text, number)).join('') : this.texts.wide(['', text, `${text}${text}`], false, 'worst');
  }

  private oneOfThem(texts: readonly string[]): string {
    if (texts.length <= PIECES_APART) return this.texts.anyOf(texts);
    return this.texts.keepsWords ? this.texts.wide(texts, false, 'worst') : this.texts.anything;
  }

  /** A long text without the lines in which nothing stands that can matter later. They aren't known then. */
  private brief(text: string): string {
    if (text.length < LONG_FILE) return text;
    this.spend(0, text.length);
    const isIdle = (line: string): boolean => line !== '' && !DECIDES_RE.test(line) && !this.texts.canTell(line) && !this.isName(line);
    return this.texts.over(text, 'brief', (piece) => piece.split('\n').map((line) => (isIdle(line) ? UNKNOWN : line)).join('\n').replace(/(?:\uE000\n){2,}/g, `${UNKNOWN}\n`));
  }

  /**
   * What a name is set to anywhere, also only for one command or one round of a loop, is something that it can mean everywhere. From
   * there on it means just that, until ways meet or something is carried out in which it is set as well.
   */
  protected override put(world: World, name: string, variable: Variable): void {
    if (this.withArguments && hasArgument(name)) throw new NotForAny();
    this.answers.noteVariable(name);
    super.put(world, name, this.together.shortened(variable));
    if (world.isElsewhere || SET_LAST.includes(name)) return;
    this.noteSet(world, [name]);
    const changed = { ...namesOf(), variables: new Set([name]) };
    const isNew = [this.everywhere, world.outer?.has(name) ? this.ownOf() : this.notOwn].map((all) => this.together.addTo(all, world, changed));
    if (!isNew.includes(true)) return;
    this.answers.changeVariable(name);
    this.isMore();
  }

  /** Every loop and every part that is just gone through sets these, but none that is the own one of a function in it. */
  private noteSet(world: World, names: Iterable<string>): void {
    for (const name of names) {
      for (let i = this.openParts.length - 1; i >= 0; i -= 1) {
        const { sets, isCall } = this.openParts[i]!;
        if (isCall && world.outer?.has(name)) break;
        if (sets.names.has(name)) continue;
        sets.names.add(name);
        this.answers.change(sets.answer);
        this.isNew = true;
      }
    }
  }

  /** What is set in it, now and in the rounds before. */
  private setsOf(part: string | ShellNode): SetInIt {
    const sets = this.sets.get(part) ?? { names: new Set<string>(), answer: new Answer() };
    this.sets.set(part, sets);
    return sets;
  }

  /** A loop: at its beginning what is set in it can be what it was before as well as what it was set to in another round. */
  private inRounds(loop: ShellNode, start: World, run: (start: World) => World): World {
    const sets = this.setsOf(loop);
    this.answers.ask(sets.answer);
    this.openParts.push({ sets, isCall: false });
    const after = run(this.withoutThese(start, sets.names));
    this.openParts.pop();
    return after;
  }

  /** What isn't handed on can still be something there: what is set anywhere can be that everywhere. */
  protected override forChild(world: World): World {
    this.spend(1);
    const variables = world.variables.only(({ isExported }, name) => isExported || SET_LAST.includes(name), this.otherwise(undefined));
    return Object.assign(world.copy(), { outer: undefined, args: [], variables });
  }

  /** Every one that can be reached. That one can go round in a circle only counts when nothing else is reached: it can be another each time. */
  protected override followed(world: World, from: string, isToSet: boolean): string {
    const ends = new Set<string>();
    const seen = new Set([from]);
    let now: readonly string[] = [from];
    for (let left = MOST_REFERENCES; now.length > 0; left -= 1) {
      const next: string[] = [];
      for (const entry of now) {
        const held = this.texts.textsOf(this.heldBy(world, entry, isToSet), ALL_WAYS);
        this.spend(held.size);
        for (const each of held) {
          const to = goesOnTo(entry, each);
          if (to === entry || to === UNKNOWN) ends.add(to);
          else if (to !== '' && left > 0 && !seen.has(to)) next.push(to);
          seen.add(to);
        }
      }
      now = next;
    }
    return ends.size > 0 ? this.texts.eachOf([...ends]) : '';
  }

  protected override withEach(names: string, _: World, of: (name: string) => string, asWholeWords = false): string {
    return this.texts.wide([...this.texts.textsOf(names, ALL_WAYS)].map(of), asWholeWords, 'worst');
  }

  protected override forOneOf(_: string, __: string, value: string, old: string, ___: World, asWholeWords = false): string {
    return this.texts.wide([value, old], asWholeWords, 'worst');
  }

  private withoutThese(world: World, names: ReadonlySet<string>): World {
    this.answers.noteVariables(names);
    const variables = world.variables.without(names);
    return variables === world.variables ? world : Object.assign(world.copy(), { variables });
  }

  /** The same, with everything that each name can mean there. What a variable means that wasn't set right here is looked up when somebody asks. */
  private withAll(world: World): World {
    const { functions, aliases, files } = this.everywhere;
    const { variables, outer } = world;
    const isBound = variables.otherwise !== undefined && variables.otherwise.outer === outer;
    if (world.isElsewhere || (isBound && world.functions === functions && world.aliases === aliases && world.files === files)) return world;
    return Object.assign(world.copy(), { functions, aliases, files, variables: isBound ? variables : variables.for(this.otherwise(outer)) });
  }

  private otherwise(outer: World['outer']): Otherwise<Variable> {
    const key = this.inFunctions.at(-1) ?? '';
    return {
      outer,
      of: (name) => {
        this.answers.askForVariable(name);
        return (outer?.has(name) ? this.inFunction(name, key) : undefined) ?? this.everywhere.variables.own(name);
      },
    };
  }

  /** The variables that are the function's own ones, with what they were set to in it. */
  private ownOf(key = this.inFunctions.at(-1) ?? ''): World {
    const own = this.own.get(key) ?? new World(this.done.asked);
    this.own.set(key, own);
    return own;
  }

  /** What such a variable can mean there: what it was set to in the function, and what it was set to where it isn't one of a function. */
  private inFunction(name: string, inside: string): Variable | undefined {
    const worlds = [this.ownOf(inside), this.notOwn];
    const [here, other] = worlds.map(({ variables }) => variables.own(name));
    if (!here || !other) return here ?? other;
    const key = `${inside}\0${name}`;
    const known = this.inBoth.get(key);
    if (known?.here === here && known.other === other) return known.both;
    const both = this.together.eitherOf(name, worlds);
    this.inBoth.set(key, { here, other, both });
    return both;
  }

  protected override once(it: ShellNode | string, world: World, run: (start: World) => World): World {
    if (typeof it !== 'string') return run(world);
    const isCall = it.startsWith(CALL);
    // What is set by a text can be one of the function's own.
    const where = !isCall && world.outer && world.outer.size > 0 ? this.inFunctions.at(-1) ?? '' : '';
    const name = `${Number(world.isElsewhere)}${Number(this.inValue > 0)} ${it}${where}`;
    const calls = this.callsOf(name);
    const key = this.partFor(name, calls, (isCall ? world.args : this.argsOf(world)) ?? []);
    const own = this.everybody.get(key) ?? { start: world, came: new Set<string>(), end: undefined, round: 0, isOpen: false, commands: new Map<ShellNode, GoneThrough>() };
    this.everybody.set(key, own);
    const start = this.ofBothBeginnings(own.start, Object.assign(world.copy(), { printed: '', isHeard: world.isHeard || own.start.isHeard, atEnd: [] }));
    const { args, input, inputPath } = own.start;
    const came = [world.input ?? UNSET, world.inputPath ?? UNSET, ...world.args ?? [UNSET]].join('\0');
    // It stands for that already. Put together once more it could come out otherwise, and that would never end.
    if (own.came.has(came)) Object.assign(start, { args, input, inputPath });
    own.came.add(came);
    start.variables = start.variables.onlyThese(SET_LAST);
    const sets = this.setsOf(key);
    const isKnown = own.round > 0 && own.start.isHeard === start.isHeard && isSameStart(own.start, start, SET_LAST);
    if (!isKnown) this.answers.change(sets.answer);
    own.start = start;
    // Once in each round. What comes to it later is gone through in the next one.
    if (own.isOpen || own.round === this.round) {
      this.isNew ||= !isKnown;
      sets.answer.isOutdated ||= !isKnown;
    } else {
      Object.assign(own, { isOpen: true, round: this.round });
      sets.answer.isOutdated = false;
      // In how many ways one comes to it doesn't count: it is gone through once.
      const { tries, inPart } = this;
      this.tries = 1;
      calls.open += 1;
      if (isCall) this.inFunctions.push(key);
      this.openParts.push({ sets, isCall });
      this.inPart = own;
      const { result: end, heard } = this.answers.listening(() => run(this.withAll(start)));
      sets.answer.heard = heard;
      this.inPart = inPart;
      this.openParts.pop();
      if (isCall) this.inFunctions.pop();
      calls.open -= 1;
      this.tries = tries;
      const all = own.end ? this.ofBoth(own.end, end) : this.ofBoth(end, end);
      if (!own.end || all.printed !== own.end.printed || !isSameStart(all, own.end, SET_LAST)) {
        this.isNew = true;
        this.answers.change(sets.answer);
      }
      Object.assign(own, { isOpen: false, end: all });
    }
    sets.answer.again ??= () => { this.doAgain(own, sets.answer); };
    this.answers.ask(sets.answer);
    this.noteSet(world, sets.names);
    return this.behindOne(this.withoutThese(world, sets.names), own);
  }

  /** What a part does in each round, once, where nothing else would come of it than before. */
  private doAgain(own: ForEverybody, { heard }: Answer): void {
    if (own.isOpen || own.round === this.round) return;
    own.round = this.round;
    if (heard) this.answers.again(heard);
  }

  /**
   * What is called with something else each time is gone through for each of these, up to a few. What calls itself again is gone through
   * once for all of them.
   */
  private partFor(it: string, calls: Calls, args: readonly string[]): string {
    if (args.length === 0) return it;
    const own = args.map((arg) => this.texts.wide([arg], isList(arg), 'worst')).join(BREAK);
    if (calls.open > 0 || (!calls.each.has(own) && calls.each.size >= CALLS_APART)) return it;
    calls.each.add(own);
    this.answers.noteDone(() => {
      const now = this.callsOf(it);
      if (now.each.size < CALLS_APART) now.each.add(own);
    });
    return `${it}\0${own}`;
  }

  private callsOf(it: string): Calls {
    const calls = this.calls.get(it) ?? { open: 0, each: new Set<string>() };
    this.calls.set(it, calls);
    return calls;
  }

  /** How things stand behind it. */
  private behindOne(world: World, { start, end }: ForEverybody): World {
    const after = this.withAll(world).copy();
    if (!end) return this.say(after, undefined);
    if (world.isHeard) after.printed = this.withMore(after.printed, end.printed);
    if (!isSameList(start.args, end.args)) after.args = end.args;
    if (start.input !== end.input) after.input = end.input;
    if (start.inputPath !== end.inputPath) after.inputPath = end.inputPath;
    for (const name of SET_LAST) {
      const last = end.variables.peek(name);
      if (last && !isSameVariable(last, start.variables.peek(name))) after.put(name, last);
    }
    if (end.atEnd.length > 0) {
      this.answers.noteVariable(LEFT_FOR_THE_END);
      after.atEnd = [...new Set([...world.atEnd, ...end.atEnd])];
    }
    after.isAllExported = end.isAllExported;
    after.isFolderFromValue = end.isFolderFromValue;
    return after;
  }

  /** What either of these can be. */
  private ofBoth(one: World, other: World): World {
    const both = this.ofBothBeginnings(one, other);
    const differing = one.variables.differing([other.variables]).filter((name) =>
      !SET_LAST.includes(name) && !(one.variables.own(name) && isSameVariable(one.variables.own(name), other.variables.own(name))));
    both.variables = both.variables.without(differing);
    return both;
  }

  /** The same without the variables that were set right there. */
  private ofBothBeginnings(one: World, other: World): World {
    const names = SET_LAST.filter((name) => !isSameVariable(one.variables.peek(name), other.variables.peek(name)));
    const both = this.together.ofBoth(one, other, names);
    for (const name of names) {
      const last = both.variables.peek(name);
      const text = last?.items.get('0') ?? '';
      if (last && (this.texts.waysOf(text) > MOST_LAST || (hasPlaces(text) && this.texts.any(text, 'unknown', isUnknown)))) both.put(name, { ...last, items: new Map([['0', this.lastOf(text)]]) });
    }
    return Object.assign(both, { ways: ALL_WAYS });
  }

  /** Of many folders, which can lead further each time, only those are kept in which everything is. */
  private lastOf(text: string): string {
    // With the arguments that it gets there can be fewer of them.
    if (this.isOfAny(text)) throw new NotForAny();
    const home = this.around.variable('HOME') ?? '/';
    const isBig = (path: string): boolean => path === '/' || `${home}/`.startsWith(`${path}/`);
    return this.texts.wide([UNKNOWN, ...[...this.texts.textsOf(text, ALL_WAYS)].filter(isBig)], false, 'everything');
  }

  protected override meet(_: number, ends: readonly World[], start: World): World {
    const [first = start, ...others] = new Set(ends);
    return Object.assign(others.reduce((all, end) => this.ofBoth(all, end), first).copy(), { ways: start.ways });
  }

  protected override whileLoop(parts: readonly ShellNode[], start: World, isUntil: boolean): World {
    const [condition, body] = parts;
    if (!condition) return start;
    return this.inTurn(parts, start, isUntil) ?? this.inRounds(condition, start, (inside) => {
      const before = inside.copy();
      const isShifted = [condition, body].some((each) => each && hasWord(each, SHIFTS));
      const args = isShifted ? this.argsOf(before) : undefined;
      if (args && args.length > 0) before.args = [this.texts.wide([joined(args)], true, 'worst')];
      const asked = this.all(condition, before);
      return body ? this.meet(0, [asked, this.all(body, asked)], start) : asked;
    });
  }

  protected override rounds(items: readonly string[], body: ShellNode, start: World, round: (item: string, before: World) => World): World {
    const words = [...new Set(items)].flatMap((item) => (isList(item) ? [...this.texts.wordsIn(item) ?? [UNKNOWN]] : [item]));
    return words.length === 0 ? start : this.inRounds(body, start, (inside) => this.meet(0, [inside, round(this.texts.wide(words, false, 'worst'), inside)], start));
  }

  /** Words that can come in very many ways are gone through by what is in them, once with everything that can be done with it. */
  protected override cleared(
    name: string, args: readonly string[], at: number, world: World, then: (args: readonly string[], inside: World) => World, alike?: Alike,
  ): World {
    if (!this.isTooWide(args)) return super.cleared(name, args, at, world, then, alike);
    const words = this.inOne(args);
    const open = words.findIndex(hasPlaces);
    return open < 0 ? then(words, world) : super.cleared(name, words, open, world, then, alike);
  }

  protected override note(words: readonly string[], world: World, redirect?: { readonly op: string; readonly path: string }): void {
    // The first time it isn't known yet what each name can mean.
    if (this.round === 1) return;
    // What it is given to read is carried out whatever else it is given.
    if (world.input !== undefined && this.carriesOutInput(words, world.input)) super.note([words[0] ?? '', ...IN_FRONT.has(programOf(words[0] ?? '')) ? ['-s'] : []], world);
    const [name = '', ...args] = words;
    // What is always there goes together with each of the others.
    const always = DOES_IT_ITSELF[programOf(name)] ? args.filter((arg) => !hasPlaces(arg)) : [];
    const own = !this.isTooWide(words) ? words : hasPlaces(name) ? this.inOne(words) : [name, ...always, ...this.inOne(always.length > 0 ? args.filter(hasPlaces) : args)];
    // One name with blanks in it doesn't name what stands behind these.
    const named = DOES_IT_ITSELF[programOf(own[0] ?? '')] ? own.map((word) => (isList(word) ? word : this.texts.over(word, 'one name', (text) => text.replace(/\s+/g, '_')))) : own;
    super.note(named, world.input === undefined ? world : Object.assign(world.copy(), { input: undefined }), redirect);
  }

  /** Whether that program does what stands in its input. Of one that isn't known only when it gets the same one each time. */
  private carriesOutInput([name = '', ...args]: readonly string[], input: string): boolean {
    const program = programOf(this.plain(name));
    if (isUnknown(program)) return !hasPlaces(input);
    if (CARRIES_OUT_INPUT.has(program)) return true;
    return IN_FRONT.has(program) && args.some((arg) => (hasPlaces(arg) ? this.texts.any(arg, 'as a shell', (piece) => AS_A_SHELL_RE.test(piece)) : AS_A_SHELL_RE.test(arg)));
  }

  private isTooWide(words: readonly string[]): boolean {
    return words.reduce((all, word) => all * this.texts.waysOf(word), this.tries) > ALL_TRIED;
  }

  /** One list that stands for all that these words can be, by what is in them. */
  private inOne(words: readonly string[]): readonly string[] {
    return this.texts.entriesOf(this.texts.wide([joined(words)], true, 'worst'));
  }

  protected override read(args: readonly string[], world: World): void {
    const { input } = world;
    if (input !== undefined) world.input = this.anyLineOf(input);
    super.read(args, world);
    world.input = input;
  }

  private anyLineOf(input: string): string {
    const lines = this.texts.wordsIn(this.texts.over(input, 'one for each line', (piece) => piece.replaceAll('\n', BREAK), true));
    return `${lines ? this.texts.wide([...lines], false, 'worst') : UNKNOWN}\n`;
  }
}

interface FoundForAny extends ForArguments {
  readonly found: ReadonlyMap<string, ReadonlySet<string>>;
  readonly unfollowed: ReadonlyMap<string, ReadonlySet<string>>;
}

/** What it comes to when all of it is gone through at once, and what is found in steps before these are too many. */
interface KnownForAny {
  readonly atOnce: FoundForAny;
  readonly inSteps: FoundForAny | 'depends on them';
}

/** What a command comes to whatever arguments its scripts get, by the folder it begins in. Nothing where that depends on them. */
export type ForAny = ReadonlyMap<string, KnownForAny | undefined>;

/** The command without the arguments of its scripts that are nothing but names to them. Two that are the same then can share a `ForAny`. */
export const withoutArguments = (command: string, home: string | undefined, onlyNames: boolean): string | undefined =>
  withAnyArguments(withoutMarks(command), home, onlyNames)?.command;

/** Finds out what the scripts of a command do whatever arguments they get. That takes about as long as `writtenOut`. */
export function forAnyArguments(command: string, around: Surroundings, all = false, onlyNames = false): ForAny {
  const forAny = new Map<string, KnownForAny | undefined>();
  const any = withAnyArguments(withoutMarks(command), around.variable('HOME'), onlyNames);
  const parsed: Parsed = new Map();
  if (any) {
    for (const folder of new Set(around.startsIn)) {
      const reader = new AllAtOnce(around, parsed, command.length, false);
      const atOnce = reader.carryOutForAny(any.command, folder, all);
      forAny.set(folder, atOnce && !reader.isCut
        ? { atOnce, inSteps: new Reader(around, parsed, command.length).carryOutForAny(any.command, folder, all) ?? 'depends on them' }
        : undefined);
    }
  }
  return forAny;
}

/**
 * What a command comes to where that isn't seen in it as it is written. With `all`, what is seen in it as well. In `forAny` stands what is
 * known of its scripts for any arguments.
 */
export function writtenOut(command: string, around: Surroundings, all = false, forAny?: ForAny, onlyNames = false): CarriedOut {
  const found = new Map<string, Set<string>>();
  const unfollowed = new Map<string, Set<string>>();
  const addAll = (to: Map<string, Set<string>>, from: ReadonlyMap<string, ReadonlySet<string>>): void => {
    for (const [cwd, commands] of from) to.set(cwd, new Set([...to.get(cwd) ?? [], ...commands]));
  };
  /** What its scripts get when it begins in that folder. With `CDPATH` a `cd` leads elsewhere. */
  const givenIn = (folder: string): readonly string[] | undefined =>
    withAnyArguments(withoutMarks(command), around.variable('HOME'), onlyNames, isUnknown(folder) || around.variable('CDPATH') ? undefined : folder)?.given;
  const isScript = (path: string, folder: string): boolean =>
    (path.startsWith('/') || !isUnknown(folder)) && around.script(posix.resolve(path.startsWith('/') ? '/' : folder, path)) !== undefined;
  /** Whether what was found out for any arguments holds with these. */
  const holds = (known: KnownForAny['inSteps'] | undefined, given: readonly string[] | undefined): boolean => {
    if (!known || known === 'depends on them' || !given || !holdsWith(known, given, isGoneThrough, isScript, isSameWithOption)) return false;
    addAll(found, known.found);
    addAll(unfollowed, known.unfollowed);
    return true;
  };
  const openForAny: string[] = [];
  let isWhole = true;
  let areScriptsWhole = true;
  const parsed: Parsed = new Map();
  for (const folder of new Set(around.startsIn)) {
    /** Whether it was read to its end that way. */
    const isReadBy = (reader: Reader): boolean => {
      reader.carryOut(withoutMarks(command), folder, all);
      addAll(found, reader.found);
      addAll(unfollowed, reader.unfollowed);
      return !reader.isCut;
    };
    // Something is only known for any arguments where a script wasn't read to its end in steps.
    const knownForAny = forAny?.get(folder);
    const given = knownForAny && givenIn(folder);
    const isKnown = holds(knownForAny?.inSteps, given);
    const inSteps = new Reader(around, parsed, command.length);
    if (!isKnown && isReadBy(inSteps)) continue;
    // A script does what it does: no command is made of the words in it that isn't there.
    const byItself = { ...around, script: () => undefined };
    const hasScripts = isKnown || inSteps.hasScripts;
    if (hasScripts) {
      const isKnownAtOnce = holds(knownForAny?.atOnce, given);
      if (!forAny?.has(folder) || (knownForAny && !isKnownAtOnce)) openForAny.push(folder);
      // Nobody can hand in a script in smaller parts, so one that is too much is judged by what was found in it until then.
      areScriptsWhole = (isKnownAtOnce || isReadBy(new AllAtOnce(around, parsed, command.length, false))) && areScriptsWhole;
    }
    if (!hasScripts || !isReadBy(new Reader(byItself, parsed, command.length))) isWhole = isReadBy(new AllAtOnce(byItself, parsed, command.length, true)) && isWhole;
  }
  const inParts = (from: ReadonlyMap<string, ReadonlySet<string>>, isUnfollowed: boolean): WrittenOut[] => [...from].flatMap(([cwd, all]) => {
    const commands = [...all];
    return Array.from({ length: Math.ceil(commands.length / COMMANDS_TOGETHER) }, (_, i) =>
      ({ commands: commands.slice(i * COMMANDS_TOGETHER, (i + 1) * COMMANDS_TOGETHER), cwd, isUnfollowed }));
  });
  return { found: [...inParts(found, false), ...inParts(unfollowed, true)], isWhole, areScriptsWhole, openForAny };
}
