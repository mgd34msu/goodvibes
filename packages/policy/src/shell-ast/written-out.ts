/**
 * Goes through a command the way the shell would and writes out the programs it comes to, with the values in the places of the
 * variables: `C="rm -rf /"; eval "$C"` comes to `rm -rf /`. Nothing is run for it. A value is put in where it is known from the
 * command itself or its surroundings, and after a branch every possible one is; whatever can't be known stays an ordinary word.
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
  type ShellNode,
  type ShellRedirect,
  type SubshellNode,
} from './parser.ts';
import { SHELL_RESERVED_WORDS, decodeAnsiCBody, findAnsiCQuoteClose, findBacktickClose, unescapeBacktickBody } from './quoting.ts';
import { AUTOSSH_VALUE_FLAG_CHARS, SSH_VALUE_FLAG_CHARS, consumeSshClusteredFlag } from './ssh-recipients.ts';
import { tokenizeShell, type ShellWord } from './word-parser.ts';

export interface Surroundings {
  /** What a variable holds that the command doesn't set itself. */
  readonly variable: (name: string) => string | undefined;
  /** What stands in a script for the shell, when it can be read. */
  readonly script: (path: string) => string | undefined;
  readonly cwd: string;
}

export interface WrittenOut {
  readonly text: string;
  readonly cwd: string;
}

/**
 * How much work a command gets at most, so that none can hold up the check, however it is nested or calls itself. A command that
 * is carried out is one step, and so are this many characters that are gone through. What is left after that isn't read.
 */
const MAX_STEPS = 20_000;
const CHARS_A_STEP = 200;
/** Few enough for one text to be read to its end. */
const COMMANDS_TOGETHER = 200;
const MAX_NESTED = 12;
const MAX_NESTED_VALUES = 40;
const MAX_WORLDS = 32;
const MAX_CHOICES = 16;
const MAX_NODES = 16_384;
const MAX_VALUE_CHARS = 1_000_000;
const MAX_PATTERN_WORK = 2_000_000;
/** How often a loop goes round whose end can't be told. */
const MAX_ROUNDS = 4;

/** Stands in a text for something that can't be known, and for the same without quotes, which can come to any number of words. */
const UNKNOWN = '\uE000';
const UNKNOWN_WORDS = '\uE001';
const UNKNOWN_SOURCE = '${__gv_unknown__}';
const UNKNOWN_WORD = 'gv-unknown';
const UNKNOWN_FOLDER = `/${UNKNOWN_WORD}`.repeat(8);
/** These characters without quotes are more than themselves. In a text they stand as a mark then. */
const LIVE = '*?[]~';
const LIVE_FROM = 0xe010;
const LIVE_TILDE = String.fromCharCode(LIVE_FROM + LIVE.indexOf('~'));
const MARKS_RE = /[\uE000-\uE01F]/g;
const live = (char: string): string => String.fromCharCode(LIVE_FROM + LIVE.indexOf(char));
const isUnknown = (text: string): boolean => text.includes(UNKNOWN) || text.includes(UNKNOWN_WORDS);

/** A text as the shell would read it as a command. */
const asSource = (text: string): string => text.replace(MARKS_RE, (mark) => LIVE[mark.charCodeAt(0) - LIVE_FROM] ?? UNKNOWN_SOURCE);
/** A text by itself. What isn't known stays marked. */
const plain = (text: string): string => text.replace(/[\uE010-\uE01F]/g, (mark) => LIVE[mark.charCodeAt(0) - LIVE_FROM] ?? '');

const PLAIN_RE = /^[\w@%+:./=,-]+$/;
const quoted = (text: string): string => `'${text.replaceAll("'", `'\\''`)}'`;

/** An argument in a text that is read once more. */
const writtenArgument = (word: string): string => word.replace(/[^\uE000-\uE01F]+/g, quoted) || "''";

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
/** They neither start nor delete anything, whatever they are given. */
const QUIET = new Set([
  'echo', 'printf', 'true', 'false', 'test', '[', ':', 'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'sort', 'uniq', 'cut', 'tr', 'rev', 'date', 'pwd', 'whoami',
  'id', 'uname', 'sleep', 'mkdir', 'touch', 'basename', 'dirname', 'realpath', 'readlink', 'stat', 'diff', 'cmp', 'which', 'type', 'base64', 'seq', 'wait', 'jobs', 'shopt', 'umask', 'ulimit',
]);
/** What the never-run list is about, in the words of a command or in a text given to it. */
const MATTERS_RE = /(?<![\w-])(?:rm|rmtree|rmsync|chmod|tee|dd|find|mkfs[\w.]*)(?![\w-])|\/dev\//i;
const NAMES_THAT_MATTER = ['rm', 'chmod', 'dd', 'tee', 'find', 'sh', 'bash'];
const STARTS_ITSELF_RE = /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/;
const NAME_RE = /^[A-Za-z_]\w*$/;
const NAME_AT_RE = /[A-Za-z_]\w*|[0-9@*#?$!-]/y;
const LEAVES = new Set(['break', 'return', 'exit', 'continue']);

interface Variable {
  /** By their place; a plain value is the one at 0, and one that was taken away has none. */
  readonly items: ReadonlyMap<string, string>;
  readonly isExported: boolean;
  readonly letters?: 'l' | 'u' | undefined;
  /** It holds the name of another one and stands for that. */
  readonly isReference?: boolean | undefined;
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

  all(): Array<readonly [string, T]> {
    return [...new Map([...this.base, ...this.newer])].flatMap(([name, value]) => (value === undefined ? [] : [[name, value] as const]));
  }
}

/** One way things can stand when a command begins. */
class World {
  variables = new Named<Variable>();
  functions = new Named<ShellNode>();
  aliases = new Named<string>();
  /** Files that were written with a known text. */
  files = new Named<string>();
  args: readonly string[] | undefined;
  /** What is left of the standard input, when it is known, or the file it comes from. */
  input: string | undefined;
  inputPath: string | undefined;
  hasRead = false;
  hasInputEnded = false;
  /** What was written to the standard output so far. */
  printed = '';
  /** What the variables of the running function were before it. */
  outer: ReadonlyMap<string, Variable | undefined> | undefined;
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
  forChild(): World {
    const child = this.copy();
    child.variables = new Named(new Map(this.variables.all().filter(([, { isExported }]) => isExported)));
    child.outer = undefined;
    child.args = [];
    return child;
  }
}

type Worlds = readonly World[];

/** Puts the parts of a word together. Without `separators` it stays one word. */
class Words {
  private readonly done: string[] = [];
  private open: string | undefined;

  constructor(private readonly separators: string | undefined) {}

  add(text: string): void {
    this.open = (this.open ?? '') + text;
  }

  private next(): void {
    if (this.open !== undefined) this.done.push(this.open);
    this.open = undefined;
  }

  /** A value without quotes: it is split into words, and its wildcards count. */
  addValue(value: string): void {
    const { separators } = this;
    if (separators === undefined) {
      this.add(value);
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

  addList(values: readonly string[], isQuoted: boolean): void {
    if (this.separators === undefined) {
      this.add(values.join(' '));
      return;
    }
    values.forEach((value, i) => {
      if (i > 0) this.next();
      if (isQuoted) this.add(value);
      else this.addValue(value);
    });
  }

  end(): string[] {
    this.next();
    return this.done;
  }
}

/** `word` is split and its wildcards count, `value` stands behind `NAME=`, `text` in double quotes or a here-document, `pattern` in `${X#…}`. */
type Mode = 'word' | 'value' | 'text' | 'pattern';

const ESCAPE_IN_TEXT_RE = /[$`"\\\n]/;

/** What `printf` makes of it. */
function formatted(format: string, args: readonly string[]): string {
  let out = '';
  let at = 0;
  do {
    const from = at;
    let end = 0;
    for (const match of format.matchAll(/%(?:%|[-+ #0]*\d*(?:\.(\d+))?([A-Za-z])|\([^)]*\)T)/g)) {
      out += decodeAnsiCBody(format.slice(end, match.index));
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
      else if (kind === 'b') out += decodeAnsiCBody(arg);
      else if (kind === 'c') out += arg.slice(0, 1);
      else if (base !== undefined && Number.isSafeInteger(number)) out += kind === 'X' ? number.toString(base).toUpperCase() : number.toString(base);
      else out += UNKNOWN;
    }
    out += decodeAnsiCBody(format.slice(end));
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

interface Choice {
  now: number;
  readonly of: number;
}

class Reader {
  /** The commands that a value has come into, or that stand before what can't be read, by the folder they run in. */
  readonly found = new Map<string, Set<string>>();
  private steps = 0;
  private nested = 0;
  private nestedValues = 0;
  /** Greater than 0 while a text is carried out that came from a value. */
  private inValue = 0;
  /** How many values were put in, and how many before the present command. */
  private puts = 0;
  private putsBefore = 0;
  private choices: Choice[] = [];
  private chosen = 0;
  private piped = 0;
  private readonly numbers = new WeakMap<object, number>();
  private lastNumber = 0;

  constructor(private readonly around: Surroundings) {}

  private spend(steps: number, chars = 0): void {
    this.steps += steps + chars / CHARS_A_STEP;
  }

  /** For a list that is copied. */
  private spendOnItems(count = 0): void {
    this.spend(0, count * 10);
  }

  private get isSpent(): boolean {
    return this.steps > MAX_STEPS;
  }

  /** Carries a text out. Gives back how things can stand after it. */
  text(text: string, worlds: Worlds, isFromValue: boolean): Worlds {
    this.spend(0, text.length);
    if (this.nested >= MAX_NESTED || this.isSpent) return worlds;
    const source = asSource(text);
    const itself = isFromValue ? STARTS_ITSELF_RE.exec(source)?.[0] : undefined;
    if (itself !== undefined) this.keep(itself, UNKNOWN_FOLDER);
    if (itself !== undefined || !source.trim()) return worlds;
    const parsed = parseCommandASTBounded(source, { maxNodes: MAX_NODES, readsWhatRuns: true });
    const node = parsed.ok ? parsed.ast : parsed.runs;
    if (!node) return worlds;
    const isNew = isFromValue || !parsed.ok;
    this.nested += 1;
    if (isNew) this.inValue += 1;
    const after = this.all(node, worlds);
    if (isNew) this.inValue -= 1;
    this.nested -= 1;
    return after;
  }

  /** What was left for the end with `trap`. */
  withEnd(worlds: Worlds): Worlds {
    if (worlds.every(({ atEnd }) => atEnd.length === 0)) return worlds;
    return this.distinct(worlds.flatMap((world) => {
      const { atEnd } = world;
      world.atEnd = [];
      return atEnd.reduce<Worlds>((before, each) => this.text(each, before, true), [world]);
    }));
  }

  private numberOf(object: object): number {
    const number = this.numbers.get(object) ?? (this.lastNumber += 1);
    this.numbers.set(object, number);
    return number;
  }

  private keyOf(world: World): string {
    const { variables, functions, aliases, files, args, input, printed, atEnd } = world;
    const key = JSON.stringify([
      variables.all().map(([name, { items, isExported }]) => [name, isExported, ...items]),
      this.numberOf(functions), this.numberOf(aliases), this.numberOf(files), args ?? null, input ?? null, printed, atEnd,
    ]);
    this.spend(0, key.length);
    return key;
  }

  /** Where several ways come together again. */
  private distinct(worlds: Worlds): Worlds {
    if (worlds.length < 2 || this.isSpent) return worlds.slice(0, 1);
    const different = [...new Map(worlds.map((world) => [this.keyOf(world), world])).values()];
    if (different.length <= MAX_WORLDS) return different;
    // Each value of each variable is still there afterwards, only not in every combination.
    const values = [...new Set(different.flatMap(({ variables }) => variables.all().map(([name]) => name)))].map((name) => {
      const each = different.map(({ variables }) => variables.get(name));
      return [name, [...new Map(each.map((variable) => [JSON.stringify([...variable?.items ?? []]), variable])).values()]] as const;
    });
    return Array.from({ length: Math.min(MAX_WORLDS, Math.max(1, ...values.map(([, each]) => each.length))) }, (_, i) => {
      const world = different[i]!.copy();
      for (const [name, each] of values) if (each.length > 1) world.put(name, each[i % each.length]);
      return world;
    });
  }

  private all(node: ShellNode, worlds: Worlds): Worlds {
    const after = worlds.flatMap((world) => this.one(node, world));
    return after.length > worlds.length ? this.distinct(after) : after;
  }

  /** What is given stays as it was; how things stand afterwards are new ones. */
  private one(node: ShellNode, start: World): Worlds {
    if (node.kind === 'list') return this.list(node.items, start);
    if (node.kind === 'pipeline') return this.pipeline(node.commands, start);
    const { choices, chosen, putsBefore } = this;
    const own: Choice[] = [];
    const after: World[] = [];
    let last: Choice | undefined;
    for (let rounds = 0; rounds === 0 || (last && rounds < MAX_CHOICES && !this.isSpent); rounds += 1) {
      this.spend(1);
      this.choices = own;
      this.chosen = 0;
      this.putsBefore = this.puts;
      const world = start.copy();
      after.push(...(this.isSpent ? [world] : node.kind === 'command' ? this.command(node, world) : this.redirected(node.redirects, world, (inside) => this.group(node, inside))));
      own.length = Math.min(own.length, this.chosen);
      for (last = own.at(-1); last && last.now + 1 >= last.of; last = own.at(-1)) own.pop();
      if (last) last.now += 1;
    }
    this.choices = choices;
    this.chosen = chosen;
    this.putsBefore = putsBefore;
    return after;
  }

  /** One of several possibilities. The command is gone through again for each of the others. */
  private choose(of: number): number {
    if (of < 2) return 0;
    const at = this.chosen;
    this.chosen += 1;
    return (this.choices[at] ??= { now: 0, of }).now;
  }

  private group(node: SubshellNode | BraceGroupNode | CompoundNode, world: World): Worlds {
    if (node.kind === 'compound') return this.compound(node, world);
    return node.kind === 'brace-group' ? this.all(node.body, [world]) : this.child(world, world.copy(), (own) => this.all(node.body, [own]));
  }

  private list(items: ListNode['items'], start: World): Worlds {
    let worlds: Worlds = [start];
    let joint: ListNode['items'][number]['operator'];
    for (const { node, operator } of items) {
      const mayBeSkipped = joint === '&&' || joint === '||';
      const after = this.all(node, worlds);
      if (operator !== '&') worlds = mayBeSkipped ? this.distinct([...after, ...worlds]) : after;
      joint = operator;
    }
    return worlds;
  }

  private pipeline(commands: readonly ShellNode[], start: World): Worlds {
    const first = start.copy();
    first.printed = '';
    return commands.reduce<Worlds>((worlds, command, i) => this.distinct(this.all(command, worlds).map((ended) => {
      const next = start.copy();
      next.files = ended.files;
      if (i === commands.length - 1) next.printed = start.printed + ended.printed;
      else Object.assign(next, { input: ended.printed, inputPath: undefined, printed: '' });
      return next;
    })), [first]);
  }

  /** What a program that is started from here does changes nothing here but files and what was printed. */
  private child(world: World, inside: World, run: (inside: World) => Worlds): Worlds {
    inside.printed = '';
    inside.atEnd = [];
    return this.distinct(this.withEnd(run(inside)).map((ended) => {
      const after = world.copy();
      after.printed = world.printed + ended.printed;
      if (!ended.isElsewhere) after.files = ended.files;
      return after;
    }));
  }

  private compound({ keyword, body, headerWords = [], name, arithmeticHeader }: CompoundNode, world: World): Worlds {
    switch (keyword) {
      case 'function': {
        const [first] = body;
        if (name !== undefined && first) world.functions = world.functions.with(name, first);
        return [world];
      }
      case '[[':
      case 'case':
        for (const { raw } of headerWords) this.value(raw, world);
        return this.distinct([...body.flatMap((branch) => this.one(branch, world)), world]);
      case 'if': {
        let worlds: Worlds = [world];
        const ended: World[] = [];
        for (let i = 0; i < body.length; i += 2) {
          worlds = this.all(body[i]!, worlds);
          const then = body[i + 1];
          if (!then) return this.distinct([...ended, ...worlds]);
          ended.push(...this.all(then, worlds));
        }
        return this.distinct([...ended, ...worlds]);
      }
      case 'while':
      case 'until': return this.whileLoop(body, world);
      default: return this.forLoop(headerWords, arithmeticHeader === true, body, world);
    }
  }

  private whileLoop([condition, body]: readonly ShellNode[], start: World): Worlds {
    if (!condition) return [start];
    const left: World[] = [];
    const seen = new Set<string>();
    let worlds: Worlds = [start];
    for (let rounds = 0; worlds.length > 0 && rounds < MAX_ROUNDS && !this.isSpent;) {
      const inputBefore = Math.max(...worlds.map(({ input }) => input?.length ?? 0));
      const asked = this.all(condition, worlds.map((world) => Object.assign(world.copy(), { hasRead: false, hasInputEnded: false })));
      left.push(...asked.filter((world) => !world.hasRead || world.hasInputEnded));
      const inside = asked.filter((world) => !world.hasInputEnded);
      const done = body ? this.all(body, inside) : inside;
      const isShorter = Math.max(0, ...done.map(({ input }) => input?.length ?? 0)) < inputBefore;
      worlds = isShorter ? done : done.filter((world) => {
        const key = this.keyOf(world);
        return !seen.has(key) && seen.add(key);
      });
      if (!isShorter) rounds += 1;
    }
    const after = this.distinct([...left, ...worlds]);
    return after.length > 0 ? after : [start];
  }

  private forLoop(header: readonly ShellWord[], isCounted: boolean, [body]: readonly ShellNode[], start: World): Worlds {
    const [name, joint, ...words] = header;
    if (!body || !name) return [start];
    const isNamed = !isCounted && NAME_RE.test(name.raw);
    const items = !isNamed ? ['', ''] : joint?.value === 'in' ? words.flatMap(({ raw }) => this.words(raw, start)) : start.args ?? [UNKNOWN];
    const canLeave = hasWord(body, LEAVES);
    const left: World[] = [];
    let worlds: Worlds = [start];
    for (const item of items) {
      if (this.isSpent) break;
      worlds = this.all(body, worlds.map((before) => {
        const world = before.copy();
        if (isNamed) this.set(world, name.raw, '0', item.replaceAll(UNKNOWN_WORDS, UNKNOWN));
        return world;
      }));
      if (canLeave) left.push(...worlds);
    }
    return this.distinct([...left, ...worlds]);
  }

  /** Runs with the redirections in place, and keeps what goes into a file. */
  private redirected(redirects: readonly ShellRedirect[], world: World, run: (inside: World) => Worlds, isForGood = false): Worlds {
    if (redirects.length === 0) return run(world);
    const { input, inputPath, printed } = world;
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
        if (/^\/dev\/(?!null$|std|tty|fd\/)/.test(plain(path))) this.note([':'], world, ` ${op} ${writtenWord(path, 1)}`);
        if (number === '' || number === '1') output = { path: plain(path), isAdded: op.includes('>>') };
      }
    }
    if (output) world.printed = '';
    const worlds = run(world);
    for (const after of worlds) {
      if (hasInput && !isForGood) { after.input = input; after.inputPath = inputPath; }
      if (!output) continue;
      const { path, isAdded } = output;
      if (path) after.files = after.files.with(posix.normalize(path), `${isAdded ? this.contentOf(path, after) ?? '' : ''}${after.printed}`);
      after.printed = printed;
    }
    return worlds;
  }

  private hereDocument({ heredocBodies, quotedHeredocBodies }: ShellWord, isIndented: boolean, world: World): string {
    const body = (quotedHeredocBodies ?? heredocBodies ?? []).join('');
    const text = isIndented ? body.replace(/^\t+/gm, '') : body;
    return quotedHeredocBodies ? text : this.value(text, world, 'text');
  }

  private contentOf(path: string, world: World): string | undefined {
    const wanted = plain(path);
    return wanted === '/dev/stdin' || wanted === '-' || wanted === '/dev/fd/0' ? world.input : world.files.get(posix.normalize(wanted));
  }

  /** Whether a value has come into the present command. */
  private get isPut(): boolean {
    return this.inValue > 0 || this.puts > this.putsBefore;
  }

  private command({ words, assignments, redirects }: CommandNode, world: World): Worlds {
    const [first, ...others] = words;
    if (first && assignments.length === 0 && DECLARES.has(first.value)) {
      this.declare(first.value, others, world);
      return [world];
    }
    const all = words.flatMap(({ raw }) => this.words(raw, world));
    const isAlone = words.length === 0;
    const before = new Map<string, Variable | undefined>();
    for (const { raw } of assignments) {
      const name = /^\w+/.exec(raw)?.[0] ?? '';
      if (!before.has(name)) before.set(name, world.variables.get(name));
      this.assign(raw, world, isAlone ? undefined : true);
    }
    const worlds = this.redirected(redirects, world, (inside) => {
      if (!isAlone) return this.run(all, inside);
      // `$(<file)`
      if (assignments.length === 0) inside.printed += inside.input ?? '';
      return [inside];
    }, all.length === 1 && all[0] === 'exec');
    if (!isAlone) for (const after of worlds) for (const [name, variable] of before) after.put(name, variable);
    return worlds;
  }

  /** Carries a command out whose words are known. */
  private run(given: readonly string[], world: World, isFirst = true): Worlds {
    // What stands in front and isn't known can come to no word at all.
    const from = given.findIndex((word) => word === '' || word.replaceAll(UNKNOWN_WORDS, '') !== '');
    const [first = '', ...args] = given.slice(Math.max(0, from));
    const name = this.programIn(first);
    const words = [name, ...args];
    const known = isFirst ? world.functions.get(name) : undefined;
    if (known) return this.call(known, args, world);
    const alias = isFirst ? world.aliases.get(name) : undefined;
    if (alias !== undefined) {
      const { aliases } = world;
      world.aliases = aliases.with(name, undefined);
      const worlds = this.text(`${alias} ${args.map(writtenArgument).join(' ')}`, [world], true);
      for (const after of worlds) after.aliases = aliases;
      return worlds;
    }
    const base = name.slice(name.lastIndexOf('/') + 1).toLowerCase();
    if (DECLARES.has(base)) {
      this.declareWords(base, args, world);
      return [world];
    }
    switch (base) {
      case 'eval': return this.text((args[0] === '--' ? args.slice(1) : args).join(' '), [world], this.isPut);
      case '.':
      case 'source': return this.source(args, world);
      case 'command':
      case 'builtin':
      case 'exec':
      case 'nohup':
      case 'setsid': {
        if (base === 'command' && /^-[pvV]*[vV]/.test(args[0] ?? '')) return this.say(world, `${args[1] ?? ''}\n`);
        let at = 0;
        while (/^-/.test(args[at] ?? '')) at += base === 'exec' && args[at] === '-a' ? 2 : 1;
        return at < args.length ? this.run(args.slice(at), world, false) : [world];
      }
      case 'trap': {
        const [action = ''] = args[0] === '--' ? args.slice(1) : args;
        if (args.length > 1 && action !== '' && !/^-/.test(action)) world.atEnd = [...world.atEnd, action];
        return [world];
      }
      case 'alias': {
        for (const arg of args) {
          const [whole, alias = ''] = /^([^=]+)=/.exec(plain(arg)) ?? [];
          if (whole) world.aliases = world.aliases.with(alias, arg.slice(whole.length));
        }
        return [world];
      }
      case 'unset': {
        const isFunction = args[0] === '-f';
        for (const arg of args.filter((each) => !each.startsWith('-'))) {
          if (isFunction) world.functions = world.functions.with(arg, undefined);
          else if (NAME_RE.test(arg)) world.put(arg, { items: new Map(), isExported: false });
        }
        return [world];
      }
      case 'set': this.setOptions(args, world); return [world];
      case 'shift': {
        const count = Number(args[0] ?? 1);
        this.spendOnItems(world.args?.length);
        if (world.args) world.args = Number.isSafeInteger(count) ? world.args.slice(count) : undefined;
        return [world];
      }
      case 'read': this.read(args, world); return [world];
      case 'mapfile':
      case 'readarray': {
        const into = args.findLast((arg) => NAME_RE.test(arg)) ?? 'MAPFILE';
        const lines = world.input?.replace(/\n$/, '').split('\n') ?? [UNKNOWN];
        world.put(into, { items: new Map(lines.map((line, i) => [String(i), line])), isExported: false });
        if (world.input !== undefined) world.input = '';
        this.puts += 1;
        return [world];
      }
      case 'return':
      case 'exit':
      case 'break':
      case 'continue': return [world];
      case 'cd':
      case 'pushd': this.changeFolder(args, world); return [world];
      case 'echo': {
        const textFrom = args.findIndex((arg) => !/^-[neE]+$/.test(arg));
        const options = args.slice(0, textFrom < 0 ? args.length : textFrom).join('');
        const text = textFrom < 0 ? '' : args.slice(textFrom).map(plain).join(' ');
        return this.say(world, `${options.includes('e') ? decodeAnsiCBody(text) : text}${options.includes('n') ? '' : '\n'}`);
      }
      case 'printf': {
        const [format = '', ...values] = args[0] === '--' ? args.slice(1) : args[0] === '-v' ? args.slice(2) : args;
        const text = formatted(plain(format), values.map(plain));
        if (args[0] !== '-v') return this.say(world, text);
        this.setByName(world, args[1] ?? '', text);
        return [world];
      }
      case 'cat': {
        const files = args.filter((arg) => arg === '-' || !arg.startsWith('-'));
        const texts = files.length === 0 ? [world.input] : files.map((file) => this.contentOf(file, world));
        return this.say(world, texts.map((text) => text ?? `${UNKNOWN}\n`).join(''));
      }
      case 'base64': {
        const isKnown = world.input !== undefined && !isUnknown(world.input) && args.some((arg) => /^(?:-\w*[dD]\w*|--dec\w*)$/.test(arg));
        return this.say(world, isKnown ? Buffer.from(world.input ?? '', 'base64').toString() : undefined);
      }
      case 'which':
      case 'type': return this.say(world, `${args.at(-1) ?? ''}\n`);
      case 'tee': {
        const { input = `${UNKNOWN}\n` } = world;
        this.note(words, world);
        for (const arg of args) if (!arg.startsWith('-')) world.files = world.files.with(posix.normalize(plain(arg)), input);
        return this.say(world, input);
      }
      case 'xargs': return this.xargs(args, world);
      default:
    }
    if (SHELLS.has(base)) return this.shell(args, world);
    if (REMOTE_SHELLS.has(base)) return this.remote(base, args, world);
    if (!QUIET.has(base)) this.note(words, world);
    if (IN_FRONT.has(base) || ELSEWHERE.has(base)) {
      const at = args.findIndex((arg) => CARRIES_OUT_TEXT.has(plain(arg).slice(arg.lastIndexOf('/') + 1)));
      if (at < 0) return this.say(world, undefined);
      if (ELSEWHERE.has(base)) return this.elsewhere(world, (inside) => this.run(args.slice(at), inside, false));
      return this.child(world, world.copy(), (inside) => {
        for (const arg of args.slice(0, at)) this.setWritten(inside, arg, true);
        return this.run(args.slice(at), inside, false);
      });
    }
    const script = first.includes('/') ? this.scriptIn(name, world) : undefined;
    if (!script) return this.say(world, undefined);
    return this.child(world, world.forChild(), (inside) => { inside.args = args; return this.text(script.text, [inside], script.isNew); });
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

  /** Writes a command down as it stands now, when a value has come into it, unless it can't matter to the never-run list. */
  private note(words: readonly string[], world: World, redirect = ''): void {
    if (this.isSpent || !(this.isPut || world.isFolderFromValue)) return;
    let command = `${words.map(writtenWord).join(' ')}${redirect}`;
    // The ones that delete don't read what they are given there.
    if (world.input !== undefined && !NAMES_THAT_MATTER.includes(words[0] ?? '')) {
      this.spend(0, world.input.length);
      if (MATTERS_RE.test(world.input)) command += ` <<< ${writtenWord(world.input.replace(/\n$/, ''), 1)}`;
    }
    this.spend(1, command.length);
    if (!MATTERS_RE.test(command)) return;
    const folder = this.get(world, 'PWD') ?? UNKNOWN;
    this.keep(command, isUnknown(folder) ? UNKNOWN_FOLDER : folder);
  }

  private keep(command: string, cwd: string): void {
    const commands = this.found.get(cwd) ?? new Set();
    this.found.set(cwd, commands.add(command));
  }

  /** What a program prints. Nothing: that can't be known. */
  private say(world: World, printed: string | undefined): Worlds {
    world.printed += printed ?? `${UNKNOWN}\n`;
    return [world];
  }

  private call(body: ShellNode, args: readonly string[], world: World): Worlds {
    if (this.nested >= MAX_NESTED) return [world];
    const { args: argsBefore, outer } = world;
    world.args = args;
    world.outer = new Map();
    this.nested += 1;
    const worlds = this.all(body, [world]);
    this.nested -= 1;
    for (const after of worlds) {
      for (const [name, variable] of after.outer ?? []) after.put(name, variable);
      after.args = argsBefore;
      after.outer = outer;
    }
    return worlds;
  }

  /** A script by its path: one that this command wrote before, or one that is there. */
  private scriptIn(path: string, world: World): { readonly text: string; readonly isNew: boolean } | undefined {
    const own = this.contentOf(path, world);
    if (own !== undefined) return { text: own, isNew: true };
    if (world.isElsewhere || isUnknown(path)) return undefined;
    const folder = this.get(world, 'PWD') ?? UNKNOWN;
    if (isUnknown(folder) && !path.startsWith('/')) return undefined;
    const text = this.around.script(posix.resolve(isUnknown(folder) ? '/' : folder, path));
    return text === undefined ? undefined : { text, isNew: false };
  }

  private source([path = '', ...others]: readonly string[], world: World): Worlds {
    const script = this.scriptIn(plain(path), world);
    if (!script) return [world];
    const { args } = world;
    if (others.length > 0) world.args = others;
    const worlds = this.text(script.text, [world], script.isNew);
    for (const after of worlds) after.args = args;
    return worlds;
  }

  private shell(args: readonly string[], world: World): Worlds {
    let at = 0;
    let isText = false;
    let isInput = false;
    for (; at < args.length; at += 1) {
      const arg = plain(args[at]!);
      if (arg === '--' || arg === '-') { at += 1; break; }
      if (!/^[-+]./.test(arg)) break;
      if (arg.startsWith('--')) { if (/^--(?:rcfile|init-file)$/.test(arg)) at += 1; continue; }
      if (arg.startsWith('-')) { isText ||= arg.includes('c'); isInput ||= arg.includes('s'); }
      if (/[oO]$/.test(arg)) at += 1;
    }
    const operands = args.slice(at);
    const [first, ...others] = operands;
    const isRead = !isText && (isInput || first === undefined);
    const script = isText || isRead ? undefined : this.scriptIn(plain(first ?? ''), world);
    const fromInput = isRead ? world.input ?? (world.inputPath === undefined ? undefined : this.scriptIn(plain(world.inputPath), world)?.text) : undefined;
    const text = isText ? first : script?.text ?? fromInput;
    if (text === undefined) return this.say(world, undefined);
    return this.child(world, world.forChild(), (inside) => {
      inside.args = isText ? others.slice(1) : isRead ? operands : others;
      if (isRead) inside.input = undefined;
      if (isText) inside.put('0', { items: new Map([['0', others[0] ?? UNKNOWN]]), isExported: false });
      return this.text(text, [inside], isText ? this.isPut : script ? script.isNew : true);
    });
  }

  /** On another machine or in a container: neither the folder nor the variables of here. */
  private elsewhere(world: World, run: (inside: World) => Worlds): Worlds {
    const inside = new World();
    inside.isElsewhere = true;
    inside.input = world.input;
    inside.args = [];
    return this.child(world, inside, run);
  }

  private remote(name: string, args: readonly string[], world: World): Worlds {
    const valueFlags = name === 'autossh' ? AUTOSSH_VALUE_FLAG_CHARS : SSH_VALUE_FLAG_CHARS;
    let at = 0;
    let hasHost = false;
    for (; at < args.length; at += 1) {
      const arg = args[at]!;
      if (arg === '--') continue;
      if (arg.startsWith('-')) { if (consumeSshClusteredFlag(arg, args[at + 1], valueFlags).consumedNext) at += 1; continue; }
      if (hasHost) break;
      hasHost = true;
    }
    const isRead = at >= args.length;
    const text = isRead ? world.input : args.slice(at).join(' ');
    if (text === undefined) return this.say(world, undefined);
    return this.elsewhere(world, (inside) => {
      if (isRead) inside.input = undefined;
      // It begins in the home folder.
      this.changeFolder([], inside);
      return this.text(text, [inside], true);
    });
  }

  private xargs(args: readonly string[], world: World): Worlds {
    let at = 0;
    let replaced: string | undefined;
    let separator: string | undefined;
    let isSingle = false;
    for (; at < args.length && /^-./.test(args[at]!); at += 1) {
      const arg = plain(args[at]!);
      const [, letter = '', joined = ''] = /^-(\w)(.*)$/.exec(arg) ?? [];
      const value = (): string => joined || plain(args[at += 1] ?? '');
      if (/^--(?:null|replace|delimiter)/.test(arg)) {
        const given = arg.includes('=') ? arg.slice(arg.indexOf('=') + 1) : undefined;
        if (arg.startsWith('--n')) separator = '\0';
        else if (arg.startsWith('--r')) replaced = given ?? '{}';
        else separator = decodeAnsiCBody(given ?? plain(args[at += 1] ?? ''));
      } else if (letter === '0') separator = '\0';
      else if (letter === 'I') replaced = value();
      else if (letter === 'i') replaced = joined || '{}';
      else if (letter === 'd') separator = decodeAnsiCBody(value());
      else if (letter && 'LnPsEa'.includes(letter)) { isSingle ||= letter === 'n' || letter === 'L'; value(); }
    }
    const command = args.slice(at);
    const { input = UNKNOWN_WORDS } = world;
    const pieces = input.split(separator ?? (replaced === undefined ? /\s+/ : '\n')).filter(Boolean).map((piece) => piece.replaceAll(UNKNOWN, UNKNOWN_WORDS));
    if (command.length === 0) return this.say(world, `${pieces.join(' ')}\n`);
    this.puts += 1;
    const runs = replaced !== undefined
      ? pieces.map((piece) => command.map((word) => word.replaceAll(replaced, piece)))
      : isSingle ? pieces.map((piece) => [...command, piece]) : [[...command, ...pieces]];
    return this.child(world, world.copy(), (inside) => {
      inside.input = undefined;
      return runs.reduce<Worlds>((worlds, words) => {
        this.spend(1, words.length);
        return this.isSpent ? worlds : this.distinct(worlds.flatMap((each) => this.run(words, each, false)));
      }, [inside]);
    });
  }

  private changeFolder(args: readonly string[], world: World): void {
    const target = args.find((arg) => !/^-./.test(arg)) ?? LIVE_TILDE;
    const from = this.get(world, 'PWD') ?? UNKNOWN;
    const path = plain(target.startsWith(LIVE_TILDE) ? `${this.get(world, 'HOME') ?? UNKNOWN}${target.slice(1)}` : target);
    if (this.isPut) world.isFolderFromValue = true;
    this.set(world, 'PWD', '0', path === '-' || isUnknown(path) || (isUnknown(from) && !path.startsWith('/')) ? UNKNOWN : posix.resolve(from, path));
  }

  private setOptions(args: readonly string[], world: World): void {
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg === '--' || !/^[-+]/.test(arg)) { world.args = args.slice(arg === '--' ? i + 1 : i); return; }
      if (/^[-+]\w*a/.test(arg) || (/^[-+]o$/.test(arg) && args[i + 1] === 'allexport')) world.isAllExported = arg.startsWith('-');
      if (/^[-+]\w*o$/.test(arg)) i += 1;
    }
  }

  private read(args: readonly string[], world: World): void {
    let isRaw = false;
    let into: string | undefined;
    let end = '\n';
    const names: string[] = [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (!arg.startsWith('-')) { names.push(arg); continue; }
      const [, letters = '', takes = '', joined = ''] = /^-([a-zA-Z]*?)(?:([adinNptu])(.*))?$/s.exec(arg) ?? [];
      isRaw ||= letters.includes('r');
      if (!takes) continue;
      const value = joined || args[i += 1] || '';
      if (takes === 'a') into = value;
      if (takes === 'd') end = value.slice(0, 1) || '\0';
    }
    const { input } = world;
    let line = UNKNOWN;
    if (input !== undefined) {
      let at = input.indexOf(end);
      while (!isRaw && at > 0 && input[at - 1] === '\\') at = input.indexOf(end, at + 1);
      line = at < 0 ? input : input.slice(0, at);
      world.hasRead = true;
      world.hasInputEnded = input === '';
      world.input = at < 0 ? '' : input.slice(at + 1);
      if (!isRaw) line = line.replace(/\\(\n|[^])/g, (_, char: string) => (char === '\n' ? '' : char));
      this.puts += 1;
      this.spend(0, line.length);
    }
    const separators = this.separators(world);
    const isSeparator = (at: number): boolean => at < line.length && separators.includes(line[at]!);
    const pieces: string[] = [];
    let from = 0;
    while (isSeparator(from)) from += 1;
    while (from < line.length && (into !== undefined || pieces.length < names.length - 1)) {
      let to = from;
      while (to < line.length && !isSeparator(to)) to += 1;
      pieces.push(line.slice(from, to));
      for (from = to; isSeparator(from);) from += 1;
    }
    if (into !== undefined) {
      world.put(into, { items: new Map(pieces.map((piece, i) => [String(i), piece])), isExported: false });
      return;
    }
    let to = line.length;
    while (to > from && isSeparator(to - 1)) to -= 1;
    pieces.push(line.slice(from, to));
    if (names.length === 0) this.set(world, 'REPLY', '0', line);
    names.forEach((name, i) => this.setByName(world, name, input === undefined ? UNKNOWN : pieces[i] ?? ''));
  }

  private declare(kind: string, words: readonly ShellWord[], world: World): void {
    let isExported: boolean | undefined = kind === 'export' ? true : undefined;
    let letters: 'l' | 'u' | undefined;
    let isReference: boolean | undefined;
    let isFunction = false;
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
        this.declareWords(kind, this.words(raw, world), world);
        continue;
      }
      if (isOwn && world.outer && !world.outer.has(name)) world.outer = new Map(world.outer).set(name, world.variables.get(name));
      const old = world.variables.get(name);
      if (/^[A-Za-z_]\w*(?:\[|\+?=)/.test(raw)) {
        if (letters !== undefined) world.put(name, { items: old?.items ?? new Map(), isExported: old?.isExported ?? false, letters });
        this.assign(raw, world, isExported, isReference);
      } else {
        const outside = old ? undefined : this.get(world, name);
        world.put(name, {
          items: isOwn ? new Map() : old?.items ?? new Map(outside === undefined ? [] : [['0', outside]]),
          isExported: isExported ?? old?.isExported ?? false,
          letters: letters ?? old?.letters,
          isReference: isReference ?? old?.isReference,
        });
      }
    }
  }

  /** The same for words that came from values. */
  private declareWords(kind: string, words: readonly string[], world: World): void {
    for (const word of words) this.setWritten(world, word, kind === 'export' ? true : undefined);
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
      this.set(world, name, key, this.value(right, world), { isAdded, isExported, isReference });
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
    return value !== undefined && /^\d+$/.test(value) ? value : text;
  }

  private setByName(world: World, name: string, value: string): void {
    const [, into, key = '0'] = /^([A-Za-z_]\w*)(?:\[([^\]]*)\])?$/.exec(name) ?? [];
    if (into) this.set(world, into, key, value);
  }

  private set(
    world: World,
    given: string,
    key: string,
    value: string,
    { isAdded = false, isExported, isReference }: { readonly isAdded?: boolean; readonly isExported?: boolean | undefined; readonly isReference?: boolean | undefined } = {},
  ): void {
    const name = isReference ? given : this.nameOf(world, given);
    const old = world.variables.get(name);
    let text = isAdded ? `${this.get(world, name, key) ?? UNKNOWN}${value}` : value;
    if (old?.letters) text = old.letters === 'l' ? text.toLowerCase() : text.toUpperCase();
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

  private nameOf(world: World, name: string): string {
    const variable = world.variables.get(name);
    const target = variable?.isReference ? variable.items.get('0') : undefined;
    return target !== undefined && NAME_RE.test(target) ? target : name;
  }

  private outside(world: World, name: string): string | undefined {
    if (name === 'IFS') return ' \t\n';
    // Elsewhere the home folder of here stands for the one there.
    if (world.isElsewhere && name !== 'HOME') return undefined;
    return name === 'PWD' ? this.around.cwd : this.around.variable(name);
  }

  /** What a variable holds. Nothing when that can't be known. */
  private get(world: World, given: string, key = '0'): string | undefined {
    const name = this.nameOf(world, given);
    const variable = world.variables.get(name);
    if (!variable) return key === '0' ? this.outside(world, name) : undefined;
    if (isUnknown(key)) return undefined;
    const { items } = variable;
    return items.get(/^-\d+$/.test(key) ? [...items.keys()].at(Number(key)) ?? key : key) ?? '';
  }

  private separators(world: World): string {
    const value = this.get(world, 'IFS') ?? '';
    return isUnknown(value) ? ' \t\n' : value;
  }

  private words(raw: string, world: World): string[] {
    const words = new Words(this.separators(world));
    this.expand(raw, world, 'word', words);
    return words.end();
  }

  private value(raw: string, world: World, mode: Mode = 'value'): string {
    const words = new Words(undefined);
    this.expand(raw, world, mode, words);
    return words.end().join('');
  }

  /** Goes through a word as it is written and puts in what the shell would. */
  private expand(raw: string, world: World, mode: Mode, words: Words): void {
    this.spend(0, raw.length);
    if (this.nestedValues >= MAX_NESTED_VALUES || this.isSpent) {
      words.add(UNKNOWN);
      return;
    }
    this.nestedValues += 1;
    let isQuoted = mode === 'text';
    const put = (value: string | undefined): void => {
      if (value === undefined) {
        words.add(isQuoted || mode !== 'word' ? UNKNOWN : UNKNOWN_WORDS);
        return;
      }
      this.puts += 1;
      this.spend(0, value.length);
      if (isQuoted) words.add(value);
      else words.addValue(value);
    };
    for (let i = 0; i < raw.length;) {
      const char = raw[i]!;
      if (char === '\\') {
        const next = raw[i + 1] ?? '';
        if (isQuoted && (!ESCAPE_IN_TEXT_RE.test(next) || (mode === 'text' && next === '"'))) words.add(`\\${next}`);
        else if (next !== '\n') words.add(next);
        i += 2;
      } else if (char === '"' && mode !== 'text') {
        isQuoted = !isQuoted;
        words.add('');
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
      } else if (isQuoted) {
        words.add(char);
        i += 1;
      } else if (char === '~' && mode !== 'pattern' && (i === 0 || (mode === 'value' && raw[i - 1] === ':')) && /^(?:[/:]|$)/.test(raw.slice(i + 1, i + 2))) {
        words.add(world.variables.get('HOME') ? this.get(world, 'HOME') ?? UNKNOWN : LIVE_TILDE);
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
      words.add(decodeAnsiCBody(raw.slice(at + 2, close)));
      return close + 1;
    }
    if (next === '"' && !isQuoted) return at + 1;
    if (next === '(') {
      const isNumber = raw[at + 2] === '(';
      const close = isNumber ? findArithmeticParenClose(raw, at + 1) : findDollarParenClose(raw, at + 1);
      if (close >= 0) {
        put(isNumber && raw[close - 1] === ')' ? undefined : this.printedBy(raw.slice(at + 2, close), world));
        return close + 1;
      }
    }
    if (next === '{') {
      const close = findParamExpansionClose(raw, at + 1, isQuoted);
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
    const inside = world.copy();
    inside.printed = '';
    inside.atEnd = [];
    const texts = [...new Set(this.withEnd(this.text(source, [inside], false)).map(({ printed }) => printed.replace(/\n+$/, '')))];
    const text = texts[this.choose(texts.length)] ?? '';
    this.spend(0, text.length);
    return text !== '' && text.replaceAll(UNKNOWN, '').trim() === '' ? undefined : text;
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
      let values = place === undefined ? world.args : [...prefix === '!' ? items.keys() : items.values()];
      const part = /^:\s*(\d+)(?::\s*(\d+))?$/.exec(rest);
      if (values && part) {
        const start = Math.max(0, Number(part[1]) - (place === undefined ? 1 : 0));
        values = values.slice(start, part[2] === undefined ? undefined : start + Number(part[2]));
      } else if (values && rest) values = values.map((value) => this.changed(value, rest, world, isQuoted) ?? UNKNOWN);
      if (!values) put(undefined);
      else if (prefix === '#') put(String(values.length));
      else if (isQuoted && (place ?? name) === '*') put(values.join(this.separators(world).slice(0, 1)));
      else {
        this.puts += 1;
        this.spend(0, values.reduce((chars, value) => chars + value.length + 1, 0));
        words.addList(values, isQuoted);
      }
      return;
    }
    const get = (each: string, key?: string): string | undefined => {
      if (each === '0') return world.variables.get('0')?.items.get('0');
      if (/^\d/.test(each)) return world.args && (world.args[Number(each) - 1] ?? '');
      if (each === '#') return world.args && String(world.args.length);
      return NAME_RE.test(each) ? this.get(world, each, key) : undefined;
    };
    let value = get(name, place === undefined ? undefined : this.place(place, world));
    if (prefix === '!') {
      const [, target, key] = /^([A-Za-z_]\w*|\d+)(?:\[([^\]]*)\])?$/.exec(value ?? '') ?? [];
      value = target === undefined ? undefined : get(target, key);
    }
    if (prefix === '#') {
      put(value === undefined || isUnknown(value) ? undefined : String(value.length));
      return;
    }
    const result = rest ? this.changed(value, rest, world, isQuoted) : value;
    if (/^:?=/.test(rest) && result !== undefined && NAME_RE.test(name)) this.set(world, name, '0', result);
    put(result);
  }

  /** What `${X…}` makes of the value with what stands behind the name. */
  private changed(value: string | undefined, rest: string, world: World, isQuoted: boolean): string | undefined {
    const instead = /^(:?)([-=+?])/.exec(rest);
    if (instead) {
      const [head, colon, kind] = instead;
      const other = (): string => this.value(rest.slice(head.length), world, isQuoted ? 'text' : 'value');
      const isEmpty = value === undefined ? undefined : value === '' && colon === ':';
      if (kind === '?') return value;
      if (kind === '+') return isEmpty === undefined ? [other(), ''][this.choose(2)] : isEmpty ? '' : other();
      if (isEmpty === undefined) return this.choose(2) === 0 ? other() : undefined;
      return isEmpty ? other() : value;
    }
    if (value === undefined) return undefined;
    const cut = /^(##?|%%?)/.exec(rest)?.[0];
    if (cut) {
      const isFront = cut.startsWith('#');
      const pattern = this.pattern(rest.slice(cut.length), world, cut.length === 2, value.length, isFront ? 0 : 1);
      if (pattern === undefined) return undefined;
      if (isFront) return new RegExp(`^(?:${pattern})([^]*)$`).exec(value)?.[1] ?? value;
      return new RegExp(`^([^]*${cut.length === 2 ? '?' : ''})(?:${pattern})$`).exec(value)?.[1] ?? value;
    }
    if (rest.startsWith('/')) {
      const kind = /^\/[/#%]?/.exec(rest)?.[0] ?? '/';
      const [, from = '', to = ''] = /^((?:\\[^]|[^\\/])*)(?:\/([^]*))?$/.exec(rest.slice(kind.length)) ?? [];
      const pattern = this.pattern(from, world, true, value.length, kind === '/#' ? 0 : 1);
      if (pattern === undefined || pattern === '') return pattern === undefined ? undefined : value;
      const other = this.value(to, world);
      return value.replace(new RegExp(`${kind === '/#' ? '^' : ''}(?:${pattern})${kind === '/%' ? '$' : ''}`, kind === '//' ? 'g' : ''), () => other);
    }
    const letters = /^(\^\^?|,,?|@[ULu])/.exec(rest)?.[0];
    if (letters) {
      const change = letters.startsWith(',') || letters === '@L' ? (text: string) => text.toLowerCase() : (text: string) => text.toUpperCase();
      return letters.length === 2 && letters !== '@u' ? change(value) : `${change(value.slice(0, 1))}${value.slice(1)}`;
    }
    if (rest === '@E') return decodeAnsiCBody(value);
    if (rest === '@Q') return isUnknown(value) ? undefined : quoted(value);
    const part = /^:([^:]*)(?::([^]*))?$/.exec(rest);
    if (!part || isUnknown(value)) return undefined;
    const [start, length] = [part[1] ?? '', part[2]].map((raw) => (raw === undefined ? undefined : Number(this.value(raw, world).trim() || 0)));
    if (start === undefined || !Number.isSafeInteger(start) || (length !== undefined && !Number.isSafeInteger(length))) return undefined;
    const tail = value.slice(start);
    return length === undefined ? tail : tail.slice(0, length);
  }

  /** The pattern as a regular expression for a text of so many characters. Nothing when it can't be told or would take long. */
  private pattern(raw: string, world: World, isLongest: boolean, chars: number, openEnds: number): string | undefined {
    const pattern = this.value(raw, world, 'pattern');
    const places = pattern.split(live('*')).length - 1 + openEnds;
    const work = Math.max(1, chars) ** places * Math.max(1, pattern.length);
    if (isUnknown(pattern) || work > MAX_PATTERN_WORK) return undefined;
    this.spend(0, work);
    return patternSource(pattern, isLongest);
  }
}

/** What a command comes to where that isn't seen in it as it is written, one command to a line. */
export function writtenOut(command: string, around: Surroundings): readonly WrittenOut[] {
  const reader = new Reader(around);
  reader.withEnd(reader.text(command.replace(MARKS_RE, '\uFFFD'), [new World()], false));
  return [...reader.found].flatMap(([cwd, found]) => {
    const commands = [...found];
    return Array.from({ length: Math.ceil(commands.length / COMMANDS_TOGETHER) }, (_, i) =>
      ({ text: commands.slice(i * COMMANDS_TOGETHER, (i + 1) * COMMANDS_TOGETHER).join('\n'), cwd }));
  });
}
